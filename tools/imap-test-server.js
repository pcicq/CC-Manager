'use strict';

/* IMAP 协议模拟服务器（仅测试用）：在本地起一个 TLS 服务，跑通真实 IMAP 交互。
 *
 * 存在的意义：IMAP 客户端是手写协议实现，用真实 socket 往返才能暴露
 * 命令/响应串线、literal 字节截断、编码解码等只在真机上出现的问题。
 *
 * 依赖 openssl 生成自签证书（测试专用，不用于生产）。
 */

const tls = require('tls');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

function ensureCert(dir) {
  const key = path.join(dir, 'test-key.pem');
  const cert = path.join(dir, 'test-cert.pem');
  if (!fs.existsSync(key) || !fs.existsSync(cert)) {
    // 必须带 SAN：Node 17+ 已不再接受「仅 CN、无 subjectAltName」的证书
    try {
      execFileSync('openssl', [
        'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
        '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=localhost',
        '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
      ], { stdio: 'ignore' });
    } catch (e) {
      // 无 openssl（如 alpine 基础镜像）：回退明文模式，测试仍可跑
      return { key: '', cert: '' };
    }
  }
  return { key, cert };
}

/* 启动模拟 IMAP 服务器。
 * inbox: [{uid, raw}] —— 预置邮件（raw 为完整 MIME 原文）
 *
 * 传输方式：优先 TLS（需 openssl 生成自签证书）；**无 openssl 时自动回退明文** ——
 * alpine 基础镜像不带 openssl，测试不该因此跑不起来。明文模式下客户端需传 secure:false。
 * 返回 {port, ca, secure, close()}
 */
function startServer(opts) {
  const o = opts || {};
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'imap-test-'));
  const { key, cert } = ensureCert(dir);
  const secure = fs.existsSync(key) && fs.existsSync(cert);

  const state = {
    inbox: o.inbox || [],
    // LIST 返回的文件夹：{raw, flags?}，raw 为 IMAP 原始名（可含 modified UTF-7）
    folders: o.folders || [],
    // 记录收到的命令序列，测试里用于断言调用顺序
    commands: [],
    loginShouldFail: !!o.loginShouldFail,
    // 模拟旧服务器：不支持 SUBJECT 搜索（返回 BAD）
    subjectSearchShouldFail: !!o.subjectSearchShouldFail,
    // 模拟中文编码不匹配：SUBJECT 搜索静默返回 0 封（不报错）
    subjectSearchReturnsEmpty: !!o.subjectSearchReturnsEmpty,
  };

  const onConn = (sock) => {
    let buf = Buffer.alloc(0);
    let authed = false;
    let selected = false;

    const write = (s) => sock.write(s);

    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        const i = buf.indexOf('\r\n');
        if (i < 0) return;
        // 命令主体是 ASCII，但 SUBJECT 搜索条件可含 UTF-8 中文关键词（CHARSET UTF-8）。
        // 按 latin1 读会把中文拆成 mojibake，导致服务端 SUBJECT 过滤失效。
        const line = buf.slice(0, i).toString('utf8');
        buf = buf.slice(i + 2);
        handle(line);
      }
    });

    function handle(line) {
      state.commands.push(line);
      const m = /^(\S+)\s+(\S+)(?:\s+([\s\S]*))?$/.exec(line);
      if (!m) return;
      const tag = m[1], verb = (m[2] || '').toUpperCase(), rest = m[3] || '';
      // UID SEARCH / UID FETCH 的顶层动词是 UID，子命令在参数里
      const parts = rest.split(/\s+/).filter(Boolean);
      const cmd = verb === 'UID' ? (parts[0] || '').toUpperCase() : verb;
      // UID 子命令的其余参数（去掉子命令名本身）
      const arg = verb === 'UID' ? parts.slice(1).join(' ') : rest;

      if (cmd === 'LOGIN') {
        if (state.loginShouldFail) {
          write(tag + ' NO [AUTHENTICATIONFAILED] Invalid credentials\r\n');
          return;
        }
        authed = true;
        write(tag + ' OK LOGIN completed\r\n');
        return;
      }
      if (!authed) {
        write(tag + ' NO Not authenticated\r\n');
        return;
      }
      if (cmd === 'LIST') {
        for (const f of state.folders) {
          write('* LIST (' + (f.flags || '\\HasNoChildren') + ') "/" "' + f.raw + '"\r\n');
        }
        write(tag + ' OK LIST completed\r\n');
        return;
      }
      if (cmd === 'SELECT') {
        selected = true;
        write('* ' + state.inbox.length + ' EXISTS\r\n');
        write('* 0 RECENT\r\n');
        write('* OK [UIDVALIDITY 1] UIDs valid\r\n');
        write(tag + ' OK [READ-WRITE] SELECT completed\r\n');
        return;
      }
      if (cmd === 'SEARCH') {
        // 支持 SUBJECT "<kw>" / UNSEEN / SINCE <date> / ALL 的组合，按测试需要过滤
        const hasSubject = /\bSUBJECT\b/i.test(arg);
        if (hasSubject && state.subjectSearchShouldFail) {
          // 模拟不支持 CHARSET UTF-8 / SUBJECT 的旧服务器
          write(tag + ' BAD Unknown search criterion: SUBJECT\r\n');
          return;
        }
        let uids = state.inbox.map((m2) => m2.uid);
        const q = arg.toUpperCase();
        if (hasSubject && state.subjectSearchReturnsEmpty) {
          // 模拟中文主题搜索因编码不匹配「静默返回 0 封」
          write('* SEARCH\r\n');
          write(tag + ' OK SEARCH completed\r\n');
          return;
        }
        if (hasSubject) {
          const sm = /SUBJECT\s+"((?:[^"\\]|\\.)*)"/i.exec(arg);
          if (sm) {
            const kw = sm[1].replace(/\\(["\\])/g, '$1');
            uids = uids.filter((u) => {
              const mail = state.inbox.find((x) => x.uid === u);
              if (!mail) return false;
              let subj = mail.subject;
              if (subj === undefined) {
                // 测试邮件多为 UTF-8 明文主题：直接从 raw 头部取
                const s = Buffer.isBuffer(mail.raw) ? mail.raw.toString('utf8') : String(mail.raw || '');
                const hm = /^Subject:\s*(.*)$/im.exec(s.split(/\r?\n\r?\n/)[0] || s);
                subj = hm ? hm[1] : '';
              }
              return String(subj || '').indexOf(kw) >= 0;
            });
          }
        }
        if (q.indexOf('SINCE') >= 0) {
          // IMAP 日期格式是 '1-Nov-2026'（首字母大写、其余小写），用 [A-Za-z] 才匹配得到
          const m = /SINCE\s+(\d{1,2})-([A-Za-z]{3})-(\d{4})/.exec(arg);
          if (m) {
            const months = { JAN:0,FEB:1,MAR:2,APR:3,MAY:4,JUN:5,JUL:6,AUG:7,SEP:8,OCT:9,NOV:10,DEC:11 };
            const since = new Date(Number(m[3]), months[String(m[2]).toUpperCase()] || 0, Number(m[1])).getTime();
            uids = uids.filter((u) => {
              const mail = state.inbox.find((x) => x.uid === u);
              const d = mail && mail.date ? new Date(mail.date).getTime() : Date.now();
              return d >= since;
            });
          }
        }
        if (q.indexOf('UNSEEN') >= 0) {
          uids = uids.filter((u) => {
            const mail = state.inbox.find((x) => x.uid === u);
            return mail && mail.unread;
          });
        }
        write('* SEARCH ' + uids.join(' ') + '\r\n');
        write(tag + ' OK SEARCH completed\r\n');
        return;
      }
      if (cmd === 'FETCH') {
        // FETCH 参数形如 "101 (BODY.PEEK[])" 或 "101 BODY.PEEK[]"
        const um = /(?:^|\s)(\d+)(?:\s|$)/.exec(arg);
        const uid = um ? Number(um[1]) : 0;
        const mail = state.inbox.find((x) => x.uid === uid);
        if (!mail) {
          write(tag + ' NO No such message\r\n');
          return;
        }
        const raw = Buffer.isBuffer(mail.raw) ? mail.raw : Buffer.from(String(mail.raw), 'latin1');
        // 关键：literal 按字节长度给出，随后紧跟原始字节 —— 客户端必须按字节精确读取
        write('* ' + uid + ' FETCH (BODY[] {' + raw.length + '}\r\n');
        sock.write(raw);
        write(')\r\n');
        write(tag + ' OK FETCH completed\r\n');
        return;
      }
      if (cmd === 'LOGOUT') {
        write('* BYE Logging out\r\n');
        write(tag + ' OK LOGOUT completed\r\n');
        sock.end();
        return;
      }
      if (cmd === 'NOOP') {
        write(tag + ' OK NOOP completed\r\n');
        return;
      }
      write(tag + ' BAD Unknown command\r\n');
    }

    sock.on('error', () => { /* 客户端断开，忽略 */ });
    write('* OK [CAPABILITY IMAP4rev1] Test IMAP server ready\r\n');
  };

  const server = secure
    ? tls.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, onConn)
    : net.createServer(onConn);

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    // 容器内测试需要容器能访问宿主上的模拟服务器 → 允许绑 0.0.0.0
    server.listen(0, o.host || '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        port,
        state,
        // 是否走 TLS；明文模式下客户端需传 secure:false
        secure: secure,
        // 供客户端指定信任的 CA，测试里走完整证书校验路径（不开全局不安全开关）
        ca: secure ? fs.readFileSync(cert) : null,
        close: () => new Promise((r) => {
          server.close(() => {
            try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
            r();
          });
        }),
      });
    });
  });
}

module.exports = { startServer, ensureCert };

'use strict';

/* IMAP 客户端测试：用本地模拟 IMAP 服务器跑真实 TLS + 命令往返。
 *
 * 覆盖：登录、选箱、搜未读、按 UID 拉原文、MIME 解码（QP/base64/GBK/UTF-8）、
 * 多字节正文不串行、literal 字节精确性、登录失败处理。
 */

const assert = require('assert');
const { startServer } = require('./imap-test-server');
const imap = require('../server/imap');

let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log('  ✅ ' + name); }
  else { failed++; console.log('  ❌ ' + name + (detail ? '  → ' + detail : '')); }
}

/* 构造一封原始邮件字节。
 * 头部与正文都必须是真实字节序列（正文为 UTF-8），不能先拼成 JS 字符串再按 latin1 转 ——
 * 那会把每个中文字符拆成 3 个独立字节，样本本身就是坏的。
 */
function buildMail(opts) {
  const o = opts || {};
  const body = o.body || 'Hello';
  const enc = o.encoding || '8bit';
  let bodyBuf;
  if (enc === 'quoted-printable') {
    // QP 编码在 latin1 域内做：先把 UTF-8 字节按字节转成 =XX
    const rawBytes = Buffer.from(body, 'utf8');
    let out = '';
    for (const b of rawBytes) {
      if (b === 0x3d) out += '=3D';
      else if (b === 0x0a) out += '=\r\n';
      else if (b === 0x0d) out += '';
      else if (b >= 33 && b <= 126) out += String.fromCharCode(b);
      else out += '=' + b.toString(16).toUpperCase().padStart(2, '0');
    }
    bodyBuf = Buffer.from(out, 'latin1');
  } else if (enc === 'base64') {
    bodyBuf = Buffer.from(body, 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n');
    bodyBuf = Buffer.from(bodyBuf, 'latin1');
  } else {
    bodyBuf = Buffer.from(body, 'utf8');
  }
  const charsetLine = o.charset ? '; charset=' + o.charset : '';
  // 头部与正文之间必须是「空行」= 两个 CRLF。join 的最后一个空串只补出一个 CRLF，
  // 这里显式追加 '\r\n' 才是真正的空行分隔。
  const head = [
    'From: ' + (o.from || 'bill@bank.com'),
    'Subject: ' + (o.subject || 'Test'),
    'Date: ' + (o.date || 'Tue, 11 Nov 2026 10:00:00 +0800'),
    'Message-ID: <' + (o.messageId || 'test-1@bank.com') + '>',
    'MIME-Version: 1.0',
    'Content-Type: ' + (o.contentType || 'text/plain') + charsetLine,
    'Content-Transfer-Encoding: ' + enc,
    '',
    '',
  ].join('\r\n');
  // 头部结构全是 ASCII（utf8 编码不变），但 Subject 可能直接含中文 —— 必须用 utf8 字节，
  // 用 latin1 会把每个汉字截成低 8 位（'招'=U+62DB → 0xDB），样本本身就坏了。
  return Buffer.concat([Buffer.from(head, 'utf8'), bodyBuf]);
}

(async () => {
  console.log('=== 1. 基础抓取流程 ===');
  {
    const raw = buildMail({ subject: '招商银行信用卡账单', body: '本期应还 1234.56 元' });
    const srv = await startServer({ inbox: [{ uid: 101, raw }] });
    try {
      const { mails } = await imap.fetchUnseen({ host: '127.0.0.1', port: srv.port, user: 'u@qq.com', pass: 'code', ca: srv.ca, secure: srv.secure !== false });
      check('拉到 1 封邮件', mails.length === 1, String(mails.length));
      check('UID 正确', mails[0] && mails[0].uid === 101, String(mails[0] && mails[0].uid));
      check('主题解码正确', mails[0] && mails[0].subject === '招商银行信用卡账单', mails[0] && mails[0].subject);
      check('正文解码正确', mails[0] && mails[0].text.indexOf('1234.56') >= 0, mails[0] && mails[0].text);
      check('命令顺序正确', /a1 LOGIN/.test(srv.state.commands[0] || '') && /a2 SELECT/.test(srv.state.commands[1] || ''),
        JSON.stringify(srv.state.commands));
      check('用了 BODY.PEEK（不改未读状态）', srv.state.commands.some((c) => /BODY\.PEEK/.test(c)),
        JSON.stringify(srv.state.commands));
    } finally { await srv.close(); }
  }

  console.log('');
  console.log('=== 1a. 多段编码字主题不留空格（工行真实主题）===');
  {
    // 长主题被拆成多个 encoded-word，RFC 2047 要求段间空白忽略；
    // 否则「电子账单」会被解码成「电 子账单」，主题过滤误判为非账单。
    const enc = (s) => '=?UTF-8?B?' + Buffer.from(s, 'utf8').toString('base64') + '?=';
    const full = '（补）中国工商银行信用卡电子账单2026年11月（申请单号202612022340031014741161）';
    const subject = enc('（补）中国工商银行信用卡电') + ' ' + enc('子账单2026年11月（申请') + ' ' + enc('单号202612022340031014741161）');
    const raw = buildMail({ subject, body: '本期应还 100 元' });
    const srv = await startServer({ inbox: [{ uid: 151, raw }] });
    try {
      const { mails } = await imap.fetchUnseen({ host: '127.0.0.1', port: srv.port, user: 'u@qq.com', pass: 'code', ca: srv.ca, secure: srv.secure !== false });
      check('多段编码字主题无多余空格', mails[0] && mails[0].subject === full, JSON.stringify(mails[0] && mails[0].subject));
      check('解码后主题仍含「电子账单」', !!mails[0] && mails[0].subject.indexOf('电子账单') >= 0, mails[0] && mails[0].subject);
    } finally { await srv.close(); }
  }

  console.log('');
  console.log('=== 1b. 搜索范围 sinceDays（0=不限天数）===');
  {
    const raw = buildMail({ subject: '招商银行信用卡账单', body: '本期应还 100 元' });
    const srv = await startServer({ inbox: [{ uid: 201, raw }] });
    const base = { host: '127.0.0.1', port: srv.port, user: 'u@qq.com', pass: 'code', ca: srv.ca, secure: srv.secure !== false };
    try {
      await imap.fetchUnseen(Object.assign({}, base, { sinceDays: 0 }));
      const s0 = srv.state.commands.filter((c) => /UID SEARCH/.test(c));
      check('sinceDays=0 不带 SINCE 条件（扫全部）', s0.length > 0 && s0.every((c) => !/SINCE/.test(c)), JSON.stringify(s0));

      const r30 = await imap.fetchUnseen(Object.assign({}, base, { sinceDays: 30 }));
      const s30 = srv.state.commands.filter((c) => /UID SEARCH/.test(c));
      check('sinceDays=30 带 SINCE 条件', s30.some((c) => /SINCE/.test(c)), JSON.stringify(s30));
      check('sinceDays=30 仍能拉到邮件', r30.mails.length === 1, String(r30.mails.length));
    } finally { await srv.close(); }
  }

  console.log('');
  console.log('=== 1c. fetchRaw 批量流水线（多封）===');
  {
    const inbox = [
      { uid: 301, raw: buildMail({ subject: '账单A', body: '金额 11' }) },
      { uid: 302, raw: buildMail({ subject: '账单B', body: '金额 22' }) },
      { uid: 303, raw: buildMail({ subject: '账单C', body: '金额 33' }) },
    ];
    const srv = await startServer({ inbox });
    try {
      const { mails } = await imap.fetchUnseen({ host: '127.0.0.1', port: srv.port, user: 'u@qq.com', pass: 'code', ca: srv.ca, secure: srv.secure !== false });
      check('批量拉到 3 封', mails.length === 3, String(mails.length));
      check('UID 顺序正确', mails.map((m) => m.uid).join(',') === '301,302,303', JSON.stringify(mails.map((m) => m.uid)));
      check('正文不串封', mails[0].text.indexOf('11') >= 0 && mails[1].text.indexOf('22') >= 0 && mails[2].text.indexOf('33') >= 0,
        JSON.stringify(mails.map((m) => m.text)));
      const fetches = srv.state.commands.filter((c) => /UID FETCH/.test(c));
      check('一次性发出多条 FETCH（流水线）', fetches.length === 3, JSON.stringify(fetches));
    } finally { await srv.close(); }
  }

  console.log('');
  console.log('=== 2. literal 字节精确性（含多字节中文正文）===');
  {
    // 正文含大量中文，字节数远大于字符数：若客户端按字符切 literal 必然截断
    const cn = '您的本期账单金额为人民币壹仟贰佰叁拾肆元伍角陆分整，'.repeat(40);
    const raw = buildMail({ body: cn, subject: '中文账单' });
    const srv = await startServer({ inbox: [{ uid: 102, raw }] });
    try {
      const { mails } = await imap.fetchUnseen({ host: '127.0.0.1', port: srv.port, user: 'u@qq.com', pass: 'code', ca: srv.ca, secure: srv.secure !== false });
      const got = mails[0] ? mails[0].text : '';
      check('中文正文完整无截断', got.indexOf(cn) === 0, '长度 ' + got.length + ' vs 期望 ' + cn.length);
      check('正文末尾未被截断', got.indexOf('整，') >= 0, got.slice(-20));
      check('无 U+FFFD 替换字符', got.indexOf('�') < 0, '包含替换字符');
    } finally { await srv.close(); }
  }

  console.log('');
  console.log('=== 3. MIME 传输编码解码 ===');
  {
    const body = '账单金额 888.88 元，测试 quoted-printable 与 = 号转义';
    const rawQp = buildMail({ body, encoding: 'quoted-printable' });
    const rawB64 = buildMail({ body, encoding: 'base64' });
    const srv = await startServer({ inbox: [{ uid: 103, raw: rawQp }, { uid: 104, raw: rawB64 }] });
    try {
      const { mails } = await imap.fetchUnseen({ host: '127.0.0.1', port: srv.port, user: 'u@qq.com', pass: 'code', ca: srv.ca, secure: srv.secure !== false });
      const qp = mails.find((m) => m.uid === 103);
      const b64 = mails.find((m) => m.uid === 104);
      check('quoted-printable 解码正确', qp && qp.text.indexOf('888.88') >= 0, qp && qp.text.slice(0, 40));
      check('base64 解码正确', b64 && b64.text.indexOf('888.88') >= 0, b64 && b64.text.slice(0, 40));
    } finally { await srv.close(); }
  }

  console.log('');
  console.log('=== 4. charset 解码（GBK 邮件正文）===');
  {
    // 「账单金额」的 GBK 字节（0xd5 0xcb 0xb5 0xa5 0xbd 0xf0 0xb6 0xee）
    const gbk = Buffer.from([0xd5, 0xcb, 0xb5, 0xa5, 0xbd, 0xf0, 0xb6, 0xee]);
    const head = [
      'From: bill@bank.com',
      'Subject: =?GBK?B?' + Buffer.from('账单通知', 'utf8').toString('base64') + '?=',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=GBK',
      'Content-Transfer-Encoding: 8bit',
      '',
      '',
    ].join('\r\n');
    const raw = Buffer.concat([Buffer.from(head, 'utf8'), gbk]);
    const srv = await startServer({ inbox: [{ uid: 105, raw }] });
    try {
      const { mails } = await imap.fetchUnseen({ host: '127.0.0.1', port: srv.port, user: 'u@qq.com', pass: 'code', ca: srv.ca, secure: srv.secure !== false });
      const m = mails[0];
      check('GBK 正文按 charset 解码为中文', m && m.text.indexOf('账单金额') >= 0, m && JSON.stringify(m.text));
      check('GBK 邮件不出现替换字符', m && m.text.indexOf('�') < 0, m && JSON.stringify(m.text));
      check('标题解码不崩溃（降级为可读文本）', m && typeof m.subject === 'string' && m.subject.length > 0, m && m.subject);
    } finally { await srv.close(); }
  }

  console.log('');
  console.log('=== 5. multipart/alternative 解析 ===');
  {
    const boundary = '----=_Part_12345';
    const head = [
      'From: bill@bank.com',
      'Subject: 多部分账单',
      'MIME-Version: 1.0',
      'Content-Type: multipart/alternative; boundary="' + boundary + '"',
      '',
      '',
      '--' + boundary,
      'Content-Type: text/plain; charset=UTF-8',
      '',
      '',
    ].join('\r\n');
    const mid = [
      '纯文本账单正文 666.66',
      '--' + boundary,
      'Content-Type: text/html; charset=UTF-8',
      '',
      '',
    ].join('\r\n');
    const tail = [
      '<html><body><p>HTML 账单正文 666.66</p></body></html>',
      '--' + boundary + '--',
      '',
    ].join('\r\n');
    // 头/中间/尾都是 UTF-8 字节，用 Buffer 拼，避免中文被 latin1 拆字节
    const raw = Buffer.concat([
      Buffer.from(head, 'utf8'),
      Buffer.from(mid, 'utf8'),
      Buffer.from(tail, 'utf8'),
    ]);
    const srv = await startServer({ inbox: [{ uid: 106, raw }] });
    try {
      const { mails } = await imap.fetchUnseen({ host: '127.0.0.1', port: srv.port, user: 'u@qq.com', pass: 'code', ca: srv.ca, secure: srv.secure !== false });
      const m = mails[0];
      check('multipart 拆出纯文本正文', m && m.text.indexOf('纯文本账单正文') >= 0, m && JSON.stringify(m.text));
      check('multipart 拆出 HTML 正文', m && m.html.indexOf('HTML 账单正文') >= 0, m && JSON.stringify(m.html));
    } finally { await srv.close(); }
  }

  console.log('');
  console.log('=== 6. 登录失败处理 ===');
  {
    const srv = await startServer({ inbox: [], loginShouldFail: true });
    try {
      let err = null;
      try {
        await imap.fetchUnseen({ host: '127.0.0.1', port: srv.port, user: 'u@qq.com', pass: 'wrong', ca: srv.ca, secure: srv.secure !== false });
      } catch (e) { err = e; }
      check('登录失败抛出错误', !!err, err && err.message);
      check('错误信息含 NO 状态', err && /NO|AUTHENTICATIONFAILED|失败/.test(err.message), err && err.message);
    } finally { await srv.close(); }
  }

  console.log('');
  console.log('=== 7. 空收件箱 ===');
  {
    const srv = await startServer({ inbox: [] });
    try {
      const { mails } = await imap.fetchUnseen({ host: '127.0.0.1', port: srv.port, user: 'u@qq.com', pass: 'code', ca: srv.ca, secure: srv.secure !== false });
      check('空邮箱返回空数组', Array.isArray(mails) && mails.length === 0, String(mails.length));
    } finally { await srv.close(); }
  }

  console.log('');
  console.log('=== 8. 多封邮件 UID 顺序 ===');
  {
    const inbox = [1, 2, 3, 4, 5].map((n) => ({ uid: 200 + n, raw: buildMail({ body: 'mail ' + n, messageId: 'm' + n }) }));
    const srv = await startServer({ inbox });
    try {
      const { mails } = await imap.fetchUnseen({ host: '127.0.0.1', port: srv.port, user: 'u@qq.com', pass: 'code', ca: srv.ca, secure: srv.secure !== false });
      check('拉到 5 封', mails.length === 5, String(mails.length));
      check('UID 依次对应', mails.map((m) => m.uid).join(',') === '201,202,203,204,205', mails.map((m) => m.uid).join(','));
      check('各封正文未串行', mails.every((m, i) => m.text.indexOf('mail ' + (i + 1)) >= 0),
        mails.map((m) => m.text.trim()).join(' | '));
    } finally { await srv.close(); }
  }

  console.log('');
  console.log('=== 9. 主题关键词过滤（服务端 SUBJECT + 客户端复核）===');
  {
    const inbox = [
      { uid: 301, raw: buildMail({ subject: '中国银行信用卡电子账单', body: 'A' }), subject: '中国银行信用卡电子账单' },
      { uid: 302, raw: buildMail({ subject: '银行活动通知', body: 'B', messageId: 'promo@bank.com' }), subject: '银行活动通知' },
      { uid: 303, raw: buildMail({ subject: '招商银行电子账单', body: 'C', messageId: 'cmb@bank.com' }), subject: '招商银行电子账单' },
    ];
    const srv = await startServer({ inbox });
    try {
      const { mails, matched } = await imap.fetchUnseen({
        host: '127.0.0.1', port: srv.port, user: 'u@qq.com', pass: 'code',
        ca: srv.ca, secure: srv.secure !== false, subjectKeyword: '电子账单',
      });
      check('只拉到主题含「电子账单」的 2 封', mails.length === 2, mails.map((m) => m.uid).join(','));
      check('非账单主题被过滤', !mails.some((m) => m.uid === 302), mails.map((m) => m.uid).join(','));
      check('matched 与服务端过滤结果一致', matched === 2, String(matched));
      check('SEARCH 带 CHARSET UTF-8 SUBJECT',
        srv.state.commands.some((c) => /UID SEARCH CHARSET UTF-8 SUBJECT "电子账单"/.test(c)),
        JSON.stringify(srv.state.commands));
    } finally { await srv.close(); }
  }

  console.log('');
  console.log('=== 10. 服务器不支持 SUBJECT 搜索 → 自动回退 ===');
  {
    const inbox = [
      { uid: 401, raw: buildMail({ subject: '中国银行信用卡电子账单', body: 'A' }), subject: '中国银行信用卡电子账单' },
      { uid: 402, raw: buildMail({ subject: '活动通知', body: 'B', messageId: 'p@x' }), subject: '活动通知' },
    ];
    const srv = await startServer({ inbox, subjectSearchShouldFail: true });
    try {
      const { mails } = await imap.fetchUnseen({
        host: '127.0.0.1', port: srv.port, user: 'u@qq.com', pass: 'code',
        ca: srv.ca, secure: srv.secure !== false, subjectKeyword: '电子账单',
      });
      check('BAD 后自动退回全量搜索', mails.length === 1, mails.map((m) => m.uid).join(','));
      check('客户端兜底过滤掉非账单主题', mails[0] && mails[0].uid === 401, mails.map((m) => m.uid).join(','));
      const searches = srv.state.commands.filter((c) => /UID SEARCH/.test(c));
      check('发生过两次 SEARCH（先带主题后全量）', searches.length === 2, JSON.stringify(searches));
    } finally { await srv.close(); }
  }

  console.log('');
  console.log('=== 11. SUBJECT 搜索静默返回 0 封 → 客户端兜底 ===');
  {
    const inbox = [
      { uid: 501, raw: buildMail({ subject: '中国银行信用卡电子账单', body: 'A' }), subject: '中国银行信用卡电子账单' },
      { uid: 502, raw: buildMail({ subject: '活动通知', body: 'B', messageId: 'p@y' }), subject: '活动通知' },
    ];
    const srv = await startServer({ inbox, subjectSearchReturnsEmpty: true });
    try {
      const { mails } = await imap.fetchUnseen({
        host: '127.0.0.1', port: srv.port, user: 'u@qq.com', pass: 'code',
        ca: srv.ca, secure: srv.secure !== false, subjectKeyword: '电子账单',
      });
      check('0 封后重搜并客户端过滤出 1 封', mails.length === 1, mails.map((m) => m.uid).join(','));
      check('命中正确的那封', mails[0] && mails[0].uid === 501, mails.map((m) => m.uid).join(','));
    } finally { await srv.close(); }
  }

  console.log('');
  console.log('=== 12. LIST 文件夹（modified UTF-7 解码 + 排除 Noselect）===');
  {
    const srv = await startServer({
      inbox: [],
      folders: [
        { raw: 'INBOX' },
        { raw: '&T+F1KFNh-' }, // 「信用卡」的 modified UTF-7 形式
        { raw: 'Parent', flags: '\\Noselect' },
      ],
    });
    try {
      const folders = await imap.fetchMailboxes({
        host: '127.0.0.1', port: srv.port, user: 'u@qq.com', pass: 'code',
        ca: srv.ca, secure: srv.secure !== false,
      });
      check('返回 2 个可选文件夹', folders.length === 2, JSON.stringify(folders));
      check('INBOX 原样保留', folders[0] && folders[0].name === 'INBOX', JSON.stringify(folders[0]));
      check('UTF-7 名称解码为中文显示', folders[1] && folders[1].label === '信用卡', JSON.stringify(folders[1]));
      check('保留 IMAP 原始名供 SELECT', folders[1] && folders[1].name === '&T+F1KFNh-', JSON.stringify(folders[1]));
      check('LOGIN 后发 LIST、不 SELECT', /a1 LOGIN/.test(srv.state.commands[0] || '') &&
        /aL LIST "" "\*"/.test(srv.state.commands[1] || '') &&
        !srv.state.commands.some((c) => /SELECT/.test(c)), JSON.stringify(srv.state.commands));
    } finally { await srv.close(); }
  }

  // ---- 超时保护：服务器不回数据时不能永久挂起 ----
  {
    console.log('=== 1z. 服务器不回欢迎语 → 连接超时 ===');
    const net = require('net');
    const conns = [];
    const hang = net.createServer((sock) => { conns.push(sock); /* 接受连接但一个字节都不回 */ });
    await new Promise((r) => hang.listen(0, '127.0.0.1', r));
    const t0 = Date.now();
    try {
      await imap.fetchUnseen({
        host: '127.0.0.1', port: hang.address().port, user: 'u@qq.com', pass: 'code',
        timeout: 300, secure: false,
      });
      check('不回欢迎语时抛错', false, '竟然成功了');
    } catch (e) {
      check('不回欢迎语时抛错', /超时|timeout/i.test(e.message), e.message);
      check('超时及时返回（<2s）', Date.now() - t0 < 2000, (Date.now() - t0) + 'ms');
    } finally {
      conns.forEach((s) => s.destroy());
      await new Promise((r) => hang.close(r));
    }
  }

  {
    console.log('=== 1za. 登录命令不回响应 → 读取超时 ===');
    const net = require('net');
    const conns = [];
    const hang = net.createServer((sock) => {
      conns.push(sock);
      sock.write('* OK test ready\r\n'); // 欢迎语正常，之后静默
    });
    await new Promise((r) => hang.listen(0, '127.0.0.1', r));
    const t0 = Date.now();
    try {
      await imap.fetchUnseen({
        host: '127.0.0.1', port: hang.address().port, user: 'u@qq.com', pass: 'code',
        timeout: 300, secure: false,
      });
      check('命令无响应时抛错', false, '竟然成功了');
    } catch (e) {
      check('命令无响应时抛错', /超时|timeout/i.test(e.message), e.message);
      check('超时及时返回（<2s）', Date.now() - t0 < 2000, (Date.now() - t0) + 'ms');
    } finally {
      conns.forEach((s) => s.destroy());
      await new Promise((r) => hang.close(r));
    }
  }

  console.log('');
  console.log('========================================');
  console.log('结果: 通过 ' + passed + ' / 失败 ' + failed);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('测试异常:', e && e.stack || e);
  process.exit(1);
});

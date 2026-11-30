'use strict';

/* IMAP4 客户端（零 npm 依赖，纯 Node 内置 tls 实现）
 *
 * 用途：从 QQ 邮箱（imap.qq.com:993 SSL）抓取信用卡账单邮件。
 * QQ 邮箱默认关闭 IMAP，需在网页端「设置 → 账号与安全」手动开启并生成 16 位授权码。
 *
 * 只实现本项目需要的最小子集：
 *   LOGIN / SELECT / UID SEARCH / UID FETCH / LOGOUT
 * FETCH 用 BODY.PEEK[]（不置 \Seen 标记，不影响用户在网页端看到的未读状态）。
 *
 * 缓冲区全程用 Buffer：IMAP 的 literal 是按字节计长的二进制块，
 * 用字符串累加再 slice 会按字符切分，中文/二进制邮件必然错位。
 *
 * MIME 解码（quoted-printable / base64 / charset）放在同文件，保持依赖为零。
 */

const tls = require('tls');
const net = require('net');

// 单次网络操作超时（毫秒）。IMAP 服务器可能不回数据，缺超时会让进程永久挂起。
const OP_TIMEOUT = 30000;

function decodeCharset(buf, charset) {
  const cs = String(charset || '').toLowerCase().trim();
  let name = cs;
  if (name === 'gb2312' || name === 'gbk' || name === 'gb-2312' || name === 'x-gbk') name = 'gbk';
  if (name === 'utf8') name = 'utf-8';
  if (!name) name = 'utf-8';
  try {
    // fatal:false —— 遇到非法字节序列用 U+FFFD 替换，不抛异常（一封坏邮件不该中断整批）
    return new TextDecoder(name, { fatal: false }).decode(buf);
  } catch (e) {
    return Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf);
  }
}

/* quoted-printable 解码（返回字节 Buffer）。
 * =XX 是转义十六进制；软换行（= 紧跟换行）表示续行，需拼接。
 * 全程在字节域操作：解码结果必须是原始字节，不能提前转成 UTF-8 字符串 ——
 * 否则后续按 charset 解码会二次编码，中文全部乱码。
 */
function decodeQuotedPrintable(text) {
  const s = String(text || '').replace(/=\r?\n/g, '');
  const bytes = [];
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '=' && i + 2 < s.length) {
      const hex = s.substr(i + 1, 2);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        bytes.push(parseInt(hex, 16));
        i += 2;
        continue;
      }
    }
    // 非 ASCII 字符：latin1 域内每个字符即一个字节
    bytes.push(s.charCodeAt(i) & 0xff);
  }
  return Buffer.from(bytes);
}

function decodeBase64(text) {
  const cleaned = String(text || '').replace(/[^A-Za-z0-9+/=]/g, '');
  try {
    return Buffer.from(cleaned, 'base64');
  } catch (e) {
    return Buffer.alloc(0);
  }
}

/* 从 MIME 头里取参数，如 charset="UTF-8" / name="a.html"
 * 只处理带引号与不带引号两种常见写法，不做完整 RFC 2045 解析。
 */
function headerParam(header, key) {
  const re = new RegExp('(?:^|[;\\s])' + key + '\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))', 'i');
  const m = re.exec(String(header || ''));
  if (!m) return '';
  return (m[1] || m[2] || '').trim();
}

/* 解析 Content-Type，取出 type 与 charset */
function parseContentType(header) {
  const h = String(header || '');
  const m = /^\s*([^;\s]+)/.exec(h);
  return {
    type: (m ? m[1] : 'text/plain').toLowerCase(),
    charset: headerParam(h, 'charset'),
    boundary: headerParam(h, 'boundary'),
  };
}

/* 解析头部文本为 {key: value}（键小写），处理折行（续行以空白开头） */
function parseHeaders(headerText) {
  const headers = {};
  let last = null;
  String(headerText || '').split(/\r?\n/).forEach((line) => {
    if (/^\s/.test(line) && last) {
      headers[last] += ' ' + line.trim();
      return;
    }
    const ci = line.indexOf(':');
    if (ci < 0) return;
    const k = line.slice(0, ci).trim().toLowerCase();
    headers[k] = line.slice(ci + 1).trim();
    last = k;
  });
  return headers;
}

/* 拆分 multipart 正文。
 * 返回 [{headers, body}]，body 为该 part 的原始字节（未做 transfer-decoding）。
 *
 * 分隔符匹配：RFC 2046 里 boundary 参数自带前导横线（如 "----=_Part_1"），
 * 邮件正文中的分隔行是 "--" + boundary（即 6 个横线）。
 * 但部分邮件生成器会给出不带前导横线的 boundary 值（"=_Part_1"），
 * 正文分隔行则是 "--=_Part_1"（3 个横线）。
 * 因此这里做容错：优先用 "--"+boundary 精确匹配，匹配不到再退化用 boundary 去掉前导横线后的形式，
 * 且要求分隔行必须是「行首 + 横线」以避免误切正文。
 */
function splitMultipart(bodyBuf, boundary) {
  const parts = [];
  if (!boundary) return parts;
  const buf = Buffer.isBuffer(bodyBuf) ? bodyBuf : Buffer.from(String(bodyBuf), 'latin1');

  // 候选分隔符：完整形式优先，其次是去前导横线的形式
  const rawBoundary = String(boundary);
  const trimmed = rawBoundary.replace(/^-+/, '');
  const candidates = [];
  const pushCand = (s) => {
    if (!s || s === '--') return;
    if (candidates.indexOf(s) < 0) candidates.push(s);
  };
  pushCand('--' + rawBoundary);
  pushCand('--' + trimmed);
  pushCand(rawBoundary);

  let sep = null;
  let sepStart = 0;
  for (const cand of candidates) {
    const candBuf = Buffer.from(cand, 'latin1');
    let from = 0;
    for (;;) {
      const i = buf.indexOf(candBuf, from);
      if (i < 0) break;
      from = i + candBuf.length;
      // 分隔行必须在行首（前面是换行或缓冲起点），避免正文里的同名字符串被误切
      if (i !== 0 && buf[i - 1] !== 0x0a) continue;
      // 分隔行后必须是行尾或 '--'（结束标记），否则可能是更长边界名的前缀
      const after = buf.slice(from, from + 2).toString('latin1');
      if (after !== '\r\n' && after !== '\n' && !after.startsWith('--')) continue;
      sep = candBuf; sepStart = i; break;
    }
    if (sep) break;
  }
  if (!sep) return parts;

  const chunks = [];
  let start = sepStart;
  let closed = false;
  for (;;) {
    const i = buf.indexOf(sep, start);
    if (i < 0) break;
    chunks.push(buf.slice(start, i));
    const after = i + sep.length;
    // 分隔符后紧跟 "--" → 结束标记，之后全是 epilogue
    if (buf.slice(after, after + 2).toString('latin1') === '--') { closed = true; start = after + 2; break; }
    start = after;
  }
  if (!closed) chunks.push(buf.slice(start)); // 最后一段是 epilogue

  // chunks[0] 是首个分隔符之前的空头
  for (let i = 1; i < chunks.length; i++) {
    const chunk = chunks[i];
    const s = chunk.toString('latin1');
    if (s === '' || /^--/.test(s)) break; // 结束分隔符
    // 去掉分隔符后的行首 CRLF
    const bodyStart = s.replace(/^\r?\n/, '');
    const idx = bodyStart.search(/\r?\n\r?\n/);
    if (idx < 0) continue;
    const sepLen = /\r\n\r\n/.test(bodyStart.slice(idx)) ? 4 : 2;
    const rawHeaders = bodyStart.slice(0, idx);
    const content = bodyStart.slice(idx + sepLen);
    parts.push({ headers: parseHeaders(rawHeaders), body: Buffer.from(content, 'latin1') });
  }
  return parts;
}

/* 递归解析 MIME 结构，收集所有 text/plain 与 text/html 正文。
 * body 一律是 Buffer（字节域），charset 解码留到最后统一做。
 */
function collectBodies(headers, bodyBuf) {
  const ct = parseContentType(headers['content-type']);
  const enc = String(headers['content-transfer-encoding'] || '').toLowerCase().trim();
  const results = [];

  if (ct.type === 'multipart/mixed' || ct.type === 'multipart/related' || ct.type === 'multipart/alternative') {
    for (const p of splitMultipart(bodyBuf, ct.boundary)) {
      results.push.apply(results, collectBodies(p.headers, p.body));
    }
    return results;
  }

  if (ct.type === 'text/plain' || ct.type === 'text/html') {
    let buf = Buffer.isBuffer(bodyBuf) ? bodyBuf : Buffer.from(String(bodyBuf), 'latin1');
    if (enc === 'quoted-printable') buf = decodeQuotedPrintable(buf.toString('latin1'));
    else if (enc === 'base64') buf = decodeBase64(buf.toString('latin1'));
    results.push({ type: ct.type, charset: ct.charset, buf: buf });
  }
  return results;
}

/* 从一段 MIME 内容里挑出最适合解析账单的那份正文。
 * 优先 text/plain（结构规整、无 HTML 噪声），没有则用 text/html。
 */
function pickBody(headers, bodyBuf) {
  const bodies = collectBodies(headers, bodyBuf);
  if (!bodies.length) return { type: 'text/plain', charset: '', buf: Buffer.alloc(0) };
  const plain = bodies.filter((b) => b.type === 'text/plain');
  if (plain.length) {
    // 多段 plain 时取最长的一段（账单正文通常是最长的那段）
    plain.sort((a, b) => b.buf.length - a.buf.length);
    return plain[0];
  }
  const html = bodies.filter((b) => b.type === 'text/html');
  if (html.length) {
    html.sort((a, b) => b.buf.length - a.buf.length);
    return html[0];
  }
  return bodies[0];
}

/* 取某一类型的全部正文（multipart/alternative 常同时含 plain 与 html） */
function pickBodiesByType(headers, bodyBuf, type) {
  return collectBodies(headers, bodyBuf).filter((b) => b.type === type);
}

/* 解码 MIME 编码字（RFC 2047），如 =?UTF-8?B?...?= 或 =?GBK?Q?...?=
 * 同时处理「未做 MIME 编码但直接写了 UTF-8 中文」的标题：
 * 这类值在 latin1 域读出来是乱码，但字节序列本身是合法 UTF-8 —— 用启发式判断后重解码。
 */
function decodeMimeWords(str) {
  const s = String(str || '');
  if (!/=\?/.test(s)) return decodeMaybeUtf8(s);
  // 先按 MIME 编码字解码，再对剩余部分做 UTF-8 启发式修正
  return s.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (all, charset, enc, data) => {
    let bytes;
    if (enc.toUpperCase() === 'B') bytes = Buffer.from(data.replace(/[^A-Za-z0-9+/=]/g, ''), 'base64');
    else bytes = decodeQuotedPrintable(data.replace(/_/g, ' '));
    return decodeCharset(bytes, charset);
  });
}

/* 启发式：若字符串里的高位字节构成合法 UTF-8 序列，则按 UTF-8 重新解码。
 * 用于修复按 latin1 读出的「直接嵌入 UTF-8 中文」的邮件头。
 */
function decodeMaybeUtf8(s) {
  const str = String(s || '');
  if (!/[\x80-\xff]/.test(str)) return str; // 纯 ASCII，无需处理
  const bytes = Buffer.from(str, 'latin1');
  const decoded = bytes.toString('utf8');
  // 解码后若出现替换字符，说明不是合法 UTF-8，保留原样
  if (decoded.includes('�')) return str;
  return decoded;
}

/* 定位头部与正文的分界（第一个空行）。
 * 用逐行扫描而非固定分隔符：真实邮件里 CRLF/LF 混用、或头尾多空行都存在，
 * 固定 indexOf('\r\n\r\n') 找不到时会退化成「整封邮件都是头部」，正文全丢。
 */
function splitHeadBody(rawBuf) {
  const s = rawBuf.toString('latin1');
  // 逐行扫描，找第一个空行（长度为 0 的行）
  let pos = 0;
  while (pos < s.length) {
    let nl = s.indexOf('\n', pos);
    let lineEnd;
    let nextPos;
    if (nl < 0) { lineEnd = s.length; nextPos = s.length; }
    else {
      lineEnd = nl > pos && s[nl - 1] === '\r' ? nl - 1 : nl;
      nextPos = nl + 1;
    }
    const line = s.slice(pos, lineEnd);
    if (line === '') {
      // 空行 → 正文从 nextPos 开始
      return { headerText: s.slice(0, pos), bodyBuf: rawBuf.slice(nextPos) };
    }
    if (nl < 0) break; // 没有任何空行：整封都是头部
    pos = nextPos;
  }
  return { headerText: s, bodyBuf: Buffer.alloc(0) };
}

/* 解析一封邮件的原始字节 → {subject, from, date, messageId, text, html}
 *
 * 字节域约定：
 *   - 头部字段名/结构是 ASCII，按 latin1 读安全；值里的中文通过 MIME 编码字（RFC 2047）还原。
 *   - 正文全程保持字节，到最后一步才按 charset 解码，避免二次编码丢中文。
 */
function parseMessage(raw) {
  const rawBuf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), 'latin1');
  const split = splitHeadBody(rawBuf);
  const headers = parseHeaders(split.headerText);

  const picked = pickBody(headers, split.bodyBuf);
  const charset = picked.charset || headerParam(headers['content-type'], 'charset');
  const decoded = decodeCharset(picked.buf, charset);

  // multipart/alternative 常同时含 plain 与 html：两者都取出，
  // 解析器可优先用 plain、失败时回退 html（银行邮件格式差异大，需双通道兜底）。
  const htmlParts = pickBodiesByType(headers, split.bodyBuf, 'text/html');
  let html = '';
  if (htmlParts.length) {
    htmlParts.sort((a, b) => b.buf.length - a.buf.length);
    const h = htmlParts[0];
    html = decodeCharset(h.buf, h.charset || charset);
  }

  return {
    subject: decodeMimeWords(headers.subject || ''),
    from: decodeMimeWords(headers.from || ''),
    date: headers.date || '',
    messageId: (headers['message-id'] || '').trim(),
    text: picked.type === 'text/plain' ? decoded : '',
    html: picked.type === 'text/html' ? decoded : html,
  };
}

/* IMAP 日期格式：dd-Mon-yyyy（如 1-Jan-2026），用于 UID SEARCH SINCE */
const IMAP_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function imapDate(d) {
  return d.getDate() + '-' + IMAP_MONTHS[d.getMonth()] + '-' + d.getFullYear();
}

/* IMAP quoted string：引号内的 " 和 \ 需转义 */
function quote(s) {
  return '"' + String(s == null ? '' : s).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

/* IMAP 连接。持有底层 tls socket，按行/字节提供读取原语。
 * 同一时刻只允许一条未完成命令，避免响应串线。
 */
class ImapClient {
  constructor(opts) {
    const o = opts || {};
    this.host = o.host || 'imap.qq.com';
    this.port = o.port || 993;
    this.user = o.user || '';
    this.pass = o.pass || '';
    this.ca = o.ca || null;         // 自签 CA（测试/内网邮件服务器）
    this.secure = o.secure !== false; // false=明文（仅测试）
    this.servername = o.servername || '';
    this.socket = null;
    this.buf = Buffer.alloc(0);
    this.pending = [];   // 等待中的读取请求
    this.connected = false;
    this.closed = false;
  }

  connect() {
    return new Promise((resolve, reject) => {
      // 证书校验默认开启（防止中间人窃取授权码）；
      // 仅在自建邮件服务器场景显式设 IMAP_INSECURE=1 时放宽。
      const rejectUnauthorized = process.env.IMAP_INSECURE !== '1';
      // secure=false 走明文（仅测试用：本地模拟服务器可能没有 openssl 可生成自签证书）。
      // 生产连 imap.qq.com 必须走 TLS。
      const secure = this.secure !== false;
      const sock = secure ? tls.connect({
        host: this.host,
        port: this.port,
        // 仅在连主机名时才设 servername：RFC 6066 禁止用 IP 作 SNI，
        // 传 IP 会触发 DEP0123 弃用警告（Node 未来版本将忽略）。
        servername: this.servername || (/^\d+\.\d+\.\d+\.\d+$/.test(this.host) ? undefined : this.host),
        rejectUnauthorized: rejectUnauthorized,
        // 自建/测试服务器可指定信任的 CA（生产走系统根证书，不传此项）
        ca: this.ca,
      }) : net.connect({ host: this.host, port: this.port });
      this.socket = sock;

      const onError = (e) => {
        this._failAll(e);
        reject(e);
      };
      sock.once('error', onError);

      const readyEvent = secure ? 'secureConnect' : 'connect';
      sock.on(readyEvent, () => {
        sock.removeListener('error', onError);
        this.connected = true;
        sock.on('data', (chunk) => {
          this.buf = Buffer.concat([this.buf, chunk]);
          this._pump();
        });
        sock.on('error', (e) => { this._failAll(e); });
        sock.on('close', () => {
          this.connected = false;
          this._failAll(new Error('IMAP 连接已关闭'));
        });
        // 读取服务器欢迎语
        this._readLine().then((line) => {
          if (!/^\* OK/i.test(line)) {
            reject(new Error('IMAP 服务器未返回 OK：' + line));
            return;
          }
          resolve(this);
        }).catch(reject);
      });
    });
  }

  _failAll(err) {
    const ps = this.pending.splice(0, this.pending.length);
    ps.forEach((p) => p.reject(err));
  }

  /* 读取原语：行（latin1 字符串）与字节块（Buffer） */
  _readLine() {
    return new Promise((resolve, reject) => {
      this.pending.push({ type: 'line', resolve, reject });
      this._pump();
    });
  }

  _readBytes(size) {
    return new Promise((resolve, reject) => {
      this.pending.push({ type: 'bytes', size, resolve, reject });
      this._pump();
    });
  }

  /* 从缓冲区尽可能满足等待中的请求 */
  _pump() {
    while (this.pending.length) {
      const p = this.pending[0];
      if (p.type === 'line') {
        const i = this.buf.indexOf('\r\n');
        if (i < 0) return; // 数据不足，等下次 data 事件
        const line = this.buf.slice(0, i).toString('latin1');
        this.buf = this.buf.slice(i + 2);
        this.pending.shift();
        p.resolve(line);
        continue;
      }
      // bytes
      if (this.buf.length < p.size) return;
      const bytes = this.buf.slice(0, p.size);
      this.buf = this.buf.slice(p.size);
      this.pending.shift();
      p.resolve(bytes);
    }
  }

  /* 发送一条命令并等待其 tagged 响应（累积所有行） */
  async cmd(tag, command) {
    if (!this.connected) throw new Error('IMAP 未连接');
    this.socket.write(tag + ' ' + command + '\r\n');
    const lines = [];
    for (;;) {
      const line = await this._readLine();
      lines.push(line);
      const m = new RegExp('^' + tag + ' (OK|NO|BAD)\\b', 'i').exec(line);
      if (m) {
        if (m[1].toUpperCase() !== 'OK') {
          const detail = lines.filter((l) => !new RegExp('^' + tag).test(l)).slice(-3).join(' | ');
          throw new Error('IMAP 命令失败 [' + command + ']：' + m[1].toUpperCase() + ' ' + detail);
        }
        return lines;
      }
    }
  }

  async login() {
    await this.cmd('a1', 'LOGIN ' + quote(this.user) + ' ' + quote(this.pass));
  }

  async selectInbox() {
    await this.cmd('a2', 'SELECT INBOX');
  }

  /* 搜索邮件的 UID 列表。
   *
   * 为什么不能只搜 UNSEEN：账单邮件往往已经被用户自己在网页端看过（变成已读），
   * 只搜未读就永远抓不到 —— 这是实际使用中踩到的坑。
   * 所以默认按**时间范围**搜全部邮件（SINCE），用范围控制体量，
   * 配合「已处理 UID」记录做幂等，不重复拉取。
   *
   * opts:
   *   sinceDays   —— 只搜最近 N 天的邮件（0 = 不限）
   *   unreadOnly  —— true 时只搜未读（保持旧行为）
   *
   * 用 UID SEARCH 而非序号：序号会因删除邮件漂移，UID 才是稳定标识。
   */
  async search(opts) {
    const o = opts || {};
    let q = 'UID SEARCH ';
    if (o.unreadOnly) {
      q += 'UNSEEN ';
    } else if (Number(o.sinceDays) > 0) {
      const d = new Date(Date.now() - Number(o.sinceDays) * 86400000);
      q += 'SINCE ' + imapDate(d) + ' ';
    }
    q += 'ALL';
    const lines = await this.cmd('a3', q);
    const uids = [];
    for (const l of lines) {
      const m = /^\* SEARCH(.*)$/i.exec(l);
      if (m && m[1].trim()) {
        m[1].trim().split(/\s+/).forEach((n) => { if (/^\d+$/.test(n)) uids.push(Number(n)); });
      }
    }
    return uids;
  }

  /* 按 UID 拉取邮件全文，返回 [{uid, raw}] */
  async fetchRaw(uids) {
    const out = [];
    for (const uid of uids) {
      const tag = 'f' + uid;
      this.socket.write(tag + ' UID FETCH ' + uid + ' (BODY.PEEK[])\r\n');
      let raw = null;
      for (;;) {
        const line = await this._readLine();
        const m = new RegExp('^' + tag + ' (OK|NO|BAD)\\b', 'i').exec(line);
        if (m) {
          if (m[1].toUpperCase() !== 'OK') throw new Error('IMAP FETCH 失败 (uid=' + uid + ')：' + m[1].toUpperCase());
          break;
        }
        // 形如：* 1 FETCH (BODY[] {12345}
        const lit = /\{(\d+)\}\s*$/.exec(line);
        if (lit && raw === null) {
          raw = await this._readBytes(Number(lit[1]));
        }
      }
      if (raw !== null) out.push({ uid, raw });
    }
    return out;
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    try {
      if (this.connected) this.socket.write('a9 LOGOUT\r\n');
    } catch (e) { /* 忽略关闭时的异常 */ }
    try { if (this.socket) this.socket.destroy(); } catch (e) { /* ignore */ }
    this.connected = false;
  }
}

/* 一次性抓取：连接 → 登录 → 选 INBOX → 搜索 → 拉全文 → 断开
 *
 * opts.sinceDays / opts.unreadOnly 传给 search()；
 * opts.skipUids：已处理的 UID，服务端侧先滤掉，省掉整封邮件的传输。
 *
 * 返回 { mails, matched }：
 *   mails   —— 实际拉下来的邮件（已排除 skipUids）
 *   matched —— 服务器上匹配的邮件总数（含已处理的）
 * 分开返回是必要的：否则用户看到「扫描 0 封」无从判断是「邮箱里没有邮件」
 * 还是「邮件都处理过了」。
 */
async function fetchUnseen(opts) {
  const o = opts || {};
  const client = new ImapClient(o);
  try {
    await client.connect();
    await client.login();
    await client.selectInbox();
    let uids = await client.search(o);
    const matched = uids.length;
    if (Array.isArray(o.skipUids) && o.skipUids.length) {
      const skip = new Set(o.skipUids.map(String));
      uids = uids.filter((u) => !skip.has(String(u)));
    }
    const mails = await client.fetchRaw(uids);
    return {
      mails: mails.map((m) => ({ uid: m.uid, ...parseMessage(m.raw) })),
      matched: matched,
    };
  } finally {
    await client.close();
  }
}

module.exports = {
  ImapClient, fetchUnseen, parseMessage, pickBody, pickBodiesByType, collectBodies, parseHeaders,
  decodeCharset, decodeQuotedPrintable, decodeBase64, decodeMimeWords, decodeMaybeUtf8,
  imapDate,
  parseContentType, splitMultipart, headerParam,
  OP_TIMEOUT,
};

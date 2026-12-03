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

/* 收集所有 PDF 附件（字节域）。
 * 银行账单常把账单正文放在 PDF 附件里，邮件正文只有一句「请查收」——
 * 只解析正文会漏掉整张账单，因此附件必须与正文一起取出。
 * 文件名同时从 Content-Disposition 与 Content-Type 的 name 参数尝试，兼容两种生成器。
 */
function collectAttachments(headers, bodyBuf) {
  const ct = parseContentType(headers['content-type']);
  const enc = String(headers['content-transfer-encoding'] || '').toLowerCase().trim();
  const out = [];
  if (/^multipart\//.test(ct.type)) {
    for (const p of splitMultipart(bodyBuf, ct.boundary)) {
      out.push.apply(out, collectAttachments(p.headers, p.body));
    }
    return out;
  }
  const disp = String(headers['content-disposition'] || '');
  const fname = decodeMimeWords(headerParam(disp, 'filename') || headerParam(headers['content-type'], 'name'));
  const isAttachment = /attachment/i.test(disp) || !!fname;
  const isPdf = ct.type === 'application/pdf' || /\.pdf$/i.test(fname);
  if (!isAttachment || !isPdf) return out;
  let buf = Buffer.isBuffer(bodyBuf) ? bodyBuf : Buffer.from(String(bodyBuf), 'latin1');
  if (enc === 'base64') buf = decodeBase64(buf.toString('latin1'));
  else if (enc === 'quoted-printable') buf = decodeQuotedPrintable(buf.toString('latin1'));
  out.push({ filename: fname || 'statement.pdf', contentType: ct.type, buf });
  return out;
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
  // RFC 2047 §6.2：相邻编码字之间的线性空白（含折叠的 CRLF）必须忽略。
  // 长主题会被拆成多段编码，若保留段间空格就出现「电 子账单」，主题关键词匹配失败。
  // 按「连续编码字序列」整体处理：序列内空白丢弃、逐段解码后直接拼接；序列外空白照常保留。
  const seqRe = /(?:=\?[^?]+\?[BbQq]\?[^?]*\?=)(?:[ \t\r\n]+=\?[^?]+\?[BbQq]\?[^?]*\?=)*/g;
  const wordRe = /=\?([^?]+)\?([BbQq])\?([^?]*)\?=/;
  const decoded = s.replace(seqRe, (seq) => {
    const words = seq.match(/=\?[^?]+\?[BbQq]\?[^?]*\?=/g) || [];
    return words.map((w) => {
      const m = wordRe.exec(w);
      if (!m) return w;
      let bytes;
      if (m[2].toUpperCase() === 'B') bytes = Buffer.from(m[3].replace(/[^A-Za-z0-9+/=]/g, ''), 'base64');
      else bytes = decodeQuotedPrintable(m[3].replace(/_/g, ' '));
      return decodeCharset(bytes, m[1]);
    }).join('');
  });
  // 对剩余部分做 UTF-8 启发式修正（兼容未编码却直接写 UTF-8 的标题）
  return decodeMaybeUtf8(decoded);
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

/* IMAP 邮箱名用的是 modified UTF-7（RFC 2152），如「信用卡」→ &T+F1KFNh-。
 * 下拉里必须显示解码后的中文，但 SELECT 时仍用原始名，避免服务端不认中文形式。
 * 未在 &...- 段里的高位字节可能是服务器直接塞的 UTF-8，末尾再做启发式修正。
 */
function decodeModifiedUtf7(s) {
  const input = String(s || '');
  let out = '';
  let i = 0;
  while (i < input.length) {
    if (input[i] !== '&') { out += input[i++]; continue; }
    const end = input.indexOf('-', i + 1);
    if (end < 0) { out += input[i++]; continue; }
    if (end === i + 1) { out += '&'; i = end + 1; continue; } // "&-" = 字面 &
    // modified base64 用 ',' 代替 '/'
    const bytes = Buffer.from(input.slice(i + 1, end).replace(/,/g, '/'), 'base64');
    for (let k = 0; k + 1 < bytes.length; k += 2) {
      out += String.fromCharCode((bytes[k] << 8) | bytes[k + 1]); // UTF-16BE
    }
    i = end + 1;
  }
  return decodeMaybeUtf8(out);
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

  // 账单正文本身可能只有一句「请查收」——真正的账单在 PDF 附件里，必须一并取出
  const attachments = collectAttachments(headers, split.bodyBuf);

  return {
    subject: decodeMimeWords(headers.subject || ''),
    from: decodeMimeWords(headers.from || ''),
    date: headers.date || '',
    messageId: (headers['message-id'] || '').trim(),
    text: picked.type === 'text/plain' ? decoded : '',
    html: picked.type === 'text/html' ? decoded : html,
    attachments,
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
    this.onProgress = typeof o.onProgress === 'function' ? o.onProgress : null;
    this.servername = o.servername || '';
    this.socket = null;
    this.buf = Buffer.alloc(0);
    this.pending = [];   // 等待中的读取请求
    this.connected = false;
    this.closed = false;
    // 单次等待服务器响应的上限。测试可用 opts.timeout 缩短，避免真的等 30 秒。
    this.timeout = Number(o.timeout) > 0 ? Number(o.timeout) : OP_TIMEOUT;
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

      let settled = false;
      const onError = (e) => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        this._failAll(e);
        reject(e);
      };
      sock.once('error', onError);

      // TCP/TLS 握手阶段也可能挂住（防火墙丢包、服务器不回 Certificate），
      // 这段还没到 _readLine，必须由独立定时器兜底。
      const connectTimer = setTimeout(() => {
        const e = new Error('IMAP 连接超时（' + Math.round(this.timeout / 1000) + 's 未连上 ' + this.host + ':' + this.port + '）');
        sock.destroy(e);
        onError(e);
      }, this.timeout);

      const readyEvent = secure ? 'secureConnect' : 'connect';
      sock.on(readyEvent, () => {
        clearTimeout(connectTimer);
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
          if (settled) return;
          if (!/^\* OK/i.test(line)) {
            settled = true;
            reject(new Error('IMAP 服务器未返回 OK：' + line));
            return;
          }
          settled = true;
          resolve(this);
        }).catch((e) => { if (!settled) { settled = true; reject(e); } });
      });
    });
  }

  _failAll(err) {
    const ps = this.pending.splice(0, this.pending.length);
    ps.forEach((p) => {
      clearTimeout(p.timer);
      p.reject(err);
    });
  }

  /* 把等待项挂入队列，并设超时。
   * 没有超时 = 服务器不回数据就永久挂起（用户看到「正在连接邮箱…」再也不动）。 */
  _wait(p) {
    p.timer = setTimeout(() => {
      const i = this.pending.indexOf(p);
      if (i < 0) return; // 已被正常响应消费
      this.pending.splice(i, 1);
      // 只废掉当前这一条等待；连接还能继续用于后续命令。
      p.reject(new Error('IMAP 服务器响应超时（' + Math.round(this.timeout / 1000) + 's 未回数据）'));
      // 超时说明协议流已对不上（后续回答会错位），销毁连接避免污染下一次同步。
      this._failAll(new Error('IMAP 连接已中断（响应超时）'));
      if (this.socket) this.socket.destroy();
    }, this.timeout);
    this.pending.push(p);
    this._pump();
  }

  /* 读取原语：行（latin1 字符串）与字节块（Buffer） */
  _readLine() {
    return new Promise((resolve, reject) => {
      this._wait({ type: 'line', resolve, reject });
    });
  }

  _readBytes(size) {
    return new Promise((resolve, reject) => {
      this._wait({ type: 'bytes', size, resolve, reject });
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
        clearTimeout(p.timer);
        p.resolve(line);
        continue;
      }
      // bytes
      if (this.buf.length < p.size) return;
      const bytes = this.buf.slice(0, p.size);
      this.buf = this.buf.slice(p.size);
      this.pending.shift();
      clearTimeout(p.timer);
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
    return this.selectMailbox('INBOX');
  }

  /* 选择指定邮箱文件夹。QQ 邮箱自定义文件夹（如「信用卡」）在 IMAP 里是修改后的 UTF-7 名称，
   * 由前端配置透传；默认 INBOX。 */
  async selectMailbox(name) {
    const box = String(name || '').trim() || 'INBOX';
    await this.cmd('a2', 'SELECT ' + quote(box));
  }

  /* 列出全部邮箱文件夹：LIST "" "*"。
   * name 是 IMAP 原始名（可能是 modified UTF-7），label 是给人看的解码名。
   * \Noselect 的文件夹只能当父节点不能 SELECT，直接排除，避免用户选了无法同步的项。
   */
  async listMailboxes() {
    const lines = await this.cmd('aL', 'LIST "" "*"');
    const out = [];
    for (const line of lines) {
      const m = /^\*\s+LIST\s+\(([^)]*)\)\s+(?:"(?:[^"\\]|\\.)*"|\S+)\s+(?:"((?:[^"\\]|\\.)*)"|(\S+))\s*$/i.exec(line);
      if (!m) continue;
      if (/\bNoselect\b/i.test(m[1])) continue;
      const raw = m[2] !== undefined ? m[2].replace(/\\(["\\])/g, '$1') : m[3];
      if (!raw) continue;
      out.push({ name: raw, label: decodeModifiedUtf7(raw) });
    }
    return out;
  }

  /* 搜索邮件的 UID 列表。
   *
   * 为什么不能只搜 UNSEEN：账单邮件往往已经被用户自己在网页端看过（变成已读），
   * 只搜未读就永远抓不到 —— 这是实际使用中踩到的坑。
   * 所以默认按**时间范围**搜全部邮件（SINCE），用范围控制体量，
   * 配合「已处理 UID」记录做幂等，不重复拉取。
   *
   * subjectKeyword：可选，服务端按主题过滤（IMAP SUBJECT + CHARSET UTF-8）。
   *   服务端先筛能省掉整封邮件的传输，但依赖服务器对中文 SUBJECT 搜索的支持。
   *   两层兜底，避免「加了条件反而一封都搜不到」：
   *     ① 服务器返回 BAD（不支持 CHARSET/SUBJECT）→ 本方法去掉主题条件重试；
   *     ② 服务器返回 0 封（中文编码不匹配，静默无结果）→ fetchUnseen 再全量搜一次，
   *        按客户端解码后的主题过滤。
   *
   * opts:
   *   sinceDays       —— 只搜最近 N 天的邮件（0 = 不限）
   *   unreadOnly      —— true 时只搜未读（保持旧行为）
   *   subjectKeyword  —— 主题包含该关键词（可选，空 = 不过滤）
   *
   * 用 UID SEARCH 而非序号：序号会因删除邮件漂移，UID 才是稳定标识。
   */
  async search(opts) {
    const o = opts || {};
    const kw = String(o.subjectKeyword || '').trim();
    const build = (withSubject) => {
      const criteria = [];
      let q = 'UID SEARCH ';
      if (withSubject && kw) {
        q += 'CHARSET UTF-8 ';
        criteria.push('SUBJECT ' + quote(kw));
      }
      if (o.unreadOnly) criteria.push('UNSEEN');
      else if (Number(o.sinceDays) > 0) {
        const d = new Date(Date.now() - Number(o.sinceDays) * 86400000);
        criteria.push('SINCE ' + imapDate(d));
      }
      criteria.push('ALL'); // 至少保留一条 criteria（兼容旧行为）
      return q + criteria.join(' ');
    };

    let lines;
    this.subjectSearchUnsupported = false;
    if (kw) {
      try {
        lines = await this.cmd('a3', build(true));
      } catch (e) {
        // 服务器不支持 CHARSET UTF-8 / SUBJECT（返回 BAD）→ 退回不带主题条件的搜索，
        // 由 fetchUnseen 的客户端过滤兜底 —— 不能让配置把账单全过滤掉。
        this.subjectSearchUnsupported = true;
        lines = await this.cmd('a3', build(false));
      }
    } else {
      lines = await this.cmd('a3', build(false));
    }
    const uids = [];
    for (const l of lines) {
      const m = /^\* SEARCH(.*)$/i.exec(l);
      if (m && m[1].trim()) {
        m[1].trim().split(/\s+/).forEach((n) => { if (/^\d+$/.test(n)) uids.push(Number(n)); });
      }
    }
    return uids;
  }

  /* 按 UID 批量拉取邮件全文，返回 [{uid, raw}]。
   *
   * 为什么用流水线：逐封串行 FETCH 每封都要等一个完整 RTT，373 封带 PDF 附件的
   * 账单会慢到不可用。改为一次发一批 FETCH、服务器按序响应后按序读取，
   * 把 N 个 RTT 压到 N/BATCH 个（实测 373 封头部从超时降到十几秒）。
   *
   * 注意：IMAP 的 untagged 响应行（* N FETCH ...）不带客户端 tag，无法安全地
   * 乱序关联，因此依赖服务器按命令接收顺序响应 —— 主流服务器（含 QQ 邮箱）
   * 都遵循这一点。批量不宜过大，避免单批 literal 撑爆缓冲区。
   */
  async fetchRaw(uids) {
    const out = [];
    const BATCH = 20;
    for (let k = 0; k < uids.length; k += BATCH) {
      if (typeof this.onProgress === 'function') {
        this.onProgress('fetch', '正在拉取邮件正文（' + Math.min(k + BATCH, uids.length) + '/' + uids.length + '）', 50 + Math.round(30 * (k / uids.length)));
      }
      const batch = uids.slice(k, k + BATCH);
      for (const uid of batch) {
        this.socket.write('f' + uid + ' UID FETCH ' + uid + ' (BODY.PEEK[])\r\n');
      }
      for (const uid of batch) {
        const tag = 'f' + uid;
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

/* 一次性抓取：连接 → 登录 → 选文件夹 → 搜索 → 拉全文 → 断开
 *
 * opts.sinceDays / opts.unreadOnly / opts.subjectKeyword 传给 search()；
 * opts.skipUids：已处理的 UID，服务端侧先滤掉，省掉整封邮件的传输。
 *
 * 主题过滤有两道保险（缺一不可）：
 *   - 服务端 SUBJECT 搜索：省流量，但中文主题在部分服务器上会「搜不到且不报错」；
 *   - 客户端按解码后主题过滤：最终判据，服务端不支持/漏筛时兜底。
 *
 * 返回 { mails, matched }：
 *   mails   —— 实际拉下来的邮件（已排除 skipUids、已按主题过滤）
 *   matched —— 服务器上匹配的邮件总数（含已处理的）
 * 分开返回是必要的：否则用户看到「扫描 0 封」无从判断是「邮箱里没有邮件」
 * 还是「邮件都处理过了」。
 */
async function fetchUnseen(opts) {
  const o = opts || {};
  const kw = String(o.subjectKeyword || '').trim();
  const client = new ImapClient(o);
  const tick = (phase, detail, percent) => {
    if (typeof o.onProgress === 'function') o.onProgress(phase, detail, percent);
  };
  try {
    console.log('[CC-Manager] 邮箱同步：连接 ' + (o.host || 'imap.qq.com') + ':' + (o.port || 993));
    tick('connect', '正在连接邮箱服务器…', 5);
    await client.connect();
    console.log('[CC-Manager] 邮箱同步：已连接，登录 ' + (o.user || ''));
    tick('login', '已连接，正在登录…', 15);
    await client.login();
    console.log('[CC-Manager] 邮箱同步：已登录，选择文件夹 ' + (o.mailbox || 'INBOX'));
    tick('select', '已登录，正在打开文件夹 ' + (o.mailbox || 'INBOX'), 25);
    await client.selectMailbox(o.mailbox);
    console.log('[CC-Manager] 邮箱同步：搜索邮件…');
    tick('search', '正在搜索账单邮件…', 35);
    let uids = await client.search(o);
    // 服务端搜索返回 0 封：可能是中文编码不匹配导致的静默无结果（不是报错）。
    // 退回全量搜索，改由客户端按解码主题过滤 —— 否则「配置后一封都搜不到」且无提示。
    if (kw && uids.length === 0 && !client.subjectSearchUnsupported) {
      uids = await client.search(Object.assign({}, o, { subjectKeyword: '' }));
    }
    const matched = uids.length;
    console.log('[CC-Manager] 邮箱同步：命中 ' + matched + ' 封，拉取正文…');
    tick('fetch', '命中 ' + matched + ' 封，正在拉取正文…', 50);
    if (Array.isArray(o.skipUids) && o.skipUids.length) {
      const skip = new Set(o.skipUids.map(String));
      uids = uids.filter((u) => !skip.has(String(u)));
    }
    const rawMails = await client.fetchRaw(uids);
    let mails = rawMails.map((m) => ({ uid: m.uid, ...parseMessage(m.raw) }));
    // 最终判据：用解码后的主题过滤。服务端已筛过则这里是冗余校验；
    // 服务端不支持 SUBJECT 或漏筛时，这是唯一防线。
    // 被主题规则滤掉的邮件不能静默丢弃 —— 用户看到的「跳过 N 封」若不说明是哪封，
    // 就无法判断自己的真账单有没有被漏掉（主题变体如「电子合并账单」不含
    // 连续「电子账单」四字，会被这里滤掉）。单独收集并上报。
    let filtered = [];
    if (kw) {
      filtered = mails.filter((m) => String(m.subject || '').indexOf(kw) < 0);
      mails = mails.filter((m) => String(m.subject || '').indexOf(kw) >= 0);
    }
    return {
      mails: mails,
      matched: matched,
      filtered: filtered.map((m) => ({
        uid: m.uid, subject: String(m.subject || ''), from: String(m.from || ''),
      })),
    };
  } finally {
    await client.close();
  }
}

/* 一次性列举文件夹：连接 → 登录 → LIST → 断开。不 SELECT，避免改动任何邮件状态。 */
async function fetchMailboxes(opts) {
  const client = new ImapClient(opts || {});
  try {
    console.log('[CC-Manager] 获取邮箱文件夹：连接 ' + (opts.host || 'imap.qq.com'));
    await client.connect();
    await client.login();
    return await client.listMailboxes();
  } finally {
    await client.close();
  }
}

module.exports = {
  ImapClient, fetchUnseen, fetchMailboxes, parseMessage, pickBody, pickBodiesByType, collectBodies, collectAttachments, parseHeaders,
  decodeCharset, decodeQuotedPrintable, decodeBase64, decodeMimeWords, decodeMaybeUtf8, decodeModifiedUtf7,
  imapDate,
  parseContentType, splitMultipart, headerParam,
  OP_TIMEOUT,
};

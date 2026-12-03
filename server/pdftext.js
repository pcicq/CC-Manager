'use strict';

/* PDF 文本提取：只依赖 Node 内置 zlib，保持项目零 npm 依赖。
 *
 * 银行电子账单的文字通常不是扫描图，而是带 ToUnicode CMap 的字体编码文本：
 * 内容流里是 <hex> Tj，hex 是 CID，需要 CMap 映射回 Unicode。
 * 本模块做三件事：
 *   ① 解压所有 FlateDecode 流（逐流尝试，失败的按非压缩流跳过）
 *   ② 汇总所有 ToUnicode CMap（bfchar / bfrange，含数组形式）
 *   ③ 按内容流顺序解码 Tj / TJ，输出文本行给账单规则层复用
 *
 * 不做完整 PDF 解析（页面树、字体资源、xref）：账单要素是纯文本行，
 * 按流顺序输出已足够，且避免了引入解析库。
 */

const zlib = require('zlib');

/* 逐流尝试 inflate；返回 latin1 字符串数组，便于按字节解析 hex/literal。
 * 非压缩流跳过是正常情况，不是错误。 */
function inflateStreams(buf) {
  const raw = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf || ''), 'latin1');
  const s = raw.toString('latin1');
  const out = [];
  const re = /stream\r?\n/g;
  let m;
  while ((m = re.exec(s))) {
    const start = m.index + m[0].length;
    const end = s.indexOf('endstream', start);
    if (end < 0) continue;
    try {
      out.push(zlib.inflateSync(raw.slice(start, end)).toString('latin1'));
    } catch (e) {
      // 非 Flate 流（未压缩内容、图像等）跳过
    }
  }
  return out;
}

function hexNum(h) { return parseInt(h, 16); }

/* 汇总所有流的 ToUnicode 映射到 Map<code, unicodeHex>。
 * bfchar 是单码映射，bfrange 是连续区间（或数组枚举）。
 * 多字体时各映射表合在一起即可 —— 账单要素（金额/日期/卡尾号）用的是标准映射。 */
function parseCMap(streams) {
  const map = new Map();
  for (const t of streams) {
    if (!/beginbfchar|beginbfrange/.test(t)) continue;
    let mm;
    const bfchar = /(\d+)\s+beginbfchar([\s\S]*?)endbfchar/g;
    while ((mm = bfchar.exec(t))) {
      const pairs = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g;
      let p;
      while ((p = pairs.exec(mm[2]))) map.set(hexNum(p[1]), p[2]);
    }
    const bfrange = /(\d+)\s+beginbfrange([\s\S]*?)endbfrange/g;
    while ((mm = bfrange.exec(t))) {
      const lines = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(?:<([0-9a-fA-F]+)>|\[([\s\S]*?)\])/g;
      let p;
      while ((p = lines.exec(mm[2]))) {
        const lo = hexNum(p[1]);
        const hi = hexNum(p[2]);
        if (p[3]) {
          const dst = hexNum(p[3]);
          for (let i = 0; i <= hi - lo && i < 65536; i++) {
            map.set(lo + i, (dst + i).toString(16).padStart(4, '0'));
          }
        } else if (p[4]) {
          const arr = p[4].match(/<([0-9a-fA-F]+)>/g) || [];
          arr.forEach((h, i) => map.set(lo + i, h.slice(1, -1)));
        }
      }
    }
  }
  return map;
}

/* <hex> 字符串：按 codespacerange 的 2 字节宽度切 CID，逐个查 CMap。
 * 无映射时退回低字节字符，避免整行丢失。 */
function decodeHexString(hex, cmap) {
  let out = '';
  for (let i = 0; i + 3 < hex.length; i += 4) {
    const code = hexNum(hex.slice(i, i + 4));
    const u = cmap.get(code);
    out += u ? String.fromCodePoint(hexNum(u)) : String.fromCharCode(code & 0xff);
  }
  return out;
}

/* PDF 字面串转义还原：\r/\n/\t 等是两字节表示一个控制字符，\ddd 是八进制字节。
 * 工行账单在「中国工商银行」里用了 \r，不先还原会让后续 CID 按双字节配对时整体错位。 */
function unescapePdfLiteral(str) {
  const s = String(str || '');
  const out = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== '\\' || i + 1 >= s.length) { out.push(s.charCodeAt(i) & 0xff); continue; }
    const c = s[++i];
    if (c === 'n') out.push(0x0a);
    else if (c === 'r') out.push(0x0d);
    else if (c === 't') out.push(0x09);
    else if (c === 'b') out.push(0x08);
    else if (c === 'f') out.push(0x0c);
    else if (/[0-7]/.test(c)) {
      let oct = c;
      while (oct.length < 3 && /[0-7]/.test(s[i + 1] || '')) oct += s[++i];
      out.push(parseInt(oct, 8) & 0xff);
    } else out.push(c.charCodeAt(0) & 0xff); // \( \) \\ 等：取转义后的字符本身
  }
  return Buffer.from(out);
}

/* (literal) 字符串：工行等银行的 Type42 字体把 CID 直接写进字面串（双字节，
 * 高字节不一定是 0），必须按 CMap 解；纯 ASCII 标签仍按原样返回。 */
function decodeLiteralString(str, cmap) {
  const bytes = unescapePdfLiteral(str);
  if (bytes.length >= 2 && bytes.length % 2 === 0) {
    let mapped = 0, utf16 = true;
    for (let i = 0; i < bytes.length; i += 2) {
      const code = bytes[i] * 256 + bytes[i + 1];
      if (cmap.has(code)) mapped++;
      if (bytes[i] !== 0) utf16 = false;
    }
    // 命中 CMap 或旧的「高字节全 0」版式才按 CID 解；
    // 否则可能是普通英文字符串，原样返回避免把 ASCII 拆成乱码。
    if (mapped > 0 || utf16) {
      let out = '';
      for (let i = 0; i < bytes.length; i += 2) {
        const code = bytes[i] * 256 + bytes[i + 1];
        const u = cmap.get(code);
        out += u ? String.fromCodePoint(hexNum(u)) : String.fromCharCode(bytes[i + 1]);
      }
      return out;
    }
  }
  return String(str || '');
}

/* 提取文本行：按内容流出现顺序，每个 Tj/TJ 操作一行。
 * 每次循环重置 lastIndex —— /g 正则跨流共享游标会漏掉后续页面的文本。 */
function extractLines(buf) {
  const streams = inflateStreams(buf);
  if (!streams.length) return [];
  const cmap = parseCMap(streams);
  const lines = [];
  // )Tj 紧贴写法在工行账单里出现，门卫不能要求 Tj 前必须有空格
  const ops = /<([0-9a-fA-F]+)>\s*Tj|\(((?:[^)\\]|\\.)*)\)\s*Tj|\[([\s\S]*?)\]\s*TJ/g;
  for (const t of streams) {
    if (!/Tj|TJ/.test(t)) continue;
    ops.lastIndex = 0;
    let m;
    while ((m = ops.exec(t))) {
      let line = '';
      if (m[1]) line = decodeHexString(m[1], cmap);
      else if (m[2] !== undefined) line = decodeLiteralString(m[2], cmap);
      else if (m[3]) {
        const parts = m[3].match(/<([0-9a-fA-F]+)>|\(((?:[^)\\]|\\.)*)\)/g) || [];
        line = parts.map((x) => x[0] === '<'
          ? decodeHexString(x.slice(1, -1), cmap)
          : decodeLiteralString(x.slice(1, -1), cmap)).join('');
      }
      line = line.replace(/\s+/g, ' ').trim();
      if (line) lines.push(line);
    }
  }
  return lines;
}

/* 按字体分别解码 PDF 文本行。
 * 为什么需要：中信年度账单一份 PDF 内含 11~12 套 ToUnicode CMap（每几页换一组字体子集），
 * 相同 CID 在不同字体里映射到不同字符。通用 extractLines 把所有 CMap 合成一张表，
 * 后加载的覆盖前面的，数字会系统性偏移（2023-01-31 被解成 4245/23/53）。
 * 这里按页面资源把 F1~Fn 绑到各自的 CMap，内容流遇到 /Fx ... Tf 就切到对应映射，
 * 从源头消除串字；只在中信版式调用，不动通用逻辑，避免影响工行/中行/招行。 */
function extractLinesByFont(buf) {
  const raw = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf || ''), 'latin1');
  const s = raw.toString('latin1');

  // 逐个 PDF 对象存起来：页面资源、字体、ToUnicode、内容流都靠对象号互相关联。
  const objs = new Map();
  const objRe = /(\d+)\s+(\d+)\s+obj\b([\s\S]*?)endobj/g;
  let om;
  while ((om = objRe.exec(s))) objs.set(Number(om[1]), om[3]);
  if (!objs.size) return [];

  /* 取某个对象里的 stream 并解压。
   * 字节按 latin1 还原，避免把 PDF 二进制当 UTF-8 截断。
   * 未压缩流（ToUnicode 也可能是明文）直接返回原文。 */
  function inflateObjStream(body) {
    const sm = /stream\r?\n([\s\S]*?)endstream/.exec(body || '');
    if (!sm) return null;
    const data = sm[1].replace(/\r?\n$/, '');
    try { return zlib.inflateSync(Buffer.from(data, 'latin1')).toString('latin1'); }
    catch (e) { return sm[1]; }
  }

  const cmapCache = new Map();
  /* 字体对象（Type0）通过 /ToUnicode 指向 CMap 流；Type1/无映射字体返回空表，
   * 此时 decodeHexString 会退回低字节 ASCII，英文与数字仍可读。 */
  function cmapForFont(fontObjNum) {
    if (cmapCache.has(fontObjNum)) return cmapCache.get(fontObjNum);
    const body = objs.get(fontObjNum) || '';
    const tu = /\/ToUnicode\s+(\d+)\s+\d+\s+R/.exec(body);
    let map = null;
    if (tu) {
      const t = inflateObjStream(objs.get(Number(tu[1])) || '');
      if (t) map = parseCMap([t]);
    }
    cmapCache.set(fontObjNum, map);
    return map;
  }

  const EMPTY = new Map();
  const pages = [];
  for (const [num, body] of objs) {
    if (!/\/Type\s*\/Page\b/.test(body)) continue;
    const fontMap = new Map();
    const fd = /\/Font\s*<<([\s\S]*?)>>/.exec(body);
    if (fd) {
      const fRe = /\/([A-Za-z0-9]+)\s+(\d+)\s+\d+\s+R/g;
      let fm;
      while ((fm = fRe.exec(fd[1]))) fontMap.set(fm[1], cmapForFont(Number(fm[2])) || EMPTY);
    }
    // 中信 2023 的 /Contents 是单个引用，2024 是数组；两种都要收。
    const contentObjs = [];
    const cm = /\/Contents\s+(\d+)\s+\d+\s+R/.exec(body);
    if (cm) contentObjs.push(Number(cm[1]));
    else {
      const ca = /\/Contents\s*\[([\s\S]*?)\]/.exec(body);
      if (ca) {
        const cRe = /(\d+)\s+\d+\s+R/g;
        let cm2;
        while ((cm2 = cRe.exec(ca[1]))) contentObjs.push(Number(cm2[1]));
      }
    }
    pages.push({ num, fontMap, contentObjs });
  }
  pages.sort((a, b) => a.num - b.num);

  // 每次循环重置 lastIndex：/g 正则跨内容流共享游标会漏掉后续页面的文本。
  const ops = /\/([A-Za-z0-9]+)\s+[\d.]+\s+Tf|<([0-9a-fA-F]+)>\s*Tj|\(((?:[^)\\]|\\.)*)\)\s*Tj|\[([\s\S]*?)\]\s*TJ/g;
  const lines = [];
  for (const p of pages) {
    for (const co of p.contentObjs) {
      const t = inflateObjStream(objs.get(co) || '');
      if (!t || !/Tj|TJ/.test(t)) continue;
      let cur = EMPTY;
      ops.lastIndex = 0;
      let m;
      while ((m = ops.exec(t))) {
        if (m[1]) { cur = p.fontMap.get(m[1]) || EMPTY; continue; }
        let line = '';
        if (m[2]) line = decodeHexString(m[2], cur);
        else if (m[3] !== undefined) line = decodeLiteralString(m[3], cur);
        else if (m[4]) {
          const parts = m[4].match(/<([0-9a-fA-F]+)>|\(((?:[^)\\]|\\.)*)\)/g) || [];
          line = parts.map((x) => x[0] === '<'
            ? decodeHexString(x.slice(1, -1), cur)
            : decodeLiteralString(x.slice(1, -1), cur)).join('');
        }
        line = line.replace(/\s+/g, ' ').trim();
        if (line) lines.push(line);
      }
    }
  }
  return lines;
}

module.exports = {
  extractLines, extractLinesByFont, inflateStreams, parseCMap, decodeHexString, decodeLiteralString,
};

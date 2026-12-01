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

/* (literal) 字符串：部分字体把 CID 以高字节为 0 的双字节写进字面串，
 * 需按 CMap 解；其余按原样返回（英文标签如 "Payment Due Date"）。 */
function decodeLiteralString(str, cmap) {
  const bytes = Buffer.from(String(str || ''), 'latin1');
  if (bytes.length >= 2 && bytes.length % 2 === 0) {
    let utf16 = true;
    for (let i = 0; i < bytes.length; i += 2) {
      if (bytes[i] !== 0) { utf16 = false; break; }
    }
    if (utf16) {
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
  const ops = /<([0-9a-fA-F]+)>\s*Tj|\(([^)]*)\)\s*Tj|\[([\s\S]*?)\]\s*TJ/g;
  for (const t of streams) {
    if (!/ Tj|\bTJ\b/.test(t)) continue;
    ops.lastIndex = 0;
    let m;
    while ((m = ops.exec(t))) {
      let line = '';
      if (m[1]) line = decodeHexString(m[1], cmap);
      else if (m[2] !== undefined) line = decodeLiteralString(m[2], cmap);
      else if (m[3]) {
        const parts = m[3].match(/<([0-9a-fA-F]+)>|\(([^)]*)\)/g) || [];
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

module.exports = { extractLines, inflateStreams, parseCMap, decodeHexString, decodeLiteralString };

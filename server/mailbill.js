'use strict';

/* 账单邮件解析器：从信用卡银行的邮件正文里抽出账单要素。
 *
 * 抽取目标：
 *   - 账单总额（本期应还）
 *   - 出账月份（YYYY-MM）与出账日
 *   - 到期还款日
 *   - 卡号尾号（用于匹配持卡）
 *   - 逐笔消费明细（日期 / 金额 / 摘要）
 *
 * 设计取舍：
 *   银行邮件格式差异极大（HTML 表格 vs 纯文本 vs 图片版），因此解析分两层：
 *     ① 归一化层：把 HTML 拆成行、纯文本按换行拆行，统一成「行数组」
 *     ② 规则层：按标签关键词（本期应还 / 账单金额 / 还款日 ...）逐行匹配
 *   规则集中在 RULES 表里，收到新样本只需加规则，不必改解析骨架。
 *
 * 金额一律用「字符串 → 分」的方式比较，避免浮点误差（0.1+0.2 问题）。
 */

/* ---------- 金额与日期工具 ---------- */

/* 把金额字符串转成「分」的整数。
 * 支持 "1,234.56" / "￥1234.56" / "1234.56元" / "-88.00" / "1 234,56"（欧陆格式）。
 */
function toCents(s) {
  if (s == null) return null;
  let t = String(s).trim();
  if (!t) return null;
  // 去掉货币符号与单位文字
  t = t.replace(/[￥$€£¥,\s]/g, '').replace(/[元圆]/g, '');
  // 负号放在括号里表示负数： (88.00)
  let neg = false;
  const paren = /^\((.*)\)$/.exec(t);
  if (paren) { neg = true; t = paren[1]; }
  if (t.startsWith('-')) { neg = true; t = t.slice(1); }
  // 前导正号（退款行常见 "+100.00"）也要剥掉，否则正则校验失败返回 null
  if (t.startsWith('+')) t = t.slice(1);
  if (!/^\d*\.?\d*$/.test(t) || !t || t === '.') return null;
  const cents = Math.round(parseFloat(t) * 100);
  if (!isFinite(cents)) return null;
  return neg ? -cents : cents;
}

function centsToYuan(cents) {
  if (cents == null) return null;
  return Math.round(cents) / 100;
}

/* 把各种日期写法归一成 YYYY-MM-DD。
 * 支持 2026年11月8日 / 2026-11-08 / 2026/11/08 / 11月08日（缺年份时用默认年）
 */
function toDateStr(s, defaultYear) {
  if (s == null) return '';
  const t = String(s).trim();
  if (!t) return '';
  let m = /(\d{4})\s*[年\-/.]\s*(\d{1,2})\s*[月\-/.]\s*(\d{1,2})/.exec(t);
  if (m) return m[1] + '-' + pad2(m[2]) + '-' + pad2(m[3]);
  m = /(\d{1,2})\s*[月\-/.]\s*(\d{1,2})\s*日?/.exec(t);
  if (m) {
    const y = defaultYear || new Date().getFullYear();
    return y + '-' + pad2(m[1]) + '-' + pad2(m[2]);
  }
  return '';
}

function pad2(n) { return String(n).padStart(2, '0'); }

/* 从「出账日 + 还款日」推账单月份（YYYY-MM）。
 * 银行账单惯例：账单周期跨月，出账日所在月即账单月份（如 11月8日出账 → 账单月份 2026-11）。
 */
function monthOf(dateStr) {
  const m = /^(\d{4})-(\d{2})/.exec(String(dateStr || ''));
  return m ? m[1] + '-' + m[2] : '';
}

/* ---------- HTML 归一化 ---------- */

/* 把 HTML 转成纯文本行数组。
 * 做法：去脚本/样式 → 表格单元格与行分隔符转成换行 → 去标签 → 实体还原 → 按行拆分。
 * 保留行结构是刻意的：银行 HTML 账单几乎全是表格，转成行后每行一个「标签: 值」，
 * 正好匹配规则层的按行解析。
 */
function htmlToLines(html) {
  if (!html) return [];
  let s = String(html);
  s = s.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ');
  s = s.replace(/<!--[\s\S]*?-->/g, ' ');
  // 块级与单元格结束处转为换行，保留「一行一字段」结构
  s = s.replace(/<\s*(br|\/p|\/div|\/tr|\/li|\/h[1-6]|\/table)\s*\/?>/gi, '\n');
  s = s.replace(/<\s*(td|th)\b[^>]*>/gi, '\t');
  s = s.replace(/<[^>]+>/g, ' ');
  s = decodeEntities(s);
  return s.split(/\r?\n/).map((l) => l.replace(/[ \t ]+/g, ' ').replace(/\t/g, ' | ').trim()).filter(Boolean);
}

function decodeEntities(s) {
  return String(s || '')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&#39;/gi, "'").replace(/&apos;/gi, "'")
    // 招行新版账单用 &yen; 表示金额（&yen; -35.98），不解码会让 isMoney 认不出
    .replace(/&yen;/gi, '¥')
    .replace(/&#(\d+);/g, (m, d) => String.fromCharCode(Number(d)))
    .replace(/&#x([0-9a-fA-F]+);/g, (m, h) => String.fromCharCode(parseInt(h, 16)));
}

/* 纯文本正文 → 行数组 */
function textToLines(text) {
  if (!text) return [];
  return String(text).split(/\r?\n/).map((l) => l.replace(/[ \t　]+/g, ' ').trim()).filter(Boolean);
}

/* ---------- 规则表 ---------- */

/* 金额类标签：命中即取该行冒号后的金额。
 * key 即结果字段名 —— 主金额字段统一叫 amount（账单总额），
 * 避免出现「解析到了但读的是另一个字段」的错位。
 * 顺序有讲究：先匹配更具体的（本期应还金额），再退到通用（账单金额/应还金额）。
 */
const AMOUNT_RULES = [
  { key: 'amount', labels: ['本期应还金额', '本期应还', '账单金额', '应还金额', '本期账单金额', '合计金额', '消费金额合计'] },
  { key: 'minimumPayment', labels: ['最低还款额', '最低还款金额'] },
  { key: 'totalAmount', labels: ['账户总余额', '总欠款', '本期总欠款'] },
];

/* 日期类标签 */
const DATE_RULES = [
  { key: 'dueDate', labels: ['到期还款日', '最后还款日', '还款截止日', '还款日期', '请于'] },
  { key: 'statementDate', labels: ['账单日', '出账日', '账单出具日', '出账日期'] },
];

/* 卡号尾号：从正文里找 4 位尾号（如 "尾号1234" / "卡号****1234"）
 * 顺序有讲究：先匹配显式「尾号」，再匹配「卡号」上下文（取其后的数字），
 * 最后才是裸的 ****1234 形态（避免从完整卡号 6222****5678 里取到前半段）。
 */
// 注意：这里只能用行内空白 [ \t]，不能用 \s —— \s 含 \n，会让「卡号：****1617」
// 跨行吃到下一行日期的年份（2024/11/18 → 卡尾被识别成 2024），实测踩过。
const CARD_TAIL_RULES = [
  /尾[ \t]*号[ \t]*[:：]?[ \t]*(\d{4})/,
  /(?:信用卡号|卡号|卡)[ \t]*[:：]?[ \t]*(?:[*＊ \t]*\d{4}[*＊ \t]*)*(\d{4})\b/,
  /[*＊]{2,}[ \t]*(\d{4})\b/,
];

/* 还款/储蓄账户语境里的尾号属于储蓄卡，不是信用卡尾号。
 * 招商等银行账单在「自动还款说明」里写「活期账户：************0915」，
 * 直接跑掩码规则会把储蓄卡尾号误当成信用卡尾号 → 自动建错卡。
 * 只抹掉这类行里的掩码尾号；同一行若还有真实卡尾（如显式「尾号 7645」）仍可被提取。 */
const DEBIT_ACCOUNT_WORDS = /活期账户|自动还款账户|还款账户|扣款账户|储蓄卡|借记卡|储蓄账户/;

function extractCardTail(lines) {
  const cleaned = (lines || []).map((line) => (
    DEBIT_ACCOUNT_WORDS.test(line)
      ? String(line).replace(/[*＊]{2,}\s*\d{4}\b/g, ' ')
      : line
  )).join('\n');
  for (const re of CARD_TAIL_RULES) {
    const m = re.exec(cleaned);
    if (m) return m[1];
  }
  return '';
}

/* 从一行里抽出「标签: 值」的值部分。
 * 兼容全角冒号、竖线分隔、空白分隔三种形态。
 */
function valueAfterLabel(line, label) {
  const idx = line.indexOf(label);
  if (idx < 0) return '';
  let rest = line.slice(idx + label.length);
  // 去掉标签与值之间的分隔符
  rest = rest.replace(/^[\s:：|｜=\-—]+/, '');
  return rest.trim();
}

/* 从值里抽金额（取第一个合法金额） */
function firstAmount(text) {
  if (!text) return null;
  // 优先匹配带货币符号或「元」的完整金额
  const m = /[-+]?\s*[￥$€£¥]?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?\s*[元圆]?/.exec(text)
    || /[-+]?\s*\d+(?:\.\d{1,2})?\s*[元圆]/.exec(text);
  if (!m) return null;
  return toCents(m[0]);
}

/* 从值里抽日期 */
function firstDate(text, defaultYear) {
  if (!text) return '';
  const m = /(\d{4}\s*[年\-/.]\s*\d{1,2}\s*[月\-/.]\s*\d{1,2}\s*日?|\d{1,2}\s*[月\-/.]\s*\d{1,2}\s*日?)/.exec(text);
  if (!m) return '';
  return toDateStr(m[1], defaultYear);
}

/* ---------- 消费明细解析 ---------- */

/* 明细行识别：同一行里同时有日期和金额。
 * 常见形态：「2026-11-05  星巴克咖啡  -38.00」或「11月05日 星巴克 -38.00」
 *
 * 注意：这两个正则带 /g 标志，若用 exec 反复匹配会共享 lastIndex 导致漏匹配。
 * 因此使用前先重置 lastIndex，或改用不带 /g 的版本。
 */
const TXN_DATE_PATTERNS = [
  /(\d{4}[-/.年]\s*\d{1,2}[-/.月]\s*\d{1,2}\s*日?)/,
  /(\d{1,2}\s*月\s*\d{1,2}\s*日)/,
];

/* 消费明细行的判据：
 *   ① 含日期
 *   ② 含金额
 *   ③ 去掉日期与金额后还剩摘要文字（否则像「账单日期：2026年11月08日」这种
 *      汇总行会因为「11月08日」里的数字被误判成金额）
 *   ④ 不含账单汇总类关键词
 */
const SUMMARY_WORDS = /本期应还|账单金额|应还金额|还款|额度|积分|年费|优惠|活动|本期账单|账单日|出账日|到期|最低还款|总欠款|账户余额|可用额度|还款日|信用额度|账单详情|温馨提示/;

/* 从一行里解析出消费记录。
 *
 * 符号约定：银行账单里支出记负数（-38.00）、退款记正数（+100.00）。
 * 而本项目的消费记录金额必须为正（POST /consumptions 校验 amount > 0，
 * 统计是直接累加），因此这里做符号归一：
 *   - 负数（支出）→ 取绝对值，作为消费金额
 *   - 正数（退款）→ 保留正数但标记 refund，由调用方决定是跳过还是记为负向消费
 */
function parseTxnLine(line, defaultYear) {
  let date = '';
  let rest = String(line);
  for (const p of TXN_DATE_PATTERNS) {
    const m = p.exec(line);
    if (m) { date = toDateStr(m[1], defaultYear); if (date) break; }
  }
  if (!date) return null;
  // 先把日期从行里摘掉：否则「2026-11-03」里的数字会被当成金额（-11、-03 等）
  for (const p of TXN_DATE_PATTERNS) rest = rest.replace(p, ' ');
  // 金额：取剩余文字里最后一个金额（明细行末尾通常是金额）。
  // 注意：必须用独立的正则实例 —— /g 正则在 exec 循环与 replace 之间共享 lastIndex，
  // 复用同一实例会导致匹配位置错乱（这里表现为漏掉最后一笔金额）。
  const MONEY_RE = /[-+]?\s*[￥$€£¥]?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?\s*[元圆]?/g;
  let last = null, mm;
  while ((mm = MONEY_RE.exec(rest)) !== null) last = mm;
  if (!last) return null;
  const rawCents = toCents(last);
  if (rawCents == null || rawCents === 0) return null;
  // 支出（负）取绝对值；退款（正 + 明确退款标记）单独识别
  const isRefund = /^\s*\+/.test(last) || /退款|退货|返还|冲正/.test(line);
  const amount = Math.abs(centsToYuan(rawCents));
  // 摘要：去掉金额后的剩余文字
  const desc = rest
    .replace(/[-+]?\s*[￥$€£¥]?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?\s*[元圆]?/g, ' ')
    .replace(/[|｜\-–—·•\s]{2,}/g, ' ')
    .replace(/^[|｜\s]+|[|｜\s]+$/g, '')
    .trim();
  if (!desc) return null;
  return { date, amount, desc: desc.slice(0, 60), refund: isRefund, signed: centsToYuan(rawCents) };
}

/* 判断一行是否是消费明细行 */
function isTxnLine(line) {
  // 含账单汇总类关键词的行不是明细（如「账单日期：2026年11月08日」）
  if (SUMMARY_WORDS.test(line)) return false;
  return parseTxnLine(line, null) !== null;
}

/* ---------- 银行专用解析器 ---------- */
/* 为什么需要专用：广发明细是「一行一笔」且类型写在括号里（(消费)/(还款)/(退款)），
 * 招行明细是纵向表格（交易日/摘要/金额/卡尾各占一行）且日期是 MMDD、正数=消费负数=还款。
 * 通用 parseTxnLine 按「同一行有日期+金额」判定，对这两家会把入账日/金额残留混进摘要，故单独解析。 */

/* 广发：交易日期 入账日期 (消费|还款|退款)摘要 金额 人民币 入账金额 人民币 */
function parseCgbLines(lines) {
  const out = [];
  const RE = /^(\d{4}\/\d{2}\/\d{2})\s+(\d{4}\/\d{2}\/\d{2})\s+\(([^)]+)\)\s*(.+?)\s+([-+]?[\d,]+\.\d{2})\s+人民币/;
  for (const line of lines) {
    const m = RE.exec(line);
    if (!m) continue;
    const kind = m[3];
    const cents = toCents(m[5]);
    if (cents == null || cents === 0) continue;
    const refund = /退款|还款|返还|退货/.test(kind) || cents < 0;
    out.push({
      date: toDateStr(m[1], null),
      amount: Math.abs(centsToYuan(cents)),
      desc: m[4].replace(/\s+/g, ' ').trim().slice(0, 60),
      refund, signed: centsToYuan(cents),
    });
  }
  return out;
}

/* 广发双账户账单（2023 起）明细：卡号行后每 6 行一笔——
 * 交易日 / 记账日 / (类型)摘要 / 金额 / 币种 / 入账金额。
 * 与横向版 parseCgbLines 互补：横向版是一行一笔，本版是纵向 6 行块。 */
function parseCgbVerticalLines(lines) {
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i].trim();
    // 块起点：卡号行「卡号：****1617（尊享分期账户）」
    if (!/^卡号[:：]/.test(line)) { i++; continue; }
    let j = i + 1;
    while (j < lines.length) {
      const d1 = lines[j].trim();
      if (!/^\d{4}\/\d{2}\/\d{2}$/.test(d1)) break;
      const d2 = (lines[j + 1] || '').trim();
      if (!/^\d{4}\/\d{2}\/\d{2}$/.test(d2)) break;
      const desc = (lines[j + 2] || '').trim();
      const amt = (lines[j + 3] || '').trim();
      const cur = (lines[j + 4] || '').trim();
      const am2 = (lines[j + 5] || '').trim();
      const m = /^([\d,]+\.\d{2})$/.exec(amt);
      if (!m || !cur || !desc || !/^([\d,]+\.\d{2})$/.test(am2)) break;
      const cents = toCents(m[1]);
      if (cents != null && cents !== 0) {
        const km = /^\(([^)]+)\)\s*(.*)$/.exec(desc);
        const kind = km ? km[1] : '';
        const text = km ? km[2] : desc;
        const refund = /退款|还款|返还|退货|赠送/.test(kind) || cents < 0;
        out.push({
          date: toDateStr(d1, null), amount: Math.abs(centsToYuan(cents)),
          desc: text.replace(/\s+/g, ' ').trim().slice(0, 60), refund, signed: centsToYuan(cents),
        });
      }
      j += 6;
    }
    i = j + 1;
  }
  return out;
}

/* 广发汇总：表头「卡号末四位 本期账单金额...」后跟两行——卡尾行 + 金额/还款日行。
 * 还款日与账单日在金额行里，用 firstDate 按出现顺序取（第 1 个是最后还款日）。 */
function parseCgbSummary(lines) {
  const out = { amount: null, dueDate: '', statementDate: '', month: '', cardTail: '' };
  // 表头两种版式：① 同行「卡号末四位 本期账单金额」（旧版）；
  // ② 纵向两行「卡号末四位」+「本期/当期账单金额」（2024 双账户版）。
  let hdr = lines.findIndex((l) => /卡号末四位\s*(?:本期|当期)账单金额/.test(l));
  if (hdr < 0) {
    const idx = lines.findIndex((l) => /^卡号末四位\s*$/.test(l.trim()));
    if (idx >= 0 && lines.slice(idx + 1, idx + 4).some((l) => /(?:本期|当期)账单金额/.test(l))) hdr = idx;
  }
  if (hdr >= 0) {
    // 双账户版（尊享分期+普通）：金额是各账户之和，逐账户累加。
    // 两种版式：同行「（尊享分期账户） 7,916.67 ...」或账户名独占行、金额在下一行。
    let dualSum = 0, dualSeen = false;
    for (let i = hdr + 1; i <= Math.min(lines.length - 1, hdr + 12); i++) {
      const line = lines[i];
      if (/^\d{4}$/.test(line.trim())) { out.cardTail = line.trim(); continue; }
      // 同行形态
      const dm = /（(?:尊享分期账户|普通账户)）\s+([\d,]+\.\d{2})/.exec(line);
      if (dm) { dualSum += toCents(dm[1]); dualSeen = true; continue; }
      // 账户名独占行：往后 3 行内取第一个纯金额
      if (/^（(?:尊享分期账户|普通账户)）$/.test(line.trim())) {
        for (let j = i + 1; j <= Math.min(lines.length - 1, i + 3); j++) {
          const sm = /^([\d,]+\.\d{2})$/.exec(lines[j].trim());
          if (sm) { dualSum += toCents(sm[1]); dualSeen = true; break; }
        }
      }
      const amt = firstStrictAmount(line);
      if (amt != null && amt > 0 && out.amount == null) out.amount = centsToYuan(amt);
      const dates = line.match(/\d{4}\/\d{2}\/\d{2}/g) || [];
      for (const d of dates) {
        const norm = toDateStr(d, null);
        if (!norm) continue;
        if (!out.dueDate) out.dueDate = norm;
        else if (!out.statementDate) out.statementDate = norm;
      }
    }
    if (dualSeen) out.amount = centsToYuan(dualSum);
  }
  // 账单周期行里也带账单日：账单周期:2026/09/20-2026/10/19 账单日:2026/10/19
  for (const line of lines) {
    const m = /账单日\s*[:：]?\s*(\d{4}\/\d{2}\/\d{2})/.exec(line);
    if (m) { out.statementDate = toDateStr(m[1], null); break; }
  }
  if (out.statementDate) out.month = monthOf(out.statementDate);
  return out;
}

/* 招行纵向表格：表头「交易日/记账日/交易摘要/人民币金额/卡号末四位」。
 * 每笔块以 MMDD 交易日开始，可能跟 MMDD 记账日，接着摘要文字，
 * 然后 ￥[-]金额、卡尾 4 位、交易地金额。正数=消费，负数=还款。 */
function parseCmbLines(lines, defaultYear, outMeta, opts) {
  const out = [];
  const noHeader = !!(opts && opts.noHeader);
  // 新版招行账单的卡尾不是掩码行，而是明细块里「金额行后紧跟的 4 位数字」，
  // extractCardTail 的掩码规则认不出；通过 outMeta 把明细里见到的卡尾带出去。
  const seenTails = new Set();
  let hdr;
  if (noHeader) {
    // 旧版（2018 年）极简账单没有「交易日/交易摘要」表头，
    // 明细直接从「4 位 MMDD 交易日」行开始，跳过前面的金额汇总区。
    hdr = lines.findIndex((l, i) => /^\d{4}$/.test(l.trim()) && /^\d{4}$/.test((lines[i + 1] || '').trim()));
    if (hdr < 0) hdr = lines.findIndex((l) => /^\d{4}$/.test(l.trim()));
    if (hdr < 0) return out;
    hdr = hdr - 1; // 让主循环从该 4 位行开始处理
  } else {
    // 招行表头是纵向排列：交易日 / 记账日 / 交易摘要 / 卡号末四位 各占一行，
    // 不能要求同一行同时包含三个词——找「交易日」行，再向后看几行确认。
    hdr = lines.findIndex((l) => /^交易日\s*$/.test(l.trim()));
    if (hdr < 0) hdr = lines.findIndex((l) => /交易日/.test(l));
    if (hdr < 0) return out;
    const hdrWindow = lines.slice(hdr, hdr + 12).join('\n');
    if (!/交易摘要/.test(hdrWindow) || !/卡号末四位/.test(hdrWindow)) return out;
  }
  let cur = null;
  const flush = () => {
    if (!cur) return;
    let moneyIdx = -1, amount = null;
    for (let i = cur.parts.length - 1; i >= 0; i--) {
      const m = /^[￥¥]\s*([-+]?\s*[\d,]+\.\d{2})$/.exec(cur.parts[i].trim());
      if (m) { amount = toCents(m[1]); moneyIdx = i; break; }
    }
    if (amount != null && moneyIdx >= 0) {
      // 新版招行表头是中英双语纵向排列（Trans/Date/Post/Date/Description/RMB Amount...），
      // 其中的 "/" "Trans" 等碎片若混入 parts 会产出 "/ /" 这种噪声摘要，先剔掉。
      const desc = cur.parts.filter((_, i) => {
        if (i === moneyIdx) return false;
        const p = cur.parts[i].trim();
        return p && !/^[\/\-\s]+$/.test(p) && !/^(Trans|Post|Date|Description|Amount|Country|Card|Number|Original|last|digits|\(|\))$/i.test(p);
      }).join(' ').replace(/\s+/g, ' ').trim();
      if (desc) {
        // 招行符号约定：正数=消费、负数=还款，只看金额符号，不扫摘要文字
        // （账单末尾说明里含「还款/负向」会把正常消费误标退款）。
        const refund = amount < 0;
        const year = defaultYear || new Date().getFullYear();
        out.push({
          date: cur.date ? year + '-' + cur.date.slice(0, 2) + '-' + cur.date.slice(2) : '',
          amount: Math.abs(centsToYuan(amount)), desc: desc.slice(0, 60),
          refund, signed: centsToYuan(amount),
        });
      }
    }
    cur = null;
  };
  const isMoney = (s) => /^[￥¥]\s*[-+]?\s*[\d,]+\.\d{2}$/.test(s.trim());
  let hasMoney = false;
  for (let i = hdr + 1; i < lines.length; i++) {
    const line = lines[i].trim();
    // 明细表之后是积分/说明/温馨提示，不是交易——遇到就收尾，避免把长段说明并入摘要
    if (/^(★|注[：:]|※|积分类型|温馨提示|更多)。*|^[★※]/.test(line)) { flush(); break; }
    // 4 位数字两种含义：① 金额行之后紧跟的是「卡号末四位」，跳过；
    // ② 再往后的（交易地金额之后）是下一笔「MMDD 交易日」，开新块。
    if (/^\d{4}$/.test(line)) {
      if (hasMoney) { hasMoney = false; seenTails.add(line); continue; } // 卡尾，跳过并清零，下一 4 位即新交易日
      // 紧跟着的第二个 4 位是「记账日」，归入当前块而非新开一笔
      if (cur && !cur.parts.length && !cur.postDate) { cur.postDate = line; continue; }
      flush();
      cur = { date: line, parts: [] };
      continue;
    }
    if (!cur) continue;
    if (isMoney(line)) { cur.parts.push(line); hasMoney = true; continue; }
    if (/^\d{4}-\d{2}-\d{2}$/.test(line)) continue; // 完整日期（表头等）
    if (/^[-\d,.]+$/.test(line)) continue; // 卡尾/交易地金额等纯数字行
    cur.parts.push(line);
  }
  flush();
  if (outMeta && seenTails.size) {
    // 优先取与正文卡尾掩码一致的那个；都没有则取出现次数最多的（主卡）
    outMeta.cardTail = Array.from(seenTails).sort((a, b) => {
      const ca = lines.filter((l) => l.trim() === a).length;
      const cb = lines.filter((l) => l.trim() === b).length;
      return cb - ca;
    })[0];
  }
  return out;
}

/* 中国银行「合并账单」解析（HTML 正文与 PDF 附件同结构，共用这两个函数）。
 * 版式特征（实测 2026-12）：
 *   账单信息总览/Account Summary → 到期还款日/账单日/本期人民币欠款总计...
 *   人民币/RMB → 欠款/DEBT 10,299.50   ← 金额真正所在行
 *   人民币交易明细/RMB Transaction Detail → 交易日/银行记账日/卡号后四位...
 *   明细为纵向 5 行一块：交易日、记账日、卡尾、摘要、金额。
 */
function parseBocSummary(lines, defaultYear) {
  const s = { amount: null, month: '', dueDate: '', statementDate: '', cardTail: '' };
  // 金额：欠款/DEBT X.XX（HTML 与 PDF 都出现这一行）。
  // 合并账单可能含多张卡、多个 DEBT 行，取最后一个（主卡/汇总卡，实测 2026-11 样本
  // 有 18.40 与 192.82 两条，账单对应主卡 3305 → 192.82）。
  for (const line of lines) {
    // PDF 字体编码可能把「欠款/」渲染成乱码前缀（如 ¬./DEBT），只认 DEBT + 金额。
    const m = /DEBT\s+([\d,]+\.\d{2})/.exec(line);
    if (m) s.amount = centsToYuan(toCents(m[1]));
  }
  if (s.amount == null) {
    // 零账单版：无「欠款/DEBT」行，金额在「本期应还款额」标签块后的金额行（可能为 0.00）
    const idx = lines.findIndex((l) => /本期应还款额/.test(l));
    if (idx >= 0) {
      for (let i = idx + 1; i <= Math.min(lines.length - 1, idx + 8); i++) {
        const m = /^([\d,]+\.\d{2})$/.exec(lines[i].trim());
        if (m) { s.amount = centsToYuan(toCents(m[1])); break; }
      }
    }
  }
  // 月份优先取标题「中国银行信用卡账单(2022年06月)」
  for (const line of lines) {
    const m = /(\d{4})年(\d{1,2})月/.exec(line);
    if (m) { s.month = m[1] + '-' + pad2(m[2]); s.statementDate = m[1] + '-' + pad2(m[2]) + '-01'; break; }
  }
  // 到期还款日/账单日：标签块后的日期序列（首个=到期日）
  const idx = lines.findIndex((l) => /到期还款日|Due Date/.test(l));
  const dates = [];
  for (let i = Math.max(0, idx); i < Math.min(lines.length, idx + 16); i++) {
    const d = firstDate(lines[i], defaultYear);
    if (d && dates.indexOf(d) < 0) dates.push(d);
  }
  s.dueDate = dates[0] || '';
  s.statementDate = dates[1] || s.statementDate;
  if (!s.month && s.statementDate) s.month = monthOf(s.statementDate);
  if (!s.month && s.dueDate) {
    const d = new Date(s.dueDate);
    if (!isNaN(d.getTime())) {
      const prev = new Date(d.getFullYear(), d.getMonth() - 1, 1);
      s.month = prev.getFullYear() + '-' + pad2(prev.getMonth() + 1);
    }
  }
  return s;
}

function parseBocLines(lines, year) {
  const out = [];
  let hdr = lines.findIndex((l) => /人民币交易明细|RMB Transaction Detail/.test(l));
  if (hdr < 0) hdr = 0;
  let i = hdr;
  // 明细块：交易日 / 记账日 / 卡尾 / 描述[ / 噪声(国家码/页眉) ] / 金额。
  // 金额在块内倒数方向找「纯数字金额行」，描述取卡尾之后到金额之前的中文/商户文本。
  const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s.trim());
  const isMoney = (s) => /^([\d,]+\.\d{2})$/.test(s.trim());
  while (i < lines.length) {
    if (!isDate(lines[i])) { i++; continue; }
    if (!isDate(lines[i + 1] || '')) { i++; continue; }
    const dateStr = lines[i].trim();
    // 在接下来 8 行内找卡尾、金额、描述
    let cardTail = '', desc = '', amountLine = '', end = i + 2;
    for (let j = i + 2; j < Math.min(lines.length, i + 9); j++) {
      const s = String(lines[j]).trim();
      if (!s) continue;
      if (/^\d{4}$/.test(s) && !cardTail) { cardTail = s; continue; }
      if (isDate(s)) break; // 下一笔开始
      if (isMoney(s)) { amountLine = s; end = j + 1; break; }
      if (/^(?:第\s*\d+\s*页|\d+\s*页(?:\/共.*)?|[A-Z]{2})$/.test(s)) continue; // 页码/国家码
      if (!desc) desc = s;
    }
    const am = isMoney(amountLine) ? amountLine : '';
    if (cardTail && desc && am) {
      const cents = toCents(am);
      if (cents != null && cents !== 0) {
        out.push({
          date: dateStr, amount: Math.abs(centsToYuan(cents)),
          desc: desc.slice(0, 60), refund: cents < 0, signed: centsToYuan(cents),
        });
      }
      i = end;
      continue;
    }
    i++;
  }
  return out;
}

/* ---------- 银行账单模板注册表 ---------- */
/* 每家银行在一个模板里声明四件事：发件人、版式特征、解析入口、摘要清洗规则。
 * 解析分派与消费明细清洗都从这张表读——同一份摘要在不同银行的噪声不同
 * （招行有 CN 国家码和 004-024 商家序号、中行有页码），只有对应模板才知道该去什么，
 * 避免通用规则在银行间串台。新增银行只需加一条模板，不改解析/清洗骨架。
 *
 * 匹配条件：发件人命中 + 版式特征命中，两个都满足才用专用解析器；
 * 否则回退通用解析，保证同一家银行的旧版/简版邮件不会落进专用分支解析出 0 条。
 */
const BILL_TEMPLATES = [
  {
    bank: '广发银行',
    from: /cgbchina\.com\.cn/i,
    // 文件导入没有真实发件人：用样本地址让「发件人+版式」双命中仍能走专用解析
    sampleFrom: 'creditcard@cgbchina.com.cn',
    // 兼容：旧版「本期账单金额」、双账户版「当期账单金额」、
    // 以及 2024 纵向版表头「卡号末四位」独占一行（后有「本期账单金额」行）。
    format: (body) => /卡号末四位\s*(?:本期|当期)账单金额/.test(body)
      || (/^卡号末四位\s*$/m.test(body) && /（尊享分期账户）/.test(body)),
    // 解析时已剥掉 (消费)/(还款) 类型标签，这里兜底去残留类型前缀与货币单位
    clean: (s) => s.replace(/^\(?(?:消费|还款|退款|返还)\)?\s*/, '')
      .replace(/\s+(?:人民币|美元|港币)$/, '').trim(),
    parse: (ctx) => {
      const sum = parseCgbSummary(ctx.lines);
      const r = ctx.result;
      r.amount = sum.amount;
      r.cardTail = sum.cardTail || extractCardTail(ctx.all);
      r.dueDate = sum.dueDate;
      r.statementDate = sum.statementDate;
      r.month = sum.month;
      r.bank = '广发银行';
      // 双账户版明细是纵向 6 行块，旧版是横向一行一笔 —— 两路都取，按 date+amount+desc 去重。
      const txns = parseCgbLines(ctx.lines).concat(parseCgbVerticalLines(ctx.lines));
      const seen = new Set();
      r.txns = txns.filter((t) => {
        const key = t.date + '|' + t.amount + '|' + t.desc;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      r.reason = r.amount == null ? '广发账单未识别到本期账单金额' : '';
      r.ok = r.amount != null;
    },
  },
  {
    bank: '招商银行',
    from: /cmbchina\.com/i,
    sampleFrom: 'ccsvc@message.cmbchina.com',
    format: (body) => (/^交易日\s*$/m.test(body) && /交易摘要/.test(body) && /卡号末四位/.test(body))
      // 旧版（2018 年）极简账单无「交易日/交易摘要」表头，只有裸 ￥ 金额行，
      // 也归招行专用解析，避免走通用逻辑从说明文字里误取金额。
      // 注意：不能用「￥金额 + 年月」这种宽条件，会把普通纯文本账单误捕获。
      // 旧版独有特征：主题带「电子账单YYYY年M月」，或正文有账单周期区间 YYYY/MM/DD-YYYY/MM/DD。
      || /\d{4}\/\d{1,2}\/\d{1,2}\s*[-~]\s*\d{4}\/\d{1,2}\/\d{1,2}/.test(body),
    // 招行摘要带国家码后缀（CN）与商家序号（004-024），通用清洗认不出 3-3 格式
    clean: (s) => s.replace(/\s+[A-Z]{2}$/, '').replace(/\s+\d{3}-\d{3}$/, '').trim(),
    parse: (ctx) => {
      const r = ctx.result;
      const legacy = !/^交易日\s*$/m.test(ctx.all.join('\n'));
      // 明细日期只有 MMDD，年份取自账单月份
      let year = ctx.defaultYear;
      for (const line of ctx.all) {
        // 招行新版正文：「您2022年04月信用卡账单已出， 最后还款日(Payment Due Date) 04月24日」
        // ——「已出，」后带空格、「最后还款日」后带英文括号，旧正则要求紧连故漏匹配。
        const m = /(\d{4})年(\d{1,2})月信用卡账单已出[，,]\s*最后还款日[^\d]*?(\d{1,2})月(\d{1,2})日/.exec(line);
        if (m) {
          r.month = m[1] + '-' + pad2(m[2]);
          r.dueDate = m[1] + '-' + pad2(m[3]) + '-' + pad2(m[4]);
          r.statementDate = '';
          year = Number(m[1]);
          break;
        }
      }
      const cmbMeta = {};
      if (legacy) {
        // 旧版极简账单：主题「招商银行信用卡电子账单2018年7月」给出年月，正文无账单周期句。
        const sm = /(\d{4})年(\d{1,2})月/.exec(ctx.result.subject || '');
        if (sm) { r.month = sm[1] + '-' + pad2(sm[2]); year = Number(sm[1]); }
        // 部分旧版主题无年月（「招商银行信用卡电子账单」），从正文账单周期取：
        // 「2018/06/07-2018/07/06」——周期结束月即账单月。
        if (!r.month) {
          for (const line of ctx.all) {
            const pm = /(\d{4})\/(\d{1,2})\/\d{1,2}\s*[-~]\s*\d{4}\/(\d{1,2})\/\d{1,2}/.exec(line);
            if (pm) { r.month = pm[1] + '-' + pad2(pm[3]); year = Number(pm[1]); break; }
          }
        }
        r.txns = parseCmbLines(ctx.lines, year, cmbMeta, { noHeader: true });
        // 旧版金额：正文前几个 ￥ 值依次为本期应还/最低还款/本期应还，取第一个。
        for (const line of ctx.all) {
          const m = /^[￥¥]\s*([\d,]+\.\d{2})$/.exec(line.trim());
          if (m) { r.amount = centsToYuan(toCents(m[1])); break; }
        }
      } else {
        r.txns = parseCmbLines(ctx.lines, year, cmbMeta);
      }
      // 金额：先同行冒号，再跨行标签下一行（两种版式都存在）
      // legacy 分支已取到金额时不再覆盖，避免说明文字里的「本期应还金额」误取值。
      for (let i = 0; r.amount == null && i < ctx.all.length; i++) {
        if (/本期应还金额|本期还款总额/.test(ctx.all[i])) {
          const inline = firstStrictAmount(valueAfterLabel(ctx.all[i], '本期应还金额'))
            || firstStrictAmount(valueAfterLabel(ctx.all[i], '本期还款总额'));
          if (inline != null && inline > 0) { r.amount = centsToYuan(inline); break; }
          for (let j = i + 1; j <= Math.min(ctx.all.length - 1, i + 3); j++) {
            const c = firstStrictAmount(ctx.all[j]);
            if (c != null && c > 0) { r.amount = centsToYuan(c); break; }
          }
          if (r.amount != null) break;
        }
      }
      r.cardTail = extractCardTail(ctx.all) || (cmbMeta.cardTail || '');
      r.bank = '招商银行';
      r.reason = r.amount == null ? '招行账单未识别到本期应还金额' : '';
      r.ok = r.amount != null;
    },
  },
  {
    bank: '中国银行',
    // 中行账单有两个发件域名：bill@boc.cn 与 PersonalService@bank-of-china.com
    from: /boc\.cn|bankofchina|bank-of-china/i,
    sampleFrom: 'bill@boc.cn',
    // 合并账单 HTML 版：有「欠款/DEBT」与「人民币交易明细」，走专用解析；
    // 其余（含 PDF 附件场景）保持 format=true，仅贡献清洗规则，由 parseBillPdf 处理。
    // 合并账单有两种金额落点：「欠款/DEBT X.XX」或「本期应还款额」块后的金额（可能为 0.00）。
    format: (body) => /人民币交易明细|RMB Transaction Detail/.test(body)
      && (/DEBT/.test(body) || /本期应还款额/.test(body)),
    parse: (ctx) => {
      const r = ctx.result;
      const s = parseBocSummary(ctx.all, ctx.defaultYear);
      r.amount = s.amount;
      r.month = s.month;
      r.dueDate = s.dueDate;
      r.statementDate = s.statementDate;
      r.cardTail = s.cardTail || extractCardTail(ctx.all);
      r.txns = parseBocLines(ctx.lines, r.month ? Number(r.month.slice(0, 4)) : ctx.defaultYear);
      r.bank = '中国银行';
      r.reason = r.amount == null ? '中行账单未识别到欠款金额' : '';
      r.ok = r.amount != null;
    },
    // 中行 PDF 明细可能残留页码，通用规则已覆盖，这里去掉交易地金额残留
    clean: (s) => s.replace(/\s+\d+\s*(?:\/\s*共?\s*\d+\s*页?|页(?:\s*\/\s*共?\s*\d+\s*页?)?)$/, '').trim(),
  },
  {
    bank: '中国工商银行',
    from: /icbc/i,
    // 文件导入没有发件人，用样本地址让「发件人 + 版式」双命中仍生效
    sampleFrom: 'bill@icbc.com.cn',
    // 工行账单正文只有一句「请查收」，要素全在 PDF：需还款明细表头 + X/RMB 金额 + 账单周期
    format: (body) => /应还款额/.test(body) && /\/RMB/.test(body) && /账单周期|对账单生成日/.test(body),
    // PDF 明细聚合后 desc 会残留记账日与交易金额行，去掉这两类噪声
    clean: (s) => s.replace(/^\d{4}-\d{2}-\d{2}\s*/, '')
      .replace(/\s+[\d,]+\.\d{2}\/RMB(?:\([^)]*\))?$/, '').trim(),
    parse: (ctx) => parseIcbcPdf(ctx.all, ctx.result, ctx.defaultYear),
  },
  {
    bank: '中信银行',
    from: /citicbank|citic/i,
    // 文件导入没有真实发件人：用样本地址让「发件人+版式」双命中仍能走专用解析
    sampleFrom: 'bill@citicbank.com',
    // 中信年度账单正文只有「请查收」，要素全在 PDF；模板 format 只用于邮件正文兜底。
    format: (body) => /账单日/.test(body) && /本期应还/.test(body),
    clean: (s) => s.replace(/^主卡[：:].*$/, '').trim(),
    parse: (ctx) => parseCiticPdf(ctx.all, ctx.result),
  },
];

/* 按发件人 + 版式特征匹配模板；未命中专用模板时返回 null，走通用解析 */
function matchBillTemplate(mail, bodyText) {
  const from = String((mail && mail.from) || '');
  for (const t of BILL_TEMPLATES) {
    if (t.from && t.from.test(from) && t.format(bodyText)) return t;
  }
  return null;
}

/* 按银行取模板的专属清洗规则；未注册银行返回恒等清洗 */
function cleanerForBank(bank) {
  const t = BILL_TEMPLATES.find((x) => x.bank === bank);
  return t && t.clean ? t.clean : (s) => s;
}

/* 文件导入没有真实发件人，取模板样本地址构造虚拟 mail，
 * 让「发件人 + 版式」双命中规则在上传场景依然生效；未注册银行返回空串走通用解析。 */
function bankSampleFrom(bank) {
  const t = BILL_TEMPLATES.find((x) => x.bank === bank && x.sampleFrom);
  return t ? t.sampleFrom : '';
}

/* ---------- 主解析入口 ---------- */

/* 解析一封账单邮件。
 * mail: {subject, from, text, html, date}
 * 返回 {ok, amount, month, statementDate, dueDate, cardTail, txns[], bank, subject, reason}
 *   ok=false 时 reason 说明失败原因，amount 为 null 表示未取到总额。
 */
function parseBillMail(mail, opts) {
  const o = opts || {};
  const defaultYear = o.defaultYear || (new Date().getFullYear());
  const htmlLines = htmlToLines(mail && mail.html);
  const textLines = textToLines(mail && mail.text);
  // 优先用 HTML 表格行（信息更规整），无 HTML 时用纯文本
  const lines = htmlLines.length ? htmlLines : textLines;
  // 汇总类标签在两路里都找（HTML 行与纯文本行结构不同，任一命中即可）；
  // 明细行只从主路取，并按内容去重，避免同一笔消费被算两次。
  const all = lines.concat(textLines);

  const result = {
    ok: false, amount: null, month: '', statementDate: '', dueDate: '',
    cardTail: '', txns: [], bank: '', subject: (mail && mail.subject) || '',
    reason: '', source: htmlLines.length ? 'html' : 'text',
  };

  if (!all.length) { result.reason = '邮件正文为空'; return result; }

  // 按模板分派：发件人 + 版式特征双命中才走专用解析器，否则回退通用逻辑。
  // 模板定义在 BILL_TEMPLATES，新增银行只需加一条模板，不改这里。
  const bodyText = all.join('\n');
  const tpl = matchBillTemplate(mail, bodyText);
  if (tpl && tpl.parse) {
    tpl.parse({ lines, all, result, defaultYear });
    return result;
  }

  // ① 金额
  for (const rule of AMOUNT_RULES) {
    for (const label of rule.labels) {
      for (const line of all) {
        if (line.indexOf(label) < 0) continue;
        const v = valueAfterLabel(line, label);
        const cents = firstAmount(v);
        if (cents != null && cents > 0) {
          result[rule.key] = centsToYuan(cents);
          break;
        }
      }
      if (result[rule.key] != null) break;
    }
    if (result[rule.key] != null) break;
  }

  // ② 日期
  for (const rule of DATE_RULES) {
    for (const label of rule.labels) {
      for (const line of all) {
        if (line.indexOf(label) < 0) continue;
        const v = valueAfterLabel(line, label);
        const d = firstDate(v, defaultYear);
        if (d) { result[rule.key] = d; break; }
      }
      if (result[rule.key]) break;
    }
  }

  // ③ 卡号尾号（排除还款储蓄账户里的掩码尾号）
  const joined = all.join('\n');
  result.cardTail = extractCardTail(all);

  // ④ 账单月份：优先用出账日推导；无出账日则用到期还款日所在月的上一月
  if (result.statementDate) {
    result.month = monthOf(result.statementDate);
  } else if (result.dueDate) {
    const d = new Date(result.dueDate);
    if (!isNaN(d.getTime())) {
      // 到期日通常在次月 → 账单月为上月
      const prev = new Date(d.getFullYear(), d.getMonth() - 1, 1);
      result.month = prev.getFullYear() + '-' + pad2(prev.getMonth() + 1);
    }
  }

  // ⑤ 银行：从发件人域名或主题推断
  result.bank = guessBank(mail, joined);

  // ⑥ 逐笔消费明细：只从主路（lines）取，并按「日期+金额+摘要」去重
  const seenTxn = new Set();
  for (const line of lines) {
    if (!isTxnLine(line)) continue;
    const t = parseTxnLine(line, defaultYear);
    if (!t) continue;
    const key = t.date + '|' + t.amount + '|' + t.desc;
    if (seenTxn.has(key)) continue;
    seenTxn.add(key);
    result.txns.push(t);
  }

  if (result.amount == null) {
    result.reason = '未识别到账单金额（需补充该银行的标签规则）';
    return result;
  }
  result.ok = true;
  return result;
}

/* 推断发卡行：从发件人域名（.com.cn 之类）关键词 + 主题关键词。
 * 常见域名：cmbchina.com（招行）、bankcomm.com（交行）、abchina.com（农行）、
 *           ccb.com（建行）、icbc.com.cn（工行）、boc.cn（中行）、citicbank.com（中信）。
 */
const BANK_HINTS = [
  { bank: '招商银行', re: /cmbchina|cmb\.com|cmbchina\.com/i },
  { bank: '交通银行', re: /bankcomm|commbank/i },
  { bank: '农业银行', re: /abchina|abc\.com/i },
  { bank: '中国工商银行', re: /icbc/i },
  { bank: '中国建设银行', re: /ccb\.com|ccbchina/i },
  { bank: '中国银行', re: /boc\.cn|bankofchina|bank-of-china/i },
  { bank: '中信银行', re: /citicbank|citic/i },
  { bank: '浦发银行', re: /spdb\.com|spdb/i },
  { bank: '兴业银行', re: /cib\.com\.cn|cibbank/i },
  { bank: '光大银行', re: /cebbank|ebank/i },
  { bank: '平安银行', re: /pingan/i },
  { bank: '广发银行', re: /gdb\.com\.cn|cgb/i },
  { bank: '民生银行', re: /cmbc\.com\.cn|cmbchina?bank/i },
];

function guessBank(mail, body) {
  const from = String((mail && mail.from) || '');
  const subject = String((mail && mail.subject) || '');
  const hay = from + '\n' + subject;
  for (const h of BANK_HINTS) {
    if (h.re.test(hay)) return h.bank;
  }
  // 主题里直接带银行名
  for (const h of BANK_HINTS) {
    if (subject.indexOf(h.bank) >= 0) return h.bank;
  }
  return '';
}

/* ---------- PDF 附件账单解析 ---------- */

const pdftext = require('./pdftext');

/* 严格金额：先剔除日期，避免把 "2026-12-13" 里的 2026 当成金额。
 * 优先匹配两位小数（账单金额的标准写法），避免整数金额误取年份。 */
function firstStrictAmount(text) {
  if (!text) return null;
  const t = String(text)
    .replace(/\d{4}\s*[年\-/.]\s*\d{1,2}\s*[月\-/.]\s*\d{1,2}\s*日?/g, ' ')
    .replace(/\d{1,2}\s*月\s*\d{1,2}\s*日/g, ' ');
  const m = /[￥$€£¥]?\s*(\d{1,3}(?:,\d{3})+|\d+)\.\d{2}\s*[元圆]?/.exec(t)
    || /[￥$€£¥]\s*(\d{1,3}(?:,\d{3})+|\d+)\s*[元圆]?/.exec(t);
  if (!m) return null;
  return toCents(m[0]);
}

/* 跨行取值：PDF 版式里标签与值常分行（「到期还款日」独占一行，下一行才是日期）。
 * 从标签行往后最多 lookahead 行，用 extractor 取第一个有效值。 */
function valueFromLines(lines, label, lookahead, extractor) {
  const idx = lines.findIndex((l) => l.indexOf(label) >= 0);
  if (idx < 0) return null;
  for (let i = idx; i <= Math.min(lines.length - 1, idx + lookahead); i++) {
    const v = extractor(lines[i]);
    if (v) return v;
  }
  return null;
}

/* PDF 明细聚合：中行账单把交易日/记账日/卡尾/摘要/金额拆成多行，
 * 以交易日为界把连续行聚成一条记录。金额取该记录里最后一个严格金额。 */
function parsePdfTxns(lines) {
  const out = [];
  let cur = null;
  // 账单汇总区也有 YYYY-MM-DD（账单日/还款日），必须从明细表头之后才开始聚合，
  // 否则会把汇总区误当成一笔交易。
  const hdr = lines.findIndex((l) => /^(交易日|Transaction Date)\b/.test(l.trim()));
  const start = hdr >= 0 ? hdr : 0;
  const flush = () => {
    if (!cur) return;
    const parts = cur.parts.slice();
    let amount = null;
    let moneyIdx = -1;
    for (let i = parts.length - 1; i >= 0; i--) {
      const c = firstStrictAmount(parts[i]);
      if (c != null) { amount = Math.abs(centsToYuan(c)); moneyIdx = i; break; }
    }
    if (amount != null && moneyIdx >= 0) parts.splice(moneyIdx, 1);
    const desc = parts.join(' ').replace(/\s+/g, ' ').trim();
    // 「银联转账（云闪付）」等是存入/还款，不是消费，标记 refund 让调用方跳过
    if (amount != null && desc) {
      const refund = /转账|还款|存入|退款|返还|冲正/.test(desc);
      out.push({ date: cur.date, amount, desc: desc.slice(0, 60), refund, signed: refund ? amount : -amount });
    }
    cur = null;
  };
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    const d = /^(\d{4}-\d{2}-\d{2})\s*$/.exec(line);
    if (d) { flush(); cur = { date: d[1], parts: [] }; continue; }
    if (!cur) continue;
    if (/^\d{4}$/.test(line.trim())) continue; // 卡号后四位
    if (/^\d+\s*页$/.test(line.trim())) continue; // 页脚
    cur.parts.push(line);
  }
  flush();
  return out;
}

/* 清洗邮件解析出的消费明细，供「消费记录」页统一呈现。
 *
 * 为什么要单独清洗：账单原文来自 PDF/HTML，摘要里常混入卡尾号、金额残留、
 * 页码、空白等噪声；直接写进消费记录会让备注脏、渠道/分类全是「其他」，
 * 用户看到的和银行 App 里的对不上。这里只做**无歧义**的归一化，
 * 推断不了就保留「其他」，不猜错（宁可粗略，不可错配）。
 *
 * 入参 t：{date, amount, desc, refund, signed}
 * 返回 {date, amount, note, channel, category, source:'mail'}，保持原字段不丢失。
 */
const CATEGORY_HINTS = [
  ['餐饮', /餐饮|餐厅|饭店|快餐|咖啡|奶茶|美团|饿了么|外卖|小吃|食堂/],
  ['超市', /超市|商场|便利店|永辉|华润万家|沃尔玛|山姆|盒马|屈臣氏/],
  ['加油', /加油|石油|石化|油站|充电/],
  ['交通', /打车|地铁|公交|高铁|铁路|航空|机票|滴滴|出行|停车|过路费/],
  ['购物', /购物|电商|淘宝|京东|拼多多|服饰|鞋|数码|家电|Amazon/],
  ['旅行', /酒店|旅行|旅游|民宿|景区|签证/],
  ['娱乐', /电影|影院|游戏|KTV|娱乐|视频会员|音乐/],
  ['医疗', /医院|药店|医疗|挂号|体检|诊所/],
  ['教育', /学校|学费|培训|教育|考试|书店/],
];
const CHANNEL_HINTS = [
  ['云闪付线上', /云闪付.*线上|线上.*云闪付/],
  ['云闪付线下', /云闪付.*线下|线下.*云闪付|银联二维码/],
  ['微信支付', /微信支付|微信/],
  ['支付宝支付', /支付宝/],
  ['京东支付', /京东支付|京东白条/],
  ['美团支付', /美团支付/],
  ['POS机刷卡', /POS|刷卡|消费回单/],
];

function cleanMailTxn(t, bank) {
  // 先按银行模板做专属清洗（如招行去 CN 国家码与商家序号），再走通用去噪。
  // 顺序很重要：专属规则处理银行特有的噪声形态，通用规则处理各银行共有的卡尾/页码。
  const raw = cleanerForBank(String(bank || ''))(String((t && t.desc) || '').trim());
  // 去噪：连续空白折叠、去掉卡尾号残留（4 位以上纯数字）、去掉页码/页脚
  let note = raw
    .replace(/\s+/g, ' ')
    // 卡号残留：完整卡号（4 位一组）或掩码尾号（**** 3305 / **** **** 3305）
    .replace(/(?:\*\s*\*\s*\*\s*\*\s*)+\d{4}(?=\s|$)/g, '')
    .replace(/(?:^|\s)\d{4}(?:\s\d{4}){1,3}(?=\s|$)/g, '')
    .replace(/(?:^|\s)第?\s*\d+\s*页(?:\/共?\s*\d+\s*页?)?(?=\s|$)/g, '')
    .replace(/(?:^|\s)\d+\s*页(?=\s|$)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  let channel = '其他';
  let category = '其他';
  for (const [name, re] of CHANNEL_HINTS) { if (re.test(raw)) { channel = name; break; } }
  for (const [name, re] of CATEGORY_HINTS) { if (re.test(raw)) { category = name; break; } }
  return {
    date: String((t && t.date) || ''),
    amount: Math.abs(Number((t && t.amount) || 0)),
    note: note.slice(0, 60),
    channel, category,
    source: 'mail',
    refund: !!(t && t.refund),
  };
}

/* 工行 PDF：需还款明细表头后按「金额/RMB」顺序给出应还款额、最低还款额；
 * 明细区每个单元格独占一行，复用 parsePdfTxns 的日期分块聚合。 */
function parseIcbcPdf(lines, result, defaultYear) {
  const hdr = lines.findIndex((l) => /^应还款额\s*$/.test(String(l).trim()));
  if (hdr >= 0) {
    const end = lines.findIndex((l, i) => i > hdr && /交易汇总|人民币交易明细/.test(l));
    const money = lines.slice(hdr + 1, end >= 0 ? end : hdr + 20)
      .map((l) => /^\s*([\d,]+\.\d{2})\/RMB\s*$/.exec(l))
      .filter(Boolean)
      .map((m) => centsToYuan(toCents(m[1])));
    result.amount = money.length ? money[0] : null;
    result.minimumPayment = money.length > 1 ? money[1] : null;
  }
  const genIdx = lines.findIndex((l) => /对账单生成日/.test(l));
  if (genIdx >= 0) {
    result.statementDate = toDateStr(lines[genIdx], defaultYear) || '';
    result.month = monthOf(result.statementDate);
  }
  const dueIdx = lines.findIndex((l) => /到期还款日/.test(l));
  if (dueIdx >= 0) {
    for (let i = dueIdx; i <= Math.min(lines.length - 1, dueIdx + 2); i++) {
      const d = toDateStr(lines[i], defaultYear);
      if (d) { result.dueDate = d; break; }
    }
  }
  const cardLine = lines.find((l) => /^\d{4}\s*牡丹/.test(String(l).trim()));
  result.cardTail = cardLine ? String(cardLine).trim().slice(0, 4) : extractCardTail(lines);
  result.bank = '中国工商银行';
  result.txns = parsePdfTxns(lines);
  result.reason = result.amount == null ? '工行账单未识别到应还款额' : '';
  result.ok = result.amount != null;
}

/* 中信账单日期：2023 版是 2023-01-31，2024 版是 20231220，统一成 YYYY-MM-DD。 */
function citicDate(s) {
  const t = String(s || '').trim();
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(t);
  if (m) return m[1] + '-' + pad2(m[2]) + '-' + pad2(m[3]);
  m = /^(\d{4})(\d{2})(\d{2})$/.exec(t);
  if (m) return m[1] + '-' + m[2] + '-' + m[3];
  return '';
}

/* 中信旧卡换新卡：年度账单同一账户会同时出现旧卡 0813/8953 与新卡 9120，
 * 不归一会把一个账户的账单拆成多张卡。历史账单统一按新卡归集。
 * 0813 必须写成字符串键：数字字面量前导 0 在严格模式下是非法八进制。 */
const CITIC_TAIL_ALIAS = { 8953: '9120', '0813': '9120' };
function normalizeCiticTail(t) {
  const s = String(t || '').replace(/\D/g, '').slice(-4);
  return CITIC_TAIL_ALIAS[s] || s;
}

/* 中信交易明细是纵向块：交易日 / 记账日 / 卡尾 / 描述(可跨行) / 币种 / 金额 / 币种 / 金额。
 * 只认「日期 + 日期 + 4 位卡尾」这个起点，避免把账单头部的金额或说明文字当交易。
 * 负数按退款标记（含「还款」的由 applyParsed 二次识别后排除）。 */
function parseCiticTxns(seg) {
  const txns = [];
  const seen = new Set();
  const CUR = /^(?:RMB|CNY|USD|HKD)\s*$/;
  for (let i = 0; i < seg.length; i++) {
    const d = citicDate(seg[i]);
    if (!d || !citicDate(seg[i + 1]) || !/^\d{4}$/.test(String(seg[i + 2] || '').trim())) continue;
    let j = i + 3;
    const desc = [];
    while (j < seg.length && j - i < 20 && !CUR.test(String(seg[j]).trim())) {
      desc.push(String(seg[j]).trim());
      j++;
    }
    if (j >= seg.length || j - i >= 20 || !CUR.test(String(seg[j]).trim())) continue;
    // 2021 版大额金额带千分位逗号（4,579.60），不去逗号会整行漏掉
    const am = /^(-?[\d,]+\.\d{2})$/.exec(String(seg[j + 1] || '').trim());
    if (!am) continue;
    const amount = Number(am[1].replace(/,/g, ''));
    const note = desc.join('').trim();
    const key = d + '|' + Math.abs(amount) + '|' + note;
    if (seen.has(key)) continue;
    seen.add(key);
    txns.push({ date: d, amount: Math.abs(amount), refund: amount < 0, desc: note });
    i = j + 1;
  }
  return txns;
}

/* 中信年度账单：一份 PDF 含全年 11~12 期，每期都有账单日 / 到期日 / 应还款额 / 独立明细。
 * 文本必须由 pdftext.extractLinesByFont 按字体分别解码 —— 多套 CMap 合并会串字。
 * 每期作为独立 period 返回，applyParsed 逐期生成账单与流水；主字段取最新一期。 */
function parseCiticPdf(lines, result) {
  const starts = [];
  lines.forEach((l, i) => { if (String(l).trim() === '账单日') starts.push(i); });
  if (!starts.length) {
    result.reason = '中信账单未识别到账单日';
    return;
  }
  const periods = [];
  for (let k = 0; k < starts.length; k++) {
    const seg = lines.slice(starts[k], k + 1 < starts.length ? starts[k + 1] : lines.length);
    const head = seg.slice(0, 60);

    // 账单日取头部第一个日期；到期日优先用「到期还款日：2023年01月31日」整行，
    // 2023 版标签与值分离，2024 版才有独立 YYYY-MM-DD 行，兜底取第二个日期。
    const dates = [];
    for (const l of head) {
      const d = citicDate(l);
      if (d && dates.indexOf(d) < 0) dates.push(d);
    }
    let due = '';
    for (const l of head) {
      const m = /到期还款日[：:]\s*(\d{4})年(\d{1,2})月(\d{1,2})日/.exec(String(l));
      if (m) { due = m[1] + '-' + pad2(m[2]) + '-' + pad2(m[3]); break; }
    }

    // 头部前两个严格金额依次为「本期应还款总额」「本期最低还款额」；
    // 两种版式标签与值的间距不同，但顺序一致，按值取比按标签跨行找更稳。
    // 2021 版会写 4,579.60，金额正则必须容忍千分位逗号。
    const money = [];
    for (const l of head) {
      const m = /^(-?[\d,]+\.\d{2})$/.exec(String(l).trim());
      if (m) money.push(Number(m[1].replace(/,/g, '')));
    }

    // 卡号行形如 6229-19**-****-9120 / 6229-19-****-**9120：含掩码且以 4 位结尾。
    let cardTail = '';
    for (const l of head) {
      const t = String(l).trim();
      if (/\*{2,}/.test(t) && /\d{4}\s*$/.test(t)) { cardTail = t.slice(-4); break; }
    }

    periods.push({
      statementDate: dates[0] || '',
      dueDate: due || dates[1] || '',
      amount: money.length ? money[0] : null,
      minimumPayment: money.length > 1 ? money[1] : null,
      month: monthOf(dates[0] || ''),
      cardTail: normalizeCiticTail(cardTail),
      txns: parseCiticTxns(seg),
    });
  }
  const last = periods[periods.length - 1];
  result.amount = last ? last.amount : null;
  result.month = last ? last.month : '';
  result.statementDate = last ? last.statementDate : '';
  result.dueDate = last ? last.dueDate : '';
  result.cardTail = last ? last.cardTail : '';
  result.minimumPayment = last ? last.minimumPayment : null;
  // 明细只放在 periods 里：若同时塞进 result.txns，applyParsed 会把最新一期再入一遍。
  result.txns = [];
  result.periods = periods;
  result.bank = '中信银行';
  result.reason = result.amount == null ? '中信账单未识别到应还款总额' : '';
  result.ok = result.amount != null;
}

/* 解析 PDF 附件账单。
 * buf: PDF 字节；opts.mail: 原邮件，用于推断银行（发件人/主题）。
 * 返回结构与 parseBillMail 一致，source 标记为 'pdf'。 */
function parseBillPdf(buf, opts) {
  const o = opts || {};
  const mail = o.mail || {};
  const defaultYear = o.defaultYear || new Date().getFullYear();
  const lines = pdftext.extractLines(buf);
  const result = {
    ok: false, amount: null, month: '', statementDate: '', dueDate: '',
    cardTail: '', txns: [], bank: '', subject: String(mail.subject || ''),
    reason: '', source: 'pdf',
  };
  if (!lines.length) { result.reason = 'PDF 无可提取文字（可能是扫描版）'; return result; }

  const joined = lines.join('\n');
  // 中行合并账单 PDF：金额在「欠款/DEBT X.XX」，明细是纵向 5 行块，
  // 与 HTML 正文同结构 —— 共用 parseBocSummary/parseBocLines。
  if (lines.some((l) => /DEBT/.test(l))) {
    const s = parseBocSummary(lines, defaultYear);
    result.amount = s.amount;
    result.month = s.month;
    result.dueDate = s.dueDate;
    result.statementDate = s.statementDate;
    result.cardTail = s.cardTail || extractCardTail(lines);
    result.bank = '中国银行';
    result.txns = parseBocLines(lines, s.month ? Number(s.month.slice(0, 4)) : defaultYear);
    if (result.amount == null) {
      result.reason = 'PDF 中未识别到中行欠款金额';
      return result;
    }
    result.ok = true;
    return result;
  }
  // 工行：发件人 + 版式双命中（文件导入用模板 sampleFrom 构造虚拟发件人）
  const icbcTpl = BILL_TEMPLATES.find((t) => t.bank === '中国工商银行');
  if (icbcTpl && icbcTpl.from.test(String(mail.from || '')) && icbcTpl.format(joined)) {
    icbcTpl.parse({ all: lines, result, defaultYear });
    return result;
  }
  // 中信年度账单：通用提取器会因多套字体 CMap 串字，必须按字体分别解码。
  // 文件导入时 subject 是文件名（含「中信」）、from 是模板 sampleFrom，二者都能命中。
  if (/citic/i.test(String(mail.from || '')) || /中信/.test(String(mail.subject || ''))) {
    const clines = pdftext.extractLinesByFont(buf);
    const ctext = clines.join('\n');
    if (/账单日/.test(ctext) && /本期应还款总额/.test(ctext)) {
      const citicTpl = BILL_TEMPLATES.find((t) => t.bank === '中信银行');
      if (citicTpl) citicTpl.parse({ all: clines, lines: clines, result, defaultYear });
      return result;
    }
  }

  const rawAmount = valueFromLines(lines, '本期人民币欠款总计', 10, firstStrictAmount)
    || valueFromLines(lines, '本期应还', 10, firstStrictAmount)
    || valueFromLines(lines, '账单金额', 10, firstStrictAmount);
  // firstStrictAmount 返回「分」，对外必须与 parseBillMail 一致返回「元」
  result.amount = rawAmount != null ? centsToYuan(rawAmount) : null;

  // 到期还款日与账单日的值在标签块之后按固定顺序排列：第 1 个日期给还款日，第 2 个给出账日。
  // 若分别各自「往后找第一个日期」，账单日会错拿到还款日的值。
  const dateIdx = lines.findIndex((l) => l.indexOf('到期还款日') >= 0);
  const dates = [];
  for (let i = Math.max(0, dateIdx); i < Math.min(lines.length, dateIdx + 14); i++) {
    const d = firstDate(lines[i], defaultYear);
    if (d && dates.indexOf(d) < 0) dates.push(d);
  }
  result.dueDate = dates[0] || '';
  result.statementDate = dates[1] || '';

  // 卡尾同样排除还款储蓄账户语境（与 parseBillMail 共用规则）
  result.cardTail = extractCardTail(lines);
  if (result.statementDate) {
    result.month = monthOf(result.statementDate);
  } else if (result.dueDate) {
    const d = new Date(result.dueDate);
    if (!isNaN(d.getTime())) {
      const prev = new Date(d.getFullYear(), d.getMonth() - 1, 1);
      result.month = prev.getFullYear() + '-' + pad2(prev.getMonth() + 1);
    }
  }
  result.bank = guessBank(mail, joined);
  result.txns = parsePdfTxns(lines);

  if (result.amount == null) { result.reason = 'PDF 中未识别到账单金额（需补充标签规则）'; return result; }
  result.ok = true;
  return result;
}

module.exports = {
  parseBillMail, parseBillPdf, htmlToLines, textToLines, toCents, centsToYuan, toDateStr,
  parseTxnLine, isTxnLine, guessBank, valueAfterLabel, firstAmount, firstDate,
  firstStrictAmount, parsePdfTxns, cleanMailTxn, extractCardTail,
  parseCgbLines, parseCgbSummary, parseCmbLines,
  BILL_TEMPLATES, matchBillTemplate, cleanerForBank, bankSampleFrom,
  AMOUNT_RULES, DATE_RULES, CARD_TAIL_RULES, BANK_HINTS,
};

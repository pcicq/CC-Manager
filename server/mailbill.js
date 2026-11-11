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
const CARD_TAIL_RULES = [
  /尾\s*号\s*[:：]?\s*(\d{4})/,
  /(?:信用卡号|卡号|卡)\s*[:：]?\s*(?:[*＊\s]*\d{4}[*＊\s]*)*(\d{4})\b/,
  /[*＊]{2,}\s*(\d{4})\b/,
];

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

  // ③ 卡号尾号
  const joined = all.join('\n');
  for (const re of CARD_TAIL_RULES) {
    const m = re.exec(joined);
    if (m) { result.cardTail = m[1]; break; }
  }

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
  { bank: '中国银行', re: /boc\.cn|bankofchina/i },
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

module.exports = {
  parseBillMail, htmlToLines, textToLines, toCents, centsToYuan, toDateStr,
  parseTxnLine, isTxnLine, guessBank, valueAfterLabel, firstAmount, firstDate,
  AMOUNT_RULES, DATE_RULES, CARD_TAIL_RULES, BANK_HINTS,
};

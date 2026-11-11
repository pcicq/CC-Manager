'use strict';

/* 账单邮件解析器测试
 *
 * 样本为「按各行通用格式合成的邮件」，结构贴近真实银行邮件：
 *   - 纯文本版（部分银行发 text/plain）
 *   - HTML 表格版（多数银行发 HTML）
 * 收到真实样本后，在本文件补充对应用例即可。
 */

const mb = require('../server/mailbill');

let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log('  ✅ ' + name); }
  else { failed++; console.log('  ❌ ' + name + (detail ? '  → ' + detail : '')); }
}

console.log('=== 1. 金额解析（各种书写形态）===');
{
  const cases = [
    ['1,234.56', 1234.56],
    ['￥1234.56', 1234.56],
    ['1234.56元', 1234.56],
    ['1234.56 元', 1234.56],
    ['0.00', 0],
    ['88', 88],
    ['1,000,000.01', 1000000.01],
    ['-88.00', -88],
    ['(88.00)', -88],
    ['¥88.80', 88.8],
    // 4 位及以上：旧正则 \d{1,3} 会把 1299 截成 129 + 丢掉小数部分
    ['1299.00', 1299],
    ['-1299.00', -1299],
    ['123456.78', 123456.78],
    ['12,345,678.90', 12345678.9],
    ['+100.00', 100],
  ];
  for (const [input, expect] of cases) {
    const cents = mb.toCents(input);
    const got = cents == null ? null : mb.centsToYuan(cents);
    check('toCents("' + input + '") = ' + expect, got === expect, String(got));
  }
  check('非法金额返回 null', mb.toCents('abc') === null && mb.toCents('') === null);
}

console.log('');
console.log('=== 2. 日期解析（各种书写形态）===');
{
  check('2026年11月8日', mb.toDateStr('2026年11月8日') === '2026-11-08', mb.toDateStr('2026年11月8日'));
  check('2026-11-08', mb.toDateStr('2026-11-08') === '2026-11-08');
  check('2026/11/08', mb.toDateStr('2026/11/08') === '2026-11-08');
  check('11月08日（缺年份）', mb.toDateStr('11月08日', 2026) === '2026-11-08', mb.toDateStr('11月08日', 2026));
  check('空串返回空', mb.toDateStr('') === '' && mb.toDateStr(null) === '');
}

console.log('');
console.log('=== 3. 纯文本账单邮件解析 ===');
{
  const text = [
    '招商银行信用卡电子账单',
    '尊敬的客户：您本期信用卡账单已生成，详情如下：',
    '账单日期：2026年11月08日',
    '本期应还金额：￥8,640.52',
    '最低还款额：864.05',
    '到期还款日：2026年11月28日',
    '您的信用卡尾号 1234，本期账单如下：',
    '2026-11-02  星巴克咖啡  -38.00',
    '2026-11-03  京东商城  -1299.00',
    '2026-11-05  滴滴出行  -23.50',
    '2026-11-06  地铁通勤  -600.00',
    '感谢您使用招商银行信用卡。',
  ].join('\n');
  const r = mb.parseBillMail({ subject: '招商银行信用卡账单', from: 'cmb@cmbchina.com', text, html: '' });
  check('账单总额正确', r.amount === 8640.52, String(r.amount));
  check('出账日正确', r.statementDate === '2026-11-08', r.statementDate);
  check('到期还款日正确', r.dueDate === '2026-11-28', r.dueDate);
  check('账单月份正确', r.month === '2026-11', r.month);
  check('卡号尾号正确', r.cardTail === '1234', r.cardTail);
  check('识别银行为招商银行', r.bank === '招商银行', r.bank);
  check('抽取 4 笔消费', r.txns.length === 4, '实际 ' + r.txns.length + ' 笔');
  // 银行账单里支出记负数（-38.00），本项目消费金额口径为正 → 解析器取绝对值
  check('首笔消费金额正确（负数转正）', r.txns[0] && r.txns[0].amount === 38, JSON.stringify(r.txns[0]));
  check('首笔消费日期正确', r.txns[0] && r.txns[0].date === '2026-11-02', JSON.stringify(r.txns[0]));
  check('消费摘要含商家名', r.txns[0] && r.txns[0].desc.indexOf('星巴克') >= 0, JSON.stringify(r.txns[0]));
  check('解析成功', r.ok === true, r.reason);
}

console.log('');
console.log('=== 4. HTML 表格账单邮件解析 ===');
{
  const html = [
    '<html><body><table>',
    '<tr><td>交通银行信用卡账单</td></tr>',
    '<tr><td>账单日</td><td>2026-10-15</td></tr>',
    '<tr><td>本期应还金额</td><td>¥3,280.00</td></tr>',
    '<tr><td>到期还款日</td><td>2026-11-05</td></tr>',
    '<tr><td>卡号</td><td>6222 **** **** 5678</td></tr>',
    '</table>',
    '<table>',
    '<tr><td>交易日期</td><td>交易摘要</td><td>金额</td></tr>',
    '<tr><td>2026-10-10</td><td>永辉超市</td><td>-156.80</td></tr>',
    '<tr><td>2026-10-12</td><td>中石化加油</td><td>-400.00</td></tr>',
    '</table>',
    '</body></html>',
  ].join('');
  const r = mb.parseBillMail({ subject: '交通银行信用卡账单', from: 'noreply@bankcomm.com', text: '', html });
  check('账单总额正确', r.amount === 3280, String(r.amount));
  check('出账日正确', r.statementDate === '2026-10-15', r.statementDate);
  check('到期日正确', r.dueDate === '2026-11-05', r.dueDate);
  check('账单月份正确', r.month === '2026-10', r.month);
  check('卡号尾号正确', r.cardTail === '5678', r.cardTail);
  check('识别银行为交通银行', r.bank === '交通银行', r.bank);
  check('抽取 2 笔消费', r.txns.length === 2, '实际 ' + r.txns.length);
  check('HTML 消费摘要正确', r.txns[0] && r.txns[0].desc.indexOf('永辉') >= 0, JSON.stringify(r.txns[0]));
}

console.log('');
console.log('=== 5. 兜底：无出账日时用到期日推月份 ===');
{
  const text = [
    '农业银行信用卡账单',
    '本期应还金额：2,100.00 元',
    '最后还款日：2026年12月10日',
  ].join('\n');
  const r = mb.parseBillMail({ subject: '农业银行账单', from: 'bill@abchina.com', text, html: '' });
  check('账单月份回退为上月（2026-11）', r.month === '2026-11', r.month);
  check('总额正确', r.amount === 2100, String(r.amount));
  check('识别银行为农业银行', r.bank === '农业银行', r.bank);
}

console.log('');
console.log('=== 6. 无法识别时给出明确原因，不抛异常 ===');
{
  const r = mb.parseBillMail({ subject: '某个通知', from: 'a@b.com', text: '这是一封与账单无关的邮件', html: '' });
  check('ok=false', r.ok === false);
  check('给出原因', !!r.reason, r.reason);
  check('amount 为 null', r.amount === null, String(r.amount));
  const r2 = mb.parseBillMail({ subject: '', from: '', text: '', html: '' });
  check('空邮件不崩溃', r2.ok === false && !!r2.reason);
}

console.log('');
console.log('=== 7. 汇总行不被误判为消费明细 ===');
{
  const text = [
    '本期应还金额：1000.00',
    '到期还款日：2026年11月28日',
    '积分余额：2000',
    '年费：3600.00',
    '2026-11-02 星巴克 -38.00',
  ].join('\n');
  const r = mb.parseBillMail({ subject: '账单', from: 'a@b.com', text, html: '' });
  check('只识别出 1 笔真实消费', r.txns.length === 1, '实际 ' + r.txns.length + ' 笔: ' + JSON.stringify(r.txns));
  check('消费明细金额正确（负数转正）', r.txns[0] && r.txns[0].amount === 38, JSON.stringify(r.txns[0]));
}

console.log('');
console.log('=== 8. 消费明细负数与零值处理 ===');
{
  const text = [
    '2026-11-02 消费 -38.00',
    '2026-11-03 退款 +100.00',
    '2026-11-04 零元 0.00',
  ].join('\n');
  const r = mb.parseBillMail({ subject: '账单', from: 'a@b.com', text, html: '' });
  check('退款行也识别（标记 refund）', r.txns.length === 2, '实际 ' + r.txns.length + ' 笔: ' + JSON.stringify(r.txns));
  check('退款行标记为 refund', r.txns[1] && r.txns[1].refund === true, JSON.stringify(r.txns[1]));
  check('支出行未标记为 refund', r.txns[0] && r.txns[0].refund === false, JSON.stringify(r.txns[0]));
  check('零元行被跳过', !r.txns.some((t) => t.amount === 0), JSON.stringify(r.txns));
}

console.log('');
console.log('========================================');
console.log('结果: 通过 ' + passed + ' / 失败 ' + failed);
process.exit(failed ? 1 : 0);

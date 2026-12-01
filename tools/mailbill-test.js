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
console.log('=== 9. 还款储蓄卡尾号不得识别为信用卡尾号 ===');
{
  // 招商账单在「自动还款说明」里写「活期账户：************0915」，
  // 该尾号属于储蓄卡；旧规则会把 0915 当成信用卡尾号，导致自动建错卡。
  check('还款储蓄卡行 → 不取尾号',
    mb.extractCardTail(['自动还款账户的活期账户：************0915扣除人民币本期应还金额']) === '');
  check('真实掩码卡尾保留', mb.extractCardTail(['信用卡卡号 ****7645']) === '7645');
  check('显式尾号形态保留', mb.extractCardTail(['尾号：4406']) === '4406');
  check('同行混合只取真实卡尾', mb.extractCardTail(['尾号 7645 自动还款账户：****0915']) === '7645');
  check('无储蓄语境的掩码正常', mb.extractCardTail(['**** 3305']) === '3305');

  const text = [
    '招商银行信用卡电子账单',
    '本期应还金额：￥8,640.52',
    '到期还款日：2026年11月28日',
    '您的信用卡卡号 ****7645',
    '★自动还款（人民币）：我行将于2018年01月24日从您指定的招商银行自动还款账户的活期账户：************0915扣除人民币本期应还金额',
    '2026-11-02 星巴克咖啡 -38.00',
  ].join('\n');
  const r = mb.parseBillMail({ subject: '招商银行信用卡电子账单', from: 'cmb@cmbchina.com', text, html: '' });
  check('账单仍解析成功', r.ok === true, r.reason);
  check('卡尾取真实信用卡而非储蓄卡', r.cardTail === '7645', r.cardTail);
  check('账单金额未被还款说明干扰', r.amount === 8640.52, String(r.amount));

  const text2 = [
    '招商银行信用卡电子账单',
    '本期应还金额：20.00',
    '自动还款账户的活期账户：************0915',
    '到期还款日：2026年12月24日',
  ].join('\n');
  const r2 = mb.parseBillMail({ subject: '招商银行信用卡电子账单', from: 'cmb@cmbchina.com', text: text2, html: '' });
  check('只有储蓄卡尾号时 cardTail 为空', r2.cardTail === '', r2.cardTail);
}

console.log('');
console.log('=== 10. 广发 / 招行专用版式解析 ===');
{
  // 广发：一行一笔，类型写在括号里；还款/退款为负数，不进消费记录
  const cgbText = [
    '尊敬的 张先生，您好！',
    '感谢您使用广发银行信用卡，以下是您2026年11月的信用卡账单：',
    '账单周期:2026/10/20-2026/11/19 账单日:2026/11/19 个人消费额度:97,200.00',
    '卡号末四位 本期账单金额 最低还款额 最后还款日 入账货币 存款 卡片消费额度',
    '1617',
    '1,640.15 100.00 2026/12/08 人民币 0.00 97,200.00',
    '卡号：6258********1617',
    '交易日期 入账日期 交易摘要 交易金额 交易货币 入账金额 入账货币',
    '2026/11/16 2026/11/16 (消费)财付通-嘉宏锦园商铺 7.00 人民币 7.00 人民币',
    '2026/11/08 2026/11/09 (还款)银联便民自助终端还款(云闪付) -4,457.90 人民币 -4,457.90 人民币',
    '2026/10/31 2026/10/31 (退款)财付通-山东车慧通 -31.20 人民币 -31.20 人民币',
    '2026/10/25 2026/10/25 (消费)支付宝-上海拉扎斯信息科技有限公司 11.40 人民币 11.40 人民币',
  ].join('\n');
  const g = mb.parseBillMail({ subject: '广发信用卡 2026年11月电子账单', from: 'creditcard@cgbchina.com.cn', text: cgbText, html: '' });
  check('广发 ok', g.ok === true, g.reason);
  check('广发识别银行', g.bank === '广发银行', g.bank);
  check('广发金额 1640.15', g.amount === 1640.15, String(g.amount));
  check('广发卡尾 1617', g.cardTail === '1617', g.cardTail);
  check('广发账单月份 2026-11', g.month === '2026-11', g.month);
  check('广发还款日 2026-12-08', g.dueDate === '2026-12-08', g.dueDate);
  check('广发明细 4 条', g.txns.length === 4, String(g.txns.length));
  check('广发消费正数金额', g.txns[0] && g.txns[0].amount === 7 && g.txns[0].refund === false, JSON.stringify(g.txns[0]));
  check('广发还款标记 refund', g.txns[1] && g.txns[1].refund === true, JSON.stringify(g.txns[1]));
  check('广发退款标记 refund', g.txns[2] && g.txns[2].refund === true, JSON.stringify(g.txns[2]));

  // 卡号掩码行后紧跟明细日期行：卡尾正则若用 \s 会跨行把 2024/11/18 的年份当卡尾（真实踩过）
  const cgbCross = [
    '卡号末四位 本期账单金额 最低还款额 最后还款日 入账货币 存款 卡片消费额度',
    '卡号：6258********1617',
    '2024/11/18 2024/11/19 (消费)财付通(银联云闪付) 9.84 人民币 9.84 人民币',
  ];
  check('卡尾不跨行误吃日期年份', mb.extractCardTail(cgbCross) === '1617', mb.extractCardTail(cgbCross));

  // 招行：纵向表格，金额标签与值分行，日期 MMDD（年份从正文取），正数=消费负数=还款
  const cmbText = [
    '尊敬的 张先生，您好！',
    '您2021年08月信用卡账单已出，最后还款日(Payment Due Date)08月24日。',
    '本期应还金额 New Balance',
    '￥606.29',
    '交易日', '记账日', '交易摘要', '人民币金额', '卡号末四位', '交易地金额', '交易地点',
    '0724', '自动还款', '￥- 848.89', '8760', '-848.89',
    '0430', '0801', '苹果在线商店 004-024', '￥ 258.29', '4406', '258.29',
    '0711', '财付通-老潼关肉夹馍', '￥ 25.00', '4406', '25.00',
    '★ 账单分期说明文字不应并入明细',
  ].join('\n');
  const cm = mb.parseBillMail({ subject: '招商银行信用卡电子账单', from: 'ccsvc@message.cmbchina.com', text: cmbText, html: '' });
  check('招行 ok', cm.ok === true, cm.reason);
  check('招行识别银行', cm.bank === '招商银行', cm.bank);
  check('招行金额 606.29', cm.amount === 606.29, String(cm.amount));
  check('招行账单月份 2021-08', cm.month === '2021-08', cm.month);
  check('招行还款日 2021-08-24', cm.dueDate === '2021-08-24', cm.dueDate);
  check('招行明细 3 条', cm.txns.length === 3, String(cm.txns.length));
  check('招行 MMDD 年份取自账单', cm.txns[0] && cm.txns[0].date === '2021-07-24', cm.txns[0] && cm.txns[0].date);
  check('招行负数为还款', cm.txns[0] && cm.txns[0].refund === true, JSON.stringify(cm.txns[0]));
  check('招行正数为消费', cm.txns[1] && cm.txns[1].amount === 258.29 && cm.txns[1].refund === false, JSON.stringify(cm.txns[1]));
  check('招行说明文字未混入摘要', cm.txns[2] && cm.txns[2].desc.indexOf('★') < 0, cm.txns[2] && cm.txns[2].desc);
}

console.log('');
console.log('=== 11. 银行模板注册表与按行清洗 ===');
{
  const names = mb.BILL_TEMPLATES.map((t) => t.bank);
  check('注册表含广发/招行/中行', ['广发银行', '招商银行', '中国银行'].every((n) => names.indexOf(n) >= 0), names.join(','));
  check('每家模板都有发件人+版式+清洗', mb.BILL_TEMPLATES.every((t) => t.from && t.format && t.clean));
  const cgb = mb.BILL_TEMPLATES.find((t) => t.bank === '广发银行');
  const cmb = mb.BILL_TEMPLATES.find((t) => t.bank === '招商银行');
  check('广发模板有专用解析器', typeof cgb.parse === 'function');
  check('招行模板有专用解析器', typeof cmb.parse === 'function');

  // 模板匹配：发件人 + 版式特征双命中
  check('广发模板命中', mb.matchBillTemplate({ from: 'creditcard@cgbchina.com.cn' }, '卡号末四位 本期账单金额') === cgb);
  check('招行模板命中', mb.matchBillTemplate({ from: 'ccsvc@message.cmbchina.com' }, '交易日\n记账日\n交易摘要\n卡号末四位') === cmb);
  check('发件人不符不命中专用模板', mb.matchBillTemplate({ from: 'x@other.com' }, '卡号末四位 本期账单金额') === null);
  check('版式不符回退通用', mb.matchBillTemplate({ from: 'creditcard@cgbchina.com.cn' }, '普通正文') === null);

  // 专属清洗：招行去 CN 与商家序号，广发去类型前缀，中行去页码
  check('招行清洗去 CN', mb.cleanerForBank('招商银行')('财付通-老潼关肉夹馍 CN') === '财付通-老潼关肉夹馍');
  check('招行清洗去商家序号', mb.cleanerForBank('招商银行')('苹果在线商店 004-024') === '苹果在线商店');
  check('广发清洗去类型前缀', mb.cleanerForBank('广发银行')('(消费)财付通-蜜雪冰城') === '财付通-蜜雪冰城');
  check('中行清洗去页码', mb.cleanerForBank('中国银行')('星巴克咖啡 1/共2页') === '星巴克咖啡');
  check('未注册银行恒等清洗', mb.cleanerForBank('未在注册表')('原样 保留') === '原样 保留');

  // cleanMailTxn 传银行时应用专属规则
  const cm = mb.cleanMailTxn({ date: '2026-11-08', amount: 30, desc: '财付通-中国移动 CN' }, '招商银行');
  check('cleanMailTxn 应用招行清洗', cm.note === '财付通-中国移动', cm.note);
  const cm2 = mb.cleanMailTxn({ date: '2026-11-08', amount: 30, desc: '财付通-中国移动 CN' }, '');
  check('cleanMailTxn 无银行时保留 CN', cm2.note.indexOf('CN') >= 0, cm2.note);
}

console.log('');
console.log('========================================');
console.log('结果: 通过 ' + passed + ' / 失败 ' + failed);
process.exit(failed ? 1 : 0);

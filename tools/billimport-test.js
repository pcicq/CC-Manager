'use strict';

/* 账单文件导入测试：消费记录页选银行 + 上传文件 → 解析 → 入库
 *
 * 覆盖参数校验、TXT/EML/PDF 三种格式、模板命中、dryRun 不写库、
 * 重复导入幂等、source=file 筛选。真实中行 PDF 样本不存在时跳过 PDF 用例。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const routes = require('../server/routes');
const { Store } = require('../server/db');
const mb = require('../server/mailbill');

let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log('  ✅ ' + name); }
  else { failed++; console.log('  ❌ ' + name + (detail ? '  → ' + detail : '')); }
}
function makeDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'billimp-')); }
function b64(text) { return Buffer.from(text, 'utf8').toString('base64'); }
function importer(store, payload) {
  return routes.handle('POST', '/api/bills/import', new URL('http://x/api/bills/import'), payload, {});
}
function makeMyCard(id, bank, tail) {
  return {
    id, cardId: 'c-' + id, bank, name: bank + '测试卡', org: '银联', level: '金卡',
    annualFee: 0, waiverType: '免年费', waiverCondition: '0', waiverPolicy: '',
    cardTail: tail, last4: tail, lastPayDate: '', billDay: 8, graceDays: 3,
    repayMode: 'fixed', repayValue: 28,
  };
}

// 广发版式：一行一笔，类型写在括号里；还款/退款为负数，不进消费记录
const CGB_TEXT = [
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

// 招行版式：纵向表头，金额标签与值分行，日期 MMDD（年份从正文取）
const CMB_TEXT = [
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

function makeEml(subject, from, text) {
  return [
    'From: ' + from,
    'To: me@qq.com',
    'Subject: ' + subject,
    'Date: Tue, 24 Aug 2021 10:00:00 +0800',
    'Message-ID: <eml1@bank.com>',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: 8bit',
    '',
    text,
  ].join('\r\n');
}

(async () => {
  console.log('=== 1. 参数校验与银行列表 ===');
  {
    const dir = makeDir();
    const store = new Store(dir);
    routes.init(store);
    const meta = await routes.handle('GET', '/api/meta', new URL('http://x/api/meta'), {});
    const banks = meta.body.billImportBanks || [];
    check('meta 返回可选银行', banks.indexOf('中国银行') >= 0 && banks.indexOf('广发银行') >= 0, JSON.stringify(banks));

    let r = await importer(store, { bank: '不存在银行', fileName: 'a.txt', base64: b64('x') });
    check('无效银行被拒', r.status === 400, JSON.stringify(r.body));
    r = await importer(store, { bank: '中国银行', fileName: 'a.txt', base64: '' });
    check('空内容被拒', r.status === 400, JSON.stringify(r.body));
    r = await importer(store, { bank: '中国银行', fileName: 'a.docx', base64: b64('x') });
    check('不支持的文件类型被拒', r.status === 400, JSON.stringify(r.body));
    // 15MB 原始文件 base64 后正好顶到 20MB 请求体上限会被 413 拒掉，必须提前拦在 12MB
    r = await importer(store, {
      bank: '中国银行', fileName: 'big.pdf',
      base64: Buffer.alloc(13 * 1024 * 1024, 97).toString('base64'),
    });
    check('超大文件被提前拦截', r.status === 400 && r.body.error.indexOf('12MB') >= 0, JSON.stringify(r.body));
    check('样本发件人只给已注册模板', mb.bankSampleFrom('广发银行').indexOf('cgbchina') > 0
      && mb.bankSampleFrom('浦发银行') === '', mb.bankSampleFrom('浦发银行'));
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('');
  console.log('=== 2. TXT 账单导入：预演、写库、幂等、闭环字段 ===');
  {
    const dir = makeDir();
    const store = new Store(dir);
    routes.init(store);
    store.write('mycards', [makeMyCard('cgb1', '广发银行', '1617')]);
    const payload = { bank: '广发银行', fileName: '广发账单2026-11.txt', base64: b64(CGB_TEXT) };

    const dry = await importer(store, Object.assign({ dryRun: true }, payload));
    check('预演返回 ok', dry.status === 200 && dry.body.ok === true, JSON.stringify(dry.body));
    check('预演标记 dryRun', dry.body.dryRun === true, String(dry.body.dryRun));
    check('用户选的银行覆盖推断', dry.body.bank === '广发银行', dry.body.bank);
    check('广发模板命中（金额 1640.15）', dry.body.parsed.amount === 1640.15, JSON.stringify(dry.body.parsed));
    check('账单月份 2026-11', dry.body.parsed.month === '2026-11', dry.body.parsed.month);
    check('明细 4 条', dry.body.parsed.txnCount === 4, String(dry.body.parsed.txnCount));
    check('匹配到广发卡', dry.body.matched && dry.body.matched.id === 'cgb1', JSON.stringify(dry.body.matched));
    const dryCons = (dry.body.actions || []).find((a) => a.type === 'consumptions');
    check('预演新增 2 消费 + 1 退款，还款排除', dryCons && dryCons.added === 3 && dryCons.refunds === 1 && dryCons.repayments === 1, JSON.stringify(dryCons));
    check('预演未写库', store.readArray('bills').length === 0 && store.readArray('consumptions').length === 0,
      'bills=' + store.readArray('bills').length + ' cons=' + store.readArray('consumptions').length);

    const real = await importer(store, Object.assign({ dryRun: false }, payload));
    check('正式导入成功', real.status === 200 && real.body.ok === true, JSON.stringify(real.body));
    const bills = store.readArray('bills');
    const cons = store.readArray('consumptions');
    check('写入 1 条账单', bills.length === 1 && bills[0].month === '2026-11', JSON.stringify(bills));
    check('账单备注标记文件导入', bills[0] && bills[0].note.indexOf('文件导入') === 0, bills[0] && bills[0].note);
    check('写入 2 消费 + 1 退款', cons.length === 3, String(cons.length));
    check('退款单独标记 type=refund', cons.filter((c) => c.type === 'refund').length === 1, JSON.stringify(cons.map((c) => c.type)));
    check('还款未进流水', cons.every((c) => !/还款|自助终端/.test(c.note || '')), JSON.stringify(cons.map((c) => c.note)));
    check('流水记录 source=file', cons.every((c) => c.source === 'file'), JSON.stringify(cons.map((c) => c.source)));
    check('消费记录带来源文件名', cons.every((c) => c.sourceFile === '广发账单2026-11.txt'), JSON.stringify(cons.map((c) => c.sourceFile)));
    check('消费记录带银行标签', cons.every((c) => c.bank === '广发银行'), JSON.stringify(cons.map((c) => c.bank)));
    check('消费记录带脱敏卡号', cons.every((c) => c.cardTail === '1617'), JSON.stringify(cons.map((c) => c.cardTail)));
    check('明细备注去掉类型标签', cons[0] && cons[0].note.indexOf('(消费)') < 0, cons[0] && cons[0].note);

    const again = await importer(store, Object.assign({ dryRun: false }, payload));
    check('重复导入账单不新增', store.readArray('bills').length === 1, String(store.readArray('bills').length));
    check('重复导入流水不新增', store.readArray('consumptions').length === 3, String(store.readArray('consumptions').length));
    const againCons = (again.body.actions || []).find((a) => a.type === 'consumptions');
    check('重复导入报告全部跳过', againCons && againCons.added === 0 && againCons.skipped === 3, JSON.stringify(againCons));

    // 手动记录不能混进 source=file，file 也不能混进 manual
    const consAll = store.readArray('consumptions');
    consAll.push({ id: 'manual1', myCardId: 'cgb1', date: '2026-11-27', type: 'amount', amount: 9, note: '手动', source: 'manual', createdAt: new Date().toISOString() });
    store.write('consumptions', consAll);
    const files = await routes.handle('GET', '/api/consumptions', new URL('http://x/api/consumptions?source=file'), {});
    const manuals = await routes.handle('GET', '/api/consumptions', new URL('http://x/api/consumptions?source=manual'), {});
    check('source=file 只返回文件导入', files.body.count === 3, String(files.body.count));
    check('source=manual 只返回手动记录', manuals.body.count === 1, String(manuals.body.count));
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('');
  console.log('=== 3. EML 账单导入：招行模板命中 ===');
  {
    const dir = makeDir();
    const store = new Store(dir);
    routes.init(store);
    store.write('mycards', [makeMyCard('cmb1', '招商银行', '4406')]);
    const eml = makeEml('招商银行信用卡电子账单', 'ccsvc@message.cmbchina.com', CMB_TEXT);
    const r = await importer(store, {
      bank: '招商银行', fileName: '招行账单2021-08.eml', base64: b64(eml), dryRun: false,
    });
    check('EML 导入成功', r.status === 200 && r.body.ok === true, JSON.stringify(r.body));
    check('招行模板命中（金额 606.29）', r.body.parsed && r.body.parsed.amount === 606.29, JSON.stringify(r.body.parsed));
    check('招行账单月份 2021-08', r.body.parsed && r.body.parsed.month === '2021-08', r.body.parsed && r.body.parsed.month);
    check('招行明细 3 条', r.body.parsed && r.body.parsed.txnCount === 3, r.body.parsed && String(r.body.parsed.txnCount));
    const cons = store.readArray('consumptions');
    check('招行还款被过滤，写入 2 条', cons.length === 2, String(cons.length));
    check('招行明细年份取自账单', cons.every((c) => c.date.indexOf('2021-') === 0), JSON.stringify(cons.map((c) => c.date)));
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('');
  console.log('=== 4. 真实 PDF 账单导入（样本存在时）===');
  {
    const sample = path.join(os.homedir(), 'Downloads', '中国银行信用卡电子合并账单2026年11月账单.PDF');
    if (!fs.existsSync(sample)) {
      console.log('  ⏭  样本不存在，跳过');
    } else {
      const dir = makeDir();
      const store = new Store(dir);
      routes.init(store);
      store.write('mycards', [makeMyCard('boc1', '中国银行', '3305')]);
      const buf = fs.readFileSync(sample);
      const r = await importer(store, {
        bank: '中国银行', fileName: '中国银行电子账单2026-11.pdf',
        base64: buf.toString('base64'), dryRun: false,
      });
      check('PDF 导入成功', r.status === 200 && r.body.ok === true, JSON.stringify(r.body).slice(0, 400));
      check('中行 PDF 金额 192.82', r.body.parsed && r.body.parsed.amount === 192.82, JSON.stringify(r.body.parsed));
      check('中行 PDF 卡尾 3305', r.body.parsed && r.body.parsed.cardTail === '3305', r.body.parsed && r.body.parsed.cardTail);
      check('中行 PDF 明细 12 条', r.body.parsed && r.body.parsed.txnCount === 12, r.body.parsed && String(r.body.parsed.txnCount));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  console.log('');
  console.log('=== 5. 无匹配持卡时先入库，补卡后自动关联 ===');
  {
    const dir = makeDir();
    const store = new Store(dir);
    routes.init(store);
    store.write('mycards', [makeMyCard('other', '交通银行', '1234')]);
    const r = await importer(store, { bank: '广发银行', fileName: 'a.txt', base64: b64(CGB_TEXT) });
    check('无匹配卡仍导入成功', r.status === 200 && r.body.ok === true, JSON.stringify(r.body));
    check('响应标记待关联', r.body.pendingCard === true && r.body.matched === null, JSON.stringify(r.body.matched));
    check('未误挂到唯一持卡', store.readArray('consumptions').every((c) => c.myCardId === ''), JSON.stringify(store.readArray('consumptions')));
    const before = await routes.handle('GET', '/api/consumptions', new URL('http://x/api/consumptions'), {});
    check('界面持卡栏为空', before.body.records.every((x) => x.cardName === ''), JSON.stringify(before.body.records.map((x) => x.cardName)));

    // 走真实新增持卡接口，确认补卡即回填
    const cards = await routes.handle('GET', '/api/cards', new URL('http://x/api/cards'), {});
    const cgbType = cards.body.find((c) => c.bank === '广发银行');
    check('卡种库有广发卡种', !!cgbType, String(cards.body.length));
    const added = await routes.handle('POST', '/api/mycards', new URL('http://x/api/mycards'), {
      cardId: cgbType.id, last4: '1617', alias: '广发1617',
    }, {});
    check('新增持卡成功', added.status === 201, JSON.stringify(added.body));
    check('补卡后消费自动回填', store.readArray('consumptions').every((c) => c.myCardId === added.body.id), JSON.stringify(store.readArray('consumptions').map((c) => c.myCardId)));
    const after = await routes.handle('GET', '/api/consumptions', new URL('http://x/api/consumptions'), {});
    check('界面持卡栏显示新卡', after.body.records.every((x) => x.cardName === '广发1617'), JSON.stringify(after.body.records.map((x) => x.cardName)));
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('');
  console.log('========================================');
  console.log('结果: 通过 ' + passed + ' / 失败 ' + failed);
  if (failed) process.exitCode = 1;
})();

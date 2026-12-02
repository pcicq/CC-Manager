'use strict';

/* 消费记录页测试：邮件明细清洗 + 全局消费记录接口
 *
 * 覆盖：
 *   ① 清洗去噪（卡尾号/页码/空白）与渠道、分类推断
 *   ② 推断不了时保留「其他」，不乱猜
 *   ③ 全局接口只返回金额记录、按 scope/source/card 过滤、附带持卡名
 *   ④ 金额合计与排序（日期倒序）
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const routes = require('../server/routes');
const { Store } = require('../server/db');
const mb = require('../server/mailbill');
const mailimport = require('../server/mailimport');

let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log('  ✅ ' + name); }
  else { failed++; console.log('  ❌ ' + name + (detail ? '  → ' + detail : '')); }
}
function makeDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'cons-')); }

(async () => {
  console.log('=== 1. 邮件明细清洗 ===');
  {
    const t = mb.cleanMailTxn({ date: '2026-11-02', amount: -38, desc: '星巴克咖啡 6259 0644 **** 3305 1 页' });
    check('备注去掉卡尾号/页码', t.note === '星巴克咖啡', JSON.stringify(t.note));
    check('金额转正', t.amount === 38, String(t.amount));
    check('分类推断为餐饮', t.category === '餐饮', t.category);
    check('来源标记 mail', t.source === 'mail', t.source);

    const t2 = mb.cleanMailTxn({ date: '2026-11-03', amount: -1299, desc: '京东商城 消费回单' });
    check('购物分类 + POS 渠道', t2.category === '购物' && t2.channel === 'POS机刷卡', JSON.stringify(t2));

    const t3 = mb.cleanMailTxn({ date: '2026-11-04', amount: -12.5, desc: '某某商户' });
    check('未知商户保留其他', t3.category === '其他' && t3.channel === '其他', JSON.stringify(t3));
  }

  console.log('');
  console.log('=== 2. 全局消费记录接口 ===');
  {
    const dir = makeDir();
    const store = new Store(dir);
    routes.init(store);
    const old = {
      card1: { id: 'card1', bank: '招商银行', name: '经典白金卡' },
      card2: { id: 'card2', bank: '中国银行', name: '长城卡' },
    };
    store.write('mycards', [old.card1, old.card2]);
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const todayStr = now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate());
    const oldStr = (now.getFullYear() - 1) + '-01-05';
    store.write('consumptions', [
      { id: 'r1', myCardId: 'card1', date: todayStr, type: 'amount', amount: 38, channel: '其他', category: '餐饮', note: '星巴克', source: 'mail', createdAt: now.toISOString() },
      { id: 'r2', myCardId: 'card2', date: oldStr, type: 'amount', amount: 100, channel: '其他', category: '其他', note: '老记录', source: 'mail', createdAt: now.toISOString() },
      { id: 'r3', myCardId: 'card1', date: todayStr, type: 'amount', amount: 12, channel: '微信支付', category: '餐饮', note: '手动', createdAt: now.toISOString() },
      { id: 'r4', myCardId: 'card1', date: todayStr, type: 'count', count: 3, createdAt: now.toISOString() },
    ]);

    const all = await routes.handle('GET', '/api/consumptions', new URL('http://x/api/consumptions'), {});
    check('返回 3 条金额记录（count 被排除）', all.body.count === 3, JSON.stringify(all.body.records.map((r) => r.id)));
    check('合计 150', all.body.total === 150, String(all.body.total));
    check('附带持卡名/银行', all.body.records[0].cardName === '经典白金卡' && all.body.records[0].bank === '招商银行', JSON.stringify(all.body.records[0]));
    check('日期倒序', all.body.records[0].date >= all.body.records[2].date, JSON.stringify(all.body.records.map((r) => r.date)));

    const mail = await routes.handle('GET', '/api/consumptions', new URL('http://x/api/consumptions?source=mail'), {});
    check('source=mail 过滤出 2 条', mail.body.count === 2, String(mail.body.count));

    const manual = await routes.handle('GET', '/api/consumptions', new URL('http://x/api/consumptions?source=manual'), {});
    check('source=manual 过滤出 1 条', manual.body.count === 1, String(manual.body.count));

    const byCard = await routes.handle('GET', '/api/consumptions', new URL('http://x/api/consumptions?myCardId=card2'), {});
    check('按卡过滤出 1 条', byCard.body.count === 1 && byCard.body.records[0].id === 'r2', JSON.stringify(byCard.body.records));

    const month = await routes.handle('GET', '/api/consumptions', new URL('http://x/api/consumptions?scope=month'), {});
    check('scope=month 排除去年记录', month.body.count === 2, String(month.body.count));

    // 分页：显式 pageSize 才切片；统计仍是筛选后全量
    const p1 = await routes.handle('GET', '/api/consumptions', new URL('http://x/api/consumptions?page=1&pageSize=2'), {});
    check('第 1 页只返回 2 条', p1.body.records.length === 2 && p1.body.page === 1, JSON.stringify({ n: p1.body.records.length, page: p1.body.page }));
    check('分页统计仍为全量', p1.body.count === 3 && p1.body.total === 150 && p1.body.mailCount === 2, JSON.stringify({ c: p1.body.count, t: p1.body.total, m: p1.body.mailCount }));
    check('总页数正确', p1.body.totalPages === 2, String(p1.body.totalPages));
    const p2 = await routes.handle('GET', '/api/consumptions', new URL('http://x/api/consumptions?page=2&pageSize=2'), {});
    check('第 2 页返回剩余 1 条', p2.body.records.length === 1 && p2.body.page === 2, JSON.stringify({ n: p2.body.records.length, page: p2.body.page }));
    check('相邻页不重复', p2.body.records[0] && !p1.body.records.some((r) => r.id === p2.body.records[0].id), JSON.stringify(p2.body.records));
    const pOver = await routes.handle('GET', '/api/consumptions', new URL('http://x/api/consumptions?page=99&pageSize=2'), {});
    check('越界页码收敛到末页', pOver.body.page === 2 && pOver.body.records.length === 1, JSON.stringify({ page: pOver.body.page, n: pOver.body.records.length }));
    const legacy = await routes.handle('GET', '/api/consumptions', new URL('http://x/api/consumptions?pageSize=0'), {});
    check('pageSize=0 保持全量（兼容老调用）', legacy.body.records.length === 3 && legacy.body.pageSize === 0, JSON.stringify({ n: legacy.body.records.length, size: legacy.body.pageSize }));
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('');
  console.log('=== 3. 明细逐条落库与闭环字段 ===');
  {
    const dir = makeDir();
    const store = new Store(dir);
    store.write('mycards', [{ id: 'mc1', bank: '招商银行', name: '经典白' }]);
    const parsed = {
      month: '2026-11', amount: 1375, dueDate: '2026-12-13', statementDate: '2026-11-23',
      bank: '中国银行', cardTail: '3305',
      txns: [
        { date: '2026-11-02', amount: -38, desc: '星巴克咖啡' },
        { date: '2026-11-03', amount: -1299, desc: '京东商城' },
        // 清洗后摘要为空，且日期/金额与第一条相同：旧的前缀判重会误杀，必须独立成条
        { date: '2026-11-02', amount: -38, desc: '**** 3305' },
      ],
    };
    const matched = { card: { id: 'mc1', bank: '招商银行', name: '经典白' }, reason: 'test' };
    const actions = mailimport.applyParsed(store, parsed, matched, { mailUid: 777 });
    const cons = store.readArray('consumptions');
    check('每条明细独立成条（含空摘要）', cons.length === 3, String(cons.length));
    check('写入银行标签（邮件银行优先）', cons[0].bank === '中国银行', cons[0].bank);
    check('写入脱敏卡号后 4 位', cons[0].cardTail === '3305', cons[0].cardTail);
    check('写入来源邮件 UID', cons[0].mailUid === '777', JSON.stringify(cons[0].mailUid));
    check('空摘要明细未被误杀', cons.some((c) => c.note === ''), JSON.stringify(cons.map((c) => c.note)));
    check('动作汇报明细条数', actions.some((a) => a.type === 'consumptions' && a.total === 3), JSON.stringify(actions));

    routes.init(store);
    const got = await routes.handle('GET', '/api/consumptions', new URL('http://x/api/consumptions'), {});
    check('接口银行标签用记录值而非持卡表', got.body.records.every((r) => r.bank === '中国银行'),
      JSON.stringify(got.body.records.map((r) => r.bank)));
    // 身份标签（中国银行 3305）与传入的 matched（招商卡）冲突时，以身份为准，持卡栏留空
    check('冲突归属不再显示为错误持卡', got.body.records.every((r) => r.cardName === '' && r.myCardId === ''),
      JSON.stringify(got.body.records.map((r) => ({ cardName: r.cardName, myCardId: r.myCardId }))));
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('');
  console.log('=== 4. 退款进流水、还款不统计、类型筛选 ===');
  {
    const dir = makeDir();
    const store = new Store(dir);
    routes.init(store);
    store.write('mycards', [{ id: 'mc1', bank: '招商银行', name: '经典白', last4: '1234' }]);
    const now = new Date().toISOString();
    store.write('consumptions', [
      { id: 's1', myCardId: 'mc1', date: '2026-11-01', type: 'amount', amount: 10, source: 'mail', bank: '招商银行', cardTail: '1234', createdAt: now },
      { id: 's2', myCardId: 'mc1', date: '2026-11-02', type: 'amount', amount: 20, source: 'mail', bank: '招商银行', cardTail: '1234', createdAt: now },
      { id: 'r1', myCardId: 'mc1', date: '2026-11-03', type: 'refund', amount: 5, source: 'mail', bank: '招商银行', cardTail: '1234', note: '商户退款', createdAt: now },
      { id: 'c1', myCardId: 'mc1', date: '2026-11-04', type: 'count', count: 3, createdAt: now },
    ]);

    const all = await routes.handle('GET', '/api/consumptions', new URL('http://x/api/consumptions'), {});
    check('退款进列表，count 被排除', all.body.count === 3 && all.body.records.some((x) => x.id === 'r1'), JSON.stringify(all.body.records.map((x) => x.id)));
    check('消费合计不含退款', all.body.total === 30 && all.body.refundTotal === 5, JSON.stringify({ t: all.body.total, r: all.body.refundTotal }));
    check('实际消费 = 消费 − 退款', all.body.netTotal === 25, JSON.stringify({ net: all.body.netTotal }));
    check('笔数拆分正确', all.body.spendCount === 2 && all.body.refundCount === 1, JSON.stringify({ s: all.body.spendCount, r: all.body.refundCount }));

    const refunds = await routes.handle('GET', '/api/consumptions', new URL('http://x/api/consumptions?type=refund'), {});
    check('仅退款筛选', refunds.body.count === 1 && refunds.body.records[0].type === 'refund', JSON.stringify(refunds.body.records));
    check('退款筛选下消费合计为 0', refunds.body.total === 0 && refunds.body.refundTotal === 5, JSON.stringify({ t: refunds.body.total, r: refunds.body.refundTotal }));
    check('仅退款时实际消费为负', refunds.body.netTotal === -5, JSON.stringify({ net: refunds.body.netTotal }));

    const spends = await routes.handle('GET', '/api/consumptions', new URL('http://x/api/consumptions?type=amount'), {});
    check('仅消费筛选', spends.body.count === 2 && spends.body.records.every((x) => x.type === 'amount'), JSON.stringify(spends.body.records.map((x) => x.type)));
    check('消费筛选下退款合计为 0', spends.body.total === 30 && spends.body.refundTotal === 0, JSON.stringify({ t: spends.body.total, r: spends.body.refundTotal }));
    check('仅消费时实际消费等于消费合计', spends.body.netTotal === 30, JSON.stringify({ net: spends.body.netTotal }));
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('');
  console.log('=== 5. 日期区间、银行筛选与叠加 ===');
  {
    const dir = makeDir();
    const store = new Store(dir);
    routes.init(store);
    store.write('mycards', [
      { id: 'mc1', bank: '招商银行', name: '经典白', last4: '1234' },
      { id: 'mc2', bank: '中国银行', name: '长城卡', last4: '5678' },
    ]);
    const now = new Date().toISOString();
    store.write('consumptions', [
      { id: 'd1', myCardId: 'mc1', date: '2026-11-01', type: 'amount', amount: 10, bank: '招商银行', source: 'mail', createdAt: now },
      { id: 'd2', myCardId: 'mc1', date: '2026-11-15', type: 'amount', amount: 20, bank: '招商银行', source: 'mail', createdAt: now },
      { id: 'd3', myCardId: 'mc2', date: '2026-11-30', type: 'refund', amount: 5, bank: '中国银行', source: 'mail', createdAt: now },
      // 记录缺 bank，靠持卡表回退展示中国银行，银行筛选必须能命中
      { id: 'd4', myCardId: 'mc2', date: '2026-12-01', type: 'amount', amount: 30, source: 'manual', createdAt: now },
    ]);
    const q = async (qs) => routes.handle('GET', '/api/consumptions', new URL('http://x/api/consumptions' + qs), {});

    const range = await q('?dateFrom=2026-11-10&dateTo=2026-11-30');
    check('日期区间含边界', range.body.count === 2 && range.body.records.map((r) => r.id).sort().join(',') === 'd2,d3',
      JSON.stringify(range.body.records.map((r) => r.id)));
    const oneDay = await q('?dateFrom=2026-11-01&dateTo=2026-11-01');
    check('单日区间', oneDay.body.count === 1 && oneDay.body.records[0].id === 'd1', JSON.stringify(oneDay.body.records));
    const fromOnly = await q('?dateFrom=2026-11-02');
    check('仅开始日期', fromOnly.body.count === 3 && fromOnly.body.records.every((r) => r.date >= '2026-11-02'),
      JSON.stringify(fromOnly.body.records.map((r) => r.date)));
    const toOnly = await q('?dateTo=2026-11-30');
    check('仅结束日期', toOnly.body.count === 3, String(toOnly.body.count));
    const badDate = await q('?dateFrom=bad&dateTo=2026-13-99');
    check('非法日期被忽略', badDate.body.count === 4, String(badDate.body.count));

    const byBank = await q('?bank=中国银行');
    check('银行筛选命中记录银行与持卡回退银行', byBank.body.count === 2 && byBank.body.records.map((r) => r.id).sort().join(',') === 'd3,d4',
      JSON.stringify(byBank.body.records.map((r) => r.id)));
    check('银行筛选后统计同步', byBank.body.total === 30 && byBank.body.refundTotal === 5 && byBank.body.spendCount === 1 && byBank.body.refundCount === 1 && byBank.body.netTotal === 25,
      JSON.stringify({ t: byBank.body.total, r: byBank.body.refundTotal, net: byBank.body.netTotal }));

    const combo = await q('?bank=中国银行&dateFrom=2026-11-01&dateTo=2026-11-30&type=refund');
    check('银行+日期+类型叠加', combo.body.count === 1 && combo.body.records[0].id === 'd3', JSON.stringify(combo.body.records));
    const paged = await q('?bank=中国银行&page=1&pageSize=1');
    check('银行筛选后分页统计按全量', paged.body.records.length === 1 && paged.body.count === 2 && paged.body.totalPages === 2,
      JSON.stringify({ n: paged.body.records.length, c: paged.body.count, tp: paged.body.totalPages }));
    const withScope = await q('?scope=year&dateFrom=2026-12-01');
    check('快捷范围与日期区间叠加', withScope.body.count === 1 && withScope.body.records[0].id === 'd4',
      JSON.stringify(withScope.body.records.map((r) => r.id)));
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('');
  console.log('========================================');
  console.log('结果: 通过 ' + passed + ' / 失败 ' + failed);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('测试异常:', e && e.stack || e);
  process.exit(1);
});

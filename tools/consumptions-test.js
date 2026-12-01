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

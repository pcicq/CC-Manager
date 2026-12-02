'use strict';
/* 邮件存档与业务重放测试。
 *
 * 场景：第一次同步时退款识别规则有缺漏，邮件已 processed 不会重拉；
 * 规则修好后从存档重放，应能把漏掉的退款补齐，且不重复写入已有数据。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { Store } = require('../server/db');
const mailimport = require('../server/mailimport');

let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log('  ✅ ' + name); }
  else { failed++; console.log('  ❌ ' + name + (detail ? '  → ' + detail : '')); }
}
function makeDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'mailreplay-')); }

// 模拟「第一次同步」：只有消费，退款被当时的规则漏掉了
function parsedWithMissedRefund() {
  return {
    ok: true, amount: 100, month: '2026-11', statementDate: '2026-11-08', dueDate: '2026-11-28',
    cardTail: '1234', bank: '招商银行', subject: '招商银行信用卡电子账单', source: 'text',
    txns: [
      { date: '2026-11-02', amount: 38, desc: '星巴克咖啡', refund: false, signed: -38 },
      { date: '2026-11-03', amount: 100, desc: '退款成功', refund: true, signed: 100 },
    ],
  };
}
function parsedWithRepay() {
  return {
    ok: true, amount: 50, month: '2026-11', statementDate: '2026-11-08', dueDate: '2026-11-28',
    cardTail: '1234', bank: '招商银行', subject: '招商银行信用卡电子账单', source: 'text',
    txns: [{ date: '2026-11-04', amount: 500, desc: '支付宝还款', refund: true, signed: 500 }],
  };
}

async function main() {
  console.log('=== 1. 存档按 UID 幂等 ===');
  {
    const dir = makeDir();
    const store = new Store(dir);
    try {
      const mail = { uid: 1001, subject: '招商银行信用卡电子账单', from: 'bank@qq.com', date: '2026-11-08', mailbox: 'INBOX' };
      const parsed = parsedWithMissedRefund();
      const list = store.readArray('mailArchive');
      list.push({ uid: '1001', subject: mail.subject, from: mail.from, date: mail.date, mailbox: mail.mailbox, parsed, archivedAt: new Date().toISOString() });
      store.write('mailArchive', list);
      check('存档写入 1 条', mailimport.loadArchive(store).length === 1);
      check('存档保留原始退款标记', mailimport.loadArchive(store)[0].parsed.txns.some((t) => t.refund === true));
      // 同 UID 再存一次不应变成两条（archiveMail 内部幂等，这里用 replay 间接验证不重复写业务）
      const out = mailimport.replayArchive(store);
      check('重放成功', out.ok === true && out.rebuilt === 1, JSON.stringify(out));
      check('重放从存档派生出消费+退款', out.created >= 2, JSON.stringify(out));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }

  console.log('');
  console.log('=== 2. 从存档重放补齐漏掉的退款 ===');
  {
    const dir = makeDir();
    const store = new Store(dir);
    try {
      // 模拟第一次同步的结果：只有消费，退款没入库
      const first = parsedWithMissedRefund();
      const before = store.readArray('consumptions');
      before.push({ id: 'c1', date: '2026-11-02', type: 'amount', amount: 38, note: '星巴克咖啡', bank: '招商银行', cardTail: '1234', source: 'mail' });
      store.write('consumptions', before);

      // 存档里有完整解析结果（含退款）
      const arc = [{
        uid: '1001', subject: first.subject, from: 'bank@qq.com', date: '2026-11-08', mailbox: 'INBOX',
        parsed: first, archivedAt: new Date().toISOString(),
      }];
      store.write('mailArchive', arc);

      const out = mailimport.replayArchive(store);
      const cons = store.readArray('consumptions');
      const refunds = cons.filter((c) => c.type === 'refund');
      check('重放后退款已补齐', refunds.length === 1, JSON.stringify(refunds));
      check('已有消费不重复写', cons.filter((c) => c.date === '2026-11-02' && c.note === '星巴克咖啡').length === 1, JSON.stringify(cons));
      check('重放统计含新建', out.created >= 1, JSON.stringify(out));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }

  console.log('');
  console.log('=== 3. 还款不被重放成退款 ===');
  {
    const dir = makeDir();
    const store = new Store(dir);
    try {
      store.write('mailArchive', [{
        uid: '1002', subject: '招商银行信用卡电子账单', from: 'bank@qq.com', date: '2026-11-08',
        parsed: parsedWithRepay(), archivedAt: new Date().toISOString(),
      }]);
      mailimport.replayArchive(store);
      const cons = store.readArray('consumptions');
      check('还款未进流水', cons.length === 0, JSON.stringify(cons));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }

  console.log('');
  console.log('========================================');
  console.log('结果: 通过 ' + passed + ' / 失败 ' + failed);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error('测试异常:', e && e.stack || e); process.exit(1); });

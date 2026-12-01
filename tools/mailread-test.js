'use strict';

/* 已读邮件也能抓到的测试
 *
 * 背景：原实现用 `UID SEARCH UNSEEN`，只搜未读。但账单邮件往往已被用户
 * 在 QQ 邮箱网页端看过（变成已读），于是永远抓不到 —— 用户实际踩到的坑。
 *
 * 覆盖：
 *   ① 默认（最近 N 天、含已读）→ 已读邮件能被搜到并导入
 *   ② 开启「只看未读」→ 只搜未读
 *   ③ SINCE 时间范围生效：超范围的邮件不取
 *   ④ 已处理 UID 服务端侧跳过（不重复拉全文）
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const { startServer } = require('./imap-test-server');
const imapModule = require('../server/imap');
const mailimport = require('../server/mailimport');
const { Store } = require('../server/db');

let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log('  ✅ ' + name); }
  else { failed++; console.log('  ❌ ' + name + (detail ? '  → ' + detail : '')); }
}

function makeDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'readmail-')); }

const BILL_BODY = [
  '账单日期：2026年11月08日',
  '本期应还金额：￥3,280.00',
  '到期还款日：2026年11月28日',
  '尾号 1234',
  '',
  '2026-11-02  星巴克  -38.00',
].join('\n');

function mail(subject, bodyText, opts) {
  const o = opts || {};
  const head = [
    'From: ' + (o.from || 'bill@cmbchina.com'),
    'Subject: ' + subject,
    'Date: ' + (o.date || 'Tue, 10 Nov 2026 10:00:00 +0800'),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: 8bit',
    '', '',
  ].join('\r\n');
  return Buffer.concat([Buffer.from(head, 'utf8'), Buffer.from(bodyText, 'utf8')]);
}

function seedMyCard(store) {
  store.write('mycards', [{
    id: 'm1', cardId: 'c1', bank: '招商银行', name: '招行白', org: '银联', level: '金卡',
    annualFee: 0, waiverType: '免年费', waiverCondition: '0', waiverPolicy: '', cardTail: '1234',
    billDay: 8, graceDays: 3, repayMode: 'fixed', repayValue: 28,
  }]);
}

/* 起模拟服务器并把 mailimport 指向它 */
async function withServer(inbox, fn) {
  const srv = await startServer({ inbox });
  const orig = imapModule.fetchUnseen;
  imapModule.fetchUnseen = (o) => orig(Object.assign({}, o, { ca: srv.ca }));
  process.env.IMAP_HOST = '127.0.0.1';
  process.env.IMAP_PORT = String(srv.port);
  process.env.IMAP_USER = 'u@qq.com';
  process.env.IMAP_PASS = 'code';
  process.env.IMAP_INSECURE = '1';
  try { return await fn(); }
  finally { imapModule.fetchUnseen = orig; await srv.close(); }
}

(async () => {
  console.log('=== ① 已读邮件也能抓到（默认最近 30 天，含已读）===');
  {
    const dir = makeDir();
    const store = new Store(dir);
    seedMyCard(store);
    // unread: false —— 模拟「用户已在网页端看过」的账单邮件
    await withServer([
      { uid: 901, raw: mail('招商银行电子账单', BILL_BODY), unread: false },
    ], async () => {
      const r = await mailimport.syncBills(store, {});
      check('扫描到 1 封（已读也搜到）', r.scanned === 1, String(r.scanned));
      check('成功导入', r.imported === 1, JSON.stringify({ s: r.scanned, i: r.imported, r: r.results }));
      check('账单金额正确', r.results[0] && r.results[0].actions &&
        r.results[0].actions.some((a) => a.type === 'bill' && a.amount === 3280), JSON.stringify(r.results[0]));
    });
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('');
  console.log('=== ② 开启「只看未读」→ 已读的不取 ===');
  {
    const dir = makeDir();
    const store = new Store(dir);
    seedMyCard(store);
    mailimport.saveSavedConfig(dir, { user: 'u@qq.com', pass: 'code', sinceDays: 30, unreadOnly: true });
    await withServer([
      { uid: 902, raw: mail('招商银行电子账单', BILL_BODY), unread: false },
      { uid: 903, raw: mail('未读电子账单', BILL_BODY), unread: true },
    ], async () => {
      const r = await mailimport.syncBills(store, {});
      check('只扫描到 1 封（仅未读）', r.scanned === 1, String(r.scanned));
      check('导入的是未读那封', r.imported === 1, JSON.stringify(r.results));
    });
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('');
  console.log('=== ③ SINCE 时间范围生效 ===');
  {
    const dir = makeDir();
    const store = new Store(dir);
    seedMyCard(store);
    // 只搜最近 7 天：一封 3 天前、一封 60 天前
    const recent = new Date(Date.now() - 3 * 86400000).toUTCString();
    const old = new Date(Date.now() - 60 * 86400000).toUTCString();
    mailimport.saveSavedConfig(dir, { user: 'u@qq.com', pass: 'code', sinceDays: 7, unreadOnly: false });
    await withServer([
      { uid: 904, raw: mail('近期电子账单', BILL_BODY, { date: recent }), date: recent, unread: false },
      { uid: 905, raw: mail('很久以前的电子账单', BILL_BODY, { date: old }), date: old, unread: false },
    ], async () => {
      const r = await mailimport.syncBills(store, {});
      check('只扫描到 1 封（超范围的不取）', r.scanned === 1, String(r.scanned));
    });
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('');
  console.log('=== ④ 已处理的 UID 不重复拉取 ===');
  {
    const dir = makeDir();
    const store = new Store(dir);
    seedMyCard(store);
    await withServer([
      { uid: 906, raw: mail('招商银行电子账单', BILL_BODY), unread: false },
    ], async () => {
      const r1 = await mailimport.syncBills(store, {});
      check('首次导入 1 封', r1.imported === 1, String(r1.imported));
      const r2 = await mailimport.syncBills(store, {});
      check('二次不再拉取已处理的邮件', r2.scanned === 1 && r2.alreadyProcessed === 1, JSON.stringify({ s: r2.scanned, a: r2.alreadyProcessed }));
      check('二次不重复导入', r2.imported === 0, String(r2.imported));
    });
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('');
  console.log('=== ⑤ 配置项持久化 ===');
  {
    const dir = makeDir();
    const store = new Store(dir);
    mailimport.saveSavedConfig(dir, { user: 'u@qq.com', pass: 'code', sinceDays: 90, unreadOnly: false });
    const cfg = mailimport.loadConfig(dir);
    check('sinceDays 读回 90', cfg.sinceDays === 90, String(cfg.sinceDays));
    check('unreadOnly 读回 false', cfg.unreadOnly === false, String(cfg.unreadOnly));
    mailimport.saveSavedConfig(dir, { user: 'u@qq.com', pass: 'code', sinceDays: 999 });
    check('越界值被夹到上限 365', mailimport.loadConfig(dir).sinceDays === 365, String(mailimport.loadConfig(dir).sinceDays));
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

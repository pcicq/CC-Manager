'use strict';

/* 未识别账单邮件的处理测试
 *
 * 背景：用户实际遇到「扫描 1 封，跳过 1 封」—— 邮件内容是账单，但主题不含
 * 「账单」等特征，被判为非账单邮件跳过，且前端看不到是哪封、也无法重新捞回。
 *
 * 覆盖：
 *   ① 主题不含特征、正文是账单 → 放宽关键词后应识别并导入
 *   ② 完全不含特征（营销邮件）→ 跳过，但主题要可见
 *   ③ status 返回未识别邮件清单
 *   ④ retryUnrecognized 能把未识别的邮件重新捞回来（补规则后救得回）
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const { startServer } = require('./imap-test-server');
const imapModule = require('../server/imap');
const mailimport = require('../server/mailimport');
const routes = require('../server/routes');
const { Store } = require('../server/db');

let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log('  ✅ ' + name); }
  else { failed++; console.log('  ❌ ' + name + (detail ? '  → ' + detail : '')); }
}

function makeDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'notbill-')); }

/* 构造一封邮件：主题任意，正文可自定义 */
function mail(subject, bodyText, from) {
  const head = [
    'From: ' + (from || 'service@bank.example.com'),
    'Subject: ' + subject,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: 8bit',
    '', '',
  ].join('\r\n');
  return Buffer.concat([Buffer.from(head, 'utf8'), Buffer.from(bodyText, 'utf8')]);
}

const BILL_BODY = [
  '账单日期：2026年11月08日',
  '本期应还金额：￥3,280.00',
  '到期还款日：2026年11月28日',
  '尾号 1234',
  '',
  '2026-11-02  星巴克  -38.00',
].join('\n');

function seedMyCard(store) {
  store.write('mycards', [{
    id: 'm1', cardId: 'c1', bank: '招商银行', name: '招行白', org: '银联', level: '金卡',
    annualFee: 0, waiverType: '免年费', waiverCondition: '0', waiverPolicy: '', cardTail: '1234',
    billDay: 8, graceDays: 3, repayMode: 'fixed', repayValue: 28,
  }]);
}

(async () => {
  console.log('=== ① 主题不含特征、正文是账单 → 应识别并导入 ===');
  {
    const dir = makeDir();
    const store = new Store(dir);
    seedMyCard(store);
    const srv = await startServer({
      inbox: [{ uid: 701, raw: mail('【重要】您有一笔待处理事项请查看', BILL_BODY) }],
    });
    const orig = imapModule.fetchUnseen;
    imapModule.fetchUnseen = (o) => orig(Object.assign({}, o, { ca: srv.ca }));
    process.env.IMAP_HOST = '127.0.0.1';
    process.env.IMAP_PORT = String(srv.port);
    process.env.IMAP_USER = 'u@qq.com';
    process.env.IMAP_PASS = 'code';
    process.env.IMAP_INSECURE = '1';
    try {
      const r = await mailimport.syncBills(store, {});
      check('扫描 1 封', r.scanned === 1, String(r.scanned));
      check('不被当作非账单跳过', r.skipped === 0, JSON.stringify({ s: r.skipped, r: r.results }));
      check('成功导入', r.imported === 1, String(r.imported));
      check('账单金额正确（3280）', r.results[0] && r.results[0].actions &&
        r.results[0].actions.some((a) => a.type === 'bill' && a.amount === 3280), JSON.stringify(r.results[0]));
    } finally {
      imapModule.fetchUnseen = orig;
      await srv.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  console.log('');
  console.log('=== ② 完全不含特征 → 跳过，但主题要可见 ===');
  {
    const dir = makeDir();
    const store = new Store(dir);
    seedMyCard(store);
    const srv = await startServer({
      inbox: [{ uid: 801, raw: mail('双倍积分活动', '积分翻倍，精彩好礼', 'ad@bank.example.com') }],
    });
    const orig = imapModule.fetchUnseen;
    imapModule.fetchUnseen = (o) => orig(Object.assign({}, o, { ca: srv.ca }));
    process.env.IMAP_HOST = '127.0.0.1';
    process.env.IMAP_PORT = String(srv.port);
    process.env.IMAP_USER = 'u@qq.com';
    process.env.IMAP_PASS = 'code';
    process.env.IMAP_INSECURE = '1';
    try {
      const r = await mailimport.syncBills(store, {});
      check('被跳过', r.skipped === 1, JSON.stringify({ s: r.skipped, r: r.results }));
      check('结果状态为 not-bill', r.results[0] && r.results[0].status === 'not-bill', JSON.stringify(r.results[0]));
      check('带主题（用户能看到是哪封）', r.results[0] && r.results[0].subject === '双倍积分活动', JSON.stringify(r.results[0]));
      check('带发件人', r.results[0] && r.results[0].from === 'ad@bank.example.com', JSON.stringify(r.results[0]));

      console.log('  --- status 暴露未识别清单 ---');
      routes.init(store);
      const st = await routes.handle('GET', '/api/mails/status', new URL('http://x/api/mails/status'), {});
      check('unrecognized 列表有 1 条', Array.isArray(st.body.unrecognized) && st.body.unrecognized.length === 1, JSON.stringify(st.body.unrecognized));
      check('清单含主题', st.body.unrecognized[0] && st.body.unrecognized[0].subject === '双倍积分活动', JSON.stringify(st.body.unrecognized[0]));

      console.log('  --- 补规则后可重新捞回 ---');
      const r2 = await mailimport.syncBills(store, { retryUnrecognized: true });
      check('清除了 not-bill 标记', r2.retryCleared === 1, String(r2.retryCleared));
      check('重新捞回后仍可见（可再次判断）', r2.results.length === 1 && r2.results[0].status === 'not-bill', JSON.stringify(r2.results));
    } finally {
      imapModule.fetchUnseen = orig;
      await srv.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  console.log('');
  console.log('========================================');
  console.log('结果: 通过 ' + passed + ' / 失败 ' + failed);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('测试异常:', e && e.stack || e);
  process.exit(1);
});

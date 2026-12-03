'use strict';

/* 账单同步链路测试：匹配 → 入库 → 幂等
 *
 * 不连真实邮箱：用本地模拟 IMAP 服务器喂构造好的账单邮件，验证完整链路。
 * 重点覆盖幂等（同一封邮件重复拉取不重复写库）与账单唯一性（同卡同月不重复建账单）。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const { startServer } = require('./imap-test-server');
const mailimport = require('../server/mailimport');
const { Store } = require('../server/db');

let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log('  ✅ ' + name); }
  else { failed++; console.log('  ❌ ' + name + (detail ? '  → ' + detail : '')); }
}

function makeDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mailimp-'));
}

/* 造一封账单邮件（原始字节） */
function billMail(uid, opts) {
  const o = opts || {};
  const text = [
    o.bank + '信用卡账单',
    '账单日期：' + (o.statementDate || '2026年11月08日'),
    '本期应还金额：￥' + (o.amount || '8,640.52'),
    '到期还款日：' + (o.dueDate || '2026年11月28日'),
    '您的信用卡尾号 ' + (o.cardTail || '1234') + '，本期账单如下：',
    '2026-11-02  星巴克咖啡  -38.00',
    '2026-11-03  京东商城  -1299.00',
  ].join('\n');
  const head = [
    'From: ' + (o.from || 'bill@cmbchina.com'),
    'Subject: ' + (o.subject || (o.bank || '招商银行') + '信用卡电子账单'),
    'Date: Tue, 11 Nov 2026 10:00:00 +0800',
    'Message-ID: <m' + uid + '@bank.com>',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: 8bit',
    '',
    '',
  ].join('\r\n');
  return { uid, raw: Buffer.concat([Buffer.from(head, 'utf8'), Buffer.from(text, 'utf8')]) };
}

/* 造一张持卡 */
function makeMyCard(id, bank, name) {
  return {
    id, cardId: 'c' + id, bank, name, org: '银联', level: '金卡',
    annualFee: 0, waiverType: '免年费', waiverCondition: '0', waiverPolicy: '',
    cardTail: '1234', last4: '1234', lastPayDate: '', billDay: 8, graceDays: 3,
    repayMode: 'fixed', repayValue: 28,
  };
}

(async () => {
  console.log('=== 1. 未配置邮箱时明确报错 ===');
  {
    const oldUser = process.env.IMAP_USER, oldPass = process.env.IMAP_PASS;
    delete process.env.IMAP_USER; delete process.env.IMAP_PASS;
    const dir = makeDir();
    const store = new Store(dir);
    const out = await mailimport.syncBills(store, {});
    check('返回 ok=false', out.ok === false);
    check('错误信息说明未配置', /未配置邮箱/.test(out.error), out.error);
    fs.rmSync(dir, { recursive: true, force: true });
    if (oldUser) process.env.IMAP_USER = oldUser;
    if (oldPass) process.env.IMAP_PASS = oldPass;
  }

  console.log('');
  console.log('=== 2. 完整链路：解析 → 匹配持卡 → 写账单与消费 ===');
  {
    const dir = makeDir();
    const store = new Store(dir);
    store.write('mycards', [makeMyCard('m1', '招商银行', '招行经典白')]);
    const srv = await startServer({ inbox: [billMail(101, {})] });
    process.env.IMAP_USER = 'u@qq.com';
    process.env.IMAP_PASS = 'code';
    process.env.IMAP_HOST = '127.0.0.1';
    process.env.IMAP_PORT = String(srv.port);
    // 让客户端信任测试证书：走 ca 参数（生产走系统根证书）
    const origFetch = require('../server/imap').fetchUnseen;
    require('../server/imap').fetchUnseen = (opts) => origFetch(Object.assign({}, opts, { ca: srv.ca, secure: srv.secure !== false }));
    try {
      const out = await mailimport.syncBills(store, {});
      check('同步成功', out.ok === true, out.error);
      check('扫描 1 封', out.scanned === 1, String(out.scanned));
      check('导入 1 封', out.imported === 1, String(out.imported));

      const bills = store.readArray('bills');
      check('生成 1 条账单', bills.length === 1, String(bills.length));
      check('账单金额正确', bills[0] && bills[0].amount === 8640.52, JSON.stringify(bills[0]));
      check('账单月份正确', bills[0] && bills[0].month === '2026-11', bills[0] && bills[0].month);
      check('账单到期日正确', bills[0] && bills[0].dueDate === '2026-11-28', bills[0] && bills[0].dueDate);
      check('账单关联到持卡', bills[0] && bills[0].myCardId === 'm1', bills[0] && bills[0].myCardId);
      check('账单标记未还', bills[0] && bills[0].paid === '未还', bills[0] && bills[0].paid);

      const cons = store.readArray('consumptions');
      check('生成 2 条消费明细', cons.length === 2, String(cons.length));
      // 存档：同步时把完整解析结果落库，供规则更新后重放
      const arc = mailimport.loadArchive(store);
      check('同步时存档 1 封', arc.length === 1, String(arc.length));
      check('存档 UID 正确', arc[0] && arc[0].uid === '101', JSON.stringify(arc[0] && arc[0].uid));
      check('存档含原始明细', arc[0] && Array.isArray(arc[0].parsed.txns) && arc[0].parsed.txns.length === 2, JSON.stringify(arc[0] && arc[0].parsed.txns));
      // 回归：账单曾因漏掉 store.write('bills') 而只存在内存里、没落库
      const { DatabaseSync } = require('node:sqlite');
      const sdb = new DatabaseSync(path.join(dir, 'cc-manager.db'));
      const hasRow = (n) => !!sdb.prepare('SELECT 1 FROM kv WHERE name = ?').get(n);
      check('账单已落库（SQLite kv 有 bills）', hasRow('bills'), 'kv 无 bills');
      check('消费已落库（SQLite kv 有 consumptions）', hasRow('consumptions'), 'kv 无 consumptions');
      sdb.close();
      // 同步状态仍由 mailimport 直接写独立 JSON 文件（不迁移，避免幂等丢失）
      check('账单状态文件已落盘', fs.existsSync(path.join(dir, 'mailState.json')), '文件不存在');
      check('消费金额为正（银行负数已转正）', cons[0] && cons[0].amount === 38, JSON.stringify(cons[0]));
      check('消费关联到持卡', cons[0] && cons[0].myCardId === 'm1');
    } finally {
      require('../server/imap').fetchUnseen = origFetch;
      await srv.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  console.log('');
  console.log('=== 3. 幂等：同一封邮件重复同步不产生重复数据 ===');
  {
    const dir = makeDir();
    const store = new Store(dir);
    store.write('mycards', [makeMyCard('m1', '招商银行', '招行经典白')]);
    const srv = await startServer({ inbox: [billMail(101, {})] });
    process.env.IMAP_HOST = '127.0.0.1';
    process.env.IMAP_PORT = String(srv.port);
    const origFetch = require('../server/imap').fetchUnseen;
    require('../server/imap').fetchUnseen = (opts) => origFetch(Object.assign({}, opts, { ca: srv.ca, secure: srv.secure !== false }));
    try {
      await mailimport.syncBills(store, {});
      const bills1 = store.readArray('bills').length;
      const cons1 = store.readArray('consumptions').length;

      // 第二次同步：同一 UID
      const out2 = await mailimport.syncBills(store, {});
      const bills2 = store.readArray('bills').length;
      const cons2 = store.readArray('consumptions').length;

      check('首次导入 1 条账单', bills1 === 1, String(bills1));
      check('二次同步后账单仍为 1 条', bills2 === 1, String(bills2));
      check('二次同步后消费仍为 2 条', cons2 === 2, String(cons2));
      // 已处理的邮件服务端侧就被滤掉（不重复拉全文），但仍计入 scanned/skipped
      check('二次同步报告为跳过', out2.imported === 0 && out2.skipped === 1, JSON.stringify({ i: out2.imported, s: out2.skipped }));
      check('二次扫描数仍为 1（总数含已处理）', out2.scanned === 1, String(out2.scanned));
      check('单独报告已处理数', out2.alreadyProcessed === 1, String(out2.alreadyProcessed));
    } finally {
      require('../server/imap').fetchUnseen = origFetch;
      await srv.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  console.log('');
  console.log('=== 4. 账单唯一性：不同邮件但同卡同月不重复建账单 ===');
  {
    const dir = makeDir();
    const store = new Store(dir);
    store.write('mycards', [makeMyCard('m1', '招商银行', '招行经典白')]);
    // 两封不同 UID 的邮件，同一张卡同一个账单月份
    const srv = await startServer({ inbox: [
      billMail(101, { amount: '8,640.52' }),
      billMail(102, { amount: '9,000.00' }),
    ] });
    process.env.IMAP_HOST = '127.0.0.1';
    process.env.IMAP_PORT = String(srv.port);
    const origFetch = require('../server/imap').fetchUnseen;
    require('../server/imap').fetchUnseen = (opts) => origFetch(Object.assign({}, opts, { ca: srv.ca, secure: srv.secure !== false }));
    try {
      await mailimport.syncBills(store, {});
      const bills = store.readArray('bills');
      check('只生成 1 条账单', bills.length === 1, String(bills.length));
      check('保留首封邮件的金额', bills[0] && bills[0].amount === 8640.52, JSON.stringify(bills[0]));
      const cons = store.readArray('consumptions');
      check('消费明细不重复（2 条）', cons.length === 2, String(cons.length));
    } finally {
      require('../server/imap').fetchUnseen = origFetch;
      await srv.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  console.log('');
  console.log('=== 5. 非账单邮件被过滤并标记 ===');
  {
    const dir = makeDir();
    const store = new Store(dir);
    store.write('mycards', [makeMyCard('m1', '招商银行', '招行经典白')]);
    const promoHead = [
      'From: marketing@cmbchina.com',
      'Subject: 尊享积分兑换好礼活动',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      '', '',
    ].join('\r\n');
    const srv = await startServer({ inbox: [
      { uid: 201, raw: Buffer.concat([Buffer.from(promoHead, 'utf8'), Buffer.from('积分翻倍活动火热进行中', 'utf8')]) },
    ] });
    process.env.IMAP_HOST = '127.0.0.1';
    process.env.IMAP_PORT = String(srv.port);
    const origFetch = require('../server/imap').fetchUnseen;
    require('../server/imap').fetchUnseen = (opts) => origFetch(Object.assign({}, opts, { ca: srv.ca, secure: srv.secure !== false }));
    try {
      const out = await mailimport.syncBills(store, {});
      check('营销邮件不导入', out.imported === 0, String(out.imported));
      check('营销邮件计为跳过', out.skipped === 1, String(out.skipped));
      check('未产生账单', store.readArray('bills').length === 0, String(store.readArray('bills').length));
      // 状态已记录 → 第二次不再重复扫描
      const out2 = await mailimport.syncBills(store, {});
      check('二次同步仍跳过（状态已记）', out2.skipped === 1, String(out2.skipped));
    } finally {
      require('../server/imap').fetchUnseen = origFetch;
      await srv.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  console.log('');
  console.log('=== 6. 匹配不到持卡时先入库、持卡栏留空 ===');
  {
    const dir = makeDir();
    const store = new Store(dir);
    store.write('mycards', [makeMyCard('m1', '交通银行', '交行某卡')]);
    const srv = await startServer({ inbox: [billMail(101, { bank: '招商银行', from: 'bill@cmbchina.com' })] });
    process.env.IMAP_HOST = '127.0.0.1';
    process.env.IMAP_PORT = String(srv.port);
    const origFetch = require('../server/imap').fetchUnseen;
    require('../server/imap').fetchUnseen = (opts) => origFetch(Object.assign({}, opts, { ca: srv.ca, secure: srv.secure !== false }));
    try {
      const out = await mailimport.syncBills(store, {});
      check('仍计为导入', out.imported === 1 && out.failed === 0, JSON.stringify({ i: out.imported, f: out.failed }));
      check('结果标记待关联', out.results[0] && out.results[0].status === 'ok' && out.results[0].pendingCard === true, JSON.stringify(out.results[0]));
      const bills = store.readArray('bills');
      const cons = store.readArray('consumptions');
      check('账单已入库但 myCardId 为空', bills.length === 1 && !bills[0].myCardId, JSON.stringify(bills));
      check('账单保留银行+尾号身份', bills[0] && bills[0].bank === '招商银行' && bills[0].cardTail === '1234', JSON.stringify(bills[0]));
      check('消费已入库但 myCardId 为空', cons.length === 2 && cons.every((c) => !c.myCardId), JSON.stringify(cons.map((c) => c.myCardId)));
      check('消费未误挂到唯一持卡', cons.every((c) => c.myCardId !== 'm1'), JSON.stringify(cons.map((c) => c.myCardId)));

      // 补上对应持卡后自动回填
      store.write('mycards', [makeMyCard('m1', '交通银行', '交行某卡'), makeMyCard('m2', '招商银行', '招商卡')]);
      const relinked = mailimport.relinkRecords(store);
      check('补卡后回填 2 条消费 + 1 条账单', relinked.consumptions === 2 && relinked.bills === 1, JSON.stringify(relinked));
      check('回填到新卡', store.readArray('consumptions').every((c) => c.myCardId === 'm2'), JSON.stringify(store.readArray('consumptions').map((c) => c.myCardId)));
    } finally {
      require('../server/imap').fetchUnseen = origFetch;
      await srv.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  console.log('');
  console.log('=== 7. dryRun 预演不写库 ===');
  {
    const dir = makeDir();
    const store = new Store(dir);
    store.write('mycards', [makeMyCard('m1', '招商银行', '招行经典白')]);
    const srv = await startServer({ inbox: [billMail(101, {})] });
    process.env.IMAP_HOST = '127.0.0.1';
    process.env.IMAP_PORT = String(srv.port);
    const origFetch = require('../server/imap').fetchUnseen;
    require('../server/imap').fetchUnseen = (opts) => origFetch(Object.assign({}, opts, { ca: srv.ca, secure: srv.secure !== false }));
    try {
      const out = await mailimport.syncBills(store, { dryRun: true });
      check('预演报告导入 1 封', out.imported === 1, String(out.imported));
      check('预演不写账单', store.readArray('bills').length === 0, String(store.readArray('bills').length));
      check('预演不写消费', store.readArray('consumptions').length === 0);
      check('预演不写状态文件', !fs.existsSync(path.join(dir, 'mailState.json')));
    } finally {
      require('../server/imap').fetchUnseen = origFetch;
      await srv.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  console.log('');
  console.log('=== 7.5 force 重拉：补存档不重复写业务 ===');
  {
    const dir = makeDir();
    const store = new Store(dir);
    store.write('mycards', [makeMyCard('m1', '招商银行', '招行经典白')]);
    const srv = await startServer({ inbox: [billMail(202, {})] });
    process.env.IMAP_USER = 'u@qq.com';
    process.env.IMAP_PASS = 'code';
    process.env.IMAP_HOST = '127.0.0.1';
    process.env.IMAP_PORT = String(srv.port);
    const origFetch = require('../server/imap').fetchUnseen;
    require('../server/imap').fetchUnseen = (opts) => origFetch(Object.assign({}, opts, { ca: srv.ca, secure: srv.secure !== false }));
    try {
      await mailimport.syncBills(store, {});
      const first = mailimport.loadArchive(store).length;
      const bills1 = store.readArray('bills').length;
      const cons1 = store.readArray('consumptions').length;
      // force：重新拉已处理邮件，存档不重复、业务不重复
      const out = await mailimport.syncBills(store, { force: true });
      check('force 同步成功', out.ok === true, out.error);
      check('force 后存档仍 1 封', mailimport.loadArchive(store).length === first && first === 1, String(mailimport.loadArchive(store).length));
      check('force 后账单不重复', store.readArray('bills').length === bills1, String(store.readArray('bills').length));
      check('force 后消费不重复', store.readArray('consumptions').length === cons1, String(store.readArray('consumptions').length));
    } finally {
      require('../server/imap').fetchUnseen = origFetch;
      await srv.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  console.log('=== 8. 持卡匹配逻辑（纯函数）===');
  {
    const cards = [
      makeMyCard('m1', '招商银行', '招行经典白'),
      Object.assign(makeMyCard('m2', '交通银行', '交行Y-POWER'), { cardTail: '5678', last4: '5678' }),
    ];
    check('银行+后四位匹配', (mailimport.matchMyCard(cards, { bank: '交通银行', cardTail: '5678' }) || {}).card.id === 'm2');
    check('同尾号跨银行不误配', mailimport.matchMyCard(cards, { bank: '招商银行', cardTail: '5678' }) === null);
    check('仅一张持卡也不兜底', mailimport.matchMyCard([cards[0]], { bank: '中国银行', cardTail: '3305' }) === null);
    check('尾号匹配（银行未识别）', (mailimport.matchMyCard(cards, { cardTail: '5678' }) || {}).card.id === 'm2');
    check('尾号不匹配时不误配', (mailimport.matchMyCard(cards, { cardTail: '9999' }) || {}).card === undefined);
    check('银行唯一时匹配', (mailimport.matchMyCard(cards, { bank: '交通银行' }) || {}).card.id === 'm2');
    check('空持卡列表不匹配', mailimport.matchMyCard([], { bank: '招商银行' }) === null);
  }

  console.log('');
  console.log('=== 8b. 工行：主题特征与银行别名 ===');
  {
    const icbcCard = Object.assign(makeMyCard('icbc', '工商银行', '牡丹卡'), { cardTail: '2440', last4: '2440' });
    check('工行真实主题被认作账单', mailimport.BILL_SUBJECT_HINT.test('中国工商银行信用卡电子账单'));
    check('还款通知仍不算账单', !mailimport.BILL_SUBJECT_HINT.test('招商银行信用卡-自动还款扣款通知'));
    check('「中国工商银行」匹配「工商银行」持卡',
      (mailimport.matchMyCard([icbcCard], { bank: '中国工商银行', cardTail: '2440' }) || {}).card.id === 'icbc');
    check('别名不跨银行误配', mailimport.matchMyCard([icbcCard], { bank: '建设银行', cardTail: '2440' }) === null);
    // 历史存档 replay 时 parsed.bank 仍是旧全称，落库也必须归一
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailimport-alias-'));
    try {
      const store = new Store(dir);
      mailimport.applyParsed(store, {
        bank: '中国工商银行', cardTail: '2440', month: '2026-11',
        amount: 100, dueDate: '2026-12-01',
        txns: [{ date: '2026-11-01', amount: 100, desc: '测试商户' }],
      }, null, { source: 'file' });
      const bills = store.readArray('bills');
      const cons = store.readArray('consumptions');
      check('历史全称账单落库归一为 工商银行', bills[0] && bills[0].bank === '工商银行', bills[0] && bills[0].bank);
      check('历史全称流水落库归一为 工商银行', cons[0] && cons[0].bank === '工商银行', cons[0] && cons[0].bank);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  console.log('');
  console.log('=== 9. 同步进度（前端轮询用）===');
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailimport-progress-'));
    const store = new Store(dir);
    fs.writeFileSync(path.join(dir, 'imapConfig.json'), JSON.stringify({
      user: 'u@qq.com', pass: 'code', host: '127.0.0.1', port: 993, enabled: true,
    }));
    const imapMod = require('../server/imap');
    const orig = imapMod.fetchUnseen;
    const seen = [];
    imapMod.fetchUnseen = async (opts) => {
      // 模拟服务端在等待 IO 时把进度推出来
      opts.onProgress('connect', '正在连接邮箱服务器…', 5);
      opts.onProgress('search', '正在搜索账单邮件…', 35);
      seen.push(mailimport.getProgress());
      return { mails: [], matched: 0, filtered: [] };
    };
    try {
      const out = await mailimport.syncBills(store, { dryRun: true });
      check('同步成功', out.ok === true);
      check('阶段进度被记录', seen[0] && seen[0].phase === 'search' && seen[0].percent === 35, JSON.stringify(seen[0]));
      const end = mailimport.getProgress();
      check('结束后 active 归零', end.active === false, JSON.stringify(end));
      check('结束后进度 100%', end.percent === 100, JSON.stringify(end));
    } finally {
      imapMod.fetchUnseen = orig;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  {
    // 未配置邮箱也必须清掉 active，否则前端会永远轮询
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailimport-progress2-'));
    const store = new Store(dir);
    try {
      await mailimport.syncBills(store, { dryRun: true });
      check('未配置时 active 归零', mailimport.getProgress().active === false);
    } finally {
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

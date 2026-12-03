'use strict';

/* PDF 附件账单同步测试：纯 Node 解压 PDF → 解析 → 匹配持卡 → 入库
 *
 * 用真实中行账单 PDF 做样本，覆盖「邮件正文只有一句请查收、账单全在 PDF 附件」的场景。
 * 样本不存在时跳过 PDF 相关用例，不阻塞其他回归。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const pdftext = require('../server/pdftext');
const mb = require('../server/mailbill');
const imap = require('../server/imap');
const mailimport = require('../server/mailimport');
const { startServer } = require('./imap-test-server');
const { Store } = require('../server/db');

const SAMPLE = path.join(os.homedir(), 'Downloads', '中国银行信用卡电子合并账单2026年11月账单.PDF');
const SAMPLE_ICBC = path.join(os.homedir(), 'Downloads', '2026年8月信用卡账单_202612022340031014741161.pdf');
const SAMPLE_CITIC_17 = path.join(os.homedir(), 'Documents', '中信', '2017年中信信用卡账单_2017_4617519_41_20261130235516.pdf');
const SAMPLE_CITIC_21 = path.join(os.homedir(), 'Documents', '中信', '2021年中信信用卡账单_2021_4617519_49_20261130235518.pdf');
const SAMPLE_CITIC_23 = path.join(os.homedir(), 'Documents', '中信', '2023年中信信用卡账单_2023_4617519_53_20261130235519.pdf');
const SAMPLE_CITIC_24 = path.join(os.homedir(), 'Documents', '中信', '2024年中信信用卡账单_2024_4617519_55_20261130235520.pdf');
const SUBJECT = '中国银行信用卡电子账单2026年11月账单';
const FROM = 'boczhanddan@bankofchina.com';

let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log('  ✅ ' + name); }
  else { failed++; console.log('  ❌ ' + name + (detail ? '  → ' + detail : '')); }
}

function makeMyCard() {
  return {
    id: 'm1', cardId: 'c1', bank: '中国银行', name: '中行金卡', org: '银联', level: '金卡',
    annualFee: 0, waiverType: '免年费', waiverCondition: '0', waiverPolicy: '',
    cardTail: '3305', lastPayDate: '', billDay: 23, graceDays: 3,
    repayMode: 'fixed', repayValue: 13,
  };
}

/* 构造一封「正文只有请查收 + PDF 附件」的账单邮件 */
function makePdfMail(uid, buf, from, subject) {
  const lines = [
    'From: ' + (from || FROM),
    'Subject: ' + (subject || SUBJECT),
    'Date: Wed, 25 Nov 2026 12:36:00 +0800',
    'Message-ID: <pdf' + uid + '@bank.com>',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="BND"',
    '',
    '--BND',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: 8bit',
    '',
    '中国银行信用卡电子合并账单，可查看和下载，请查收！',
    '--BND',
    'Content-Type: application/pdf; name="statement.pdf"',
    'Content-Disposition: attachment; filename="statement.pdf"',
    'Content-Transfer-Encoding: base64',
    '',
    buf.toString('base64'),
    '--BND--',
    '',
  ];
  // 整封邮件按 UTF-8 落字节：头部中文由 decodeMimeWords 的启发式还原，
  // 若按 latin1 截断，中文会变成不可逆乱码（真实邮件不会这样构造）。
  return { uid, raw: Buffer.from(lines.join('\r\n'), 'utf8') };
}

(async () => {
  console.log('=== 0. 银行名统一：不带「中国」前缀，才能与持卡库匹配 ===');
  check('工行发件人推断为 工商银行',
    mb.guessBank({ from: 'bill@icbc.com.cn' }, '') === '工商银行',
    mb.guessBank({ from: 'bill@icbc.com.cn' }, ''));
  check('建行发件人推断为 建设银行',
    mb.guessBank({ from: 'bill@ccb.com' }, '') === '建设银行',
    mb.guessBank({ from: 'bill@ccb.com' }, ''));
  check('工行真实主题仍可推断（含中国二字）',
    mb.guessBank({ subject: '中国工商银行信用卡电子账单' }, '') === '工商银行',
    mb.guessBank({ subject: '中国工商银行信用卡电子账单' }, ''));

  if (!fs.existsSync(SAMPLE)) {
    console.log('⚠️ 样本不存在，跳过 PDF 用例：' + SAMPLE);
  } else {
    const buf = fs.readFileSync(SAMPLE);

    console.log('=== 1. PDF 文本提取（零 npm 依赖） ===');
    const lines = pdftext.extractLines(buf);
    check('提取到文本行', lines.length > 50, String(lines.length));
    check('含账单标题', lines.some((l) => l.indexOf('中国银行信用卡账单') >= 0));
    check('含到期还款日标签', lines.some((l) => l.indexOf('到期还款日') >= 0));
    check('含金额 192.82', lines.indexOf('192.82') >= 0);
    check('含还款日 2026-12-13', lines.indexOf('2026-12-13') >= 0);

    console.log('');
    console.log('=== 2. PDF 账单解析 ===');
    const r = mb.parseBillPdf(buf, { mail: { subject: SUBJECT, from: FROM } });
    check('解析成功', r.ok === true, r.reason);
    check('金额 192.82 元（非分）', r.amount === 192.82, String(r.amount));
    check('到期还款日 2026-12-13', r.dueDate === '2026-12-13', r.dueDate);
    check('账单日 2026-11-23', r.statementDate === '2026-11-23', r.statementDate);
    check('账单月份 2026-11', r.month === '2026-11', r.month);
    check('卡尾号 3305', r.cardTail === '3305', r.cardTail);
    check('银行 中国银行', r.bank === '中国银行', r.bank);
    check('消费明细已提取', r.txns.length >= 10, String(r.txns.length));

    console.log('');
    console.log('=== 3. MIME 附件收集 ===');
    const parsed = imap.parseMessage(makePdfMail(500, buf).raw);
    check('解析出 1 个附件', parsed.attachments.length === 1, String(parsed.attachments.length));
    check('正文仍是「请查收」', /请查收/.test(parsed.text), parsed.text);
    const att = parsed.attachments[0];
    check('附件名 statement.pdf', att && att.filename === 'statement.pdf', att && att.filename);
    check('附件字节完整还原', !!(att && att.buf.equals(buf)), String(att && att.buf.length));

    console.log('');
    console.log('=== 4. 端到端：正文无要素 → PDF 回退 → 入库 ===');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfbill-'));
    const store = new Store(dir);
    store.write('mycards', [makeMyCard()]);
    let srv;
    try {
      srv = await startServer({ inbox: [makePdfMail(501, buf)] });
      const envKeys = ['IMAP_USER', 'IMAP_PASS', 'IMAP_HOST', 'IMAP_PORT'];
      const envOld = {};
      envKeys.forEach((k) => { envOld[k] = process.env[k]; });
      process.env.IMAP_USER = 'u@qq.com';
      process.env.IMAP_PASS = 'code';
      process.env.IMAP_HOST = '127.0.0.1';
      process.env.IMAP_PORT = String(srv.port);
      const origFetch = imap.fetchUnseen;
      imap.fetchUnseen = (opts) => origFetch(Object.assign({}, opts, { ca: srv.ca, secure: srv.secure !== false }));
      try {
        const out = await mailimport.syncBills(store, {});
        check('同步成功', out.ok === true, out.error);
        check('导入 1 封', out.imported === 1, String(out.imported));
        check('结果标记 PDF 来源', out.results[0] && out.results[0].source === 'pdf',
          JSON.stringify(out.results[0] && out.results[0].source));
        const bills = store.readArray('bills');
        check('账单金额 192.82', bills[0] && bills[0].amount === 192.82, JSON.stringify(bills[0]));
        check('账单还款日 2026-12-13', bills[0] && bills[0].dueDate === '2026-12-13', bills[0] && bills[0].dueDate);
        check('账单月份 2026-11', bills[0] && bills[0].month === '2026-11', bills[0] && bills[0].month);
      } finally {
        imap.fetchUnseen = origFetch;
        envKeys.forEach((k) => {
          if (envOld[k] === undefined) delete process.env[k];
          else process.env[k] = envOld[k];
        });
      }
    } finally {
      if (srv && srv.close) await srv.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }

    console.log('');
    console.log('=== 5. 工行 PDF：文本提取与解析 ===');
    if (!fs.existsSync(SAMPLE_ICBC)) {
      console.log('⚠️ 工行样本不存在，跳过：' + SAMPLE_ICBC);
    } else {
      const ibuf = fs.readFileSync(SAMPLE_ICBC);
      const ilines = pdftext.extractLines(ibuf);
      check('工行 PDF 中文可提取', ilines.some((l) => l.indexOf('账单周期') >= 0), String(ilines.length));
      check('工行 PDF 金额行可提取', ilines.indexOf('429.28/RMB') >= 0, '');
      const ir = mb.parseBillPdf(ibuf, { mail: { subject: '中国工商银行信用卡电子账单', from: 'bill@icbc.com.cn' } });
      check('工行解析成功', ir.ok === true, ir.reason);
      check('工行银行名不带中国', ir.bank === '工商银行', ir.bank);
      check('工行应还款额 429.28', ir.amount === 429.28, String(ir.amount));
      check('工行最低还款额 42.93', ir.minimumPayment === 42.93, String(ir.minimumPayment));
      check('工行账单月 2026-08', ir.month === '2026-08', ir.month);
      check('工行还款日 2026-09-10', ir.dueDate === '2026-09-10', ir.dueDate);
      check('工行卡尾 2440', ir.cardTail === '2440', ir.cardTail);
      check('工行明细 10 笔', ir.txns.length === 10, String(ir.txns.length));
      check('存入交易标记为退款', ir.txns.some((t) => t.refund && t.amount === 359.11),
        JSON.stringify(ir.txns.filter((t) => t.refund)));

      console.log('');
      console.log('=== 6. 工行端到端：真实主题走完整链路 ===');
      const idir = fs.mkdtempSync(path.join(os.tmpdir(), 'icbcbill-'));
      const istore = new Store(idir);
      istore.write('mycards', [{ id: 'icbc', bank: '工商银行', name: '牡丹卡', last4: '2440' }]);
      let isrv;
      try {
        // 真实邮件主题由用户提供，不取 PDF 文件名
        isrv = await startServer({ inbox: [makePdfMail(601, ibuf, 'bill@icbc.com.cn', '中国工商银行信用卡电子账单')] });
        const envKeys = ['IMAP_USER', 'IMAP_PASS', 'IMAP_HOST', 'IMAP_PORT'];
        const envOld = {};
        envKeys.forEach((k) => { envOld[k] = process.env[k]; });
        process.env.IMAP_USER = 'u@qq.com';
        process.env.IMAP_PASS = 'code';
        process.env.IMAP_HOST = '127.0.0.1';
        process.env.IMAP_PORT = String(isrv.port);
        const origFetch = imap.fetchUnseen;
        imap.fetchUnseen = (opts) => origFetch(Object.assign({}, opts, { ca: isrv.ca, secure: isrv.secure !== false }));
        try {
          const out = await mailimport.syncBills(istore, {});
          check('工行邮件同步成功', out.ok === true, out.error);
          check('导入 1 封', out.imported === 1, JSON.stringify(out.results));
          const bills = istore.readArray('bills');
          check('账单金额 429.28', bills[0] && bills[0].amount === 429.28, JSON.stringify(bills[0]));
          check('别名匹配到工商银行持卡', bills[0] && bills[0].myCardId === 'icbc', JSON.stringify(bills[0]));
        } finally {
          imap.fetchUnseen = origFetch;
          envKeys.forEach((k) => {
            if (envOld[k] === undefined) delete process.env[k];
            else process.env[k] = envOld[k];
          });
        }
      } finally {
        if (isrv && isrv.close) await isrv.close();
        fs.rmSync(idir, { recursive: true, force: true });
      }
    }
  }

  console.log('');
  console.log('=== 7. 中信年度账单：按字体解码 + 多期解析 ===');
  const citicCases = [
    ['2017', SAMPLE_CITIC_17, 7, '2017-06', 101.29, '2017-07-01', 20],
    ['2021', SAMPLE_CITIC_21, 12, '2021-01', 4579.6, '2021-01-31', 70],
    ['2023', SAMPLE_CITIC_23, 11, '2023-01', 263.81, '2023-01-31', 100],
    ['2024', SAMPLE_CITIC_24, 12, '2024-01', 1310.01, '2024-02-07', 100],
  ];
  for (const [year, sample, periodCount, firstMonth, firstAmount, firstDue, minTxns] of citicCases) {
    if (!fs.existsSync(sample)) { console.log('⚠️ 中信 ' + year + ' 样本不存在，跳过'); continue; }
    const cbuf = fs.readFileSync(sample);
    const clines = pdftext.extractLinesByFont(cbuf);
    check(year + ' 按字体解码出中文', clines.some((l) => l === '账单日'), String(clines.length));
    // 2021 版金额带千分位逗号，原文是 4,579.60；其余年份是纯数字
    const amountLine = year === '2021' ? '4,579.60' : String(firstAmount);
    check(year + ' 金额无串字', clines.indexOf(amountLine) >= 0, amountLine);
    const cr = mb.parseBillPdf(cbuf, { mail: { subject: year + '年中信信用卡账单.pdf', from: 'bill@citicbank.com' } });
    check(year + ' 解析成功', cr.ok === true, cr.reason);
    check(year + ' 期数 ' + periodCount, cr.periods && cr.periods.length === periodCount,
      cr.periods && String(cr.periods.length));
    check(year + ' 首期月份', cr.periods && cr.periods[0].month === firstMonth,
      cr.periods && cr.periods[0].month);
    check(year + ' 首期金额', cr.periods && cr.periods[0].amount === firstAmount,
      String(cr.periods && cr.periods[0].amount));
    check(year + ' 首期到期日', cr.periods && cr.periods[0].dueDate === firstDue,
      cr.periods && cr.periods[0].dueDate);
    check(year + ' 卡尾 9120', cr.cardTail === '9120', cr.cardTail);
    const all = cr.periods ? cr.periods.reduce((a, p) => a.concat(p.txns), []) : [];
    check(year + ' 明细非空', all.length >= minTxns, String(all.length));
    check(year + ' 负数标退款', all.some((t) => t.refund), '');
    check(year + ' 还款由入库层排除', all.some((t) => t.refund && /还款/.test(t.desc)), '');
    if (year === '2017' || year === '2021') {
      // 年度账单混有旧卡与新卡：原文确有两种尾号，解析后必须全部归一到新卡，
      // 不能把一个账户拆成多张卡。
      const oldTail = year === '2017' ? '0813' : '8953';
      check(year + ' 原文含旧卡 ' + oldTail, clines.some((l) => l.indexOf(oldTail) >= 0), '');
      check(year + ' 每期卡尾均归一为 9120',
        cr.periods.every((p) => p.cardTail === '9120'),
        JSON.stringify(cr.periods.map((p) => p.cardTail)));
    }
    if (year === '2021') {
      check('2021 原文含千分位交易金额', clines.indexOf('2,278.98') >= 0, '');
      check('2021 千分位大额交易解析', all.some((t) => t.amount === 2278.98), '');
    }
  }

  console.log('');
  console.log('=== 8. 中信 dryRun 入库：每期一条账单、不写库 ===');
  if (fs.existsSync(SAMPLE_CITIC_24)) {
    const cdir = fs.mkdtempSync(path.join(os.tmpdir(), 'citicbill-'));
    const cstore = new Store(cdir);
    try {
      const cbuf = fs.readFileSync(SAMPLE_CITIC_24);
      const cr = mb.parseBillPdf(cbuf, { mail: { subject: '2024年中信信用卡账单.pdf', from: 'bill@citicbank.com' } });
      cr.bank = '中信银行';
      const acts = mailimport.applyParsed(cstore, cr, null, {
        dryRun: true, source: 'file', sourceFile: '2024年中信信用卡账单.pdf',
      });
      check('12 期各生成一条账单动作', acts.filter((a) => a.type === 'bill').length === 12,
        String(acts.filter((a) => a.type === 'bill').length));
      check('流水动作 12 条', acts.filter((a) => a.type === 'consumptions').length === 12,
        String(acts.filter((a) => a.type === 'consumptions').length));
      check('dryRun 不写账单', cstore.readArray('bills').length === 0, '');
      check('dryRun 不写流水', cstore.readArray('consumptions').length === 0, '');
    } finally {
      fs.rmSync(cdir, { recursive: true, force: true });
    }
  }

  console.log('');
  console.log('========================================');
  console.log('结果: 通过 ' + passed + ' / 失败 ' + failed);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('测试异常:', (e && e.stack) || e);
  process.exit(1);
});

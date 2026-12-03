'use strict';

/* 账单邮件同步：QQ 邮箱 → 账单数据（bills）+ 消费明细（consumptions）
 *
 * 链路：IMAP 拉未读邮件 → 识别账单邮件 → 解析 → 匹配持卡 → 写库（消费 + 退款流水）
 *
 * 幂等是本模块的核心约束：
 *   邮件用 UID 标识，UID 在同一邮箱内稳定不变（序号会漂移，UID 不会）。
 *   已处理的 UID 记在 mailState.processed（持久化到 data/mailState.json），
 *   同一封邮件重复拉取不会重复写库。
 *   另有一层「账单唯一性」兜底：同一持卡 + 同一出账月份只允许一条账单
 *   （与 POST /api/bills 的校验口径一致），避免解析差异导致重复账单。
 *
 * 持卡匹配：必须「银行 + 卡号后四位」同时命中；匹配不到时允许先入库，
 * 保留 bank/cardTail 作为待关联身份，新增对应持卡后自动回填。
 * 禁止「仅一张持卡就归过去」的兜底 —— 那会把所有银行的账单挂到同一张卡。
 */

const imap = require('./imap');
const mb = require('./mailbill');
const U = require('./util');

/* 同步进度：单进程内存状态，仅供前端轮询展示。
 * 为什么不放 state 文件：进度是秒级易变的瞬时值，落盘只会制造无谓 IO；
 * 容器重启后归零也无害（前端只在同步进行中轮询）。 */
const progress = {
  active: false,
  phase: '',
  detail: '',
  percent: 0,
  at: 0,
};
function setProgress(phase, detail, percent) {
  progress.phase = String(phase || '');
  progress.detail = String(detail || '');
  progress.percent = Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : progress.percent;
  progress.at = Date.now();
}
function getProgress() {
  return {
    active: progress.active,
    phase: progress.phase,
    detail: progress.detail,
    percent: progress.percent,
    at: progress.at,
  };
}

/* 邮件存档：解析结果（含全部原始明细与退款标记）持久化为业务事实源。
 * 为什么必须存：同步时只把 parsed.txns 清洗后写 consumptions，原始明细被丢弃；
 * 后来退款/还款识别规则改了，历史邮件已记入 processed 不会重拉，漏掉的数据再也补不回来。
 * 存档后业务层可随时从原始解析结果重放（replayArchive），规则修一次补一次。
 * 按 UID 幂等：重复拉取同一封邮件不产生第二条存档。 */
const ARCHIVE_KEY = 'mailArchive';
function loadArchive(store) {
  return store.readArray(ARCHIVE_KEY);
}
function archiveMail(store, mail, parsed) {
  const list = loadArchive(store);
  const uidKey = String(mail.uid || '');
  const rec = {
    uid: uidKey,
    subject: String(mail.subject || ''),
    from: String(mail.from || ''),
    date: String(mail.date || ''),
    mailbox: String(mail.mailbox || ''),
    // 存完整解析结果：txns 的原始 refund/signed/desc 都在，业务规则变更可重放
    parsed: parsed,
    archivedAt: new Date().toISOString(),
  };
  const i = list.findIndex((x) => String(x.uid) === uidKey);
  const changed = i < 0 || !sameArchive(list[i], rec);
  if (i >= 0) list[i] = rec; else list.push(rec);
  if (changed) store.write(ARCHIVE_KEY, list);
  return { changed, isNew: i < 0 };
}
function sameArchive(a, b) {
  // 内容未变则不重写（避免每天同步都把整块数组落盘）
  return a && b && a.subject === b.subject && a.from === b.from
    && JSON.stringify(a.parsed) === JSON.stringify(b.parsed);
}

/* ---------- 配置 ---------- */

/* 邮箱配置存在 data/imapConfig.json（前端可配置）。
 *
 * 优先级：前端保存的配置 > 环境变量。
 * 环境变量仍保留作为「容器级预置」手段（例如 NAS 上用 .env 统一管理），
 * 但前端配置更方便，改完立即生效、无需重建容器。
 *
 * 授权码落盘说明：与推送通道凭证（notify.json）一致 —— 都是明文存 data/ 卷。
 * 该卷只在容器内可见；但也意味着**备份 data/ 时会带上授权码**，需自行留意。
 * 想要「不落盘」的用户应改用环境变量注入（此时前端只读不可写）。
 */
function configPath(dataDir) {
  return require('path').join(dataDir, 'imapConfig.json');
}

function loadSavedConfig(dataDir) {
  const fs = require('fs');
  try {
    const raw = JSON.parse(fs.readFileSync(configPath(dataDir), 'utf8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch (e) {
    return {};
  }
}

function saveSavedConfig(dataDir, cfg) {
  const fs = require('fs');
  const path = require('path');
  const p = configPath(dataDir);
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(cfg, null, 2));
    return true;
  } catch (e) {
    console.error('[CC-Manager] 邮箱配置保存失败:', e && e.message);
    return false;
  }
}

/* 从环境变量读配置。
 * IMAP_USER      QQ 邮箱完整地址（如 12345678@qq.com）
 * IMAP_PASS      16 位授权码（QQ 邮箱网页端「设置 → 账号与安全」生成）
 * IMAP_HOST      默认 imap.qq.com
 * IMAP_PORT      默认 993
 * IMAP_ENABLED   设 '1' 开启定时拉取（默认关，避免未配置时反复报错）
 * IMAP_SUBJECT_KEYWORD  主题包含关键词（默认 电子账单；清空则不过滤）
 */
function loadConfig(dataDir) {
  const saved = dataDir ? loadSavedConfig(dataDir) : {};
  const envUser = String(process.env.IMAP_USER || '').trim();
  const envPass = String(process.env.IMAP_PASS || '').trim();
  // 凭据（user/pass）：环境变量优先于前端保存 ——
  // 用户既然用环境变量预置了凭据，就不该被页面配置悄悄顶掉（部署级配置优先）。
  // 其他项（host/port/enabled）：前端优先，环境变量只作默认值 ——
  // 自建邮件服务器、临时开关这类需求页面改更方便。
  const user = envUser || String(saved.user || '').trim();
  const pass = envPass || String(saved.pass || '').trim();
  const host = String(saved.host || process.env.IMAP_HOST || 'imap.qq.com').trim();
  const port = parseInt(saved.port || process.env.IMAP_PORT || '993', 10) || 993;
  // enabled：前端明确设置时以其为准，否则看环境变量
  const enabledRaw = saved.enabled !== undefined ? saved.enabled : process.env.IMAP_ENABLED;
  // 搜索范围：默认最近 30 天（含已读）。账单邮件常已被用户读过变成「已读」，
  // 只搜未读会永远抓不到 —— 这是实际使用中踩到的坑。
  // 0 = 不限天数（扫全部邮件）：QQ 邮箱 IMAP「收取全部邮件」设置生效后，历史账单才可见。
  const sinceRaw = saved.sinceDays !== undefined ? saved.sinceDays : process.env.IMAP_SINCE_DAYS;
  const sinceNum = sinceRaw === undefined || sinceRaw === '' ? 30 : Number(sinceRaw);
  const sinceDays = Number.isFinite(sinceNum) ? Math.max(0, Math.min(365, Math.trunc(sinceNum))) : 30;
  const unreadOnly = saved.unreadOnly === true || saved.unreadOnly === '1';
  // 账单邮件常被用户归到自定义文件夹（如 QQ 邮箱「信用卡」），默认 INBOX，可配置
  const mailbox = String(saved.mailbox || process.env.IMAP_MAILBOX || 'INBOX').trim() || 'INBOX';
  // 主题过滤条件：唯一条件就是主题包含「电子账单」（工行主题也含此词）。
  // 服务端 SEARCH SUBJECT 先筛 + 客户端按解码后主题复核；用户显式清空可关闭过滤。
  // 注意：「电子合并账单」这类变体不含连续「电子账单」四字，会被过滤掉——这是收敛后的预期行为。
  const subjectKeywordRaw = saved.subjectKeyword !== undefined
    ? saved.subjectKeyword : process.env.IMAP_SUBJECT_KEYWORD;
  const subjectKeyword = String(subjectKeywordRaw === undefined || subjectKeywordRaw === null
    ? '电子账单' : subjectKeywordRaw).trim();
  return {
    user, pass, host, port, sinceDays, unreadOnly, mailbox, subjectKeyword,
    enabled: enabledRaw === true || enabledRaw === '1' || enabledRaw === 1,
    configured: !!user && !!pass,
    source: envUser || envPass ? 'env' : (saved.user || saved.pass ? 'saved' : 'none'),
  };
}

/* 从已保存的配置连接 IMAP，列出可选文件夹（邮箱名保持服务端原始形式）。
 * 凭据沿用 loadConfig：环境变量预置时同样能列出来，前端不必重填授权码。
 */
async function listMailboxes(dataDir) {
  const cfg = loadConfig(dataDir);
  if (!cfg.configured) {
    return { ok: false, folders: [], error: '未配置邮箱（请先填写 QQ 邮箱与授权码并保存）' };
  }
  try {
    const folders = await imap.fetchMailboxes({
      host: cfg.host, port: cfg.port, user: cfg.user, pass: cfg.pass,
    });
    return { ok: true, folders: folders, error: '' };
  } catch (e) {
    console.error('[CC-Manager] 获取邮箱文件夹失败:', e && e.message ? e.message : e);
    return { ok: false, folders: [], error: '邮箱连接失败：' + (e && e.message ? e.message : e) };
  }
}

/* 哪些主题/发件人算「账单邮件」—— 用来过滤掉银行的营销邮件、催收短信等。
 * 判定宽松些：宁可多进来让解析器拒绝，也别漏掉账单（漏 = 用户数据缺失）。
 * 误判的代价只是「解析失败」并留下记录，不会写错数据；漏判的代价是账单丢失。
 */
// 唯一账单特征：主题含「电子账单」。工行主题「中国工商银行信用卡电子账单」也含此词，
// 无需放宽；「招商银行信用卡-自动还款扣款通知」「账单分期营销」仍不算账单。
const BILL_SUBJECT_HINT = /电子账单/;

/* ---------- 状态存储 ---------- */

/* 已处理邮件的状态。放在 data/mailState.json。
 * 结构：{ processed: { "<uid>": {at, month, amount, myCardId, subject} } }
 */
function statePath(dataDir) {
  return require('path').join(dataDir, 'mailState.json');
}

function loadState(dataDir) {
  const fs = require('fs');
  const p = statePath(dataDir);
  try {
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    return raw && typeof raw === 'object' ? raw : { processed: {} };
  } catch (e) {
    return { processed: {} };
  }
}

function saveState(dataDir, state) {
  const fs = require('fs');
  const path = require('path');
  const p = statePath(dataDir);
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(state, null, 2));
  } catch (e) {
    // 状态写失败不阻断本次导入，但要记日志（否则下次会重复导入）
    console.error('[CC-Manager] 邮件状态写入失败（下次可能重复导入）:', e && e.message);
  }
}

/* ---------- 持卡匹配 ---------- */

/* 持卡身份标签：银行 + 卡号后四位。
 * 我的持卡字段是 last4，历史测试数据/旧记录里还可能叫 cardTail 或 cardNo，
 * 三种都认，否则真实库里的 last4 永远匹配不上，最后落到「仅一张」兜底。 */
function cardTailOf(m) {
  const raw = m && (m.last4 || m.cardTail || m.cardNo);
  return String(raw || '').replace(/\D/g, '').slice(-4);
}

/* 银行名别名：解析器现在直接输出短名，历史存档/旧数据里仍可能有「中国工商银行」等全称，
 * 严格相等会匹配不上。身份匹配与落库标签都经过这里归一，保证全链路一致。 */
const BANK_ALIASES = { '中国工商银行': '工商银行', '中国建设银行': '建设银行', '中国农业银行': '农业银行' };
function normBank(b) {
  const s = String(b || '').trim();
  return BANK_ALIASES[s] || s;
}

function bankOf(m) {
  return normBank(m && m.bank);
}

function identityKey(bank, tail) {
  return String(bank || '').trim() + '|' + String(tail || '').slice(-4);
}

/* 按「银行 + 后四位」找持卡。返回卡对象或 null。
 * 只有身份两项齐全时才查；缺一项就别猜，宁可留空等后续补。 */
function findCardByBankTail(myCards, bank, tail) {
  const b = normBank(bank);
  const t = String(tail || '').replace(/\D/g, '').slice(-4);
  if (!b || t.length !== 4 || !Array.isArray(myCards)) return null;
  const key = identityKey(b, t);
  return myCards.find((m) => identityKey(bankOf(m), cardTailOf(m)) === key) || null;
}

/* 从持卡列表里找出与邮件对应的卡。
 * 优先级：银行 + 后四位 → 后四位（银行未知）→ 银行唯一（后四位缺失）。
 * 不再有「仅一张持卡」兜底 —— 那正是把所有账单挂到同一张卡的根因。
 *
 * 返回 {card, reason} 或 null。
 */
function matchMyCard(myCards, parsed) {
  if (!Array.isArray(myCards) || !myCards.length) return null;

  const bank = normBank(parsed.bank);
  const tail = String(parsed.cardTail || '').replace(/\D/g, '').slice(-4);
  const subject = String(parsed.subject || '');

  // ① 银行 + 后四位双命中（唯一可信口径）
  if (bank && tail.length === 4) {
    const hit = findCardByBankTail(myCards, bank, tail);
    return hit ? { card: hit, reason: '银行 + 卡号后四位匹配' } : null;
  }

  // ② 只有尾号：不同银行尾号可能重复，命中多张时不能默认选第一张
  if (tail.length === 4) {
    const tailHits = myCards.filter((m) => cardTailOf(m) === tail);
    if (tailHits.length === 1) return { card: tailHits[0], reason: '卡号后四位 ' + tail + '（银行未识别）' };
    if (tailHits.length > 1) {
      const byName = tailHits.find((m) => m.name && subject.indexOf(String(m.name).slice(0, 4)) >= 0);
      if (byName) return { card: byName, reason: '卡号后四位 + 卡名匹配' };
    }
    return null;
  }

  // ③ 只有银行：仅当该银行在持卡里唯一时才认，绝不跨银行兜底
  if (bank) {
    const sameBank = myCards.filter((m) => bankOf(m) === bank);
    if (sameBank.length === 1) return { card: sameBank[0], reason: '银行唯一匹配（' + bank + '）' };
  }

  return null;
}

/* ---------- 入库 ---------- */

/* 把解析结果写入 bills / consumptions。
 * store：项目的 Store 实例（routes.init 时注入）
 * opts：{ dryRun } dryRun=true 时只返回将要做的动作，不写库
 */
function applyParsed(store, parsed, matched, opts) {
  const o = opts || {};
  // 年度账单（中信）：一份 PDF 含 11~12 期。每期独立生成账单与流水，
  // 用每期字段覆盖主字段后递归复用同一条入库链路，最后汇总动作返回。
  if (Array.isArray(parsed.periods) && parsed.periods.length) {
    const all = [];
    for (const p of parsed.periods) {
      const one = Object.assign({}, parsed, p);
      // 子期对象不能继承 periods，否则递归永远停不下来
      delete one.periods;
      all.push(...applyParsed(store, one, matched, o));
    }
    return all;
  }
  const actions = [];
  // matched=null 是正常路径：账单先按银行+尾号入库，持卡栏留空，后续加卡自动回填。
  const matchedCard = matched && matched.card ? matched.card : null;
  const myCardId = matchedCard ? matchedCard.id : '';
  // 来源区分：邮箱同步 source='mail'；消费记录页上传账单文件 source='file'。
  // 两者共用同一条入库链路，但溯源信息不同（邮件记 UID，文件记文件名）。
  const source = o.source || 'mail';
  const sourceFile = String(o.sourceFile || '');
  const sourceLabel = source === 'file' ? '文件导入：' : '邮件导入：';
  // 消费明细的闭环标签：银行 + 脱敏卡号 + 来源邮件 UID。
  // 卡号只留后 4 位（不存完整卡号），既能对账又不增加泄露面。
  // 落库标签也归一：历史存档 replay 时 parsed.bank 仍是旧全称，
  // 不归一会让消费记录带「中国工商银行」，与持卡/筛选的短名对不上。
  const bankTag = normBank(String(parsed.bank || bankOf(matchedCard) || '').trim());
  const cardTail = String(parsed.cardTail || cardTailOf(matchedCard) || '').slice(-4);
  const mailUid = String(o.mailUid || '');

  // ① 账单（未关联时用银行+尾号+月份判重，避免不同银行的账单互相占位）
  const bills = store.readArray('bills');
  const existingBill = bills.find((b) => b.month === parsed.month && (
    myCardId
      ? b.myCardId === myCardId
      : !b.myCardId && bankTag && cardTail && b.bank === bankTag && String(b.cardTail || '').slice(-4) === cardTail
  ));
  if (existingBill) {
    actions.push({ type: 'bill', status: 'skip', reason: (myCardId ? '该卡 ' : '该银行+尾号 ') + parsed.month + ' 账单已存在（金额 ' + existingBill.amount + '）' });
  } else {
    const rec = {
      id: U.uid(),
      myCardId: myCardId,
      month: parsed.month,
      amount: Math.round(Number(parsed.amount) * 100) / 100,
      dueDate: parsed.dueDate || '',
      // 身份标签随账单落库：后续新增持卡时据此回填 myCardId
      bank: bankTag, cardTail,
      paid: '未还',
      paidDate: '',
      note: sourceLabel + (parsed.bank || '') + ' ' + (sourceFile || parsed.subject || '').slice(0, 40),
      createdAt: new Date().toISOString(),
    };
    if (!o.dryRun) {
      bills.push(rec);
      store.write('bills', bills);
    }
    actions.push({ type: 'bill', status: 'created', month: rec.month, amount: rec.amount, dueDate: rec.dueDate });
  }

  // ② 流水明细（幂等：按 类型+日期+金额+摘要 判重）
  // 清洗后入库：去噪备注 + 推断渠道/分类 + 标记来源，供「消费记录」页统一呈现。
  // 退款进流水（type='refund'）；还款是归还欠款，不是消费也不是退款，直接排除不统计。
  // 解析器统一用 refund 标记逆向交易，这里按原始摘要二次区分退款与还款。
  // 「银联入账/持卡人/时间」是中信账单里的还款入账，同样不是消费或退款
  const REPAY_WORDS = /还款|转账|存入|扣款|自助终端|银联入账/;
  const txns = [];
  let repayments = 0;
  for (const t of (parsed.txns || [])) {
    const raw = String((t && t.desc) || '');
    if (t && t.refund && REPAY_WORDS.test(raw)) { repayments++; continue; }
    txns.push(Object.assign(mb.cleanMailTxn(t, bankTag), { refund: !!(t && t.refund) }));
  }
  if (txns.length) {
    const cons = store.readArray('consumptions');
    let added = 0, refunds = 0, skipped = 0;
    for (const t of txns) {
      const type = t.refund ? 'refund' : 'amount';
      // 判重用完整摘要而非前缀：前缀匹配会把「星巴克咖啡」和「星巴克咖啡店」当成同一笔，
      // 空摘要时 indexOf('') 恒为 0 更会误杀所有明细 —— 与「一条明细一条记录」冲突。
      // 类型也要进判重键：同日同额同摘要的消费与退款是两笔，不能互相吞掉。
      const noteKey = String(t.note || '').replace(/\s+/g, ' ').trim();
      const sameCard = myCardId
        ? (c) => c.myCardId === myCardId
        : (c) => !c.myCardId
          && (!bankTag || String(c.bank || '') === bankTag)
          && (!cardTail || String(c.cardTail || '').slice(-4) === cardTail);
      const dup = cons.some((c) => sameCard(c) && (c.type || 'amount') === type && c.date === t.date
        && Math.abs(Number(c.amount) - Number(t.amount)) < 0.005
        && String(c.note || '').replace(/\s+/g, ' ').trim() === noteKey);
      if (dup) { skipped++; continue; }
      if (!o.dryRun) {
        cons.push({
          id: U.uid(), myCardId: myCardId, date: t.date, type,
          amount: Math.round(Number(t.amount) * 100) / 100,
          channel: t.channel, category: t.category,
          note: t.note, source,
          bank: bankTag, cardTail, mailUid, sourceFile,
          createdAt: new Date().toISOString(),
        });
      }
      added++;
      if (type === 'refund') refunds++;
    }
    if (!o.dryRun && added) store.write('consumptions', cons);
    actions.push({
      type: 'consumptions', status: added ? 'created' : 'skipped',
      added, refunds, repayments, skipped, total: txns.length,
    });
  }

  return actions;
}

/* 按「银行 + 后四位」回填/纠正消费与账单的 myCardId。
 * 两个触发点：新增/修改持卡后，以及服务启动迁移。
 * 只动带身份标签的导入记录；手动记录没有 bank/cardTail，保持原归属不动。
 * 身份找不到对应持卡时置空 —— 界面显示为空，比挂到错误卡片诚实。 */
function relinkRecords(store) {
  const myCards = store.readArray('mycards');
  const byIdentity = new Map();
  for (const m of myCards) {
    const b = bankOf(m), t = cardTailOf(m);
    if (b && t.length === 4) byIdentity.set(identityKey(b, t), m.id);
  }

  let consChanged = 0;
  const cons = store.readArray('consumptions');
  for (const r of cons) {
    const b = normBank(r.bank), t = String(r.cardTail || '').slice(-4);
    if (!b || t.length !== 4) continue;
    const id = byIdentity.get(identityKey(b, t)) || '';
    if (r.myCardId !== id) { r.myCardId = id; consChanged++; }
  }
  if (consChanged) store.write('consumptions', cons);

  let billsChanged = 0;
  const bills = store.readArray('bills');
  for (const b of bills) {
    const bank = normBank(b.bank), tail = String(b.cardTail || '').slice(-4);
    if (!bank || tail.length !== 4) continue;
    const id = byIdentity.get(identityKey(bank, tail)) || '';
    if (b.myCardId !== id) { b.myCardId = id; billsChanged++; }
  }
  if (billsChanged) store.write('bills', bills);

  return { consumptions: consChanged, bills: billsChanged };
}

/* ---------- 主流程 ---------- */

/* 拉取并导入账单邮件。
 * store：项目 Store 实例
 * opts：{ dryRun, limit }
 * 返回 {ok, scanned, imported, skipped, failed, results[], error}
 */
async function syncBills(store, opts) {
  const o = opts || {};
  const cfg = loadConfig(store.dir);
  const out = { ok: false, scanned: 0, imported: 0, skipped: 0, failed: 0, results: [], error: '' };
  progress.active = true;
  progress.percent = 0;
  setProgress('start', '准备同步…', 0);

  if (!cfg.configured) {
    out.error = '未配置邮箱（请在页面「账单同步」里填写 QQ 邮箱与授权码）';
    progress.active = false;
    return out;
  }

  const state = loadState(store.dir);

  // 先算出「需要排除的已处理 UID」——服务端侧过滤，
  // 已处理过的邮件不必再拉全文（省带宽与时间）。
  // force=true 时不排除：用于重拉历史邮件补齐存档（如补第一次漏掉的退款）。
  let skipUids = o.force ? [] : Object.keys(state.processed || {});
  if (!o.force && o.retryUnrecognized && state.processed) {
    // 重新扫描：清掉此前标记为「非账单」的记录
    let cleared = 0;
    for (const k of skipUids) {
      if (state.processed[k] && state.processed[k].result === 'not-bill') {
        delete state.processed[k];
        cleared++;
      }
    }
    out.retryCleared = cleared;
    skipUids = Object.keys(state.processed || {});
  }

  let mails, matched = 0, filtered = [];
  try {
    const r = await imap.fetchUnseen({
      host: cfg.host, port: cfg.port, user: cfg.user, pass: cfg.pass,
      // force 重拉用于补档：必须扫全部历史，否则默认 30 天外的账单永远补不回来
      sinceDays: (o.force || cfg.unreadOnly) ? 0 : cfg.sinceDays,
      unreadOnly: o.force ? false : cfg.unreadOnly,
      mailbox: cfg.mailbox,
      subjectKeyword: cfg.subjectKeyword,
      skipUids: skipUids,
      onProgress: (phase, detail, percent) => setProgress(phase, detail, percent),
    });
    mails = r.mails || [];
    matched = r.matched || mails.length;
    filtered = r.filtered || [];
  } catch (e) {
    out.error = '邮箱连接失败：' + (e && e.message ? e.message : e);
    progress.active = false;
    return out;
  }

  // scanned = 服务器上匹配的邮件总数（含此前已处理的）；
  // skipped 初始计入「此前已处理」的那些 —— 它们本次没拉取，但用户需要看到。
  out.scanned = matched;
  out.alreadyProcessed = Math.max(0, matched - mails.length - filtered.length);
  out.skipped = out.alreadyProcessed;
  const myCards = store.readArray('mycards');
  // 不传 limit = 处理全部匹配邮件。旧版默认 50 会导致只同步前 50 封，
  // 与「主题搜到 373 封」的预期严重不符；显式传正数时才截断。
  const limitNum = Number(o.limit);
  const limit = Number.isFinite(limitNum) && limitNum > 0 ? Math.trunc(limitNum) : 0;

  // 被主题关键词过滤掉的邮件：计入跳过并列出标题。
  // 用户需要知道「哪些邮件因为主题规则没被处理」——
  // 真账单若因主题变体（如「电子合并账单」不含连续「电子账单」四字）被滤掉，
  // 这是唯一的线索；静默丢弃会让用户以为「没有账单邮件」。
  for (const f of filtered) {
    out.skipped++;
    // 记入 processed：这样「未识别清单」能列出它，用户改了主题关键词后
    // 用「重新扫描未识别」就能把它捞回来（否则它会被 skipUids 永久跳过）。
    state.processed[String(f.uid)] = {
      at: new Date().toISOString(), result: 'not-bill',
      subject: String(f.subject || '').slice(0, 120), from: String(f.from || '').slice(0, 120),
      reason: '主题未包含「' + (cfg.subjectKeyword || '') + '」',
    };
    out.results.push({
      uid: f.uid, subject: f.subject, from: f.from, status: 'not-bill',
      reason: '主题未包含「' + (cfg.subjectKeyword || '') + '」，已被主题规则过滤',
    });
  }

  const todo = limit ? mails.slice(0, limit) : mails;
  setProgress('parse', '正在解析 ' + todo.length + ' 封邮件…', 80);
  let doneCount = 0;
  for (const mail of todo) {
    const uidKey = String(mail.uid);
    doneCount++;
    if (doneCount % 5 === 0 || doneCount === todo.length) {
      setProgress('parse', '正在解析邮件（' + doneCount + '/' + todo.length + '）', 80 + Math.round(15 * (doneCount / todo.length)));
    }

    // 已处理过 → 跳过（幂等主防线）。force 重拉时仍走入库，但 applyParsed 自带判重不会重复写。
    if (!o.force && state.processed && state.processed[uidKey]) {
      out.skipped++;
      continue;
    }

    // 不是账单邮件 → 标记已处理，避免每次都重复扫描
    const subject = String(mail.subject || '');
    const looksBill = BILL_SUBJECT_HINT.test(subject);
    if (!looksBill) {
      // 记下主题与发件人：否则用户只看到「跳过 N 封」，无从判断漏的是哪封账单
      state.processed[uidKey] = {
        at: new Date().toISOString(), result: 'not-bill',
        subject: subject.slice(0, 120), from: String(mail.from || '').slice(0, 120),
      };
      out.skipped++;
      out.results.push({ uid: mail.uid, subject, from: mail.from, status: 'not-bill',
        reason: '主题未命中账单特征（可能不是账单邮件，也可能是适配规则缺失）' });
      continue;
    }

    // 解析：正文优先；正文没账单要素时回退 PDF 附件。
    // 中行等银行的邮件正文只有一句「请查收」，账单全在 PDF 里 —— 漏掉附件等于漏掉整张账单。
    let parsed = mb.parseBillMail(mail);
    if (!parsed.ok && Array.isArray(mail.attachments)) {
      for (const att of mail.attachments) {
        if (!att || !att.buf) continue;
        const isPdf = att.contentType === 'application/pdf' || /\.pdf$/i.test(att.filename || '');
        if (!isPdf) continue;
        const pdfParsed = mb.parseBillPdf(att.buf, { mail });
        if (pdfParsed.ok) {
          parsed = Object.assign(pdfParsed, { subject: subject, attachment: att.filename });
          break;
        }
      }
    }
    if (!parsed.ok) {
      state.processed[uidKey] = { at: new Date().toISOString(), result: 'parse-failed', reason: parsed.reason };
      out.failed++;
      out.results.push({ uid: mail.uid, subject, status: 'parse-failed', reason: parsed.reason });
      continue;
    }

    // 存档：无论是否 force、无论 processed 是否已记，解析成功的邮件先落存档。
    // 这是补数据的唯一来源——业务规则改了以后从存档重放，不再依赖邮箱是否还有增量。
    if (!o.dryRun) {
      const arc = archiveMail(store, mail, parsed);
      if (arc.isNew) out.archived = (out.archived || 0) + 1;
    }

    // 匹配持卡：匹配不到但身份标签齐全的，照常入库、持卡栏留空，等加卡后回填。
    const matched = matchMyCard(myCards, parsed);
    if (!matched && !parsed.bank && !parsed.cardTail) {
      state.processed[uidKey] = { at: new Date().toISOString(), result: 'no-card', reason: '邮件未给出银行与卡尾，无法建立待关联身份' };
      out.failed++;
      out.results.push({ uid: mail.uid, subject, status: 'no-card', bank: parsed.bank, cardTail: parsed.cardTail });
      continue;
    }

    // 入库
    try {
      const actions = applyParsed(store, parsed, matched, { dryRun: !!o.dryRun, mailUid: mail.uid });
      state.processed[uidKey] = {
        at: new Date().toISOString(), result: 'ok', month: parsed.month,
        amount: parsed.amount, myCardId: matched ? matched.card.id : '', subject,
        pendingCard: !matched,
        bank: parsed.bank, cardTail: parsed.cardTail,
        source: parsed.source || 'text', attachment: parsed.attachment || '',
      };
      out.imported++;
      out.results.push({
        uid: mail.uid, subject, status: 'ok',
        card: matched ? (matched.card.alias || matched.card.name || matched.card.bank) : '待关联持卡',
        matchReason: matched ? matched.reason : '银行 ' + (parsed.bank || '?') + ' / 尾号 ' + (parsed.cardTail || '?') + '，添加对应持卡后自动关联',
        pendingCard: !matched,
        bank: parsed.bank, cardTail: parsed.cardTail,
        source: parsed.source || 'text',
        attachment: parsed.attachment || '', actions,
      });
    } catch (e) {
      state.processed[uidKey] = { at: new Date().toISOString(), result: 'write-failed', reason: e && e.message };
      out.failed++;
      out.results.push({ uid: mail.uid, subject, status: 'write-failed', reason: e && e.message });
    }
  }

  if (!o.dryRun) saveState(store.dir, state);
  out.ok = true;
  setProgress('done', '同步完成：导入 ' + out.imported + ' 封，跳过 ' + out.skipped + ' 封', 100);
  progress.active = false;
  return out;
}

/* 从存档重放：用当前业务规则重新派生账单与流水。
 * 为什么需要：退款/还款识别、消费清洗这些规则会迭代；只存最终 consumptions 时，
 * 规则改了无法回头修正历史数据。存档保留了原始 parsed.txns，重放即可补齐。
 * 幂等由 applyParsed 的判重保证 —— 已存在的账单/流水不会重复写。
 * 返回 {ok, rebuilt, archived, created, skipped, failed, results[]} */
function replayArchive(store, opts) {
  const o = opts || {};
  const list = loadArchive(store).slice();
  const myCards = store.readArray('mycards');
  const out = { ok: true, rebuilt: 0, archived: list.length, created: 0, skipped: 0, failed: 0, results: [] };

  progress.active = true;
  progress.percent = 0;
  setProgress('replay', '从存档重放 ' + list.length + ' 封邮件…', 20);
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (i % 10 === 0 || i === list.length - 1) {
      setProgress('replay', '从存档重放（' + (i + 1) + '/' + list.length + '）', 20 + Math.round(75 * (i / list.length)));
    }
    const parsed = a && a.parsed;
    if (!parsed || !parsed.ok) { out.failed++; continue; }
    try {
      const matched = matchMyCard(myCards, parsed);
      const actions = applyParsed(store, parsed, matched, {
        dryRun: !!o.dryRun, mailUid: a.uid,
      });
      out.rebuilt++;
      const created = actions.reduce((n, x) => n + (x.status === 'created' ? (x.added || (x.month ? 1 : 0)) : 0), 0);
      const skipped = actions.reduce((n, x) => n + ((x.status === 'skip' || x.status === 'skipped') ? (x.skipped || 1) : 0), 0);
      out.created += created;
      out.skipped += skipped;
      out.results.push({ uid: a.uid, subject: a.subject, status: 'ok', actions });
    } catch (e) {
      out.failed++;
      out.results.push({ uid: a.uid, subject: a.subject, status: 'failed', reason: e && e.message });
    }
  }
  setProgress('done', '存档重放完成：新建 ' + out.created + ' 条，跳过 ' + out.skipped + ' 条', 100);
  progress.active = false;
  return out;
}

/* 定时任务入口：静默失败（每 15 分钟一次，不该刷屏）。 */
async function runScheduledSync(store) {
  const cfg = loadConfig(store.dir);
  if (!cfg.enabled) return;
  try {
    const out = await syncBills(store, {});
    if (out.imported > 0) {
      console.log('[CC-Manager] 账单邮件同步完成：扫描 %d 封，导入 %d 封，跳过 %d，封失败 %d',
        out.scanned, out.imported, out.skipped, out.failed);
    }
  } catch (e) {
    console.error('[CC-Manager] 账单邮件同步失败:', e && e.message ? e.message : e);
  }
}

module.exports = {
  loadConfig, syncBills, listMailboxes, getProgress, loadArchive, replayArchive, runScheduledSync,
  matchMyCard, findCardByBankTail, relinkRecords, applyParsed, normBank,
  loadState, saveState, statePath, BILL_SUBJECT_HINT,
  loadSavedConfig, saveSavedConfig, configPath,
};

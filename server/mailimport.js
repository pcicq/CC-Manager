'use strict';

/* 账单邮件同步：QQ 邮箱 → 账单数据（bills）+ 消费明细（consumptions）
 *
 * 链路：IMAP 拉未读邮件 → 识别账单邮件 → 解析 → 匹配持卡 → 写库
 *
 * 幂等是本模块的核心约束：
 *   邮件用 UID 标识，UID 在同一邮箱内稳定不变（序号会漂移，UID 不会）。
 *   已处理的 UID 记在 mailState.processed（持久化到 data/mailState.json），
 *   同一封邮件重复拉取不会重复写库。
 *   另有一层「账单唯一性」兜底：同一持卡 + 同一出账月份只允许一条账单
 *   （与 POST /api/bills 的校验口径一致），避免解析差异导致重复账单。
 *
 * 持卡匹配：优先用邮件里的卡号尾号；无尾号时退回「银行 + 卡种名关键词」。
 */

const imap = require('./imap');
const mb = require('./mailbill');
const U = require('./util');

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
  // 主题过滤条件：唯一条件就是主题包含「电子账单」（用户明确要求）。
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
// 唯一账单特征：主题含「电子账单」。其余同义词（账单/对账单/还款/营销标题）不再算账单，
// 否则「招商银行信用卡-自动还款扣款通知」「营销邮件」会因泛化关键词混进来。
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

/* 从持卡列表里找出与邮件对应的卡。
 * 优先级：尾号 + 银行双条件 → 银行唯一 → 仅一张持卡。
 *
 * 关键：尾号在不同银行间**可能重复**（两家银行都有尾号 1234 的卡很常见）。
 * 因此尾号命中后必须校验银行 —— 银行已知且与持卡不符时，不算匹配。
 * 否则会把招行账单挂到交行的卡上，账单数据直接错卡。
 *
 * 返回 {card, reason} 或 null。
 */
function matchMyCard(myCards, parsed) {
  if (!myCards.length) return null;

  const bank = String(parsed.bank || '').trim();
  const tail = String(parsed.cardTail || '').trim();
  const tailOf = (m) => String(m.cardTail || '').slice(-4) || String(m.cardNo || '').slice(-4);

  // ① 尾号匹配（银行已知时要求银行也一致；银行未知则仅凭尾号）
  if (tail) {
    const tailHits = myCards.filter((m) => tailOf(m) === tail);
    if (tailHits.length) {
      if (!bank) {
        return { card: tailHits[0], reason: '卡号尾号 ' + tail + '（邮件未识别银行）' };
      }
      // 银行一致的那张才算命中
      const sameBank = tailHits.filter((m) => m.bank === bank);
      if (sameBank.length === 1) return { card: sameBank[0], reason: '卡号尾号 + 银行匹配' };
      if (sameBank.length > 1) {
        // 同银行同尾号多张（罕见）→ 用主题里的卡名关键词缩小
        const subject = String(parsed.subject || '');
        const hit = sameBank.find((m) => m.name && subject.indexOf(String(m.name).slice(0, 4)) >= 0);
        if (hit) return { card: hit, reason: '卡号尾号 + 银行 + 卡名匹配' };
      }
      // 尾号相同但银行不符 → 明确不匹配
      return null;
    }
  }

  // ② 银行匹配（银行名相同 → 若唯一则直接命中）
  if (bank) {
    const sameBank = myCards.filter((m) => m.bank === bank);
    if (sameBank.length === 1) return { card: sameBank[0], reason: '银行唯一匹配（' + bank + '）' };
    if (sameBank.length > 1) {
      // 多张同银行卡：用邮件主题里的卡名关键词缩小范围
      const subject = String(parsed.subject || '');
      const hit = sameBank.find((m) => m.name && subject.indexOf(String(m.name).slice(0, 4)) >= 0);
      if (hit) return { card: hit, reason: '银行+卡名关键词匹配' };
    }
  }

  // ③ 全部持卡只有一张 → 直接用（个人自用场景常见）
  if (myCards.length === 1) return { card: myCards[0], reason: '仅一张持卡' };

  return null;
}

/* ---------- 入库 ---------- */

/* 把解析结果写入 bills / consumptions。
 * store：项目的 Store 实例（routes.init 时注入）
 * opts：{ dryRun } dryRun=true 时只返回将要做的动作，不写库
 */
function applyParsed(store, parsed, matched, opts) {
  const o = opts || {};
  const actions = [];
  const myCardId = matched.card.id;
  // 来源区分：邮箱同步 source='mail'；消费记录页上传账单文件 source='file'。
  // 两者共用同一条入库链路，但溯源信息不同（邮件记 UID，文件记文件名）。
  const source = o.source || 'mail';
  const sourceFile = String(o.sourceFile || '');
  const sourceLabel = source === 'file' ? '文件导入：' : '邮件导入：';
  // 消费明细的闭环标签：银行 + 脱敏卡号 + 来源邮件 UID。
  // 卡号只留后 4 位（不存完整卡号），既能对账又不增加泄露面。
  const bankTag = String(parsed.bank || matched.card.bank || '').trim();
  const cardTail = String(parsed.cardTail || matched.card.cardTail || matched.card.cardNo || '').slice(-4);
  const mailUid = String(o.mailUid || '');

  // ① 账单
  const bills = store.readArray('bills');
  const existingBill = bills.find((b) => b.myCardId === myCardId && b.month === parsed.month);
  if (existingBill) {
    actions.push({ type: 'bill', status: 'skip', reason: '该卡 ' + parsed.month + ' 账单已存在（金额 ' + existingBill.amount + '）' });
  } else {
    const rec = {
      id: U.uid(),
      myCardId: myCardId,
      month: parsed.month,
      amount: Math.round(Number(parsed.amount) * 100) / 100,
      dueDate: parsed.dueDate || '',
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

  // ② 消费明细（幂等：按 日期+金额+摘要 判重）
  // 清洗后入库：去噪备注 + 推断渠道/分类 + 标记来源，供「消费记录」页统一呈现。
  // 退款/还款不是消费，直接过滤，不进消费记录。
  const txns = (parsed.txns || []).filter((t) => !t.refund).map((t) => mb.cleanMailTxn(t, bankTag));
  if (txns.length) {
    const cons = store.readArray('consumptions');
    let added = 0, skipped = 0;
    for (const t of txns) {
      // 判重用完整摘要而非前缀：前缀匹配会把「星巴克咖啡」和「星巴克咖啡店」当成同一笔，
      // 空摘要时 indexOf('') 恒为 0 更会误杀所有明细 —— 与「一条明细一条记录」冲突。
      const noteKey = String(t.note || '').replace(/\s+/g, ' ').trim();
      const dup = cons.some((c) => c.myCardId === myCardId && c.date === t.date
        && Math.abs(Number(c.amount) - Number(t.amount)) < 0.005
        && String(c.note || '').replace(/\s+/g, ' ').trim() === noteKey
        && (!cardTail || String(c.cardTail || '') === cardTail));
      if (dup) { skipped++; continue; }
      if (!o.dryRun) {
        cons.push({
          id: U.uid(), myCardId: myCardId, date: t.date, type: 'amount',
          amount: Math.round(Number(t.amount) * 100) / 100,
          channel: t.channel, category: t.category,
          note: t.note, source,
          bank: bankTag, cardTail, mailUid, sourceFile,
          createdAt: new Date().toISOString(),
        });
      }
      added++;
    }
    if (!o.dryRun && added) store.write('consumptions', cons);
    actions.push({ type: 'consumptions', status: added ? 'created' : 'skipped', added, skipped, total: txns.length });
  }

  return actions;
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

  if (!cfg.configured) {
    out.error = '未配置邮箱（请在页面「账单同步」里填写 QQ 邮箱与授权码）';
    return out;
  }

  const state = loadState(store.dir);

  // 先算出「需要排除的已处理 UID」——服务端侧过滤，
  // 已处理过的邮件不必再拉全文（省带宽与时间）。
  let skipUids = Object.keys(state.processed || {});
  if (o.retryUnrecognized && state.processed) {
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
      sinceDays: cfg.unreadOnly ? 0 : cfg.sinceDays,
      unreadOnly: cfg.unreadOnly,
      mailbox: cfg.mailbox,
      subjectKeyword: cfg.subjectKeyword,
      skipUids: skipUids,
    });
    mails = r.mails || [];
    matched = r.matched || mails.length;
    filtered = r.filtered || [];
  } catch (e) {
    out.error = '邮箱连接失败：' + (e && e.message ? e.message : e);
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

  for (const mail of (limit ? mails.slice(0, limit) : mails)) {
    const uidKey = String(mail.uid);

    // 已处理过 → 跳过（幂等主防线）
    if (state.processed && state.processed[uidKey]) {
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

    // 匹配持卡
    const matched = matchMyCard(myCards, parsed);
    if (!matched) {
      state.processed[uidKey] = { at: new Date().toISOString(), result: 'no-card', bank: parsed.bank, cardTail: parsed.cardTail };
      out.failed++;
      out.results.push({ uid: mail.uid, subject, status: 'no-card', bank: parsed.bank, cardTail: parsed.cardTail });
      continue;
    }

    // 入库
    try {
      const actions = applyParsed(store, parsed, matched, { dryRun: !!o.dryRun, mailUid: mail.uid });
      state.processed[uidKey] = {
        at: new Date().toISOString(), result: 'ok', month: parsed.month,
        amount: parsed.amount, myCardId: matched.card.id, subject,
        source: parsed.source || 'text', attachment: parsed.attachment || '',
      };
      out.imported++;
      out.results.push({
        uid: mail.uid, subject, status: 'ok', card: matched.card.name || matched.card.bank,
        matchReason: matched.reason, source: parsed.source || 'text',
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
  loadConfig, syncBills, listMailboxes, runScheduledSync, matchMyCard, applyParsed,
  loadState, saveState, statePath, BILL_SUBJECT_HINT,
  loadSavedConfig, saveSavedConfig, configPath,
};

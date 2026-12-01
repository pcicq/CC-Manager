'use strict';

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

/**
 * SQLite 存储：内存缓存 + 单表 KV（node:sqlite 内置，零 npm 依赖）。
 *
 * 为什么仍用 KV 表而不是把每个数据集拆成关系表：
 *  业务层全部通过 Store.readArray/write 做「整块读 → 改 → 整块写」，
 *  改成关系表要重写上百处调用点，风险远大于收益。SQLite 的原子事务
 *  替代了原来的「写 .tmp 再 rename」，且单行更新比整文件重写更稳。
 *
 * 两个安全约束（沿袭第七轮复盘 R7-1 / R7-2）：
 *  1. 读到「合法 JSON 但不是数组」的数据集时，绝不交给业务层，readArray 归一为空数组；
 *  2. 语法损坏的数据不静默回退（那会让后续写入用空数据永久覆盖），
 *     而是移入 kv_bad 隔离表并告警，原值仍可手工抢救。
 *
 * 从旧版 JSON 文件迁移：首次打开目录时把 data/*.json 导入 kv 表，
 * 原文件改名为 *.migrated-<时间戳> 保留，不直接删除。
 */
const PRETTY_JSON = process.env.PRETTY_JSON === '1';
const DB_FILE = 'cc-manager.db';
// 这两个文件由 mailimport.js 直接 fs 读写（不走 Store），迁移时不能改名，
// 否则邮箱配置丢失、已处理 UID 清空会导致重复导入。
const SKIP_MIGRATION = new Set(['imapConfig', 'mailState']);

class Store {
  constructor(dir) {
    this.dir = dir;
    this.cache = new Map();
    this.warnings = [];
    this._quarantined = new Set();
    fs.mkdirSync(dir, { recursive: true });
    this.db = new DatabaseSync(path.join(dir, DB_FILE));
    this.db.exec('CREATE TABLE IF NOT EXISTS kv (name TEXT PRIMARY KEY, value TEXT NOT NULL)');
    this.db.exec('CREATE TABLE IF NOT EXISTS kv_bad (name TEXT, value TEXT, reason TEXT, at TEXT)');
    this._sel = this.db.prepare('SELECT value FROM kv WHERE name = ?');
    this._up = this.db.prepare('INSERT INTO kv(name, value) VALUES(?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value');
    this._del = this.db.prepare('DELETE FROM kv WHERE name = ?');
    this._bad = this.db.prepare('INSERT INTO kv_bad(name, value, reason, at) VALUES(?, ?, ?, ?)');
    this._migrateFromJson();
  }

  /* 一次性迁移旧版 data/*.json：导入成功后原文件改名备份，不删除 */
  _migrateFromJson() {
    let files = [];
    try { files = fs.readdirSync(this.dir); } catch (e) { return; }
    for (const f of files) {
      if (!f.endsWith('.json') || f.indexOf('.bad-') >= 0 || f.indexOf('.migrated-') >= 0) continue;
      const name = f.slice(0, -5);
      if (SKIP_MIGRATION.has(name)) continue;
      if (this._sel.get(name)) continue; // SQLite 已有该数据集，跳过
      const src = path.join(this.dir, f);
      try {
        const raw = fs.readFileSync(src, 'utf8');
        JSON.parse(raw); // 先验证语法，坏文件不进 kv
        this._up.run(name, raw);
        const bak = src + '.migrated-' + Date.now();
        try { fs.renameSync(src, bak); } catch (e) { /* 改名失败不阻断启动 */ }
        this.warnings.push(name + '.json 已迁入 SQLite，原文件备份为 ' + path.basename(bak));
      } catch (e) {
        // 语法损坏的旧文件：留原地并隔离告警，由后续 read 走 kv_bad 路径
        this.warnings.push(name + '.json 语法损坏，未迁移，请手工处理');
        console.error('[CC-Manager] ' + this.warnings[this.warnings.length - 1]);
      }
    }
  }

  /** 把不可安全使用的数据移入隔离表，避免后续写入用空值覆盖 */
  _quarantine(name, reason) {
    if (this._quarantined.has(name)) return '';
    this._quarantined.add(name);
    const row = this._sel.get(name);
    if (row && typeof row.value === 'string') {
      this._bad.run(name, row.value, reason, new Date().toISOString());
    }
    this._del.run(name);
    const msg = name + ' ' + reason + '，已移入 kv_bad 隔离表，本次以默认数据继续';
    this.warnings.push(msg);
    console.error('[CC-Manager] ' + msg);
    return 'kv_bad:' + name;
  }

  read(name, fallback) {
    if (this.cache.has(name)) return this.cache.get(name);
    let data = fallback;
    const row = this._sel.get(name);
    if (row && typeof row.value === 'string') {
      try {
        data = JSON.parse(row.value);
      } catch (e) {
        this._quarantine(name, '内容不是合法 JSON');
        data = fallback;
      }
    }
    this.cache.set(name, data);
    return data;
  }

  /**
   * 读取「必须是数组」的数据集（cards / mycards / consumptions / benefits / bills / billGroups）。
   * 类型不符时隔离原数据并回退空数组，保证调用方拿到的永远是数组。
   */
  readArray(name) {
    const cached = this.cache.get(name);
    if (Array.isArray(cached)) return cached;
    const v = this.read(name, []);
    if (Array.isArray(v)) return v;
    const kind = v === null ? 'null' : (Array.isArray(v) ? 'array' : typeof v);
    this._quarantine(name, '内容不是数组（实际为 ' + kind + '）');
    this.cache.set(name, []);
    return [];
  }

  /** 读取「必须是对象」的配置类数据；类型不符时回退默认值（不隔离，配置可重建） */
  readObject(name, fallback) {
    const v = this.read(name, fallback);
    const isPlain = v !== null && typeof v === 'object' && !Array.isArray(v);
    if (isPlain) return v;
    this.cache.set(name, fallback);
    return fallback;
  }

  /**
   * 原子写入：单条 UPSERT 由 SQLite 事务保证原子性。
   * 保持同步 API，与既有「读缓存数组 → 改 → 回写」调用方式一致；
   * Node 单线程下校验与写入之间无 await 让出点，并发请求不会丢更新。
   * 顺序约束：先落库成功、再更新内存缓存，与旧版一致。
   */
  write(name, data) {
    const payload = JSON.stringify(data, null, PRETTY_JSON ? 2 : 0);
    this._up.run(name, payload);
    this.cache.set(name, data);
  }

  /** 关闭底层连接（进程退出时 Node 也会自动回收） */
  close() {
    try { this.db.close(); } catch (e) { /* 已关闭 */ }
  }
}

module.exports = { Store };

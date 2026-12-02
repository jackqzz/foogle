#!/usr/bin/env node
/**
 * 旧版 foogle（Python/Flask/SQLite）账号库迁移脚本。
 *
 * 读取项目根目录的 accounts.db，把母子层级完整翻译成 Sidecar 的导入载荷
 * （JSON 整树格式），然后走 importAccounts() 正常入库——建树、容量校验、
 * id 生成（sha256(email)[:12]）、冲突检测全部复用导入管线的逻辑。
 *
 * 字段映射：
 *   email           → email
 *   password        → password
 *   recovery_email  → recovery
 *   totp_secret     → totp
 *   note            → label
 *   role=parent     → master（children 内嵌子号）
 *   role=child      → child（有 parent_id 的挂到母号下；未归属的进 standalone）
 *
 * 用法：node scripts/migrate-from-foogle.mjs [--db=路径] [--dry-run]
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { importAccounts } from '../src/store.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const dbOpt = args.find((a) => a.startsWith('--db='));
const dbPath = path.resolve(dbOpt ? dbOpt.slice(5) : path.join(ROOT, 'accounts.db'));
const dryRun = args.includes('--dry-run');

if (!fs.existsSync(dbPath)) {
  console.error(`找不到旧库：${dbPath}`);
  console.error('如果 accounts.db 在别处，用 --db=<路径> 指定。');
  process.exit(1);
}

const db = new DatabaseSync(dbPath, { readOnly: true });
const rows = db.prepare('SELECT * FROM accounts ORDER BY id').all();
db.close();

if (!rows.length) {
  console.log('旧库里没有账号，无需迁移。');
  process.exit(0);
}

/* ---- 翻译成 Sidecar JSON 整树载荷 ---- */
const norm = (v) => (v == null ? '' : String(v));

const masters = [];
const masterById = new Map();
const childrenAll = rows.filter((r) => r.role === 'child');

for (const r of rows.filter((x) => x.role === 'parent')) {
  const m = {
    email: norm(r.email),
    password: norm(r.password),
    recovery: norm(r.recovery_email),
    totp: norm(r.totp_secret),
    label: norm(r.note),
    role: 'master',
    children: []
  };
  masters.push(m);
  masterById.set(r.id, m);
}

const standalone = [];
for (const c of childrenAll) {
  const rec = {
    email: norm(c.email),
    password: norm(c.password),
    recovery: norm(c.recovery_email),
    totp: norm(c.totp_secret),
    label: norm(c.note)
  };
  const parent = c.parent_id ? masterById.get(c.parent_id) : null;
  if (parent) parent.children.push(rec);
  else standalone.push(rec); // 未归属子号 → standalone
}

// masters[] 树 + accounts[] 放独立号（importAccounts 的 flattenJson 两个键都认）
const payload = JSON.stringify({ masters, accounts: standalone });

console.log(`读到 ${rows.length} 个账号：母号 ${masters.length} / 子号（有归属）${childrenAll.length - standalone.length} / 未归属 ${standalone.length}`);
console.log(dryRun ? '--- dry-run，不写库 ---' : '--- 开始写入 db.json ---');

const result = await importAccounts(payload, {}, { dryRun });

console.log(`结果：added=${result.added} updated=${result.updated} skipped=${result.skipped}`);
for (const g of result.groups || []) {
  console.log(`  组 ${g.master.email}: ${g.slots.used}/${g.slots.capacity}${g.overCapacity ? '（超容量！）' : ''}`);
}
if (result.errors?.length) {
  console.log('错误：');
  for (const e of result.errors) console.log(`  [${e.reason}] ${e.raw || e.email || ''} ${e.message || ''}`);
}
if (result.warnings?.length) {
  console.log('警告：');
  for (const w of result.warnings) console.log(`  [${w.code}] ${w.email || ''} ${w.message || ''}`);
}
process.exit(0);

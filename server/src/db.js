import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

// 数据库驱动适配：
// - Node >= 22.5：优先使用内置 node:sqlite（零外部依赖）
// - Node 20（如托管站点的 FunctionWeb 运行时）：回退到 sql.js（WASM SQLite，无原生编译）
// - AIEX_SQLITE_DRIVER=sqljs 可强制使用 sql.js，便于本地验证部署运行路径
let nodeSqlite = null;
if (process.env.AIEX_SQLITE_DRIVER !== 'sqljs') {
  try {
    nodeSqlite = await import('node:sqlite');
  } catch {
    nodeSqlite = null;
  }
}

let sqlJsModulePromise = null;
async function loadSqlJs() {
  if (!sqlJsModulePromise) {
    sqlJsModulePromise = (async () => {
      const { default: initSqlJs } = await import('sql.js');
      const require = createRequire(import.meta.url);
      const wasmPath = require.resolve('sql.js/dist/sql-wasm.wasm');
      return initSqlJs({ locateFile: () => wasmPath });
    })();
  }
  return sqlJsModulePromise;
}

function writeFileAtomic(target, data) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, target);
}

/** sql.js 包装：对外保持与 node:sqlite 一致的同步 prepare/exec 接口 */
class SqlJsDatabase {
  constructor(sqlDb, filePath) {
    this.sqlDb = sqlDb;
    this.filePath = filePath === ':memory:' ? null : filePath;
    this.driver = 'sqljs';
  }

  _applyPragmas() {
    try { this.sqlDb.run('PRAGMA foreign_keys = ON;'); } catch { /* ignore */ }
  }

  _persist() {
    if (this.filePath) {
      const bytes = Buffer.from(this.sqlDb.export());
      writeFileAtomic(this.filePath, bytes);
    }
    this._applyPragmas();
  }

  exec(sql) {
    this.sqlDb.exec(sql);
    this._persist();
  }

  prepare(sql) {
    const self = this;
    return {
      get(...params) {
        const stmt = self.sqlDb.prepare(sql);
        try {
          if (params.length) stmt.bind(params);
          return stmt.step() ? stmt.getAsObject() : undefined;
        } finally {
          stmt.free();
        }
      },
      all(...params) {
        const stmt = self.sqlDb.prepare(sql);
        try {
          if (params.length) stmt.bind(params);
          const rows = [];
          while (stmt.step()) rows.push(stmt.getAsObject());
          return rows;
        } finally {
          stmt.free();
        }
      },
      run(...params) {
        const stmt = self.sqlDb.prepare(sql);
        try {
          if (params.length) stmt.bind(params);
          stmt.step();
          stmt.free();
        } catch (err) {
          try { stmt.free(); } catch { /* ignore */ }
          throw err;
        }
        const changes = self.sqlDb.getRowsModified();
        const idStmt = self.sqlDb.prepare('SELECT last_insert_rowid() AS id');
        let lastInsertRowid = 0;
        try {
          if (idStmt.step()) lastInsertRowid = Number(Object.values(idStmt.getAsObject())[0]);
        } finally {
          idStmt.free();
        }
        self._persist();
        return { changes, lastInsertRowid };
      }
    };
  }

  /** 生成一致性快照文件（用于备份） */
  backupToFile(target) {
    const bytes = Buffer.from(this.sqlDb.export());
    this._applyPragmas();
    writeFileAtomic(target, bytes);
  }

  close() {
    if (!this.sqlDb) return;
    try { this._persist(); } catch { /* ignore */ }
    try { this.sqlDb.close(); } catch { /* ignore */ }
    this.sqlDb = null;
  }
}

export function sqliteDriver() {
  return nodeSqlite ? 'node-sqlite' : 'sqljs';
}

/** 打开快照/备份文件用于只读校验（不写回文件） */
export async function openSnapshotDb(file) {
  if (nodeSqlite) return new nodeSqlite.DatabaseSync(file, { readOnly: true });
  const SQL = await loadSqlJs();
  const bytes = fs.readFileSync(file);
  return new SqlJsDatabase(new SQL.Database(bytes), ':memory:');
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS device_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  name TEXT,
  token_hash TEXT UNIQUE NOT NULL,
  scopes TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);
CREATE TABLE IF NOT EXISTS device_codes (
  device_code TEXT PRIMARY KEY,
  user_code TEXT UNIQUE NOT NULL,
  user_id TEXT,
  scopes TEXT NOT NULL,
  client_name TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS experiences (
  id TEXT PRIMARY KEY,
  author_id TEXT NOT NULL REFERENCES users(id),
  slug TEXT,
  status TEXT NOT NULL DEFAULT 'draft',
  current_version INTEGER NOT NULL DEFAULT 0,
  low_quality INTEGER NOT NULL DEFAULT 0,
  low_quality_since TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS experience_versions (
  id TEXT PRIMARY KEY,
  experience_id TEXT NOT NULL REFERENCES experiences(id),
  version_no INTEGER NOT NULL,
  card TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  schema_version INTEGER NOT NULL DEFAULT 1,
  license TEXT,
  moderation_status TEXT NOT NULL DEFAULT 'draft',
  moderation_note TEXT,
  precheck TEXT,
  created_at TEXT NOT NULL,
  published_at TEXT,
  UNIQUE(experience_id, version_no)
);
CREATE TABLE IF NOT EXISTS embeddings (
  version_id TEXT NOT NULL,
  experience_id TEXT NOT NULL,
  version_no INTEGER NOT NULL,
  kind TEXT NOT NULL,
  model_version TEXT NOT NULL,
  vector TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(version_id, kind)
);
CREATE TABLE IF NOT EXISTS experience_stats (
  experience_id TEXT PRIMARY KEY REFERENCES experiences(id),
  reuses INTEGER NOT NULL DEFAULT 0,
  worked INTEGER NOT NULL DEFAULT 0,
  adapted INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  helpful_rate REAL NOT NULL DEFAULT 0,
  useful_score REAL NOT NULL DEFAULT 0,
  rank_score REAL NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS feedbacks (
  id TEXT PRIMARY KEY,
  experience_id TEXT NOT NULL,
  version_no INTEGER,
  user_id TEXT,
  outcome TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY,
  experience_id TEXT NOT NULL,
  version_no INTEGER,
  reporter_id TEXT,
  category TEXT NOT NULL,
  detail TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL,
  handled_at TEXT,
  handled_by TEXT,
  resolution TEXT
);
CREATE TABLE IF NOT EXISTS moderation_tasks (
  id TEXT PRIMARY KEY,
  experience_id TEXT NOT NULL,
  version_no INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  trigger TEXT,
  precheck TEXT,
  created_at TEXT NOT NULL,
  handled_at TEXT,
  handled_by TEXT,
  note TEXT
);
CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id TEXT,
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  detail TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS metrics_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  user_id TEXT,
  detail TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pending_terms (
  id TEXT PRIMARY KEY,
  field TEXT NOT NULL,
  term TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  resolved_by TEXT,
  resolved_at TEXT,
  UNIQUE(field, term)
);
CREATE TABLE IF NOT EXISTS ai_runs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  actor_id TEXT,
  summary TEXT,
  report TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_runs_kind ON ai_runs(kind, created_at);
CREATE TABLE IF NOT EXISTS security_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'info',
  ip TEXT,
  method TEXT,
  path TEXT,
  detail TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_security_events_type ON security_events(type, created_at);
CREATE TABLE IF NOT EXISTS taxonomy_synonyms (
  term TEXT PRIMARY KEY,
  synonyms TEXT NOT NULL,
  updated_by TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS taxonomy_domains (
  id TEXT PRIMARY KEY,
  name TEXT,
  synonyms TEXT,
  updated_by TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS feature_flags (
  key TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 1,
  rollout_percent INTEGER NOT NULL DEFAULT 100,
  note TEXT,
  updated_by TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_experiences_status ON experiences(status);
CREATE INDEX IF NOT EXISTS idx_versions_exp ON experience_versions(experience_id, version_no);
CREATE INDEX IF NOT EXISTS idx_versions_mod ON experience_versions(moderation_status);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON moderation_tasks(status);
CREATE INDEX IF NOT EXISTS idx_feedbacks_exp ON feedbacks(experience_id);
CREATE INDEX IF NOT EXISTS idx_metrics_type ON metrics_events(type, created_at);
`;

export async function openDb(dbPath) {
  let db;
  if (nodeSqlite) {
    if (dbPath === ':memory:') {
      db = new nodeSqlite.DatabaseSync(':memory:');
    } else {
      const dir = path.dirname(dbPath);
      fs.mkdirSync(dir, { recursive: true });
      db = new nodeSqlite.DatabaseSync(dbPath);
      db.exec('PRAGMA journal_mode = WAL;');
      db.exec('PRAGMA synchronous = NORMAL;');
      db.exec('PRAGMA busy_timeout = 5000;');
    }
  } else {
    const SQL = await loadSqlJs();
    let raw;
    if (dbPath === ':memory:') {
      raw = new SQL.Database();
    } else {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
      const exists = fs.existsSync(dbPath) && fs.statSync(dbPath).size > 0;
      raw = exists ? new SQL.Database(fs.readFileSync(dbPath)) : new SQL.Database();
    }
    db = new SqlJsDatabase(raw, dbPath);
  }
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  // 兼容旧库：M2 为 experiences 增加低质预警标记列
  ensureColumn(db, 'experiences', 'low_quality', 'low_quality INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'experiences', 'low_quality_since', 'low_quality_since TEXT');
  return db;
}

function ensureColumn(db, table, column, ddl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
}

export function defaultDbPath() {
  return process.env.AIEX_DB || path.resolve(process.cwd(), 'data', 'aiex.db');
}

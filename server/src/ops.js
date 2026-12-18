// 上线与运维就绪：健康状态、数据库备份、完整性维护与生产配置自检
import fs from 'node:fs';
import path from 'node:path';
import { openSnapshotDb } from './db.js';
import { ApiError } from './errors.js';
import { nowIso } from './util.js';
import { audit, metric, isAdmin } from './auth.js';

export const OPS_VERSION = 'ops-v1';

export function defaultBackupDir() {
  return process.env.AIEX_BACKUP_DIR || path.resolve(process.cwd(), 'data', 'backups');
}

export function listBackups(backupDir = defaultBackupDir()) {
  try {
    if (!fs.existsSync(backupDir)) return [];
    return fs.readdirSync(backupDir)
      .filter((f) => /^aiex-.*\.db$/.test(f))
      .map((f) => {
        const stat = fs.statSync(path.join(backupDir, f));
        return { filename: f, file: path.join(backupDir, f), size_bytes: stat.size, created_at: stat.mtime.toISOString() };
      })
      .sort((a, b) => b.filename.localeCompare(a.filename));
  } catch {
    return [];
  }
}

function dbFileInfo(db, runtime) {
  const dbPath = runtime?.dbPath || process.env.AIEX_DB || ':memory:';
  const isMemory = dbPath === ':memory:';
  let fileSize = 0;
  if (!isMemory) {
    try { fileSize = fs.statSync(dbPath).size; } catch { /* 文件尚未落盘 */ }
  }
  let pages = 0;
  let pageSize = 0;
  let journalMode = isMemory ? 'memory' : 'unknown';
  try { pages = db.prepare('PRAGMA page_count').get()?.page_count || 0; } catch { /* ignore */ }
  try { pageSize = db.prepare('PRAGMA page_size').get()?.page_size || 0; } catch { /* ignore */ }
  try { journalMode = db.prepare('PRAGMA journal_mode').get()?.journal_mode || journalMode; } catch { /* ignore */ }
  return {
    path: dbPath,
    is_memory: isMemory,
    file_size_bytes: fileSize,
    estimated_db_bytes: pages * pageSize,
    journal_mode: journalMode
  };
}

function tableCount(db, table, where = '') {
  try {
    return db.prepare(`SELECT COUNT(*) AS c FROM ${table} ${where}`).get().c;
  } catch {
    return 0;
  }
}

/** 运维状态与上线自检：环境、数据库、内容计数、备份与外部服务配置 */
export function collectOpsStatus(db, runtime = {}) {
  const startedAt = runtime.startedAt || Date.now();
  const env = process.env.AIEX_ENV || 'development';
  const dbInfo = dbFileInfo(db, runtime);
  const counts = {
    users: tableCount(db, 'users'),
    experiences_total: tableCount(db, 'experiences'),
    experiences_published: tableCount(db, 'experiences', "WHERE status = 'published' AND current_version > 0"),
    experiences_quarantined: tableCount(db, 'experiences', "WHERE status = 'quarantined'"),
    versions: tableCount(db, 'experience_versions'),
    feedbacks: tableCount(db, 'feedbacks'),
    pending_moderation_tasks: tableCount(db, 'moderation_tasks', "WHERE status = 'pending'"),
    open_reports: tableCount(db, 'reports', "WHERE status = 'open'"),
    pending_terms: tableCount(db, 'pending_terms', "WHERE status = 'pending'"),
    ai_runs: tableCount(db, 'ai_runs'),
    security_events: tableCount(db, 'security_events')
  };

  const checks = [];
  checks.push({ key: 'db', label: '数据库连接与结构', ok: true, detail: `${dbInfo.is_memory ? '内存数据库' : dbInfo.path} · journal=${dbInfo.journal_mode}` });

  const tlsConfigured = process.env.AIEX_FORCE_HSTS === '1' || process.env.AIEX_TLS === '1' || process.env.AIEX_TRUST_PROXY === '1';
  checks.push({
    key: 'https_hsts', label: 'HTTPS / 反向代理 TLS / HSTS', ok: tlsConfigured,
    detail: tlsConfigured ? '已配置 TLS 代理或 AIEX_FORCE_HSTS / AIEX_TRUST_PROXY' : '生产部署建议在反向代理启用 HTTPS，并设置 AIEX_TRUST_PROXY=1 与 AIEX_FORCE_HSTS=1'
  });

  const publicOrigin = String(process.env.AIEX_PUBLIC_ORIGIN || '').trim();
  checks.push({
    key: 'public_origin', label: '对外访问地址 AIEX_PUBLIC_ORIGIN', ok: Boolean(publicOrigin),
    detail: publicOrigin || '未配置对外访问地址（设备授权链接会回退到请求 Host）'
  });

  const seedEmails = tableCount(db, 'users', "WHERE email IN ('demo@ai-ex.local','admin@ai-ex.local','trusted@ai-ex.local')");
  const adminCustomized = Boolean(process.env.AIEX_ADMIN_PASSWORD && process.env.AIEX_ADMIN_PASSWORD !== 'aiex-admin-123');
  const seedOk = env !== 'production' || seedEmails === 0 || adminCustomized;
  checks.push({
    key: 'seed_accounts', label: '默认种子账号与密码', ok: seedOk,
    detail: env !== 'production'
      ? (seedEmails ? `开发环境含 ${seedEmails} 个种子账号` : '无种子账号')
      : (seedOk ? '已覆盖默认管理员密码或已清除种子账号' : `生产环境仍存在 ${seedEmails} 个默认种子账号，请设置 AIEX_ADMIN_PASSWORD / AIEX_DEMO_PASSWORD / AIEX_TRUSTED_PASSWORD 或删除种子账号`)
  });

  const backupDir = defaultBackupDir();
  const backups = listBackups(backupDir);
  checks.push({
    key: 'backup', label: '数据库备份', ok: backups.length > 0,
    detail: backups.length
      ? `备份目录 ${backupDir}，共 ${backups.length} 个备份，最近 ${backups[0].created_at}`
      : `尚未发现备份（目录 ${backupDir}），可运行 npm run backup 或在审核台触发备份`
  });

  checks.push({
    key: 'ai_services', label: '外部 AI 服务（可选）', ok: true,
    detail: `AI 审核助手本地规则已启用；LLM 润色 ${process.env.AIEX_LLM_BASE_URL ? '已配置' : '未配置（本地降级）'}；外部重排 ${process.env.AIEX_RERANK_BASE_URL ? '已配置' : '未配置（本地排序）'}`
  });

  const warnings = checks.filter((c) => !c.ok).map((c) => ({ key: c.key, detail: c.detail }));
  return {
    generated_at: nowIso(),
    ops_version: OPS_VERSION,
    env,
    runtime: {
      started_at: new Date(startedAt).toISOString(),
      uptime_ms: Math.max(0, Date.now() - startedAt),
      host: runtime.host || null,
      port: runtime.port || null
    },
    db: dbInfo,
    counts,
    checks,
    overall: warnings.length === 0 ? 'ok' : 'warning',
    warnings
  };
}

/** 一致性备份：VACUUM INTO 生成快照并按保留数轮转 */
let backupSeq = 0;

export function createBackup(db, { backupDir = defaultBackupDir() } = {}) {
  fs.mkdirSync(backupDir, { recursive: true });
  const now = new Date();
  const seq = String(backupSeq++ % 1000).padStart(3, '0');
  const stamp = `${now.toISOString().replace(/[^0-9]/g, '').slice(0, 17)}${seq}`;
  const target = path.join(backupDir, `aiex-${stamp}.db`);
  if (typeof db.backupToFile === 'function') {
    // sql.js（Node 20 回退驱动）直接导出字节快照
    db.backupToFile(target);
  } else {
    const escaped = target.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${escaped}'`);
  }
  const stat = fs.statSync(target);
  const keepRaw = Number.parseInt(process.env.AIEX_BACKUP_KEEP || '7', 10);
  const keep = Number.isFinite(keepRaw) && keepRaw >= 1 ? Math.min(keepRaw, 100) : 7;
  const existing = fs.readdirSync(backupDir).filter((f) => /^aiex-.*\.db$/.test(f)).sort().reverse();
  const removed = [];
  for (const f of existing.slice(keep)) {
    try {
      fs.rmSync(path.join(backupDir, f), { force: true });
      removed.push(f);
    } catch { /* 轮转失败不影响本次备份 */ }
  }
  return {
    file: target,
    filename: path.basename(target),
    size_bytes: stat.size,
    created_at: now.toISOString(),
    keep,
    removed
  };
}

/** 打开备份快照做只读恢复演练校验：完整性、必需表与关键数据计数（不修改主库） */
export async function verifyBackupFile(file) {
  const verifiedAt = nowIso();
  if (!file || !fs.existsSync(file)) {
    return { ok: false, file: file || null, error: '备份文件不存在', verified_at: verifiedAt };
  }
  let snapshot = null;
  try {
    snapshot = await openSnapshotDb(file);
    const integrityRows = snapshot.prepare('PRAGMA integrity_check').all();
    const integrity = integrityRows.map((r) => String(Object.values(r)[0])).join(', ');
    const tables = snapshot.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((r) => r.name);
    const required = ['users', 'experiences', 'experience_versions', 'feedbacks'];
    const missing = required.filter((t) => !tables.includes(t));
    const count = (table, where = '') => {
      try { return snapshot.prepare(`SELECT COUNT(*) AS c FROM ${table} ${where}`).get().c; } catch { return 0; }
    };
    const counts = {
      users: count('users'),
      experiences: count('experiences'),
      experiences_published: count('experiences', "WHERE status = 'published' AND current_version > 0"),
      versions: count('experience_versions'),
      feedbacks: count('feedbacks'),
      moderation_tasks: count('moderation_tasks'),
      reports: count('reports')
    };
    const ok = integrity === 'ok' && missing.length === 0;
    return {
      ok,
      file,
      size_bytes: fs.statSync(file).size,
      checks: {
        integrity_check: integrity,
        required_tables: missing.length ? `缺少：${missing.join(', ')}` : 'ok'
      },
      counts,
      verified_at: verifiedAt
    };
  } catch (err) {
    return { ok: false, file, error: String(err?.message || err).slice(0, 300), verified_at: verifiedAt };
  } finally {
    try { snapshot?.close(); } catch { /* ignore */ }
  }
}

/** 管理员运维维护动作：完整性检查 / ANALYZE / WAL checkpoint / 备份 / 恢复演练校验 */
export async function runOpsMaintenance(db, auth, runtime, { action, file } = {}) {
  if (!isAdmin(auth)) throw new ApiError(403, 'FORBIDDEN', '需要管理员权限');
  const allowed = ['integrity_check', 'analyze', 'checkpoint', 'backup', 'restore_drill'];
  if (!allowed.includes(action)) {
    throw new ApiError(422, 'VALIDATION_ERROR', `action 必须是 ${allowed.join(' / ')}`);
  }
  const now = nowIso();
  let result;
  if (action === 'integrity_check') {
    const rows = db.prepare('PRAGMA integrity_check').all();
    const values = rows.map((r) => String(Object.values(r)[0]));
    const ok = values.length === 1 && values[0] === 'ok';
    result = { action, ok, result: values.join(', ') };
  } else if (action === 'analyze') {
    db.exec('ANALYZE');
    result = { action, ok: true, result: 'ANALYZE 完成' };
  } else if (action === 'checkpoint') {
    let row = null;
    try { row = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get(); } catch { row = null; }
    result = { action, ok: true, result: row || { note: '内存数据库无需 checkpoint' } };
  } else if (action === 'restore_drill') {
    const backupDir = defaultBackupDir();
    let target = null;
    if (file) {
      // 仅允许校验备份目录内的文件，避免任意路径读取
      const resolved = path.resolve(backupDir, path.basename(String(file)));
      if (!fs.existsSync(resolved)) throw new ApiError(404, 'NOT_FOUND', '指定的备份文件不存在');
      target = resolved;
    } else {
      const backups = listBackups(backupDir);
      if (!backups.length) throw new ApiError(422, 'VALIDATION_ERROR', '备份目录暂无备份，请先执行备份');
      target = backups[0].file;
    }
    const verify = await verifyBackupFile(target);
    result = { action, ok: verify.ok, result: verify };
  } else {
    const backup = createBackup(db, { runtime });
    result = { action, ok: true, result: backup };
  }
  const auditDetail = { action, ok: result.ok, at: now };
  if (action === 'backup') auditDetail.filename = result.result.filename;
  if (action === 'restore_drill') {
    auditDetail.verified_file = result.result.file ? path.basename(result.result.file) : null;
    auditDetail.integrity_check = result.result.checks?.integrity_check || null;
  }
  audit(db, auth.user.id, 'ops.maintenance', 'ops', action, auditDetail);
  metric(db, 'ops_maintenance', auth.user.id, { action, ok: result.ok });
  return result;
}

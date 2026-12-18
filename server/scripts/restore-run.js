// 完整恢复演练：复制最新（或指定）备份到临时目录 → 启动临时服务 → 健康检查与数据校验 → 清理
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listBackups, verifyBackupFile, defaultBackupDir } from '../src/ops.js';
import { startServer } from '../src/main.js';

const startedAt = Date.now();
const backupDir = defaultBackupDir();
let tempDir = null;
let server = null;
let restoredDb = null;

function fail(message, extra = {}) {
  console.log(JSON.stringify({ ok: false, backup_dir: backupDir, error: message, ...extra }, null, 2));
  process.exitCode = 1;
}

try {
  const argFile = process.argv[2] || process.env.AIEX_BACKUP_FILE || '';
  let file = argFile;
  if (!file) {
    const backups = listBackups(backupDir);
    if (!backups.length) {
      fail(`备份目录暂无备份（${backupDir}），请先执行 npm run backup`);
      process.exit(0);
    }
    file = backups[0].file;
  }
  if (!fs.existsSync(file)) {
    fail(`备份文件不存在：${file}`);
    process.exit(0);
  }

  // 1. 只读校验备份快照本身
  const sourceVerify = await verifyBackupFile(file);
  if (!sourceVerify.ok) {
    fail('备份快照校验失败，无法继续恢复演练', { backup: file, verify: sourceVerify });
    process.exit(0);
  }

  // 2. 复制到临时目录（模拟真实恢复，不触碰原备份与主库）
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiex-restore-'));
  const restoredPath = path.join(tempDir, 'aiex-restored.db');
  fs.copyFileSync(file, restoredPath);

  // 3. 以恢复后的数据库启动临时服务（不写入种子数据）
  const started = await startServer({ port: 0, host: '127.0.0.1', dbPath: restoredPath, seed: false });
  server = started.server;
  restoredDb = started.db;

  // 4. 健康检查
  const healthRes = await fetch(`${started.url}/healthz`);
  const health = await healthRes.json().catch(() => null);
  const serverHealthy = healthRes.status === 200 && health?.ok === true && health?.checks?.db === 'ok';

  // 5. 恢复库完整性与结构/数据校验
  const restoredVerify = await verifyBackupFile(restoredPath);
  const integrityRows = restoredDb.prepare('PRAGMA integrity_check').all();
  const integrity = integrityRows.map((r) => String(Object.values(r)[0])).join(', ');
  const published = restoredDb.prepare("SELECT COUNT(*) AS c FROM experiences WHERE status = 'published' AND current_version > 0").get().c;
  const adminCount = restoredDb.prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'admin'").get().c;

  const ok = serverHealthy && restoredVerify.ok && integrity === 'ok' && published >= 1 && adminCount >= 1;
  console.log(JSON.stringify({
    ok,
    mode: 'restore_startup_drill',
    backup_dir: backupDir,
    backup: {
      file,
      filename: path.basename(file),
      size_bytes: fs.statSync(file).size,
      source_verify_ok: sourceVerify.ok
    },
    restored_path: restoredPath,
    checks: {
      source_integrity_check: sourceVerify.checks?.integrity_check || null,
      restored_integrity_check: integrity,
      required_tables: restoredVerify.checks?.required_tables || null,
      server_health: serverHealthy ? 'ok' : 'error',
      admin_accounts: adminCount,
      published_experiences: published,
      counts: restoredVerify.counts || null
    },
    duration_ms: Date.now() - startedAt,
    cleaned_up: true
  }, null, 2));
  if (!ok) process.exitCode = 1;
} catch (err) {
  fail(String(err?.message || err).slice(0, 500));
} finally {
  try { if (server) await new Promise((r) => server.close(r)); } catch { /* ignore */ }
  try { if (restoredDb) restoredDb.close(); } catch { /* ignore */ }
  try { if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
}

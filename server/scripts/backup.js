// 数据库一致性备份脚本：npm run backup（VACUUM INTO + 按 AIEX_BACKUP_KEEP 轮转）
import { openDb, defaultDbPath } from '../src/db.js';
import { createBackup, listBackups, defaultBackupDir } from '../src/ops.js';

const dbPath = defaultDbPath();
const backupDir = defaultBackupDir();
const db = await openDb(dbPath);
try {
  const result = createBackup(db, { backupDir });
  const backups = listBackups(backupDir);
  console.log(JSON.stringify({
    ok: true,
    db: dbPath,
    backup_dir: backupDir,
    ...result,
    total_backups: backups.length
  }, null, 2));
} catch (err) {
  console.error(JSON.stringify({ ok: false, error: String(err?.message || err) }));
  process.exitCode = 1;
} finally {
  try { db.close(); } catch { /* ignore */ }
}

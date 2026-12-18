// 恢复演练脚本：只读校验最新（或指定）备份快照的完整性、结构完整性与关键数据计数
import { listBackups, verifyBackupFile, defaultBackupDir } from '../src/ops.js';

let file = process.argv[2] || process.env.AIEX_BACKUP_FILE || '';
const backupDir = defaultBackupDir();
try {
  if (!file) {
    const backups = listBackups(backupDir);
    if (!backups.length) {
      console.error(JSON.stringify({ ok: false, backup_dir: backupDir, error: '备份目录暂无备份，请先执行 npm run backup' }, null, 2));
      process.exit(1);
    }
    file = backups[0].file;
  }
  const result = await verifyBackupFile(file);
  console.log(JSON.stringify({ ok: result.ok, backup_dir: backupDir, ...result }, null, 2));
  if (!result.ok) process.exitCode = 1;
} catch (err) {
  console.error(JSON.stringify({ ok: false, backup_dir: backupDir, error: String(err?.message || err) }, null, 2));
  process.exitCode = 1;
}

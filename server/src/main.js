import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, defaultDbPath } from './db.js';
import { createHandler } from './routes.js';
import { seedDatabase } from './seed.js';
import { collectOpsStatus } from './ops.js';

export async function startServer({ port = 0, host = '127.0.0.1', dbPath = ':memory:', seed = true } = {}) {
  const db = await openDb(dbPath);
  let seedResult = null;
  if (seed) seedResult = seedDatabase(db);
  const runtime = { startedAt: Date.now(), host, port, dbPath };
  const server = http.createServer(createHandler(db, runtime));
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const addr = server.address();
      runtime.port = addr.port;
      const url = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${addr.port}`;
      resolve({ server, db, port: addr.port, url, seed: seedResult, runtime });
    });
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  // 优先 AIEX_PORT，其次托管平台注入的 PORT；仅本地时默认 127.0.0.1，平台注入 PORT 时默认 0.0.0.0
  const port = Number.parseInt(process.env.AIEX_PORT || process.env.PORT || '8787', 10);
  const host = process.env.AIEX_HOST || (process.env.PORT ? '0.0.0.0' : '127.0.0.1');
  const dbPath = defaultDbPath();
  const { server, db, url, seed, runtime } = await startServer({ port, host, dbPath, seed: process.env.AIEX_NO_SEED !== '1' });
  console.log(`Ai-ex server listening on ${url}`);
  console.log(`  DB: ${dbPath}`);
  console.log(`  Web 控制台: ${url}/`);
  if (seed && !seed.skipped) {
    console.log(`  演示账号：${seed.demo_email} / ${seed.demo_password}`);
    console.log(`  审核账号：${seed.admin_email} / ${seed.admin_password}`);
    console.log(`  可信贡献者账号：${seed.trusted_email} / ${seed.trusted_password}`);
  }
  // 上线自检：始终提示警告项（生产模式更严格）
  try {
    const status = collectOpsStatus(db, runtime);
    if (status.warnings.length) {
      console.log(`  上线自检提示（${status.overall}）：`);
      for (const w of status.warnings) console.log(`   - [${w.key}] ${w.detail}`);
    }
  } catch { /* 自检失败不阻塞启动 */ }

  // 优雅关闭：停止接收新请求 → 关闭数据库 → 退出
  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`收到 ${signal}，正在优雅关闭…`);
    const forceTimer = setTimeout(() => process.exit(1), 10_000);
    forceTimer.unref();
    server.close(() => {
      try { db.close(); } catch { /* ignore */ }
      clearTimeout(forceTimer);
      process.exit(0);
    });
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

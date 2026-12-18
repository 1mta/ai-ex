// 并发压测：以固定并发对搜索与详情接口施压，输出 QPS、P50/P95/P99 与 SLO 判定
// 用法：node server/scripts/bench-load.js [concurrency=20] [totalRequests=400]
import { startServer } from '../src/main.js';

const CONCURRENCY = Math.max(1, Number.parseInt(process.argv[2] || '20', 10));
const TOTAL = Math.max(1, Number.parseInt(process.argv[3] || '400', 10));
const s = await startServer({ port: 0, dbPath: ':memory:' });
const base = s.url;

async function getJson(pathname) {
  const started = performance.now();
  const res = await fetch(`${base}${pathname}`, { headers: { Accept: 'application/json' } });
  const text = await res.text();
  const ms = performance.now() - started;
  if (!res.ok) throw new Error(`GET ${pathname} -> ${res.status}: ${text.slice(0, 120)}`);
  return { data: JSON.parse(text), ms };
}

function percentile(sorted, p) {
  return Number(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))].toFixed(2));
}

async function runConcurrent(name, pathFactory, slo) {
  const latencies = [];
  const errors = [];
  let issued = 0;
  const started = performance.now();
  const worker = async () => {
    while (true) {
      const i = issued++;
      if (i >= TOTAL) return;
      try {
        const { ms } = await getJson(pathFactory(i));
        latencies.push(ms);
      } catch (err) {
        errors.push(String(err?.message || err));
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
  const elapsedMs = performance.now() - started;
  const sorted = [...latencies].sort((a, b) => a - b);
  const p95 = sorted.length ? percentile(sorted, 0.95) : null;
  return {
    name,
    concurrency: CONCURRENCY,
    requests: TOTAL,
    ok: latencies.length,
    errors: errors.length,
    error_sample: errors.slice(0, 3),
    elapsed_ms: Number(elapsedMs.toFixed(1)),
    qps: Number((latencies.length / (elapsedMs / 1000)).toFixed(1)),
    avg_ms: sorted.length ? Number((sorted.reduce((a, b) => a + b, 0) / sorted.length).toFixed(2)) : null,
    p50_ms: sorted.length ? percentile(sorted, 0.5) : null,
    p95_ms: p95,
    p99_ms: sorted.length ? percentile(sorted, 0.99) : null,
    max_ms: sorted.length ? Number(sorted[sorted.length - 1].toFixed(2)) : null,
    slo_p95_ms: slo,
    pass: errors.length === 0 && p95 !== null && p95 <= slo
  };
}

// 预热并取一条经验 ID
await getJson('/api/v1/search?q=%E5%AE%98%E7%BD%91&limit=3');
const first = (await getJson('/api/v1/search?limit=1')).data.items[0];
if (!first) throw new Error('种子数据为空，无法执行压测');
const expId = first.id;
const queries = ['官网 大气', '品牌短视频 15 秒竖版', '小红书 种草 文案', '播客 精剪', '海报 主视觉', '需求 验收标准'];

const results = {};
results.search = await runConcurrent('GET /api/v1/search', (i) => `/api/v1/search?q=${encodeURIComponent(queries[i % queries.length])}&limit=5`, 300);
results.detail = await runConcurrent('GET /api/v1/experiences/{id}', () => `/api/v1/experiences/${expId}`, 150);

const all = Object.values(results);
const summary = {
  load_version: 'load-v1',
  concurrency: CONCURRENCY,
  total_requests_per_endpoint: TOTAL,
  endpoints: results,
  all_pass: all.every((r) => r.pass),
  pass: all.every((r) => r.pass)
};
console.log(JSON.stringify(summary, null, 2));
await new Promise((r) => s.server.close(r));
s.db.close();
if (!summary.pass) process.exitCode = 1;

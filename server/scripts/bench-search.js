// 检索性能基线：GET /api/v1/search 核心逻辑（内存 SQLite + 种子数据）
// 目标：P95 ≤ 300ms（服务端）。用法：node server/scripts/bench-search.js [iterations]
import { openDb } from '../src/db.js';
import { seedDatabase } from '../src/seed.js';
import { searchExperiences } from '../src/search.js';

const N = Number.parseInt(process.argv[2] || '400', 10);
const db = await openDb(':memory:');
seedDatabase(db);

const queries = [
  { q: '官网 大气' },
  { q: '品牌短视频 15 秒竖版', material_types: 'video,image' },
  { q: '小红书 种草文案', material_types: 'text' },
  { q: '播客 精剪', domain: 'audio-podcast' },
  { q: '海报 主视觉' },
  { q: '' },
  { q: '落地方案 验收标准', domain: 'software-web', tool: 'trae' },
  { q: '剪辑 分镜 前 3 秒钩子', material_types: 'video' }
];

// 预热
for (const p of queries) searchExperiences(db, p);

const latencies = [];
const t0 = performance.now();
for (let i = 0; i < N; i++) {
  const p = queries[i % queries.length];
  const s = performance.now();
  searchExperiences(db, p);
  latencies.push(performance.now() - s);
}
const totalMs = performance.now() - t0;

latencies.sort((a, b) => a - b);
const at = (p) => latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * p))];
const summary = {
  iterations: N,
  queries: queries.length,
  avg_ms: Number((latencies.reduce((a, b) => a + b, 0) / latencies.length).toFixed(3)),
  p50_ms: Number(at(0.5).toFixed(3)),
  p95_ms: Number(at(0.95).toFixed(3)),
  p99_ms: Number(at(0.99).toFixed(3)),
  max_ms: Number(latencies[latencies.length - 1].toFixed(3)),
  total_wall_ms: Number(totalMs.toFixed(1)),
  slo_p95_ms: 300,
  pass: at(0.95) <= 300
};
console.log(JSON.stringify(summary, null, 2));
db.close();
if (!summary.pass) process.exitCode = 1;

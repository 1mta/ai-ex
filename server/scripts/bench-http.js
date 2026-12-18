// HTTP 级性能基线：启动真实服务（内存 SQLite + 种子数据），测量
//   GET /api/v1/search     SLO P95 ≤ 300ms
//   GET /api/v1/experiences/{id}  SLO P95 ≤ 150ms
//   POST /api/v1/experiences + submit  SLO P95 ≤ 500ms
//   POST feedback / reports       SLO P95 ≤ 200ms
// 用法：node server/scripts/bench-http.js [iterationsPerEndpoint]
import { startServer } from '../src/main.js';

const N = Number.parseInt(process.argv[2] || '120', 10);
const s = await startServer({ port: 0, dbPath: ':memory:' });
const base = s.url;

async function request(path, { method = 'GET', body, token } = {}) {
  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const started = performance.now();
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  const ms = performance.now() - started;
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${text.slice(0, 200)}`);
  return { data: text ? JSON.parse(text) : null, ms };
}

function percentile(sorted, p) {
  return Number(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))].toFixed(2));
}

function summarize(name, latencies, slo) {
  const sorted = [...latencies].sort((a, b) => a - b);
  const p95 = percentile(sorted, 0.95);
  return {
    name,
    n: sorted.length,
    avg_ms: Number((sorted.reduce((a, b) => a + b, 0) / sorted.length).toFixed(2)),
    p50_ms: percentile(sorted, 0.5),
    p95_ms: p95,
    p99_ms: percentile(sorted, 0.99),
    max_ms: Number(sorted[sorted.length - 1].toFixed(2)),
    slo_p95_ms: slo,
    pass: p95 <= slo
  };
}

const demo = (await request('/api/v1/auth/login', { method: 'POST', body: { email: 'demo@ai-ex.local', password: 'aiex-demo-123' } })).data.token;
const admin = (await request('/api/v1/auth/login', { method: 'POST', body: { email: 'admin@ai-ex.local', password: 'aiex-admin-123' } })).data.token;
// 读/反馈/举报使用独立压测用户，避免与上传写配额相互挤占
const loadUser = (await request('/api/v1/auth/register', { method: 'POST', body: { email: `load-${Date.now()}@example.com`, password: 'password123', display_name: '压测读者' } })).data.token;
const expId = (await request('/api/v1/search?limit=1')).data.items[0].id;

// 预热
await request('/api/v1/search?q=%E5%AE%98%E7%BD%91');
await request(`/api/v1/experiences/${expId}`);

const queries = ['官网 大气', '品牌短视频 15 秒竖版', '小红书 种草 文案', '播客 精剪', '海报 主视觉', '需求 验收标准'];
const results = {};

// 1) 搜索
{
  const lat = [];
  for (let i = 0; i < N; i++) {
    const q = encodeURIComponent(queries[i % queries.length]);
    const r = await request(`/api/v1/search?q=${q}&limit=5`);
    lat.push(r.ms);
  }
  results.search = summarize('GET /api/v1/search', lat, 300);
}

// 2) 详情（含 ETag 304 场景单独统计）
{
  const lat = [];
  for (let i = 0; i < N; i++) {
    const r = await request(`/api/v1/experiences/${expId}`);
    lat.push(r.ms);
  }
  results.detail = summarize('GET /api/v1/experiences/{id}', lat, 150);
}

// 3) 提交（创建草稿 + submit 合计一次，模拟 Skill 上传；均匀分摊写限流）
{
  const lat = [];
  const uploads = Math.min(N, 60);
  for (let i = 0; i < uploads; i++) {
    const title = `压测样例 ${i}：${Date.now()}`;
    const card = {
      title,
      summary: `压测默认摘要 ${i}：先复述需求再给方向选项并写清验收标准，用于测量提交接口性能基线。`,
      language: 'zh-CN', domain: 'general', task_type: 'create', output_type: 'other',
      tags: ['压测'], license: 'CC-BY-4.0', visibility: 'public',
      applicable_when: '需要测量经验卡提交性能基线时使用。',
      not_applicable_when: '生产环境的真实经验内容不适用该样例。',
      material_types: ['text'],
      understanding_and_corrections: [{ stage: '首轮', ai_understanding: '直接输出完整方案', user_correction: '用户要求先复述需求', revised_understanding: '先对齐意图再产出', evidence: '用户确认方向后一次通过' }],
      prompt_patterns: [{ stage: '对齐', pattern: '在产出前先复述需求理解并给出 3 个方向选项，等我选择后再继续产出方案。', why: '减少返工' }],
      acceptance: { user_satisfied: true, satisfaction_confirmed: true, satisfaction_signals: ['用户说就这个'], final_outcome: '一份可验收方案', quality_criteria: ['方向选项不超过 3 个'] },
      provenance: { source_tool: 'generic', author_display: '压测', redaction: '无原始素材' }
    };
    const t0 = performance.now();
    const created = await request('/api/v1/experiences', { method: 'POST', body: card, token: demo });
    await request(`/api/v1/experiences/${created.data.id}/submit`, { method: 'POST', body: {}, token: demo });
    lat.push(performance.now() - t0);
  }
  results.submit = summarize('POST /api/v1/experiences + submit（合计）', lat, 500);
}

// 4) 反馈
{
  const lat = [];
  for (let i = 0; i < N; i++) {
    const r = await request(`/api/v1/experiences/${expId}/feedback`, { method: 'POST', body: { outcome: i % 3 === 0 ? 'adapted' : 'worked' }, token: loadUser });
    lat.push(r.ms);
  }
  results.feedback = summarize('POST /api/v1/experiences/{id}/feedback', lat, 200);
}

// 5) 举报
{
  const lat = [];
  for (let i = 0; i < Math.min(N, 50); i++) {
    const r = await request('/api/v1/reports', { method: 'POST', body: { experience_id: expId, category: 'low_quality', detail: `压测举报 ${i}` }, token: loadUser });
    lat.push(r.ms);
  }
  results.report = summarize('POST /api/v1/reports', lat, 200);
}

// 6) 审核发布（读取并处理全部待审任务，测量决策接口）
{
  const queue = (await request('/api/v1/admin/moderation/queue', { token: admin })).data.items;
  const lat = [];
  for (const task of queue) {
    const r = await request(`/api/v1/admin/moderation/${task.task_id}/decision`, { method: 'POST', body: { decision: 'approve' }, token: admin });
    lat.push(r.ms);
  }
  if (lat.length) results.moderation = summarize('POST /api/v1/admin/moderation/{taskId}/decision', lat, 200);
}

const all = Object.values(results);
const summary = {
  iterations: N,
  endpoints: results,
  all_pass: all.every((r) => r.pass),
  pass: all.every((r) => r.pass)
};
console.log(JSON.stringify(summary, null, 2));
await new Promise((r) => s.server.close(r));
s.db.close();
if (!summary.pass) process.exitCode = 1;

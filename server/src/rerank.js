// 可选外部重排：Cohere / Jina 兼容 /rerank；未配置或失败自动降级本地排序
import { round, clamp } from './util.js';

export const RERANK_PROVIDER = 'cohere-compatible-rerank-v1';

function envNum(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

export function rerankConfig(env = process.env) {
  const baseUrl = String(env.AIEX_RERANK_BASE_URL || '').trim().replace(/\/+$/, '');
  const apiKey = String(env.AIEX_RERANK_API_KEY || '').trim();
  const model = String(env.AIEX_RERANK_MODEL || 'rerank-multilingual-v3').trim();
  const timeoutRaw = Number(env.AIEX_RERANK_TIMEOUT_MS || 8000);
  const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : 8000;
  const maxRaw = Number(env.AIEX_RERANK_MAX_CANDIDATES || 20);
  const maxCandidates = Number.isFinite(maxRaw) ? clamp(Math.round(maxRaw), 2, 20) : 20;
  return { enabled: Boolean(baseUrl && model), baseUrl, apiKey, model, timeoutMs, maxCandidates };
}

async function callRerank(cfg, query, documents, fetchImpl) {
  const url = cfg.baseUrl.endsWith('/rerank') ? cfg.baseUrl : `${cfg.baseUrl}/rerank`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
  const headers = { 'Content-Type': 'application/json' };
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: cfg.model, query, documents, top_n: documents.length }),
      signal: controller.signal
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Rerank 请求失败：HTTP ${res.status}${errText ? ` ${errText.slice(0, 120)}` : ''}`);
    }
    const data = await res.json();
    const results = Array.isArray(data?.results) ? data.results : null;
    if (!results || !results.length) throw new Error('Rerank 响应缺少 results');
    const scores = [];
    for (const r of results) {
      const index = Number(r?.index);
      const score = Number(r?.relevance_score);
      if (Number.isInteger(index) && index >= 0 && index < documents.length && Number.isFinite(score)) {
        scores.push({ index, score });
      }
    }
    if (!scores.length) throw new Error('Rerank 响应没有有效评分');
    return { scores, model: data?.model || cfg.model };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 对本地候选做可选外部重排；返回 used=false 时调用方应完全保留本地排序结果。
 * scores 为 [{ index, score }]，index 对应传入 items 的下标。
 */
export async function rerankCandidates(query, items, { env = process.env, fetchImpl = fetch } = {}) {
  const cfg = rerankConfig(env);
  if (!cfg.enabled) {
    return { used: false, configured: false, provider: RERANK_PROVIDER, model: cfg.model };
  }
  if (!query || items.length <= 1) {
    return { used: false, configured: true, provider: RERANK_PROVIDER, model: cfg.model, skipped: true, reason: 'no_query_or_single_candidate' };
  }
  const pool = items.slice(0, cfg.maxCandidates);
  const documents = pool.map((it) => [
    it.title || '',
    it.summary || '',
    it.applicable_when || '',
    (it.tags || []).join(' ')
  ].filter(Boolean).join('\n'));
  const started = performance.now();
  try {
    const { scores, model } = await callRerank(cfg, query, documents, fetchImpl);
    return {
      used: true,
      configured: true,
      provider: RERANK_PROVIDER,
      model,
      latency_ms: round(performance.now() - started, 2),
      scores
    };
  } catch (err) {
    return {
      used: false,
      configured: true,
      provider: RERANK_PROVIDER,
      model: cfg.model,
      error: String(err?.message || err).slice(0, 300),
      latency_ms: round(performance.now() - started, 2)
    };
  }
}

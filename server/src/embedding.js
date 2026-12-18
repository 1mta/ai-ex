// 本地确定性文本向量（字符 n-gram 哈希 + 同义词扩展），不调用外部模型。
// 版本化：EMBEDDING_MODEL_VERSION / INDEX_VERSION；后续可换成外部嵌入模型并重建索引。
import { expandQuery } from './taxonomy.js';

export const EMBEDDING_MODEL_VERSION = 'hashed-ngram-v1';
export const INDEX_VERSION = '1';
export const EMBEDDING_DIM = 96;

export function tokenize(text) {
  const out = [];
  if (!text) return out;
  const lower = String(text).toLowerCase();
  const latin = lower.match(/[a-z0-9]{2,}/g) || [];
  for (const w of latin) out.push(w);
  const cjkRuns = lower.match(/[\u4e00-\u9fff]+/g) || [];
  for (const run of cjkRuns) {
    if (run.length === 1) {
      out.push(run);
      continue;
    }
    for (let i = 0; i < run.length - 1; i++) out.push(run.slice(i, i + 2));
  }
  return out;
}

function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function embed(text) {
  const expanded = expandQuery(text || '');
  const tokens = tokenize(expanded);
  const vec = new Array(EMBEDDING_DIM).fill(0);
  for (const t of tokens) {
    const h = fnv1a(t);
    const idx = h % EMBEDDING_DIM;
    const sign = (fnv1a(`s:${t}`) & 1) === 0 ? 1 : -1;
    vec[idx] += sign;
  }
  let norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0));
  if (norm === 0) norm = 1;
  return vec.map((v) => Number((v / norm).toFixed(5)));
}

export function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot;
}

export function cardEmbeddingText(card) {
  return [
    card.title,
    card.summary,
    card.applicable_when,
    (card.tags || []).join(' '),
    (card.prompt_patterns || []).map((p) => `${p.stage} ${p.pattern}`).join(' '),
    (card.understanding_and_corrections || []).map((u) => `${u.ai_understanding} ${u.user_correction} ${u.revised_understanding}`).join(' '),
    (card.pitfalls || []).map((p) => `${p.mistake} ${p.fix}`).join(' ')
  ].join('\n');
}

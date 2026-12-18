// 混合检索：结构化过滤 + 关键词（BM25 风格加权）+ 本地向量余弦 → 加权归一化融合 → 有用优先排序
import { MATERIAL_TYPES, domainById, expandQuery, allTermSynonyms } from './taxonomy.js';
import { tokenize, embed, cosine } from './embedding.js';
import { computeRank, recentFailedStreak } from './ranking.js';
import { rerankCandidates, rerankConfig, RERANK_PROVIDER } from './rerank.js';
import { clamp, parseJsonSafe, round } from './util.js';

function cardFieldsForSearch(card) {
  return {
    title: card.title || '',
    summary: card.summary || '',
    applicable: card.applicable_when || '',
    tags: (card.tags || []).join(' '),
    body: [
      (card.understanding_and_corrections || []).map((u) => `${u.ai_understanding} ${u.user_correction} ${u.revised_understanding} ${u.evidence}`).join(' '),
      (card.prompt_patterns || []).map((p) => `${p.stage} ${p.pattern} ${p.why}`).join(' '),
      (card.workflow || []).map((w) => `${w.goal} ${w.action} ${w.checkpoint}`).join(' '),
      (card.pitfalls || []).map((p) => `${p.mistake} ${p.symptom} ${p.fix}`).join(' '),
      (card.acceptance?.satisfaction_signals || []).join(' '),
      (card.acceptance?.final_outcome || ''),
      (card.acceptance?.quality_criteria || []).join(' ')
    ].join(' ')
  };
}

const FIELD_WEIGHTS = { title: 3, summary: 2, applicable: 1.5, tags: 2, body: 1 };

function weightedTermFreq(card) {
  const fields = cardFieldsForSearch(card);
  const tf = new Map();
  let dl = 0;
  for (const [field, text] of Object.entries(fields)) {
    const w = FIELD_WEIGHTS[field];
    for (const tok of tokenize(text)) {
      tf.set(tok, (tf.get(tok) || 0) + w);
      dl += w;
    }
  }
  return { tf, dl };
}

export function loadPublishedCandidates(db) {
  const rows = db.prepare(`
    SELECT e.id, e.status, e.current_version, e.author_id, e.created_at, e.updated_at,
           v.id AS version_id, v.version_no, v.card, v.content_hash, v.schema_version, v.license, v.published_at,
           s.reuses, s.worked, s.adapted, s.failed, s.helpful_rate, s.useful_score,
           u.display_name AS author_display,
           (SELECT COUNT(*) FROM reports r WHERE r.experience_id = e.id AND r.status = 'open') AS open_reports,
           (SELECT COUNT(*) FROM experiences e2 WHERE e2.author_id = e.author_id AND e2.status = 'published') AS author_published
    FROM experiences e
    JOIN experience_versions v ON v.experience_id = e.id AND v.version_no = e.current_version
    JOIN users u ON u.id = e.author_id
    LEFT JOIN experience_stats s ON s.experience_id = e.id
    WHERE e.status = 'published' AND e.current_version > 0
  `).all();
  return rows.map((r) => ({
    ...r,
    cardObj: parseJsonSafe(r.card, {}),
    stats: {
      reuses: r.reuses || 0,
      worked: r.worked || 0,
      adapted: r.adapted || 0,
      failed: r.failed || 0,
      helpful_rate: r.helpful_rate || 0,
      useful_score: r.useful_score ?? 0.65
    }
  }));
}

/** 每个经验最近 5 条反馈（按时间倒序）→ 近期连续无效次数，用于反馈驱动降权 */
function loadRecentFailedStreaks(db) {
  const map = new Map();
  const rows = db.prepare(`
    SELECT experience_id, outcome FROM (
      SELECT experience_id, outcome,
             ROW_NUMBER() OVER (PARTITION BY experience_id ORDER BY created_at DESC, rowid DESC) AS rn
      FROM feedbacks
    ) WHERE rn <= 5
    ORDER BY experience_id ASC, rn ASC
  `).all();
  const grouped = new Map();
  for (const r of rows) {
    if (!grouped.has(r.experience_id)) grouped.set(r.experience_id, []);
    grouped.get(r.experience_id).push(r.outcome);
  }
  for (const [id, outcomes] of grouped) map.set(id, recentFailedStreak(outcomes));
  return map;
}

export function searchExperiences(db, params = {}) {
  const started = performance.now();
  const q = (params.q || '').toString().trim().slice(0, 300);
  const limit = clamp(Number.parseInt(params.limit || '5', 10) || 5, 1, 20);
  const domain = (params.domain || '').toString().trim() || null;
  const tool = (params.tool || '').toString().trim() || null;
  const language = (params.language || '').toString().trim() || null;
  const materialFilterRaw = (params.material_types || '').toString().trim();
  const materialFilter = materialFilterRaw
    ? materialFilterRaw.split(',').map((s) => s.trim()).filter((s) => MATERIAL_TYPES.includes(s))
    : [];

  let docs = loadPublishedCandidates(db);

  // 结构化过滤（先缩小候选）
  if (domain) docs = docs.filter((d) => d.cardObj.domain === domain);
  if (tool) docs = docs.filter((d) => d.cardObj.provenance?.source_tool === tool);
  if (language) docs = docs.filter((d) => d.cardObj.language === language);
  if (materialFilter.length > 0) {
    docs = docs.filter((d) => (d.cardObj.material_types || []).some((m) => materialFilter.includes(m)));
  }

  const qText = expandQuery(q, allTermSynonyms(db));
  const qTokens = [...new Set(tokenize(qText))];

  // 关键词 BM25 风格打分 + 向量余弦
  const kwScores = new Map();
  const vecScores = new Map();
  let maxKw = 0;
  let maxCos = 0;
  const qVec = q ? embed(q) : null;

  if (q) {
    const prepared = docs.map((d) => {
      const { tf, dl } = weightedTermFreq(d.cardObj);
      const dv = [
        d.cardObj.title, d.cardObj.summary, d.cardObj.applicable_when, (d.cardObj.tags || []).join(' '),
        (d.cardObj.prompt_patterns || []).map((p) => p.pattern).join(' '),
        (d.cardObj.pitfalls || []).map((p) => p.mistake).join(' ')
      ].join('\n');
      return { id: d.id, tf, dl, vec: embed(dv) };
    });
    const N = prepared.length || 1;
    const avgdl = prepared.reduce((s, p) => s + p.dl, 0) / N || 1;
    const df = new Map();
    for (const p of prepared) {
      for (const t of new Set(p.tf.keys())) df.set(t, (df.get(t) || 0) + 1);
    }
    const k1 = 1.2;
    const b = 0.75;
    for (const p of prepared) {
      let score = 0;
      for (const t of qTokens) {
        const tfv = p.tf.get(t);
        if (!tfv) continue;
        const n = df.get(t) || 0;
        const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
        score += idf * ((tfv * (k1 + 1)) / (tfv + k1 * (1 - b + (b * p.dl) / avgdl)));
      }
      if (score > 0) kwScores.set(p.id, score);
      const cos = cosine(qVec, p.vec);
      if (cos > 0.02) vecScores.set(p.id, cos);
    }
    maxKw = Math.max(...kwScores.values(), 0);
    maxCos = Math.max(...vecScores.values(), 0);
  }

  const now = Date.now();
  const failedStreaks = loadRecentFailedStreaks(db);
  const results = docs.map((d) => {
    // 有查询词时只保留真正命中的文档（关键词命中，或向量相似度过阈值 0.45）
    if (q && !(kwScores.has(d.id) || (vecScores.get(d.id) || 0) > 0.45)) return null;
    const card = d.cardObj;
    let relevance;
    if (q) {
      // 混合相关性：关键词 BM25 归一化 0.8 + 向量余弦归一化 0.2（按各自最大值归一，保留强度差异）
      const kwNorm = maxKw > 0 ? (kwScores.get(d.id) || 0) / maxKw : 0;
      const cosNorm = maxCos > 0 ? Math.max(0, vecScores.get(d.id) || 0) / maxCos : 0;
      relevance = 0.1 + 0.75 * (0.8 * kwNorm + 0.2 * cosNorm);
    } else {
      relevance = 0.5;
    }
    let structBoost = 0;
    const docMaterials = card.material_types || [];
    if (materialFilter.length > 0 && docMaterials.some((m) => materialFilter.includes(m))) structBoost += 0.15;
    if (domain && card.domain === domain) structBoost += 0.1;
    if (tool && card.provenance?.source_tool === tool) structBoost += 0.05;
    if (language && card.language === language) structBoost += 0.05;
    relevance = clamp(relevance + structBoost, 0, 1);

    const authorTrust = clamp((d.author_published || 1) * 0.02, 0, 0.1);
    const { score, factors, feedbackReasons } = computeRank({
      relevance,
      card,
      stats: d.stats,
      publishedAt: d.published_at,
      authorTrust,
      openReports: d.open_reports || 0,
      recentFailedStreak: failedStreaks.get(d.id) || 0
    });
    const why = buildWhy({ q, materialFilter, docMaterials, domain, card, stats: d.stats, feedbackReasons });
    return {
      id: d.id,
      version: d.version_no,
      title: card.title,
      summary: card.summary,
      applicable_when: card.applicable_when,
      material_types: docMaterials,
      domain: card.domain,
      domain_name: domainById(card.domain, db)?.name || card.domain,
      tags: card.tags || [],
      stats: {
        reuses: d.stats.reuses,
        helpful_rate: round(d.stats.helpful_rate, 4),
        useful_score: round(d.stats.useful_score, 4)
      },
      score,
      factors,
      why
    };
  }).filter(Boolean);

  results.sort((a, b) => b.score - a.score || b.stats.helpful_rate - a.stats.helpful_rate || b.stats.reuses - a.stats.reuses);
  const items = results.slice(0, limit).map((r) => {
    const f = r.factors;
    return {
      id: r.id,
      version: r.version,
      title: r.title,
      summary: r.summary,
      applicable_when: r.applicable_when,
      material_types: r.material_types,
      domain: r.domain,
      domain_name: r.domain_name,
      tags: r.tags,
      stats: r.stats,
      score: r.score,
      why: r.why,
      factors: {
        relevance: f.relevance,
        quality: f.quality,
        feedback_penalty: f.feedback_penalty,
        low_quality: f.low_quality,
        trust: f.trust,
        freshness: f.freshness
      }
    };
  });

  const latency = round(performance.now() - started, 2);
  return { items, total: results.length, limit, latency_ms: latency };
}

/**
 * 带可选外部重排的检索入口：
 * - 未配置 AIEX_RERANK_BASE_URL / 失败 / 超时 → 直接返回本地排序结果（rerank.used=false）
 * - 成功时用重排相关性替换 relevance 因子，保留 quality/trust/freshness 与反馈降权后的有用经验优先
 */
export async function searchExperiencesWithRerank(db, params = {}, opts = {}) {
  const started = performance.now();
  const limit = clamp(Number.parseInt(params.limit || '5', 10) || 5, 1, 20);
  const q = (params.q || '').toString().trim().slice(0, 300);
  const cfg = rerankConfig(opts.env || process.env);
  const skippedByFlag = opts.allowRerank === false;
  if (skippedByFlag || !cfg.enabled || !q || limit <= 1) {
    const local = searchExperiences(db, params);
    return {
      ...local,
      rerank: {
        used: false,
        configured: cfg.enabled,
        provider: RERANK_PROVIDER,
        model: cfg.model,
        ...(skippedByFlag ? { skipped_by_flag: true } : {})
      }
    };
  }
  const candidateLimit = Math.min(20, Math.max(limit * 2, 10));
  const base = searchExperiences(db, { ...params, limit: candidateLimit });
  if (base.items.length <= 1) {
    return {
      ...base,
      items: base.items.slice(0, limit),
      limit,
      rerank: { used: false, configured: true, provider: RERANK_PROVIDER, model: cfg.model, skipped: true }
    };
  }
  const rerank = await rerankCandidates(q, base.items, opts);
  if (!rerank.used) {
    return {
      ...base,
      items: base.items.slice(0, limit),
      limit,
      rerank: {
        used: false, configured: rerank.configured, provider: rerank.provider, model: rerank.model,
        error: rerank.error || null, latency_ms: rerank.latency_ms || 0
      }
    };
  }
  const scoreMap = new Map(rerank.scores.map((s) => [s.index, s.score]));
  const maxScore = Math.max(...rerank.scores.map((s) => s.score), 0) || 1;
  const rescored = base.items.map((item, index) => {
    if (!scoreMap.has(index)) return item;
    const raw = clamp(scoreMap.get(index) / maxScore, 0, 1);
    const relevance = clamp(0.1 + 0.75 * raw, 0, 1);
    const f = item.factors;
    const score = round(relevance * f.quality * f.trust * f.freshness, 6);
    return {
      ...item,
      score,
      factors: { ...f, relevance: round(relevance, 4) },
      rerank_score: round(scoreMap.get(index), 4),
      why: `${item.why} · 外部重排`
    };
  });
  rescored.sort((a, b) => b.score - a.score || b.stats.helpful_rate - a.stats.helpful_rate || b.stats.reuses - a.stats.reuses);
  return {
    items: rescored.slice(0, limit),
    total: base.total,
    limit,
    latency_ms: round(performance.now() - started, 2),
    rerank: {
      used: true, configured: true, provider: rerank.provider, model: rerank.model,
      latency_ms: rerank.latency_ms
    }
  };
}

function buildWhy({ materialFilter, docMaterials, domain, card, stats, feedbackReasons = [] }) {
  const parts = [];
  if (materialFilter.length > 0) {
    const hit = docMaterials.filter((m) => materialFilter.includes(m));
    parts.push(hit.length > 0 ? '素材类型一致' : '素材类型相关');
  }
  if (domain && card.domain === domain) parts.push('领域匹配');
  if (stats.reuses > 0) {
    parts.push(`有效复用 ${Math.round(stats.helpful_rate * 100)}%`);
  } else {
    parts.push('新经验 · 待验证');
  }
  if (feedbackReasons.length > 0) parts.push(`反馈偏弱（${feedbackReasons.join('，')}）· 已降权`);
  return parts.join(' · ');
}

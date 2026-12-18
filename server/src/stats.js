// 管理员数据统计：概览、按日趋势、分布与治理指标（仅返回聚合数据，不暴露搜索原文等用户内容）
import { nowIso } from './util.js';

function parseJsonSafe(text, fallback) {
  try { return JSON.parse(text); } catch { return fallback; }
}

function round(n, digits = 4) {
  if (n === null || n === undefined || Number.isNaN(n)) return null;
  const p = 10 ** digits;
  return Math.round(n * p) / p;
}

function clampInt(value, min, max, fallback) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function getAdminStats(db, { days = 7 } = {}) {
  const periodDays = clampInt(days, 1, 90, 7);
  const now = new Date();
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - (periodDays - 1)));
  const startDate = start.toISOString().slice(0, 10);
  const sinceIso = `${startDate}T00:00:00.000Z`;

  const scalar = (sql, ...args) => db.prepare(sql).get(...args)?.c ?? 0;
  const group = (sql, ...args) => {
    const out = {};
    for (const row of db.prepare(sql).all(...args)) out[row.k ?? 'unknown'] = row.c;
    return out;
  };
  const dayMap = (sql, ...args) => {
    const out = {};
    for (const row of db.prepare(sql).all(...args)) out[row.d] = row.c;
    return out;
  };

  // ---------- 概览 ----------
  const usersTotal = scalar('SELECT COUNT(*) AS c FROM users');
  const usersNewPeriod = scalar('SELECT COUNT(*) AS c FROM users WHERE created_at >= ?', sinceIso);
  const usersActivePeriod = scalar(
    `SELECT COUNT(*) AS c FROM (
       SELECT user_id FROM metrics_events WHERE created_at >= ? AND user_id IS NOT NULL
       UNION
       SELECT user_id FROM feedbacks WHERE created_at >= ? AND user_id IS NOT NULL
     )`,
    sinceIso, sinceIso
  );

  const experiencesByStatus = group('SELECT status AS k, COUNT(*) AS c FROM experiences GROUP BY status');
  const publishedTotal = scalar("SELECT COUNT(*) AS c FROM experiences WHERE status = 'published' AND current_version > 0");

  const metricTotal = (type) => scalar('SELECT COUNT(*) AS c FROM metrics_events WHERE type = ?', type);
  const metricPeriod = (type) => scalar('SELECT COUNT(*) AS c FROM metrics_events WHERE type = ? AND created_at >= ?', type, sinceIso);

  const searchesTotal = metricTotal('search_performed');
  const searchesPeriod = metricPeriod('search_performed');

  const feedbackTotal = group('SELECT outcome AS k, COUNT(*) AS c FROM feedbacks GROUP BY outcome');
  const feedbackPeriod = group('SELECT outcome AS k, COUNT(*) AS c FROM feedbacks WHERE created_at >= ? GROUP BY outcome', sinceIso);
  const sum = (obj) => Object.values(obj).reduce((a, b) => a + b, 0);
  const helpfulRate = (obj) => {
    const total = sum(obj);
    if (!total) return null;
    return round(((obj.worked || 0) + (obj.adapted || 0)) / total, 4);
  };

  // 搜索延迟 P95（近周期内最多 1000 条）
  const searchDetails = db.prepare(
    "SELECT detail FROM metrics_events WHERE type = 'search_performed' AND created_at >= ? ORDER BY id DESC LIMIT 1000"
  ).all(sinceIso);
  const latencies = searchDetails
    .map((e) => parseJsonSafe(e.detail, {}).latency_ms)
    .filter((n) => typeof n === 'number')
    .sort((a, b) => a - b);
  const searchP95 = latencies.length ? latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95))] : null;

  const pendingByTrigger = group("SELECT trigger AS k, COUNT(*) AS c FROM moderation_tasks WHERE status = 'pending' GROUP BY trigger");
  const pendingTasks = sum(pendingByTrigger);
  const openReports = scalar("SELECT COUNT(*) AS c FROM reports WHERE status = 'open'");
  const reportsPeriod = scalar('SELECT COUNT(*) AS c FROM reports WHERE created_at >= ?', sinceIso);
  const pendingTerms = scalar("SELECT COUNT(*) AS c FROM pending_terms WHERE status = 'pending'");
  const lowQuality = scalar('SELECT COUNT(*) AS c FROM experiences WHERE low_quality = 1');
  const quarantined = experiencesByStatus.quarantined || 0;
  const securityEventsPeriod = scalar('SELECT COUNT(*) AS c FROM security_events WHERE created_at >= ?', sinceIso);
  const aiRunsPeriod = scalar('SELECT COUNT(*) AS c FROM ai_runs WHERE created_at >= ?', sinceIso);

  // ---------- 按日趋势 ----------
  const dSearches = dayMap("SELECT substr(created_at,1,10) AS d, COUNT(*) AS c FROM metrics_events WHERE type = 'search_performed' AND created_at >= ? GROUP BY d", sinceIso);
  const dFeedback = dayMap('SELECT substr(created_at,1,10) AS d, COUNT(*) AS c FROM feedbacks WHERE created_at >= ? GROUP BY d', sinceIso);
  const dUsers = dayMap('SELECT substr(created_at,1,10) AS d, COUNT(*) AS c FROM users WHERE created_at >= ? GROUP BY d', sinceIso);
  const dReports = dayMap('SELECT substr(created_at,1,10) AS d, COUNT(*) AS c FROM reports WHERE created_at >= ? GROUP BY d', sinceIso);
  const dDrafts = dayMap("SELECT substr(created_at,1,10) AS d, COUNT(*) AS c FROM metrics_events WHERE type = 'experience_draft_created' AND created_at >= ? GROUP BY d", sinceIso);
  const dSubmitted = dayMap("SELECT substr(created_at,1,10) AS d, COUNT(*) AS c FROM metrics_events WHERE type = 'experience_submitted' AND created_at >= ? GROUP BY d", sinceIso);
  const dPublished = dayMap("SELECT substr(created_at,1,10) AS d, COUNT(*) AS c FROM metrics_events WHERE type IN ('experience_published','experience_auto_published') AND created_at >= ? GROUP BY d", sinceIso);
  const dAutoPublished = dayMap("SELECT substr(created_at,1,10) AS d, COUNT(*) AS c FROM metrics_events WHERE type = 'experience_auto_published' AND created_at >= ? GROUP BY d", sinceIso);

  const daily = [];
  for (let i = 0; i < periodDays; i += 1) {
    const d = new Date(start.getTime() + i * 86400000).toISOString().slice(0, 10);
    daily.push({
      date: d,
      searches: dSearches[d] || 0,
      feedbacks: dFeedback[d] || 0,
      new_users: dUsers[d] || 0,
      reports: dReports[d] || 0,
      drafts: dDrafts[d] || 0,
      submitted: dSubmitted[d] || 0,
      published: dPublished[d] || 0,
      auto_published: dAutoPublished[d] || 0
    });
  }

  // ---------- 分布统计（领域 / 标签 / 素材类型） ----------
  const domains = {};
  const tags = {};
  const materialTypes = {};
  const publishedCards = db.prepare(
    `SELECT v.card FROM experience_versions v
     JOIN experiences e ON e.id = v.experience_id
     WHERE e.status = 'published' AND e.current_version = v.version_no`
  ).all();
  for (const row of publishedCards) {
    const card = parseJsonSafe(row.card, null);
    if (!card) continue;
    if (card.domain) domains[card.domain] = (domains[card.domain] || 0) + 1;
    for (const t of card.tags || []) {
      if (typeof t === 'string' && t.trim()) tags[t.trim()] = (tags[t.trim()] || 0) + 1;
    }
    for (const m of card.material_types || []) {
      if (typeof m === 'string') materialTypes[m] = (materialTypes[m] || 0) + 1;
    }
  }
  const toRanked = (obj, limit = 8) => Object.entries(obj)
    .map(([key, count]) => ({ key, count }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))
    .slice(0, limit);

  // ---------- 热门经验（按复用次数） ----------
  const topRows = db.prepare(
    `SELECT e.id, e.status, s.reuses, s.worked, s.adapted, s.failed, s.helpful_rate, v.card
     FROM experiences e
     JOIN experience_stats s ON s.experience_id = e.id
     LEFT JOIN experience_versions v ON v.experience_id = e.id AND v.version_no = e.current_version
     WHERE e.status = 'published' AND s.reuses > 0
     ORDER BY s.reuses DESC, s.helpful_rate DESC
     LIMIT 5`
  ).all();
  const topExperiences = topRows.map((r) => {
    const card = parseJsonSafe(r.card, null);
    return {
      id: r.id,
      title: card?.title || r.id,
      domain: card?.domain || null,
      reuses: r.reuses,
      worked: r.worked,
      adapted: r.adapted,
      failed: r.failed,
      helpful_rate: round(r.helpful_rate, 4)
    };
  });

  const usersByRole = group('SELECT role AS k, COUNT(*) AS c FROM users GROUP BY role');

  return {
    generated_at: nowIso(),
    period_days: periodDays,
    since: sinceIso,
    overview: {
      users_total: usersTotal,
      users_new_period: usersNewPeriod,
      users_active_period: usersActivePeriod,
      users_by_role: usersByRole,
      experiences_by_status: experiencesByStatus,
      published_total: publishedTotal,
      searches_total: searchesTotal,
      searches_period: searchesPeriod,
      search_p95_ms_period: searchP95,
      drafts_period: metricPeriod('experience_draft_created'),
      submitted_period: metricPeriod('experience_submitted'),
      published_period: metricPeriod('experience_published'),
      auto_published_total: metricTotal('experience_auto_published'),
      auto_published_period: metricPeriod('experience_auto_published'),
      feedback_period: sum(feedbackPeriod),
      feedback_total: sum(feedbackTotal),
      effective_reuse_rate_period: helpfulRate(feedbackPeriod),
      effective_reuse_rate_total: helpfulRate(feedbackTotal),
      reports_open: openReports,
      reports_period: reportsPeriod,
      pending_tasks: pendingTasks,
      pending_terms: pendingTerms,
      low_quality: lowQuality,
      quarantined: quarantined
    },
    daily,
    distributions: {
      feedback_outcomes_period: feedbackPeriod,
      feedback_outcomes_total: feedbackTotal,
      domains: toRanked(domains),
      tags: toRanked(tags, 10),
      material_types: toRanked(materialTypes)
    },
    governance: {
      pending_by_trigger: pendingByTrigger,
      open_reports: openReports,
      pending_terms: pendingTerms,
      low_quality: lowQuality,
      quarantined: quarantined,
      security_events_period: securityEventsPeriod,
      ai_runs_period: aiRunsPeriod
    },
    top_experiences: topExperiences
  };
}

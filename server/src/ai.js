// AI 审核与维护助手：本地可解释规则 + 向量/反馈统计（零外部依赖；预留外部 LLM 替换位）
import { ApiError } from './errors.js';
import { parseJsonSafe, round, clamp, nowIso, newId } from './util.js';
import { completeness, checkQualityGate, checkPII, checkBoundary, checkSatisfaction, scanInjection } from './schema.js';
import { cosine } from './embedding.js';
import { audit, metric, isAdmin } from './auth.js';
import { moderateTask, resolveReport } from './experiences.js';
import { allTermSynonyms, allDomains } from './taxonomy.js';

export const AI_PROVIDER = 'local-rules-v1';

const POST_REVIEW_TRIGGERS = new Set(['feedback_review', 'auto_publish_sample', 'feedback_circuit_breaker']);

// 常见引流 / 营销 / 违规交易特征（仅作为审核参考，不直接拒收）
const SPAM_RULES = [
  { id: 'contact_redirect', re: /(?:加|添加|联系)\s*(?:微信|vx|wx|QQ|qq)|私信(?:我|领)|扫码(?:领取|进群)/i, message: '疑似联系方式引流' },
  { id: 'promo', re: /免费领取|限时优惠|点击领取|稳赚|日入过万/, message: '疑似营销推广话术' },
  { id: 'illicit', re: /刷单|返现|代写|代考|博彩|彩票/, message: '疑似违规交易内容' }
];

function flattenStrings(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const v of value) flattenStrings(v, out);
  else if (value && typeof value === 'object') for (const v of Object.values(value)) flattenStrings(v, out);
  return out;
}

function scanSpam(card) {
  const text = flattenStrings(card).join('\n');
  return SPAM_RULES.filter((r) => r.re.test(text)).map((r) => ({ id: r.id, message: r.message }));
}

function riskLevel(score) {
  if (score >= 55) return 'high';
  if (score >= 25) return 'medium';
  return 'low';
}

function pct(rate) {
  return `${Math.round((Number(rate) || 0) * 100)}%`;
}

function getStats(db, experienceId) {
  const s = db.prepare('SELECT * FROM experience_stats WHERE experience_id = ?').get(experienceId);
  if (!s) return { reuses: 0, worked: 0, adapted: 0, failed: 0, helpful_rate: 0, useful_score: 0.65 };
  return {
    reuses: s.reuses, worked: s.worked, adapted: s.adapted, failed: s.failed,
    helpful_rate: s.helpful_rate, useful_score: s.useful_score
  };
}

function recentFeedback(db, experienceId, limit = 5) {
  return db.prepare(`SELECT outcome, note, version_no, created_at FROM feedbacks
    WHERE experience_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(experienceId, limit);
}

function failedStreakOf(rows) {
  let streak = 0;
  for (const r of rows) {
    if (r.outcome === 'failed') streak += 1;
    else break;
  }
  return streak;
}

function openReportCount(db, experienceId) {
  return db.prepare("SELECT COUNT(*) AS c FROM reports WHERE experience_id = ? AND status = 'open'").get(experienceId).c;
}

/** AI 预审待发布版本（submit / revision） */
function analyzePendingCard(db, task, exp, ver) {
  const card = parseJsonSafe(ver.card, {});
  const precheck = parseJsonSafe(task.precheck, {});
  const injectionFlags = precheck.injection_flags || scanInjection(card).flags;
  const urlCount = precheck.url_count ?? 0;
  const nearDuplicate = Boolean(precheck.near_duplicate);
  const qualityIssues = checkQualityGate(card);
  const piiIssues = checkPII(card);
  const boundaryIssues = checkBoundary(card);
  const satIssues = checkSatisfaction(card);
  const spamFlags = scanSpam(card);
  const complete = completeness(card);

  const reasons = [];
  let risk = 0;
  if (piiIssues.length) { risk += 45; reasons.push(`发现 ${piiIssues.length} 处疑似隐私或密钥内容`); }
  if (boundaryIssues.length) { risk += 45; reasons.push(`发现 ${boundaryIssues.length} 处内容边界风险（原始素材/文件名/路径）`); }
  if (satIssues.length) { risk += 40; reasons.push('满意门槛确认缺失（未确认用户明确满意）'); }
  if (injectionFlags.length) { risk += 30 + Math.min(15, (injectionFlags.length - 1) * 5); reasons.push(`发现 ${injectionFlags.length} 处疑似提示注入/指令覆盖特征`); }
  if (nearDuplicate) { risk += 25; reasons.push(`与已发布经验高度相似（相似度 ${precheck.similarity ?? '—'}）`); }
  if (spamFlags.length) { risk += 25 * spamFlags.length; reasons.push(...spamFlags.map((s) => s.message)); }
  if (urlCount > 2) { risk += 10 + Math.min(10, urlCount - 2); reasons.push(`包含 ${urlCount} 个外链，超出常规数量`); }
  else if (urlCount > 0) { reasons.push(`包含 ${urlCount} 个外链，请确认与经验内容相关`); }
  if (qualityIssues.length) {
    risk += 12 + Math.min(20, qualityIssues.length * 4);
    reasons.push(`质量门槛有 ${qualityIssues.length} 项待补充（${qualityIssues.slice(0, 2).map((i) => i.message).join('；')}）`);
  }
  if (complete < 0.5) { risk += 10; reasons.push(`字段完整度偏低（${complete}）`); }
  risk = clamp(Math.round(risk), 0, 100);

  let recommendation;
  let suggestedNote;
  const hardRisk = piiIssues.length || boundaryIssues.length || satIssues.length;
  if (hardRisk || risk >= 60) {
    recommendation = 'reject';
    suggestedNote = `AI 预审建议驳回：${reasons[0] || '存在高风险问题'}。请作者修正后重新提交。`;
  } else if (injectionFlags.length || nearDuplicate || spamFlags.length || qualityIssues.length || risk >= 25) {
    recommendation = 'needs_changes';
    const fixes = [];
    if (injectionFlags.length) fixes.push('移除疑似提示注入 / 指令覆盖文本');
    if (nearDuplicate) fixes.push('与已有经验区分内容或说明差异');
    if (qualityIssues.length) fixes.push('补齐质量门槛字段');
    if (spamFlags.length) fixes.push('移除引流 / 营销话术');
    if (urlCount > 2) fixes.push('减少外链数量');
    suggestedNote = `AI 预审建议打回修改：${fixes.length ? fixes.join('、') : reasons[0]}。`;
  } else {
    recommendation = 'approve';
    suggestedNote = 'AI 预审未发现注入、近重复、外链或质量门槛问题，建议通过发布。';
    if (reasons.length === 0) reasons.push('未发现注入特征、近重复、外链或质量门槛问题');
  }

  const improvements = [];
  if ((card.workflow || []).length < 2) improvements.push('流程步骤少于 2 步，可补充完整执行流程');
  if ((card.pitfalls || []).length < 1) improvements.push('未记录常见坑与修正，可补充失败案例');
  if ((card.understanding_and_corrections || []).length < 2) improvements.push('理解与修正链仅 1 条，可补充更多关键修正');
  if ((card.prompt_patterns || []).length < 2) improvements.push('提示词模板仅 1 条，可补充不同阶段模板');
  if ((card.acceptance?.quality_criteria || []).length < 2) improvements.push('验收标准少于 2 条，可补充可验证标准');

  const level = riskLevel(risk);
  return {
    title: card.title || null,
    ai_review: {
      provider: AI_PROVIDER,
      kind: 'pending_version',
      risk_score: risk,
      risk_level: level,
      recommendation,
      confidence: level === 'low' || level === 'high' ? 'high' : 'medium',
      reasons,
      suggested_note: suggestedNote,
      suggested_improvements: improvements.slice(0, 5),
      checks: {
        completeness: complete,
        quality_issues: qualityIssues.length,
        injection_flags: injectionFlags.length,
        near_duplicate: nearDuplicate,
        similarity: precheck.similarity ?? null,
        url_count: urlCount,
        pii_issues: piiIssues.length,
        boundary_issues: boundaryIssues.length,
        satisfaction_ok: satIssues.length === 0,
        spam_flags: spamFlags.map((s) => s.id)
      },
      generated_at: nowIso()
    }
  };
}

/** AI 复核已发布内容（低质复核 / 抽检 / 熔断恢复） */
function analyzePostReview(db, task, exp) {
  const stats = getStats(db, exp.id);
  const recent = recentFeedback(db, exp.id, 5);
  const streak = failedStreakOf(recent);
  const openReports = openReportCount(db, exp.id);
  const rate = stats.reuses > 0 ? (stats.worked + stats.adapted) / stats.reuses : 0;
  const reasons = [];
  let risk = 0;

  if (stats.reuses >= 3) {
    if (rate < 0.25) { risk += 55; reasons.push(`有效复用率仅 ${pct(rate)}（${stats.reuses} 次反馈）`); }
    else if (rate < 0.4) { risk += 35; reasons.push(`有效复用率偏低 ${pct(rate)}（${stats.reuses} 次反馈）`); }
    else if (rate < 0.6) { risk += 15; reasons.push(`有效复用率中等 ${pct(rate)}`); }
    else reasons.push(`有效复用率 ${pct(rate)}，整体可用`);
  } else {
    reasons.push(`反馈样本较少（${stats.reuses} 次），暂不宜过度惩罚`);
  }
  if (streak >= 2) { risk += Math.min(30, streak * 8); reasons.push(`近期连续无效 ×${streak}`); }
  if (openReports > 0) { risk += openReports * 15; reasons.push(`仍有 ${openReports} 条未处理举报`); }
  const failedNotes = recent.filter((r) => r.outcome === 'failed' && r.note);
  if (failedNotes.length) reasons.push(`近期无效备注：${failedNotes[0].note.slice(0, 80)}`);
  risk = clamp(Math.round(risk), 0, 100);
  const level = riskLevel(risk);

  let recommendation;
  let suggestedNote;
  if (risk >= 55) {
    recommendation = 'reject';
    suggestedNote = task.trigger === 'feedback_circuit_breaker'
      ? 'AI 复核建议维持隔离：近期反馈持续偏低，需作者修订后重新提交。'
      : 'AI 复核建议隔离下架：近期反馈持续偏低，需作者修订后重新提交。';
  } else if (risk >= 25) {
    recommendation = 'needs_changes';
    suggestedNote = task.trigger === 'feedback_circuit_breaker'
      ? 'AI 复核建议维持隔离并提示作者修订：反馈已好转但仍有风险。'
      : 'AI 复核建议打回提示作者修订：反馈信号中等，建议作者根据无效备注优化后发布新版本。';
  } else {
    recommendation = 'approve';
    suggestedNote = task.trigger === 'feedback_circuit_breaker'
      ? 'AI 复核建议恢复发布：反馈信号已可接受，解除低质预警。'
      : 'AI 复核未发现持续低质信号，建议保留发布并解除低质预警。';
  }

  const ver = db.prepare('SELECT card FROM experience_versions WHERE experience_id = ? AND version_no = ?').get(exp.id, exp.current_version);
  const card = parseJsonSafe(ver?.card, {});
  return {
    title: card.title || null,
    ai_review: {
      provider: AI_PROVIDER,
      kind: 'post_publish_review',
      risk_score: risk,
      risk_level: level,
      recommendation,
      confidence: level === 'high' ? 'high' : 'medium',
      reasons,
      suggested_note: suggestedNote,
      suggested_improvements: failedNotes.length ? ['根据无效反馈备注修订：' + failedNotes[0].note.slice(0, 60)] : [],
      checks: {
        reuses: stats.reuses,
        helpful_rate: round(rate, 4),
        failed: stats.failed,
        recent_failed_streak: streak,
        open_reports: openReports,
        low_quality: Boolean(exp.low_quality)
      },
      generated_at: nowIso()
    }
  };
}

/** 分析单个审核任务，返回可解释 AI 预审建议 */
export function analyzeTask(db, taskId) {
  const task = db.prepare('SELECT * FROM moderation_tasks WHERE id = ?').get(taskId);
  if (!task) throw new ApiError(404, 'NOT_FOUND', '审核任务不存在');
  const exp = db.prepare('SELECT * FROM experiences WHERE id = ?').get(task.experience_id);
  if (!exp) throw new ApiError(404, 'NOT_FOUND', '经验不存在');
  const ver = db.prepare('SELECT * FROM experience_versions WHERE experience_id = ? AND version_no = ?').get(task.experience_id, task.version_no);
  if (!ver) throw new ApiError(404, 'NOT_FOUND', '版本不存在');
  const analysis = POST_REVIEW_TRIGGERS.has(task.trigger)
    ? analyzePostReview(db, task, exp)
    : analyzePendingCard(db, task, exp, ver);
  return {
    task_id: task.id,
    experience_id: task.experience_id,
    version_no: task.version_no,
    trigger: task.trigger,
    task_status: task.status,
    title: analysis.title,
    low_quality: Boolean(exp.low_quality),
    ai_review: analysis.ai_review
  };
}

/** 待审队列的 AI 预审建议列表 */
export function listAiQueue(db) {
  const tasks = db.prepare("SELECT id FROM moderation_tasks WHERE status = 'pending' ORDER BY created_at ASC").all();
  return tasks.map((t) => analyzeTask(db, t.id));
}

/** 应用 AI 审核建议（可按 suggestion 或指定 decision 覆盖） */
export function applyAiReview(db, auth, taskId, { decision = null, note = null } = {}) {
  if (!isAdmin(auth)) throw new ApiError(403, 'FORBIDDEN', '需要审核权限');
  const analysis = analyzeTask(db, taskId);
  const allowed = ['approve', 'reject', 'needs_changes'];
  const appliedDecision = decision || analysis.ai_review.recommendation;
  if (!allowed.includes(appliedDecision)) throw new ApiError(422, 'VALIDATION_ERROR', 'decision 必须是 approve / reject / needs_changes');
  const finalNote = (typeof note === 'string' && note.trim()) ? note.slice(0, 500) : `[AI ${AI_PROVIDER}] ${analysis.ai_review.suggested_note}`;
  const result = moderateTask(db, auth, taskId, { decision: appliedDecision, note: finalNote });
  audit(db, auth.user.id, 'ai.review_apply', 'experience', analysis.experience_id, {
    task_id: taskId, trigger: analysis.trigger, decision: appliedDecision,
    recommendation: analysis.ai_review.recommendation, risk_score: analysis.ai_review.risk_score
  });
  metric(db, 'ai_review_applied', auth.user.id, { task_id: taskId, trigger: analysis.trigger, decision: appliedDecision });
  return { task_id: taskId, applied_decision: appliedDecision, ai_review: analysis.ai_review, result };
}

/** AI 举报分诊建议 */
export function analyzeReport(db, report) {
  if (!report) throw new ApiError(404, 'NOT_FOUND', '举报不存在');
  const exp = db.prepare('SELECT * FROM experiences WHERE id = ?').get(report.experience_id);
  const stats = getStats(db, report.experience_id);
  const rate = stats.reuses > 0 ? (stats.worked + stats.adapted) / stats.reuses : 0;
  const reasons = [];
  let risk = 0;
  let action = 'dismiss';

  if (['privacy', 'harmful', 'plagiarism', 'spam'].includes(report.category)) {
    action = 'quarantine';
    risk = 80;
    const labels = { privacy: '隐私/敏感信息', harmful: '有害内容', plagiarism: '抄袭/侵权', spam: '垃圾引流' };
    reasons.push(`举报分类为「${labels[report.category]}」，属于高优先级安全风险，建议先隔离复核`);
  } else if (report.category === 'low_quality') {
    if (stats.reuses >= 3 && rate < 0.5) {
      action = 'quarantine';
      risk = 65;
      reasons.push(`低质举报且有反馈支撑：有效复用率仅 ${pct(rate)}（${stats.reuses} 次反馈），建议隔离复核`);
    } else if (stats.reuses >= 10 && rate >= 0.7) {
      action = 'dismiss';
      risk = 15;
      reasons.push(`有效复用率 ${pct(rate)}（${stats.reuses} 次反馈）较高，举报证据不足，建议驳回`);
    } else if (exp && exp.current_version > 0) {
      const ver = db.prepare('SELECT published_at FROM experience_versions WHERE experience_id = ? AND version_no = ?').get(exp.id, exp.current_version);
      const ageDays = ver?.published_at ? Math.max(0, (Date.now() - Date.parse(ver.published_at)) / 86_400_000) : 0;
      if (ageDays > 180 && rate < 0.65) {
        action = 'deprecate';
        risk = 45;
        reasons.push(`内容发布已 ${Math.round(ageDays)} 天且有效复用率 ${pct(rate)}，建议标记过时`);
      } else {
        action = 'dismiss';
        risk = 30;
        reasons.push(`未发现明确低质证据（有效复用率 ${stats.reuses ? pct(rate) : '暂无反馈'}），建议驳回举报或由人工进一步核实`);
      }
    } else {
      action = 'dismiss';
      risk = 30;
      reasons.push('目标经验尚未发布，暂无复用反馈支撑，建议驳回举报');
    }
  } else {
    action = 'dismiss';
    risk = 25;
    reasons.push('举报分类为「其他」，未发现自动可判定的违规特征，建议人工核实后决定');
  }

  const level = riskLevel(risk);
  return {
    report_id: report.id,
    experience_id: report.experience_id,
    category: report.category,
    action,
    risk_score: risk,
    risk_level: level,
    confidence: level === 'high' || level === 'low' ? 'high' : 'medium',
    reasons,
    stats: { reuses: stats.reuses, helpful_rate: round(rate, 4) },
    generated_at: nowIso()
  };
}

export function analyzeReportById(db, reportId) {
  const report = db.prepare('SELECT * FROM reports WHERE id = ?').get(reportId);
  if (!report) throw new ApiError(404, 'NOT_FOUND', '举报不存在');
  return { report, ai_suggestion: analyzeReport(db, report) };
}

/** 按 AI 建议处置举报 */
export function resolveReportWithAi(db, auth, reportId, { action = null, note = null } = {}) {
  if (!isAdmin(auth)) throw new ApiError(403, 'FORBIDDEN', '需要审核权限');
  const { report, ai_suggestion } = analyzeReportById(db, reportId);
  const appliedAction = action || ai_suggestion.action;
  if (!['quarantine', 'deprecate', 'dismiss'].includes(appliedAction)) {
    throw new ApiError(422, 'VALIDATION_ERROR', 'action 必须是 quarantine / deprecate / dismiss');
  }
  const finalNote = (typeof note === 'string' && note.trim()) ? note.slice(0, 500) : `[AI ${AI_PROVIDER}] ${ai_suggestion.reasons[0] || appliedAction}`;
  const result = resolveReport(db, auth, reportId, { action: appliedAction, note: finalNote });
  audit(db, auth.user.id, 'ai.report_apply', 'experience', report.experience_id, {
    report_id: reportId, category: report.category, action: appliedAction, risk_score: ai_suggestion.risk_score
  });
  metric(db, 'ai_report_applied', auth.user.id, { report_id: reportId, action: appliedAction });
  return { ...result, applied_action: appliedAction, ai_suggestion };
}

function saveAiRun(db, kind, auth, summary, report) {
  const id = newId('airun');
  const now = nowIso();
  db.prepare('INSERT INTO ai_runs (id, kind, actor_id, summary, report, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, kind, auth?.user?.id || null, JSON.stringify(summary), JSON.stringify(report), now);
  return { id, kind, created_at: now, summary, report };
}

export function listAiRuns(db, limit = 10) {
  const lim = clamp(Number.parseInt(limit, 10) || 10, 1, 50);
  return db.prepare('SELECT * FROM ai_runs ORDER BY created_at DESC, rowid DESC LIMIT ?').all(lim).map((r) => ({
    id: r.id,
    kind: r.kind,
    actor_id: r.actor_id,
    created_at: r.created_at,
    summary: parseJsonSafe(r.summary, null),
    report: parseJsonSafe(r.report, null)
  }));
}

function findNearDuplicatePairs(db, threshold = 0.9) {
  const rows = db.prepare(`
    SELECT e.id, v.card, emb.vector
    FROM experiences e
    JOIN experience_versions v ON v.experience_id = e.id AND v.version_no = e.current_version
    JOIN embeddings emb ON emb.version_id = v.id AND emb.kind = 'card'
    WHERE e.status = 'published' AND e.current_version > 0
  `).all();
  const parsed = rows.map((r) => ({ id: r.id, card: parseJsonSafe(r.card, {}), vec: parseJsonSafe(r.vector, []) }));
  const pairs = [];
  for (let i = 0; i < parsed.length; i++) {
    for (let j = i + 1; j < parsed.length; j++) {
      const cos = cosine(parsed[i].vec, parsed[j].vec);
      if (cos >= threshold) {
        pairs.push({
          a: { id: parsed[i].id, title: parsed[i].card.title || '' },
          b: { id: parsed[j].id, title: parsed[j].card.title || '' },
          similarity: round(cos, 3),
          suggested_action: 'review_merge',
          reason: `向量相似度 ${round(cos, 3)} ≥ ${threshold}，疑似重复经验`
        });
      }
    }
  }
  return pairs.sort((a, b) => b.similarity - a.similarity).slice(0, 20);
}

function findStalePublished(db) {
  const rows = db.prepare(`
    SELECT e.id, e.current_version, v.card, v.published_at,
           COALESCE(s.reuses, 0) AS reuses, COALESCE(s.worked, 0) AS worked,
           COALESCE(s.adapted, 0) AS adapted, COALESCE(s.failed, 0) AS failed
    FROM experiences e
    JOIN experience_versions v ON v.experience_id = e.id AND v.version_no = e.current_version
    LEFT JOIN experience_stats s ON s.experience_id = e.id
    WHERE e.status = 'published' AND e.current_version > 0
  `).all();
  const out = [];
  for (const r of rows) {
    const t = Date.parse(r.published_at);
    const ageDays = Number.isFinite(t) ? Math.round(Math.max(0, (Date.now() - t) / 86_400_000)) : 0;
    const rate = r.reuses > 0 ? (r.worked + r.adapted) / r.reuses : null;
    if (ageDays >= 180 && (r.reuses < 5 || rate < 0.6)) {
      const card = parseJsonSafe(r.card, {});
      out.push({
        id: r.id, title: card.title || '', age_days: ageDays, reuses: r.reuses,
        helpful_rate: rate == null ? null : round(rate, 4),
        suggested_action: 'deprecate',
        reason: `发布已 ${ageDays} 天且${r.reuses < 5 ? `反馈样本仅 ${r.reuses} 次` : `有效复用率 ${pct(rate)}`}，建议人工确认是否标记过时`
      });
    }
  }
  return out;
}

function buildTermSuggestions(db) {
  const known = new Set([...Object.keys(allTermSynonyms(db))]);
  for (const d of allDomains(db)) for (const s of d.synonyms || []) known.add(s);
  const terms = db.prepare("SELECT * FROM pending_terms WHERE status = 'pending' ORDER BY created_at DESC LIMIT 200").all();
  const cards = db.prepare(`
    SELECT v.card FROM experiences e JOIN experience_versions v ON v.experience_id = e.id AND v.version_no = e.current_version
    WHERE e.status = 'published' AND e.current_version > 0
  `).all().map((r) => parseJsonSafe(r.card, {}));
  const usage = new Map();
  for (const c of cards) for (const t of (c.tags || [])) usage.set(t, (usage.get(t) || 0) + 1);
  return terms.map((t) => {
    let suggested_action = 'review';
    let can_auto_apply = false;
    let confidence = 'low';
    let reason = '新标签使用次数较少，建议人工确认是否纳入受控词表';
    if (t.term.length < 2 || t.term.length > 20) {
      suggested_action = 'ignore';
      can_auto_apply = true;
      confidence = 'high';
      reason = '标签长度不合规（需 2~20 字），建议忽略';
    } else if (known.has(t.term)) {
      suggested_action = 'merge';
      can_auto_apply = true;
      confidence = 'high';
      reason = '受控词表或领域同义词中已存在，建议合并';
    } else if ((usage.get(t.term) || 0) >= 2) {
      suggested_action = 'merge';
      confidence = 'medium';
      reason = `已被 ${usage.get(t.term)} 条已发布经验使用，建议纳入受控词表`;
    }
    return {
      id: t.id, term: t.term, field: t.field, created_at: t.created_at, usage_count: usage.get(t.term) || 0,
      suggested_action, can_auto_apply, confidence, reason
    };
  });
}

/** AI 维护巡检：聚合审核建议、低质预警、过时/重复内容、举报分诊与待定词；apply=true 时执行安全动作 */
export function runAiMaintenance(db, auth, { apply = false, auto_approve_low_risk = false } = {}) {
  if (!isAdmin(auth)) throw new ApiError(403, 'FORBIDDEN', '需要审核权限');
  const now = nowIso();

  const taskSuggestions = listAiQueue(db).map((t) => ({
    task_id: t.task_id,
    experience_id: t.experience_id,
    version_no: t.version_no,
    trigger: t.trigger,
    title: t.title,
    low_quality: t.low_quality,
    risk_score: t.ai_review.risk_score,
    risk_level: t.ai_review.risk_level,
    recommendation: t.ai_review.recommendation,
    confidence: t.ai_review.confidence,
    reasons: t.ai_review.reasons,
    suggested_note: t.ai_review.suggested_note,
    suggested_improvements: t.ai_review.suggested_improvements,
    checks: t.ai_review.checks
  }));

  const lowQualityRows = db.prepare(`
    SELECT e.id, e.current_version, v.card,
           COALESCE(s.reuses, 0) AS reuses, COALESCE(s.worked, 0) AS worked,
           COALESCE(s.adapted, 0) AS adapted, COALESCE(s.failed, 0) AS failed
    FROM experiences e
    LEFT JOIN experience_versions v ON v.experience_id = e.id AND v.version_no = e.current_version
    LEFT JOIN experience_stats s ON s.experience_id = e.id
    WHERE e.low_quality = 1 AND e.status = 'published'
    ORDER BY e.updated_at DESC
  `).all();
  const lowQuality = lowQualityRows.map((r) => {
    const card = parseJsonSafe(r.card, {});
    const rate = r.reuses > 0 ? (r.worked + r.adapted) / r.reuses : 0;
    return {
      id: r.id, title: card.title || '', current_version: r.current_version,
      reuses: r.reuses, helpful_rate: round(rate, 4), failed: r.failed,
      suggested_action: 'request_revision',
      reason: `低质预警中：有效复用率 ${pct(rate)}，无效 ${r.failed} 次，建议提示作者修订并发布新版本`
    };
  });

  const reportRows = db.prepare("SELECT * FROM reports WHERE status = 'open' ORDER BY created_at DESC LIMIT 100").all();
  const reportSuggestions = reportRows.map((r) => analyzeReport(db, r));
  const stale = findStalePublished(db);
  const duplicates = findNearDuplicatePairs(db);
  const terms = buildTermSuggestions(db);
  const openReportsByExp = db.prepare("SELECT experience_id, COUNT(*) AS c FROM reports WHERE status = 'open' GROUP BY experience_id").all();

  const applied = {
    low_risk_tasks_approved: [],
    terms_resolved: [],
    reports_resolved: []
  };

  if (apply && auto_approve_low_risk) {
    for (const t of taskSuggestions) {
      if (t.recommendation === 'approve' && t.risk_level === 'low') {
        try {
          const res = moderateTask(db, auth, t.task_id, { decision: 'approve', note: `[AI维护] ${t.suggested_note}` });
          applied.low_risk_tasks_approved.push({ task_id: t.task_id, experience_id: t.experience_id, status: res.status });
          audit(db, auth.user.id, 'ai.maintenance_auto_approve', 'experience', t.experience_id, { task_id: t.task_id, trigger: t.trigger, risk_score: t.risk_score });
          metric(db, 'ai_maintenance_auto_approve', auth.user.id, { task_id: t.task_id, trigger: t.trigger });
        } catch (err) {
          // 任务可能已被其他请求处理：跳过并记录
          applied.low_risk_tasks_approved.push({ task_id: t.task_id, experience_id: t.experience_id, skipped: true, error: err.message });
        }
      }
    }
  }

  if (apply) {
    for (const t of terms) {
      if (!t.can_auto_apply) continue;
      const status = t.suggested_action === 'merge' ? 'merged' : 'ignored';
      db.prepare('UPDATE pending_terms SET status = ?, resolved_by = ?, resolved_at = ? WHERE id = ? AND status = ?')
        .run(status, auth.user.id, now, t.id, 'pending');
      applied.terms_resolved.push({ id: t.id, term: t.term, status });
      audit(db, auth.user.id, `ai.maintenance_term_${t.suggested_action}`, 'pending_term', t.id, { term: t.term, reason: t.reason });
    }
  }

  const appliedCount = applied.low_risk_tasks_approved.filter((x) => !x.skipped).length + applied.terms_resolved.length + applied.reports_resolved.length;
  const summary = {
    pending_tasks: taskSuggestions.length,
    low_risk_approvable_tasks: taskSuggestions.filter((t) => t.recommendation === 'approve' && t.risk_level === 'low').length,
    low_quality: lowQuality.length,
    open_reports: reportSuggestions.length,
    stale_published: stale.length,
    near_duplicate_pairs: duplicates.length,
    pending_terms: terms.length,
    terms_auto_resolvable: terms.filter((t) => t.can_auto_apply).length,
    applied_count: appliedCount
  };
  const report = {
    generated_at: now,
    provider: AI_PROVIDER,
    apply: Boolean(apply),
    auto_approve_low_risk: Boolean(auto_approve_low_risk),
    summary,
    applied,
    suggestions: {
      tasks: taskSuggestions,
      low_quality: lowQuality,
      reports: reportSuggestions,
      stale,
      near_duplicates: duplicates,
      pending_terms: terms,
      open_reports_by_experience: openReportsByExp
    }
  };
  const run = saveAiRun(db, 'maintenance', auth, summary, report);
  audit(db, auth.user.id, 'ai.maintenance_run', 'ai_run', run.id, { apply: Boolean(apply), auto_approve_low_risk: Boolean(auto_approve_low_risk), summary });
  metric(db, 'ai_maintenance_run', auth.user.id, { run_id: run.id, apply: Boolean(apply), summary });
  return { run_id: run.id, ...report };
}

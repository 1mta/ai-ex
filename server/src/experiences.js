// 经验卡领域逻辑：草稿 / 修改 / 提交 / 审核发布 / 版本 / 反馈 / 举报
import {
  normalizeCard,
  validateStructure,
  checkSatisfaction,
  checkBoundary,
  checkForbiddenKeys,
  checkPII,
  checkQualityGate,
  scanInjection,
  completeness,
  contentHash
} from './schema.js';
import { EMBEDDING_MODEL_VERSION, cardEmbeddingText, embed, cosine } from './embedding.js';
import { computeStats, shouldQuarantine, shouldReviewLowQuality, recentFailedStreak } from './ranking.js';
import { evaluateAutoPublish, isSampledForReview, trustPolicy } from './trust.js';
import { MATERIAL_TYPES, SOURCE_TOOLS, REPORT_CATEGORIES, FEEDBACK_OUTCOMES, DOMAINS, domainById } from './taxonomy.js';
import { ApiError } from './errors.js';
import { newId, nowIso, parseJsonSafe, round } from './util.js';
import { audit, metric, isAdmin } from './auth.js';

function throwIssues(status, issues, fallbackCode, message) {
  const code = issues[0]?.code || fallbackCode;
  throw new ApiError(status, code, `${message}：${issues[0]?.message || ''}`, issues);
}

/**
 * 上传/提交共用的硬校验：
 * 1) schema 白名单 2) 满意门槛 3) 内容边界（原始素材/文件名） 4) 结构枚举 5) PII/密钥 6) 可选质量门槛
 */
export function validateCardInput(raw, { requireQuality = false } = {}) {
  const forbidden = checkForbiddenKeys(raw);
  if (forbidden.length) throwIssues(422, forbidden, 'BOUNDARY_VIOLATION', '内容超出上传边界，拒绝接收');
  const { card, errors } = normalizeCard(raw);
  if (errors.length) throwIssues(422, errors, 'VALIDATION_ERROR', '经验卡校验失败');
  const sat = checkSatisfaction(card);
  if (sat.length) throwIssues(422, sat, 'SATISFACTION_REQUIRED', '未满足满意门槛，拒绝接收');
  const boundary = checkBoundary(card);
  if (boundary.length) throwIssues(422, boundary, 'BOUNDARY_VIOLATION', '内容超出上传边界，拒绝接收');
  const struct = validateStructure(card);
  if (struct.length) throwIssues(422, struct, 'VALIDATION_ERROR', '经验卡字段校验失败');
  const pii = checkPII(card);
  if (pii.length) throwIssues(422, pii, 'PII_DETECTED', '检测到隐私或密钥内容，请脱敏后重试');
  if (requireQuality) {
    const quality = checkQualityGate(card);
    if (quality.length) throwIssues(422, quality, 'QUALITY_GATE_FAILED', '未达到质量门槛');
  }
  return { card, hash: contentHash(card) };
}

function findDuplicate(db, hash, excludeExperienceId = null) {
  const row = db.prepare(`
    SELECT v.experience_id, v.version_no, v.moderation_status, e.status
    FROM experience_versions v JOIN experiences e ON e.id = v.experience_id
    WHERE v.content_hash = ? AND v.moderation_status != 'rejected' AND e.id != COALESCE(?, '')
    LIMIT 1
  `).get(hash, excludeExperienceId);
  return row || null;
}

function recordPendingTerms(db, card) {
  const known = new Set(Object.keys({ '短视频': 1, '品牌短片': 1, '官网': 1, '网页': 1, '小红书': 1, '种草': 1, '文案': 1, '播客': 1, '剪辑': 1 }));
  for (const t of card.tags || []) {
    if (t.length < 2 || t.length > 20 || known.has(t)) continue;
    db.prepare('INSERT OR IGNORE INTO pending_terms (id, field, term, status, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(newId('term'), 'tag', t, 'pending', nowIso());
  }
}

function checkNearDuplicate(db, card, excludeExperienceId) {
  const myVec = embed(cardEmbeddingText(card));
  const rows = db.prepare(`
    SELECT e.id, emb.vector FROM experiences e
    JOIN experience_versions v ON v.experience_id = e.id AND v.version_no = e.current_version
    JOIN embeddings emb ON emb.version_id = v.id AND emb.kind = 'card'
    WHERE e.status = 'published' AND e.id != ? AND e.current_version > 0
  `).all(excludeExperienceId || '');
  let best = 0;
  let bestId = null;
  for (const r of rows) {
    const cos = cosine(myVec, parseJsonSafe(r.vector, []));
    if (cos > best) { best = cos; bestId = r.id; }
  }
  return { near_duplicate: best >= 0.93, similarity: round(best, 3), similar_to: best >= 0.93 ? bestId : null };
}

function saveEmbedding(db, versionId, experienceId, versionNo, card) {
  const vec = embed(cardEmbeddingText(card));
  db.prepare(`INSERT INTO embeddings (version_id, experience_id, version_no, kind, model_version, vector, created_at)
    VALUES (?, ?, ?, 'card', ?, ?, ?)
    ON CONFLICT(version_id, kind) DO UPDATE SET vector = excluded.vector, model_version = excluded.model_version, created_at = excluded.created_at`)
    .run(versionId, experienceId, versionNo, EMBEDDING_MODEL_VERSION, JSON.stringify(vec), nowIso());
}

function getExperienceRow(db, id) {
  const exp = db.prepare('SELECT * FROM experiences WHERE id = ?').get(id);
  if (!exp) throw new ApiError(404, 'NOT_FOUND', '经验不存在');
  return exp;
}

function latestVersionRow(db, experienceId) {
  return db.prepare('SELECT * FROM experience_versions WHERE experience_id = ? ORDER BY version_no DESC LIMIT 1').get(experienceId);
}

function runPrecheck(db, card, excludeExperienceId) {
  const injection = scanInjection(card);
  const near = checkNearDuplicate(db, card, excludeExperienceId);
  return {
    quality_issues: [],
    injection_flags: injection.flags,
    url_count: injection.urlCount,
    completeness: completeness(card),
    boundary_issues: [],
    pii_issues: [],
    near_duplicate: near.near_duplicate,
    similarity: near.similarity,
    similar_to: near.similar_to
  };
}

function ensureStatsRow(db, experienceId, now) {
  const existing = db.prepare('SELECT experience_id FROM experience_stats WHERE experience_id = ?').get(experienceId);
  if (existing) return;
  const s = computeStats({});
  db.prepare(`INSERT INTO experience_stats (experience_id, reuses, worked, adapted, failed, helpful_rate, useful_score, rank_score, updated_at)
    VALUES (?, 0, 0, 0, 0, ?, ?, ?, ?)`).run(experienceId, s.helpful_rate, s.useful_score, s.useful_score, now);
}

function recentFeedbackOutcomes(db, experienceId, limit = 10) {
  return db.prepare('SELECT outcome FROM feedbacks WHERE experience_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?')
    .all(experienceId, limit).map((r) => r.outcome);
}

/** 发布版本行：更新当前版本/状态、写入向量与统计；新版本发布时自动关闭旧版本的事后复核任务 */
function publishVersion(db, exp, ver, card, { note = null, now = nowIso() } = {}) {
  const becomesCurrent = ver.version_no > exp.current_version;
  if (becomesCurrent) {
    db.prepare("UPDATE experiences SET current_version = ?, status = 'published', low_quality = 0, low_quality_since = NULL, updated_at = ? WHERE id = ?")
      .run(ver.version_no, now, exp.id);
  } else {
    db.prepare('UPDATE experiences SET updated_at = ? WHERE id = ?').run(now, exp.id);
  }
  db.prepare("UPDATE experience_versions SET moderation_status = 'published', moderation_note = ?, published_at = COALESCE(published_at, ?) WHERE id = ?")
    .run(note, now, ver.id);
  saveEmbedding(db, ver.id, exp.id, ver.version_no, card);
  ensureStatsRow(db, exp.id, now);
  if (becomesCurrent) {
    db.prepare(`UPDATE moderation_tasks SET status = 'superseded', handled_at = ?, note = ?
      WHERE experience_id = ? AND status = 'pending' AND trigger IN ('feedback_review','auto_publish_sample','feedback_circuit_breaker')`)
      .run(now, `新版本 v${ver.version_no} 已发布，旧任务自动关闭`, exp.id);
  }
  return becomesCurrent;
}

/** 可信贡献者自动发布：直接发布当前版本，并按确定性比例生成抽检任务 */
function autoPublishVersion(db, auth, { exp, ver, card, now, precheck, revision }) {
  publishVersion(db, exp, ver, card, { note: '自动发布（可信贡献者）', now });
  recordPendingTerms(db, card);
  const sampled = isSampledForReview(exp.id, ver.version_no);
  let sampleTaskId = null;
  const sampleRate = trustPolicy().auto_publish_sample_rate;
  if (sampled) {
    sampleTaskId = newId('mod');
    const latestExp = getExperienceRow(db, exp.id);
    const payload = {
      trigger: 'auto_publish_sample',
      sample_rate: sampleRate,
      stats: buildStats(db, latestExp),
      precheck
    };
    db.prepare(`INSERT INTO moderation_tasks (id, experience_id, version_no, status, trigger, precheck, created_at)
      VALUES (?, ?, ?, 'pending', 'auto_publish_sample', ?, ?)`)
      .run(sampleTaskId, exp.id, ver.version_no, JSON.stringify(payload), now);
    audit(db, auth.user.id, 'moderation.auto_publish_sample', 'experience', exp.id, { version: ver.version_no, task_id: sampleTaskId, sample_rate: sampleRate });
    metric(db, 'experience_auto_publish_sampled', auth.user.id, { id: exp.id, version: ver.version_no, task_id: sampleTaskId });
  }
  audit(db, auth.user.id, 'moderation.auto_publish', 'experience', exp.id, { version: ver.version_no, revision: Boolean(revision), sampled });
  metric(db, 'experience_auto_published', auth.user.id, { id: exp.id, version: ver.version_no, revision: Boolean(revision), sampled });
  metric(db, 'experience_published', auth.user.id, { id: exp.id, version: ver.version_no, auto: true });
  if (revision) {
    metric(db, 'experience_revision_submitted', auth.user.id, { id: exp.id, version: ver.version_no, auto: true });
  } else {
    metric(db, 'experience_submitted', auth.user.id, { id: exp.id, version: ver.version_no, auto: true });
  }
  return { sampled, sampleTaskId };
}

export function createDraft(db, auth, rawCard) {
  const { card, hash } = validateCardInput(rawCard, { requireQuality: false });
  const dup = findDuplicate(db, hash);
  if (dup) {
    throw new ApiError(409, 'DUPLICATE_CONTENT', '相同内容的经验已存在，请勿重复上传', [{ existing_id: dup.experience_id, version: dup.version_no }]);
  }
  const now = nowIso();
  const id = newId('exp');
  const versionId = newId('ver');
  db.prepare('INSERT INTO experiences (id, author_id, slug, status, current_version, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)')
    .run(id, auth.user.id, null, 'draft', now, now);
  db.prepare(`INSERT INTO experience_versions (id, experience_id, version_no, card, content_hash, schema_version, license, moderation_status, created_at)
    VALUES (?, ?, 1, ?, ?, 1, ?, 'draft', ?)`)
    .run(versionId, id, JSON.stringify(card), hash, card.license, now);
  audit(db, auth.user.id, 'experience.create', 'experience', id, { version: 1, content_hash: hash });
  metric(db, 'experience_draft_created', auth.user.id, { id });
  return getDetail(db, id, { auth, includeUnpublished: true });
}

export function updateDraft(db, auth, id, rawCard) {
  const exp = getExperienceRow(db, id);
  if (exp.author_id !== auth.user.id) throw new ApiError(403, 'FORBIDDEN', '只有作者可以修改草稿');
  if (!['draft', 'needs_changes'].includes(exp.status)) {
    throw new ApiError(409, 'INVALID_STATE', `当前状态 ${exp.status} 不可修改；已提交审核或已发布的版本不可变，请通过 revisions 发布新版本`);
  }
  const { card, hash } = validateCardInput(rawCard, { requireQuality: false });
  const dup = findDuplicate(db, hash, id);
  if (dup) throw new ApiError(409, 'DUPLICATE_CONTENT', '相同内容的经验已存在，请勿重复上传', [{ existing_id: dup.experience_id }]);
  const ver = latestVersionRow(db, id);
  db.prepare(`UPDATE experience_versions SET card = ?, content_hash = ?, schema_version = 1, license = ?, moderation_status = 'draft', moderation_note = NULL
    WHERE id = ?`).run(JSON.stringify(card), hash, card.license, ver.id);
  db.prepare("UPDATE experiences SET status = 'draft', updated_at = ? WHERE id = ?").run(nowIso(), id);
  audit(db, auth.user.id, 'experience.update', 'experience', id, { version: ver.version_no, content_hash: hash });
  return getDetail(db, id, { auth, includeUnpublished: true });
}

export function submitExperience(db, auth, id) {
  const exp = getExperienceRow(db, id);
  if (exp.author_id !== auth.user.id) throw new ApiError(403, 'FORBIDDEN', '只有作者可以提交');
  if (!['draft', 'needs_changes'].includes(exp.status)) {
    throw new ApiError(409, 'INVALID_STATE', `当前状态 ${exp.status} 不可提交审核`);
  }
  const ver = latestVersionRow(db, id);
  const raw = parseJsonSafe(ver.card, {});
  const { card, hash } = validateCardInput(raw, { requireQuality: true });
  const dup = findDuplicate(db, hash, id);
  if (dup) throw new ApiError(409, 'DUPLICATE_CONTENT', '相同内容的经验已存在', [{ existing_id: dup.experience_id }]);

  const precheck = runPrecheck(db, card, id);
  const now = nowIso();
  const gate = evaluateAutoPublish(db, auth.user.id, precheck);
  if (gate.auto_publish) {
    db.prepare('UPDATE experience_versions SET card = ?, content_hash = ?, precheck = ?, moderation_note = NULL WHERE id = ?')
      .run(JSON.stringify(card), hash, JSON.stringify(precheck), ver.id);
    audit(db, auth.user.id, 'experience.submit', 'experience', id, { version: ver.version_no, auto: true });
    const { sampled, sampleTaskId } = autoPublishVersion(db, auth, { exp, ver, card, now, precheck, revision: false });
    return { id, version: ver.version_no, status: 'published', auto_published: true, sampled, task_id: sampleTaskId, precheck };
  }
  db.prepare(`UPDATE experience_versions SET card = ?, content_hash = ?, moderation_status = 'pending', moderation_note = NULL, precheck = ? WHERE id = ?`)
    .run(JSON.stringify(card), hash, JSON.stringify(precheck), ver.id);
  db.prepare("UPDATE experiences SET status = 'pending_review', updated_at = ? WHERE id = ?").run(now, id);
  const taskId = newId('mod');
  db.prepare(`INSERT INTO moderation_tasks (id, experience_id, version_no, status, trigger, precheck, created_at)
    VALUES (?, ?, ?, 'pending', 'submit', ?, ?)`).run(taskId, id, ver.version_no, JSON.stringify(precheck), now);
  recordPendingTerms(db, card);
  audit(db, auth.user.id, 'experience.submit', 'experience', id, { version: ver.version_no, task_id: taskId });
  metric(db, 'experience_submitted', auth.user.id, { id, version: ver.version_no });
  return { id, version: ver.version_no, status: 'pending_review', auto_published: false, auto_publish_reasons: gate.reasons, task_id: taskId, precheck };
}

export function createRevision(db, auth, id, rawCard) {
  const exp = getExperienceRow(db, id);
  if (exp.author_id !== auth.user.id) throw new ApiError(403, 'FORBIDDEN', '只有作者可以发布新版本');
  if (!['published', 'quarantined', 'deprecated'].includes(exp.status) || exp.current_version < 1) {
    throw new ApiError(409, 'INVALID_STATE', '只有已发布的经验可以基于反馈发布新版本');
  }
  const { card, hash } = validateCardInput(rawCard, { requireQuality: true });
  const dup = findDuplicate(db, hash, id);
  if (dup) throw new ApiError(409, 'DUPLICATE_CONTENT', '相同内容的经验已存在', [{ existing_id: dup.experience_id }]);
  const maxRow = db.prepare('SELECT COALESCE(MAX(version_no), 0) AS m FROM experience_versions WHERE experience_id = ?').get(id);
  const versionNo = maxRow.m + 1;
  const now = nowIso();
  const versionId = newId('ver');
  const precheck = runPrecheck(db, card, id);
  db.prepare(`INSERT INTO experience_versions (id, experience_id, version_no, card, content_hash, schema_version, license, moderation_status, precheck, created_at)
    VALUES (?, ?, ?, ?, ?, 1, ?, 'pending', ?, ?)`)
    .run(versionId, id, versionNo, JSON.stringify(card), hash, card.license, JSON.stringify(precheck), now);
  const gate = evaluateAutoPublish(db, auth.user.id, precheck, { revision: true, experienceStatus: exp.status });
  if (gate.auto_publish) {
    audit(db, auth.user.id, 'experience.revision', 'experience', id, { version: versionNo, auto: true });
    const { sampled, sampleTaskId } = autoPublishVersion(db, auth, {
      exp, ver: { id: versionId, version_no: versionNo }, card, now, precheck, revision: true
    });
    return {
      id, version: versionNo, moderation_status: 'published', experience_status: 'published',
      auto_published: true, sampled, task_id: sampleTaskId, precheck
    };
  }
  // 当前已发布版本继续对外提供服务，直到新版本审核通过
  db.prepare('UPDATE experiences SET updated_at = ? WHERE id = ?').run(now, id);
  const taskId = newId('mod');
  db.prepare(`INSERT INTO moderation_tasks (id, experience_id, version_no, status, trigger, precheck, created_at)
    VALUES (?, ?, ?, 'pending', 'revision', ?, ?)`).run(taskId, id, versionNo, JSON.stringify(precheck), now);
  audit(db, auth.user.id, 'experience.revision', 'experience', id, { version: versionNo, task_id: taskId });
  metric(db, 'experience_revision_submitted', auth.user.id, { id, version: versionNo });
  return {
    id, version: versionNo, moderation_status: 'pending', experience_status: exp.status,
    auto_published: false, auto_publish_reasons: gate.reasons, task_id: taskId, precheck
  };
}

export function moderateTask(db, auth, taskId, { decision, note }) {
  if (!isAdmin(auth)) throw new ApiError(403, 'FORBIDDEN', '需要审核权限');
  if (!['approve', 'reject', 'needs_changes'].includes(decision)) {
    throw new ApiError(422, 'VALIDATION_ERROR', 'decision 必须是 approve / reject / needs_changes');
  }
  const task = db.prepare('SELECT * FROM moderation_tasks WHERE id = ?').get(taskId);
  if (!task) throw new ApiError(404, 'NOT_FOUND', '审核任务不存在');
  if (task.status !== 'pending') throw new ApiError(409, 'INVALID_STATE', `任务已处理：${task.status}`);
  const exp = getExperienceRow(db, task.experience_id);
  const ver = db.prepare('SELECT * FROM experience_versions WHERE experience_id = ? AND version_no = ?').get(task.experience_id, task.version_no);
  if (!ver) throw new ApiError(404, 'NOT_FOUND', '版本不存在');
  const now = nowIso();
  const cleanNote = typeof note === 'string' ? note.slice(0, 500) : null;
  const taskStatus = { approve: 'approved', reject: 'rejected', needs_changes: 'needs_changes' }[decision];
  const finishTask = () => {
    db.prepare('UPDATE moderation_tasks SET status = ?, handled_at = ?, handled_by = ?, note = ? WHERE id = ?')
      .run(taskStatus, now, auth.user.id, cleanNote, task.id);
  };

  // ===== 已发布内容的事后复核任务：低质复核 / 自动发布抽检 / 反馈熔断恢复 =====
  if (['feedback_review', 'auto_publish_sample', 'feedback_circuit_breaker'].includes(task.trigger)) {
    if (task.trigger === 'feedback_circuit_breaker') {
      if (decision === 'approve') {
        // 复核通过：恢复发布并解除低质预警
        db.prepare("UPDATE experiences SET status = 'published', low_quality = 0, low_quality_since = NULL, updated_at = ? WHERE id = ?").run(now, exp.id);
        finishTask();
        audit(db, auth.user.id, 'moderation.circuit_breaker_release', 'experience', exp.id, { version: ver.version_no, task_id: task.id, note: cleanNote });
        metric(db, 'experience_status_changed', auth.user.id, { id: exp.id, status: 'published', reason: 'circuit_breaker_release' });
      } else if (decision === 'reject') {
        // 维持隔离
        db.prepare("UPDATE experiences SET status = 'quarantined', updated_at = ? WHERE id = ?").run(now, exp.id);
        finishTask();
        audit(db, auth.user.id, 'moderation.reject', 'experience', exp.id, { version: ver.version_no, task_id: task.id, trigger: task.trigger, note: cleanNote });
      } else {
        db.prepare("UPDATE experiences SET status = 'quarantined', updated_at = ? WHERE id = ?").run(now, exp.id);
        finishTask();
        audit(db, auth.user.id, 'moderation.needs_changes', 'experience', exp.id, { version: ver.version_no, task_id: task.id, trigger: task.trigger, note: cleanNote });
      }
      return {
        task_id: task.id, status: taskStatus, trigger: task.trigger,
        experience_id: exp.id, version: ver.version_no,
        experience: getDetail(db, exp.id, { auth, includeUnpublished: true })
      };
    }

    if (decision === 'approve') {
      // 低质复核 / 抽检通过：保持发布，解除低质预警
      db.prepare("UPDATE experiences SET low_quality = 0, low_quality_since = NULL, updated_at = ? WHERE id = ?").run(now, exp.id);
      finishTask();
      audit(db, auth.user.id, 'moderation.review_approved', 'experience', exp.id, { version: ver.version_no, task_id: task.id, trigger: task.trigger, note: cleanNote });
      metric(db, 'moderation_review_approved', auth.user.id, { id: exp.id, trigger: task.trigger });
      return {
        task_id: task.id, status: taskStatus, trigger: task.trigger,
        experience: getDetail(db, exp.id, { auth, includeUnpublished: true })
      };
    }
    if (decision === 'reject') {
      // 复核不通过：隔离下架
      db.prepare("UPDATE experiences SET status = 'quarantined', low_quality = 1, low_quality_since = COALESCE(low_quality_since, ?), updated_at = ? WHERE id = ?")
        .run(now, now, exp.id);
      finishTask();
      audit(db, auth.user.id, 'moderation.review_rejected', 'experience', exp.id, { version: ver.version_no, task_id: task.id, trigger: task.trigger, note: cleanNote });
      metric(db, 'experience_status_changed', auth.user.id, { id: exp.id, status: 'quarantined', reason: task.trigger });
      metric(db, 'experience_quarantined', auth.user.id, { id: exp.id, reason: task.trigger });
      return {
        task_id: task.id, status: taskStatus, trigger: task.trigger,
        experience_id: exp.id, version: ver.version_no,
        experience: getDetail(db, exp.id, { auth, includeUnpublished: true })
      };
    }
    // 打回需修订：保留发布状态，作者端出现迭代提示与审核备注
    finishTask();
    audit(db, auth.user.id, 'moderation.needs_changes', 'experience', exp.id, { version: ver.version_no, task_id: task.id, trigger: task.trigger, note: cleanNote });
    return {
      task_id: task.id, status: taskStatus, trigger: task.trigger,
      experience_id: exp.id, version: ver.version_no,
      experience: getDetail(db, exp.id, { auth, includeUnpublished: true })
    };
  }

  // ===== 待发布版本审核：submit / revision =====
  if (decision === 'approve') {
    // 发布：版本不可变 + 指纹 + 索引
    const card = parseJsonSafe(ver.card, {});
    publishVersion(db, exp, ver, card, { note: cleanNote, now });
    finishTask();
    audit(db, auth.user.id, 'moderation.approve', 'experience', exp.id, { version: ver.version_no, task_id: task.id });
    metric(db, 'experience_published', auth.user.id, { id: exp.id, version: ver.version_no });
    return { task_id: task.id, status: 'approved', experience: getDetail(db, exp.id, { auth, includeUnpublished: true }) };
  }

  if (decision === 'reject') {
    db.prepare("UPDATE experience_versions SET moderation_status = 'rejected', moderation_note = ? WHERE id = ?").run(cleanNote, ver.id);
    if (exp.current_version === 0) {
      db.prepare("UPDATE experiences SET status = 'rejected', updated_at = ? WHERE id = ?").run(now, exp.id);
    }
    finishTask();
    audit(db, auth.user.id, 'moderation.reject', 'experience', exp.id, { version: ver.version_no, note: cleanNote });
    return { task_id: task.id, status: 'rejected', experience_id: exp.id, version: ver.version_no };
  }

  // needs_changes
  db.prepare("UPDATE experience_versions SET moderation_status = 'needs_changes', moderation_note = ? WHERE id = ?").run(cleanNote, ver.id);
  if (exp.current_version === 0) {
    db.prepare("UPDATE experiences SET status = 'needs_changes', updated_at = ? WHERE id = ?").run(now, exp.id);
  }
  finishTask();
  audit(db, auth.user.id, 'moderation.needs_changes', 'experience', exp.id, { version: ver.version_no, note: cleanNote });
  return { task_id: task.id, status: 'needs_changes', experience_id: exp.id, version: ver.version_no };
}

export function submitFeedback(db, auth, experienceId, { outcome, note, version } = {}) {
  if (!FEEDBACK_OUTCOMES.includes(outcome)) {
    throw new ApiError(422, 'VALIDATION_ERROR', 'outcome 必须是 worked / adapted / failed');
  }
  const exp = getExperienceRow(db, experienceId);
  if (exp.status !== 'published' || exp.current_version < 1) {
    throw new ApiError(409, 'INVALID_STATE', '经验尚未发布，暂不能提交复用反馈');
  }
  const versionNo = version === undefined || version === null ? exp.current_version : Number.parseInt(version, 10);
  const ver = db.prepare('SELECT * FROM experience_versions WHERE experience_id = ? AND version_no = ?').get(experienceId, versionNo);
  if (!ver || ver.moderation_status !== 'published') throw new ApiError(404, 'NOT_FOUND', '目标版本不存在或未发布');
  const now = nowIso();
  db.prepare('INSERT INTO feedbacks (id, experience_id, version_no, user_id, outcome, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(newId('fb'), experienceId, versionNo, auth.user.id, outcome, typeof note === 'string' ? note.slice(0, 500) : null, now);
  let stats = db.prepare('SELECT * FROM experience_stats WHERE experience_id = ?').get(experienceId);
  if (!stats) {
    stats = { reuses: 0, worked: 0, adapted: 0, failed: 0 };
    db.prepare('INSERT INTO experience_stats (experience_id, reuses, worked, adapted, failed, helpful_rate, useful_score, rank_score, updated_at) VALUES (?, 0, 0, 0, 0, 0, 0.65, 0, ?)').run(experienceId, now);
  }
  const next = computeStats({
    reuses: stats.reuses + 1,
    worked: stats.worked + (outcome === 'worked' ? 1 : 0),
    adapted: stats.adapted + (outcome === 'adapted' ? 1 : 0),
    failed: stats.failed + (outcome === 'failed' ? 1 : 0)
  });
  db.prepare('UPDATE experience_stats SET reuses = ?, worked = ?, adapted = ?, failed = ?, helpful_rate = ?, useful_score = ?, updated_at = ? WHERE experience_id = ?')
    .run(next.reuses, next.worked, next.adapted, next.failed, next.helpful_rate, next.useful_score, now, experienceId);

  const failedStreak = recentFailedStreak(recentFeedbackOutcomes(db, experienceId, 10));
  let quarantined = false;
  let lowQualityFlagged = Boolean(exp.low_quality);
  let reviewTaskId = null;
  if (shouldQuarantine(next) && exp.status === 'published') {
    quarantined = true;
    lowQualityFlagged = true;
    db.prepare("UPDATE experiences SET status = 'quarantined', low_quality = 1, low_quality_since = COALESCE(low_quality_since, ?), updated_at = ? WHERE id = ?")
      .run(now, now, experienceId);
    // 熔断升级后关闭旧的待处理低质复核任务，避免同一经验重复堆积
    db.prepare(`UPDATE moderation_tasks SET status = 'superseded', handled_at = ?, note = ?
      WHERE experience_id = ? AND status = 'pending' AND trigger = 'feedback_review'`)
      .run(now, '已升级为反馈熔断隔离', experienceId);
    const precheck = { trigger: 'feedback_circuit_breaker', stats: next, recent_failed_streak: failedStreak };
    reviewTaskId = newId('mod');
    db.prepare(`INSERT INTO moderation_tasks (id, experience_id, version_no, status, trigger, precheck, created_at)
      VALUES (?, ?, ?, 'pending', 'feedback_circuit_breaker', ?, ?)`).run(reviewTaskId, experienceId, exp.current_version, JSON.stringify(precheck), now);
    audit(db, auth.user.id, 'feedback.circuit_breaker', 'experience', experienceId, { stats: next, recent_failed_streak: failedStreak, task_id: reviewTaskId });
    metric(db, 'experience_quarantined', auth.user.id, { id: experienceId, reason: 'feedback_circuit_breaker' });
  } else if (shouldReviewLowQuality(next, failedStreak) && exp.status === 'published') {
    // 低质预警：创建（去重的）人工复核任务，不直接下架
    lowQualityFlagged = true;
    db.prepare("UPDATE experiences SET low_quality = 1, low_quality_since = COALESCE(low_quality_since, ?), updated_at = ? WHERE id = ?")
      .run(now, now, experienceId);
    const existing = db.prepare("SELECT id FROM moderation_tasks WHERE experience_id = ? AND status = 'pending' AND trigger = 'feedback_review' LIMIT 1").get(experienceId);
    if (existing) {
      reviewTaskId = existing.id;
    } else {
      reviewTaskId = newId('mod');
      const precheck = {
        trigger: 'feedback_review',
        stats: next,
        recent_failed_streak: failedStreak,
        flags: [
          ...(next.helpful_rate < 0.4 && next.reuses >= 3 ? [`helpful_rate_below_40%`] : []),
          ...(failedStreak >= 3 ? [`recent_failed_streak=${failedStreak}`] : [])
        ]
      };
      db.prepare(`INSERT INTO moderation_tasks (id, experience_id, version_no, status, trigger, precheck, created_at)
        VALUES (?, ?, ?, 'pending', 'feedback_review', ?, ?)`).run(reviewTaskId, experienceId, exp.current_version, JSON.stringify(precheck), now);
      audit(db, auth.user.id, 'feedback.low_quality_flagged', 'experience', experienceId, { stats: next, recent_failed_streak: failedStreak, task_id: reviewTaskId });
      metric(db, 'experience_low_quality_flagged', auth.user.id, { id: experienceId, task_id: reviewTaskId });
    }
  }
  metric(db, 'feedback_submitted', auth.user.id, { id: experienceId, outcome, version: versionNo });
  audit(db, auth.user.id, 'feedback.create', 'experience', experienceId, { outcome, version: versionNo });
  return {
    experience_id: experienceId, version: versionNo, outcome, stats: next, quarantined,
    low_quality_flagged: lowQualityFlagged, low_quality_review_task_id: reviewTaskId
  };
}

export function createReport(db, auth, { experience_id, version, category, detail } = {}) {
  if (!experience_id) throw new ApiError(422, 'VALIDATION_ERROR', '缺少 experience_id');
  if (!REPORT_CATEGORIES.includes(category)) throw new ApiError(422, 'VALIDATION_ERROR', `category 必须是 ${REPORT_CATEGORIES.join('/')}`);
  const exp = db.prepare('SELECT * FROM experiences WHERE id = ?').get(experience_id);
  if (!exp) throw new ApiError(404, 'NOT_FOUND', '经验不存在');
  const id = newId('rep');
  const now = nowIso();
  const versionNo = version ? Number.parseInt(version, 10) : (exp.current_version || null);
  db.prepare('INSERT INTO reports (id, experience_id, version_no, reporter_id, category, detail, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, experience_id, versionNo, auth.user.id, category, typeof detail === 'string' ? detail.slice(0, 1000) : null, 'open', now);
  audit(db, auth.user.id, 'report.create', 'experience', experience_id, { report_id: id, category });
  metric(db, 'report_created', auth.user.id, { experience_id, category });
  return { id, experience_id, version: versionNo, category, status: 'open', created_at: now };
}

export function resolveReport(db, auth, reportId, { action, note } = {}) {
  if (!isAdmin(auth)) throw new ApiError(403, 'FORBIDDEN', '需要审核权限');
  if (!['quarantine', 'deprecate', 'dismiss'].includes(action)) {
    throw new ApiError(422, 'VALIDATION_ERROR', 'action 必须是 quarantine / deprecate / dismiss');
  }
  const report = db.prepare('SELECT * FROM reports WHERE id = ?').get(reportId);
  if (!report) throw new ApiError(404, 'NOT_FOUND', '举报不存在');
  if (report.status !== 'open') throw new ApiError(409, 'INVALID_STATE', `举报已处理：${report.status}`);
  const now = nowIso();
  const cleanNote = typeof note === 'string' ? note.slice(0, 500) : null;
  if (action === 'dismiss') {
    db.prepare("UPDATE reports SET status = 'dismissed', handled_at = ?, handled_by = ?, resolution = ? WHERE id = ?").run(now, auth.user.id, cleanNote || 'dismiss', reportId);
  } else {
    const newStatus = action === 'quarantine' ? 'quarantined' : 'deprecated';
    db.prepare('UPDATE experiences SET status = ?, updated_at = ? WHERE id = ?').run(newStatus, now, report.experience_id);
    db.prepare("UPDATE reports SET status = 'resolved', handled_at = ?, handled_by = ?, resolution = ? WHERE id = ?").run(now, auth.user.id, cleanNote || action, reportId);
    metric(db, 'experience_status_changed', auth.user.id, { id: report.experience_id, status: newStatus, reason: `report:${action}` });
  }
  audit(db, auth.user.id, `report.${action}`, 'experience', report.experience_id, { report_id: reportId, note: cleanNote });
  return { id: reportId, action, experience_id: report.experience_id };
}

export function adminSetExperienceStatus(db, auth, id, { status, note } = {}) {
  if (!isAdmin(auth)) throw new ApiError(403, 'FORBIDDEN', '需要审核权限');
  if (!['published', 'quarantined', 'deprecated'].includes(status)) {
    throw new ApiError(422, 'VALIDATION_ERROR', 'status 只能是 published / quarantined / deprecated');
  }
  const exp = getExperienceRow(db, id);
  if (exp.current_version < 1) throw new ApiError(409, 'INVALID_STATE', '尚未发布过的经验不能直接设置发布状态');
  const now = nowIso();
  db.prepare('UPDATE experiences SET status = ?, updated_at = ? WHERE id = ?').run(status, now, id);
  audit(db, auth.user.id, 'admin.experience_status', 'experience', id, { status, note: note ? String(note).slice(0, 500) : null });
  metric(db, 'experience_status_changed', auth.user.id, { id, status, reason: 'admin' });
  return getDetail(db, id, { auth, includeUnpublished: true });
}

function buildStats(db, exp) {
  const s = db.prepare('SELECT * FROM experience_stats WHERE experience_id = ?').get(exp.id);
  if (!s) return { reuses: 0, worked: 0, adapted: 0, failed: 0, helpful_rate: 0, useful_score: 0 };
  return {
    reuses: s.reuses,
    worked: s.worked,
    adapted: s.adapted,
    failed: s.failed,
    helpful_rate: s.helpful_rate,
    useful_score: s.useful_score
  };
}

function buildFeedbackSummary(db, exp) {
  const stats = buildStats(db, exp);
  const recentRows = db.prepare(`SELECT outcome, note, version_no, created_at FROM feedbacks
    WHERE experience_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 10`).all(exp.id);
  const outcomes = recentRows.map((r) => r.outcome);
  const streak = recentFailedStreak(outcomes);
  const mapRow = (r) => ({ outcome: r.outcome, note: r.note, version: r.version_no, created_at: r.created_at });
  const byVersion = {};
  for (const r of db.prepare('SELECT version_no, outcome, COUNT(*) AS c FROM feedbacks WHERE experience_id = ? GROUP BY version_no, outcome').all(exp.id)) {
    const v = String(r.version_no ?? 'unknown');
    if (!byVersion[v]) byVersion[v] = { worked: 0, adapted: 0, failed: 0 };
    byVersion[v][r.outcome] = r.c;
  }
  return {
    stats,
    recent_failed_streak: streak,
    recent_feedback: recentRows.map(mapRow),
    recent_notes: recentRows.filter((r) => r.note).slice(0, 5).map(mapRow),
    recent_failed_notes: recentRows.filter((r) => r.outcome === 'failed' && r.note).slice(0, 5).map(mapRow),
    by_version: byVersion
  };
}

/** 版本迭代提示：结合低质预警、复核意见与反馈统计给作者可执行的修订建议 */
function buildRevisionHint(db, exp, summary) {
  const s = summary.stats;
  const ratePct = Math.round((s.helpful_rate || 0) * 100);
  const nextVersion = (exp.current_version || 0) + 1;
  const base = {
    suggest_revision: true,
    current_version: exp.current_version,
    next_version: nextVersion,
    endpoint: `/api/v1/experiences/${exp.id}/revisions`
  };
  if (exp.status === 'quarantined') {
    return {
      ...base, level: 'urgent', code: 'QUARANTINED',
      message: `经验已被隔离下架，请结合近期无效反馈修订后发布新版本 v${nextVersion} 重新进入审核`,
      stats: { reuses: s.reuses, helpful_rate: s.helpful_rate, failed: s.failed, recent_failed_streak: summary.recent_failed_streak }
    };
  }
  const pendingTasks = db.prepare(`SELECT id, trigger, status, note, created_at FROM moderation_tasks
    WHERE experience_id = ? AND trigger IN ('feedback_review','auto_publish_sample') AND status IN ('pending','needs_changes')
    ORDER BY created_at DESC`).all(exp.id);
  const requestTask = pendingTasks.find((t) => t.status === 'needs_changes' && t.note);
  if (requestTask) {
    return {
      ...base, level: 'recommended', code: 'REVIEW_NEEDS_CHANGES',
      message: `审核建议修订：${requestTask.note}`,
      reviewer_note: requestTask.note,
      task_id: requestTask.id,
      trigger: requestTask.trigger
    };
  }
  if (exp.low_quality) {
    return {
      ...base, level: 'recommended', code: 'LOW_QUALITY_FEEDBACK',
      message: `近期反馈偏弱（有效复用率 ${ratePct}%，近期连续无效 ${summary.recent_failed_streak} 次），建议根据无效反馈备注修订并发布新版本 v${nextVersion}`,
      stats: { reuses: s.reuses, helpful_rate: s.helpful_rate, failed: s.failed, recent_failed_streak: summary.recent_failed_streak }
    };
  }
  if (s.reuses >= 2 && s.failed >= 2 && s.helpful_rate < 0.6) {
    return {
      ...base, level: 'info', code: 'FEEDBACK_IMPROVABLE',
      message: `已收到 ${s.failed} 条无效反馈（有效复用率 ${ratePct}%），可参考反馈备注优化后发布新版本 v${nextVersion}`,
      stats: { failed: s.failed, helpful_rate: s.helpful_rate }
    };
  }
  if (s.failed >= 2) {
    return {
      ...base, level: 'info', code: 'FAILED_FEEDBACK',
      message: `已收到 ${s.failed} 条无效反馈，可查看反馈备注判断是否需要修订并发布新版本`,
      stats: { failed: s.failed, helpful_rate: s.helpful_rate }
    };
  }
  return null;
}

export function getAuthorFeedbackSummary(db, auth, experienceId) {
  const exp = getExperienceRow(db, experienceId);
  if (exp.author_id !== auth.user.id && !isAdmin(auth)) {
    throw new ApiError(403, 'FORBIDDEN', '只有作者或审核员可以查看反馈汇总');
  }
  const feedback_summary = buildFeedbackSummary(db, exp);
  const latest = latestVersionRow(db, exp.id);
  const latestCard = latest ? parseJsonSafe(latest.card, {}) : {};
  return {
    experience_id: exp.id,
    title: latestCard.title || null,
    status: exp.status,
    current_version: exp.current_version,
    low_quality: Boolean(exp.low_quality),
    low_quality_since: exp.low_quality_since || null,
    stats: feedback_summary.stats,
    feedback_summary,
    revision_hint: buildRevisionHint(db, exp, feedback_summary)
  };
}

function formatVersion(db, exp, ver, { includeCard = true, includeInternal = false } = {}) {
  const card = parseJsonSafe(ver.card, {});
  const out = {
    id: exp.id,
    version: ver.version_no,
    status: exp.status,
    moderation_status: ver.moderation_status,
    content_hash: ver.content_hash,
    schema_version: ver.schema_version,
    license: ver.license,
    published_at: ver.published_at,
    created_at: ver.created_at,
    updated_at: exp.updated_at
  };
  if (includeInternal || ver.moderation_status === 'published') {
    Object.assign(out, {
      title: card.title,
      summary: card.summary,
      domain: card.domain,
      domain_name: domainById(card.domain, db)?.name || card.domain,
      tags: card.tags || [],
      language: card.language,
      task_type: card.task_type,
      output_type: card.output_type,
      visibility: card.visibility,
      applicable_when: card.applicable_when,
      not_applicable_when: card.not_applicable_when,
      material_types: card.material_types || [],
      understanding_and_corrections: card.understanding_and_corrections || [],
      prompt_patterns: card.prompt_patterns || [],
      workflow: card.workflow || [],
      pitfalls: card.pitfalls || [],
      acceptance: card.acceptance || {},
      provenance: card.provenance || {}
    });
  }
  if (includeInternal) {
    out.moderation_note = ver.moderation_note;
    out.precheck = parseJsonSafe(ver.precheck, null);
    out.stats = buildStats(db, exp);
  }
  return out;
}

export function getDetail(db, id, { auth = null, includeUnpublished = false, versionNo = null } = {}) {
  const exp = db.prepare(`SELECT e.*, u.display_name AS author_display FROM experiences e JOIN users u ON u.id = e.author_id WHERE e.id = ?`).get(id);
  if (!exp) throw new ApiError(404, 'NOT_FOUND', '经验不存在');
  const isOwner = auth && auth.user.id === exp.author_id;
  const admin = isAdmin(auth);
  let ver = null;
  if (versionNo !== null && versionNo !== undefined) {
    ver = db.prepare('SELECT * FROM experience_versions WHERE experience_id = ? AND version_no = ?').get(id, versionNo);
    if (!ver) throw new ApiError(404, 'NOT_FOUND', '版本不存在');
    const canView = ver.moderation_status === 'published' && (exp.status === 'published' || admin || isOwner) || (includeUnpublished && (isOwner || admin));
    if (!canView) throw new ApiError(404, 'NOT_FOUND', '版本不存在或未发布');
  } else {
    if (exp.status === 'published' && exp.current_version > 0) {
      ver = db.prepare('SELECT * FROM experience_versions WHERE experience_id = ? AND version_no = ?').get(id, exp.current_version);
    } else if (includeUnpublished && (isOwner || admin)) {
      ver = latestVersionRow(db, id);
    }
    if (!ver) throw new ApiError(404, 'NOT_FOUND', '经验不存在或尚未发布');
    const publicOk = ver.moderation_status === 'published' && exp.status === 'published';
    if (!publicOk && !(includeUnpublished && (isOwner || admin))) {
      throw new ApiError(404, 'NOT_FOUND', '经验不存在或尚未发布');
    }
  }
  const internal = includeUnpublished && (isOwner || admin);
  const detail = formatVersion(db, exp, ver, { includeInternal: internal });
  detail.author_display = detail.provenance?.author_display || exp.author_display || '匿名创作者';
  detail.stats = buildStats(db, exp);
  detail.low_quality = Boolean(exp.low_quality);
  detail.low_quality_since = exp.low_quality_since || null;
  detail.versions = db.prepare(`SELECT version_no, content_hash, moderation_status, created_at, published_at
    FROM experience_versions WHERE experience_id = ? ORDER BY version_no DESC`).all(id)
    .filter((v) => internal || v.moderation_status === 'published')
    .map((v) => ({ version: v.version_no, content_hash: v.content_hash, moderation_status: v.moderation_status, created_at: v.created_at, published_at: v.published_at }));
  if (internal) {
    const pending = db.prepare("SELECT version_no FROM experience_versions WHERE experience_id = ? AND moderation_status IN ('pending','needs_changes') ORDER BY version_no DESC LIMIT 1").get(id);
    detail.pending_version = pending ? pending.version_no : null;
    detail.author_id = exp.author_id;
    const summary = buildFeedbackSummary(db, exp);
    detail.feedback_summary = summary;
    detail.revision_hint = buildRevisionHint(db, exp, summary);
  }
  return detail;
}

export function listMyExperiences(db, auth) {
  const rows = db.prepare(`
    SELECT e.*, u.display_name AS author_display FROM experiences e JOIN users u ON u.id = e.author_id
    WHERE e.author_id = ? ORDER BY e.updated_at DESC
  `).all(auth.user.id);
  return rows.map((exp) => {
    const versions = db.prepare(`SELECT version_no, content_hash, moderation_status, moderation_note, created_at, published_at, card
      FROM experience_versions WHERE experience_id = ? ORDER BY version_no DESC`).all(exp.id);
    const latest = versions[0];
    const latestCard = latest ? parseJsonSafe(latest.card, {}) : {};
    const feedback_summary = buildFeedbackSummary(db, exp);
    return {
      id: exp.id,
      title: latestCard.title || '未命名经验',
      status: exp.status,
      current_version: exp.current_version,
      latest_version: latest?.version_no || 0,
      latest_moderation_status: latest?.moderation_status || null,
      moderation_note: latest?.moderation_note || null,
      low_quality: Boolean(exp.low_quality),
      low_quality_since: exp.low_quality_since || null,
      stats: feedback_summary.stats,
      feedback_summary,
      revision_hint: buildRevisionHint(db, exp, feedback_summary),
      updated_at: exp.updated_at,
      created_at: exp.created_at,
      versions: versions.map((v) => ({
        version: v.version_no,
        content_hash: v.content_hash,
        moderation_status: v.moderation_status,
        moderation_note: v.moderation_note,
        created_at: v.created_at,
        published_at: v.published_at
      }))
    };
  });
}

// 删除本人上传的经验记录（草稿/待审/已发布均可）：连带清理版本、向量、统计、反馈、举报与审核任务
export function deleteMyExperiences(db, auth, rawIds) {
  const ids = [...new Set((Array.isArray(rawIds) ? rawIds : []).map((v) => String(v || '').trim()).filter(Boolean))];
  if (!ids.length) throw new ApiError(422, 'NO_IDS', '请选择要删除的记录');
  if (ids.length > 100) throw new ApiError(422, 'TOO_MANY', '单次最多删除 100 条记录');
  const own = [];
  const foreign = [];
  for (const id of ids) {
    const row = db.prepare('SELECT id, author_id, status FROM experiences WHERE id = ?').get(id);
    if (!row) continue;
    if (row.author_id !== auth.user.id) foreign.push(id);
    else own.push(row);
  }
  if (foreign.length) throw new ApiError(403, 'FORBIDDEN', '只能删除自己上传的记录', [{ ids: foreign }]);
  if (!own.length) throw new ApiError(404, 'NOT_FOUND', '未找到可删除的记录');
  for (const row of own) {
    db.prepare('DELETE FROM embeddings WHERE experience_id = ?').run(row.id);
    db.prepare('DELETE FROM experience_stats WHERE experience_id = ?').run(row.id);
    db.prepare('DELETE FROM feedbacks WHERE experience_id = ?').run(row.id);
    db.prepare('DELETE FROM reports WHERE experience_id = ?').run(row.id);
    db.prepare('DELETE FROM moderation_tasks WHERE experience_id = ?').run(row.id);
    db.prepare('DELETE FROM experience_versions WHERE experience_id = ?').run(row.id);
    db.prepare('DELETE FROM experiences WHERE id = ?').run(row.id);
  }
  const deleted = own.map((r) => r.id);
  audit(db, auth.user.id, 'experience.delete', 'experience', deleted.join(','), { ids: deleted, count: deleted.length });
  metric(db, 'experiences_deleted', auth.user.id, { ids: deleted, count: deleted.length });
  return { deleted, count: deleted.length };
}

// 公开目录：已发布经验摘要分页与筛选（供 AI 工具浏览/引用，不含未发布内容）
export function listPublishedCatalog(db, { limit = 20, offset = 0, domain = null, materialTypes = [], tag = null } = {}) {
  const rows = db.prepare(`
    SELECT e.id, e.current_version, e.updated_at, e.created_at, v.content_hash, v.card, v.license, v.published_at
    FROM experiences e
    JOIN experience_versions v ON v.experience_id = e.id AND v.version_no = e.current_version
    WHERE e.status = 'published' AND e.current_version > 0 AND v.moderation_status = 'published'
    ORDER BY e.updated_at DESC
  `).all();
  const all = rows.map((r) => ({ ...r, card: parseJsonSafe(r.card, {}) }));
  const facets = {
    domains: {},
    material_types: {},
    tags: {}
  };
  for (const r of all) {
    const card = r.card || {};
    if (card.domain) facets.domains[card.domain] = (facets.domains[card.domain] || 0) + 1;
    for (const m of card.material_types || []) facets.material_types[m] = (facets.material_types[m] || 0) + 1;
    for (const t of card.tags || []) facets.tags[t] = (facets.tags[t] || 0) + 1;
  }
  const matched = all.filter((r) => {
    const card = r.card || {};
    if (domain && card.domain !== domain) return false;
    if (tag && !(card.tags || []).includes(tag)) return false;
    if (materialTypes.length && !materialTypes.some((m) => (card.material_types || []).includes(m))) return false;
    return true;
  });
  const lim = Math.max(1, Math.min(100, Number(limit) || 20));
  const off = Math.max(0, Number(offset) || 0);
  const page = matched.slice(off, off + lim);
  const items = page.map((r) => {
    const card = r.card || {};
    return {
      id: r.id,
      version: r.current_version,
      content_hash: r.content_hash,
      title: card.title,
      summary: card.summary,
      domain: card.domain,
      domain_name: domainById(card.domain, db)?.name || card.domain,
      task_type: card.task_type,
      output_type: card.output_type,
      material_types: card.material_types || [],
      tags: card.tags || [],
      applicable_when: card.applicable_when,
      not_applicable_when: card.not_applicable_when,
      language: card.language,
      license: r.license,
      published_at: r.published_at,
      updated_at: r.updated_at
    };
  });
  const topTags = Object.entries(facets.tags).sort((a, b) => b[1] - a[1]).slice(0, 30).map(([name, count]) => ({ name, count }));
  return {
    items,
    total: matched.length,
    total_published: all.length,
    limit: lim,
    offset: off,
    facets: { domains: facets.domains, material_types: facets.material_types, tags: topTags }
  };
}

export function listModerationQueue(db) {
  const rows = db.prepare(`
    SELECT t.*, e.author_id, u.display_name AS author_display
    FROM moderation_tasks t
    JOIN experiences e ON e.id = t.experience_id
    JOIN users u ON u.id = e.author_id
    WHERE t.status = 'pending'
    ORDER BY t.created_at ASC
  `).all();
  return rows.map((t) => {
    const exp = db.prepare('SELECT * FROM experiences WHERE id = ?').get(t.experience_id);
    const ver = db.prepare('SELECT * FROM experience_versions WHERE experience_id = ? AND version_no = ?').get(t.experience_id, t.version_no);
    const detail = ver ? formatVersion(db, exp, ver, { includeInternal: true }) : null;
    return {
      task_id: t.id,
      trigger: t.trigger,
      created_at: t.created_at,
      precheck: parseJsonSafe(t.precheck, null),
      author_display: t.author_display,
      experience_status: exp.status,
      low_quality: Boolean(exp.low_quality),
      experience: detail
    };
  });
}

export function getMetrics(db) {
  const count = (sql, ...args) => db.prepare(sql).get(...args).c;
  const experiencesByStatus = {};
  for (const row of db.prepare('SELECT status, COUNT(*) AS c FROM experiences GROUP BY status').all()) {
    experiencesByStatus[row.status] = row.c;
  }
  const feedback = {};
  for (const row of db.prepare('SELECT outcome, COUNT(*) AS c FROM feedbacks GROUP BY outcome').all()) feedback[row.outcome] = row.c;
  const totalFeedback = Object.values(feedback).reduce((a, b) => a + b, 0);
  const totalReuses = count('SELECT COUNT(*) AS c FROM feedbacks');
  const totalWorkedAdapted = (feedback.worked || 0) + (feedback.adapted || 0);
  const searchEvents = db.prepare('SELECT detail FROM metrics_events WHERE type = ? ORDER BY id DESC LIMIT 500').all('search_performed');
  const latencies = searchEvents.map((e) => parseJsonSafe(e.detail, {}).latency_ms).filter((n) => typeof n === 'number').sort((a, b) => a - b);
  const p95 = latencies.length ? latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95))] : null;
  return {
    generated_at: nowIso(),
    supply: {
      users: count('SELECT COUNT(*) AS c FROM users'),
      experiences_by_status: experiencesByStatus,
      pending_review: count("SELECT COUNT(*) AS c FROM moderation_tasks WHERE status = 'pending'"),
      published_total: count("SELECT COUNT(*) AS c FROM experiences WHERE status = 'published' AND current_version > 0")
    },
    demand: {
      searches_recent: searchEvents.length,
      search_p95_ms_recent: p95,
      drafts_created: count("SELECT COUNT(*) AS c FROM metrics_events WHERE type = 'experience_draft_created'"),
      submitted: count("SELECT COUNT(*) AS c FROM metrics_events WHERE type = 'experience_submitted'"),
      published: count("SELECT COUNT(*) AS c FROM metrics_events WHERE type = 'experience_published'"),
      auto_published: count("SELECT COUNT(*) AS c FROM metrics_events WHERE type = 'experience_auto_published'"),
      auto_publish_sampled: count("SELECT COUNT(*) AS c FROM metrics_events WHERE type = 'experience_auto_publish_sampled'")
    },
    quality: {
      feedback,
      effective_reuse_rate: totalReuses > 0 ? round(totalWorkedAdapted / totalReuses, 4) : null,
      open_reports: count("SELECT COUNT(*) AS c FROM reports WHERE status = 'open'"),
      quarantined: experiencesByStatus.quarantined || 0,
      low_quality_flagged: count('SELECT COUNT(*) AS c FROM experiences WHERE low_quality = 1'),
      pending_feedback_reviews: count("SELECT COUNT(*) AS c FROM moderation_tasks WHERE status = 'pending' AND trigger = 'feedback_review'"),
      pending_auto_samples: count("SELECT COUNT(*) AS c FROM moderation_tasks WHERE status = 'pending' AND trigger = 'auto_publish_sample'"),
      pending_terms: count("SELECT COUNT(*) AS c FROM pending_terms WHERE status = 'pending'")
    }
  };
}

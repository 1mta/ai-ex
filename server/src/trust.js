// 可信贡献者策略：可计算的作者信任评估 → 自动发布 + 按比例确定性抽检
import { sha256Hex, round } from './util.js';
import { isFlagEnabled } from './release.js';

function envNum(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

/** 策略阈值（可用环境变量覆盖，便于灰度与测试） */
export function trustPolicy() {
  return {
    min_account_age_days: envNum('AIEX_TRUST_MIN_AGE_DAYS', 7),
    min_published: envNum('AIEX_TRUST_MIN_PUBLISHED', 3),
    min_feedback_reuses: envNum('AIEX_TRUST_MIN_FEEDBACK', 10),
    min_helpful_rate: envNum('AIEX_TRUST_MIN_HELPFUL_RATE', 0.7),
    max_quarantined: envNum('AIEX_TRUST_MAX_QUARANTINED', 0),
    max_open_reports: envNum('AIEX_TRUST_MAX_OPEN_REPORTS', 0),
    auto_publish_max_urls: envNum('AIEX_AUTO_PUBLISH_MAX_URLS', 2),
    auto_publish_sample_rate: envNum('AIEX_AUTO_PUBLISH_SAMPLE_RATE', 0.2)
  };
}

/** 计算作者信任状态与每项检查进度（用于 /me/trust 与自动发布判定） */
export function computeAuthorTrust(db, userId) {
  const user = db.prepare('SELECT id, display_name, role, created_at FROM users WHERE id = ?').get(userId);
  if (!user) return null;
  const policy = trustPolicy();
  const createdMs = Date.parse(user.created_at);
  const accountAgeDays = Number.isFinite(createdMs) ? Math.max(0, Math.floor((Date.now() - createdMs) / 86_400_000)) : 0;

  const rows = db.prepare(`
    SELECT e.id, e.status, e.current_version,
           COALESCE(s.reuses, 0) AS reuses, COALESCE(s.worked, 0) AS worked,
           COALESCE(s.adapted, 0) AS adapted, COALESCE(s.failed, 0) AS failed
    FROM experiences e LEFT JOIN experience_stats s ON s.experience_id = e.id
    WHERE e.author_id = ?
  `).all(userId);
  const published = rows.filter((r) => r.status === 'published' && r.current_version > 0);
  const quarantined = rows.filter((r) => r.status === 'quarantined').length;
  const feedbackReuses = published.reduce((a, r) => a + r.reuses, 0);
  const worked = published.reduce((a, r) => a + r.worked, 0);
  const adapted = published.reduce((a, r) => a + r.adapted, 0);
  const failed = published.reduce((a, r) => a + r.failed, 0);
  const helpfulRate = feedbackReuses > 0 ? (worked + adapted) / feedbackReuses : 0;
  const openReports = db.prepare(`
    SELECT COUNT(*) AS c FROM reports r JOIN experiences e ON e.id = r.experience_id
    WHERE e.author_id = ? AND r.status = 'open'
  `).get(userId).c;

  const checks = [
    { key: 'account_age_days', label: '账号注册天数', ok: accountAgeDays >= policy.min_account_age_days, current: accountAgeDays, required: policy.min_account_age_days },
    { key: 'published_count', label: '已发布经验数', ok: published.length >= policy.min_published, current: published.length, required: policy.min_published },
    { key: 'feedback_reuses', label: '累计复用反馈样本', ok: feedbackReuses >= policy.min_feedback_reuses, current: feedbackReuses, required: policy.min_feedback_reuses },
    { key: 'helpful_rate', label: '平均有效复用率', ok: feedbackReuses > 0 && helpfulRate >= policy.min_helpful_rate, current: round(helpfulRate, 4), required: policy.min_helpful_rate },
    { key: 'quarantined', label: '隔离中经验数', ok: quarantined <= policy.max_quarantined, current: quarantined, required: policy.max_quarantined },
    { key: 'open_reports', label: '未处理举报数', ok: openReports <= policy.max_open_reports, current: openReports, required: policy.max_open_reports }
  ];
  const eligible = checks.every((c) => c.ok);
  return {
    user_id: userId,
    trusted: eligible,
    eligible,
    policy,
    metrics: {
      account_age_days: accountAgeDays,
      published_count: published.length,
      feedback_reuses: feedbackReuses,
      worked,
      adapted,
      failed,
      helpful_rate: round(helpfulRate, 4),
      quarantined_count: quarantined,
      open_reports: openReports
    },
    checks,
    auto_publish: {
      enabled: eligible,
      flag_enabled: isFlagEnabled(db, 'auto_publish', userId),
      sample_rate: policy.auto_publish_sample_rate,
      rules: [
        '提交 / 修订需通过硬校验与质量门槛',
        '预检无注入特征、无近重复内容，外链数量不超过上限',
        '仅已发布经验的修订可自动发布；隔离 / 过时经验的修订仍走人工审核',
        '自动发布后按确定性抽样比例进入抽检队列，抽检不通过会被隔离'
      ]
    }
  };
}

/** 判定一次提交 / 修订是否可自动发布；任何高风险预检项都会回退人工审核 */
export function evaluateAutoPublish(db, userId, precheck = {}, { revision = false, experienceStatus = null } = {}) {
  const trust = computeAuthorTrust(db, userId);
  const reasons = [];
  if (!trust) reasons.push('账号不存在');
  else if (!trust.eligible) reasons.push('作者尚未达到可信贡献者标准');
  if (!isFlagEnabled(db, 'auto_publish', userId)) reasons.push('功能开关 auto_publish 已关闭');
  if (precheck.injection_flags?.length) reasons.push('预检发现注入特征');
  if (precheck.near_duplicate) reasons.push('预检发现近重复内容');
  const maxUrls = trust?.policy?.auto_publish_max_urls ?? 2;
  if ((precheck.url_count || 0) > maxUrls) reasons.push(`外链数量超过 ${maxUrls}`);
  if (revision && experienceStatus && experienceStatus !== 'published') reasons.push('原经验当前非已发布状态，修订需人工审核');
  return {
    trusted: Boolean(trust?.eligible),
    auto_publish: reasons.length === 0,
    reasons,
    trust
  };
}

/** 确定性抽检：同一 experience_id + version_no 结果固定，便于测试与复现 */
export function isSampledForReview(experienceId, versionNo) {
  const rate = trustPolicy().auto_publish_sample_rate;
  if (rate <= 0) return false;
  if (rate >= 1) return true;
  const hex = sha256Hex(`auto-sample:${experienceId}:${versionNo}`).slice(0, 8);
  const value = Number.parseInt(hex, 16) / 0xffffffff;
  return value < rate;
}

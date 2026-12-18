// 网站安全防护：安全响应头、CORS 收紧、WAF 特征拦截、登录失败锁定、临时封禁与安全审计
import { nowIso, parseJsonSafe, clamp } from './util.js';

function envNum(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

export function securityPolicy() {
  return {
    login_max_failures: envNum('AIEX_LOGIN_MAX_FAILURES', 8),
    login_lock_ms: envNum('AIEX_LOGIN_LOCK_MS', 10 * 60_000),
    login_ip_max_failures: envNum('AIEX_LOGIN_IP_MAX_FAILURES', 30),
    waf_strikes_to_block: envNum('AIEX_WAF_STRIKES', 3),
    waf_block_ms: envNum('AIEX_WAF_BLOCK_MS', 15 * 60_000),
    waf_window_ms: envNum('AIEX_WAF_WINDOW_MS', 10 * 60_000),
    max_body_bytes: envNum('AIEX_MAX_BODY_BYTES', 256 * 1024),
    cors_origins: (process.env.AIEX_CORS_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean)
  };
}

// WAF 特征：仅扫描路径与查询串，避免误伤经验卡正文
export const WAF_PATTERNS = [
  { id: 'path_traversal', re: /(?:\.\.[/\\]|%2e%2e(?:%2f|%5c|\/|\\))/i },
  { id: 'null_byte', re: /%00|\x00/ },
  { id: 'sqli', re: /(?:\bunion\b[\s+]+select\b|\bselect\b[\s\S]{0,40}\bfrom\b|'\s*(?:or|and)\s+['"]?\d+['"]?\s*=\s*['"]?\d+|;\s*drop\s+table\b|\b(?:sleep|benchmark)\s*\(|information_schema)/i },
  { id: 'xss', re: /(?:<\s*script\b|javascript:\s*\S|on(?:error|load|click)\s*=|<\s*iframe\b)/i },
  { id: 'lfi', re: /(?:etc\/passwd|proc\/self\/environ|win\.ini)/i }
];

/** 检测 JSON 载荷中的原型污染字段 */
export function findPrototypePollution(value, path = '', hits = []) {
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) {
      const p = path ? `${path}.${key}` : key;
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') hits.push(p);
      else findPrototypePollution(value[key], p, hits);
    }
  }
  return hits;
}

/** 客户端 IP：默认取 socket 地址；AIEX_TRUST_PROXY=1 时信任 X-Forwarded-For 第一跳 */
export function clientIp(req) {
  if (process.env.AIEX_TRUST_PROXY === '1') {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

export function maskEmail(email) {
  const s = String(email || '');
  const at = s.indexOf('@');
  if (at <= 0) return '***';
  return `${s.slice(0, Math.min(2, at))}***${s.slice(at)}`;
}

/** 解析请求来源是否允许跨域：同源或 AIEX_CORS_ORIGINS 白名单 */
export function allowedCorsOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return null;
  const policy = securityPolicy();
  try {
    const o = new URL(origin);
    if (o.host === (req.headers.host || '')) return origin;
  } catch {
    return null;
  }
  return policy.cors_origins.includes(origin) ? origin : null;
}

export function buildSecurityHeaders(req, corsOrigin) {
  const headers = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Cross-Origin-Opener-Policy': 'same-origin'
  };
  if (corsOrigin) {
    headers['Access-Control-Allow-Origin'] = corsOrigin;
    headers['Access-Control-Allow-Headers'] = 'Authorization, Content-Type, If-None-Match';
    headers['Access-Control-Allow-Methods'] = 'GET, POST, PATCH, DELETE, OPTIONS';
    headers['Access-Control-Max-Age'] = '600';
    headers.Vary = 'Origin';
  }
  const proto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
  if (req.socket?.encrypted || proto === 'https' || process.env.AIEX_FORCE_HSTS === '1') {
    headers['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
  }
  return headers;
}

export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'"
].join('; ');

export class SecurityGuard {
  constructor(db) {
    this.db = db;
    this.blocks = new Map(); // ip -> { until, reason, created_at }
    this.strikes = new Map(); // ip -> { count, first, last, types }
    this.rateBuckets = new Map();
    this.loginFails = new Map(); // `${ip}|${email}` -> { count, first, last }
    this.ipLoginFails = new Map(); // ip -> { count, first, last }
  }

  recordEvent(type, { severity = 'info', ip = null, method = null, path = null, detail = null } = {}) {
    try {
      this.db.prepare('INSERT INTO security_events (type, severity, ip, method, path, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(type, severity, ip, method, path ? String(path).slice(0, 300) : null, detail === null || detail === undefined ? null : JSON.stringify(detail), nowIso());
    } catch {
      // 安全日志写入失败不阻塞业务请求
    }
  }

  rateLimit(key, limit, windowMs = 60_000) {
    const now = Date.now();
    let b = this.rateBuckets.get(key);
    if (!b || b.reset <= now) {
      b = { count: 0, reset: now + windowMs };
      this.rateBuckets.set(key, b);
    }
    b.count += 1;
    return b.count <= limit;
  }

  isBlocked(ip) {
    const b = this.blocks.get(ip);
    if (!b) return null;
    if (b.until <= Date.now()) {
      this.blocks.delete(ip);
      return null;
    }
    return b;
  }

  blockIp(ip, reason, ms = securityPolicy().waf_block_ms) {
    const block = { ip, reason, until: Date.now() + ms, created_at: nowIso() };
    this.blocks.set(ip, block);
    return block;
  }

  unblock(ip) {
    let changed = false;
    if (this.blocks.delete(ip)) changed = true;
    this.strikes.delete(ip);
    this.ipLoginFails.delete(ip);
    for (const key of [...this.loginFails.keys()]) {
      if (key.startsWith(`${ip}|`)) {
        this.loginFails.delete(key);
        changed = true;
      }
    }
    return changed;
  }

  unblockAll() {
    const n = this.blocks.size;
    this.blocks.clear();
    this.strikes.clear();
    this.ipLoginFails.clear();
    this.loginFails.clear();
    return n;
  }

  activeBlocks() {
    const now = Date.now();
    for (const [ip, b] of this.blocks) {
      if (b.until <= now) this.blocks.delete(ip);
    }
    return [...this.blocks.values()].map((b) => ({
      ip: b.ip, reason: b.reason, created_at: b.created_at, until: new Date(b.until).toISOString(), remaining_ms: Math.max(0, b.until - now)
    }));
  }

  recordStrike(ip, type, req) {
    const policy = securityPolicy();
    const now = Date.now();
    let s = this.strikes.get(ip);
    if (!s || now - s.first > policy.waf_window_ms) {
      s = { count: 0, first: now, last: now, types: [] };
      this.strikes.set(ip, s);
    }
    s.count += 1;
    s.last = now;
    if (!s.types.includes(type)) s.types.push(type);
    this.recordEvent('waf_block', {
      severity: 'high', ip, method: req.method, path: req.url,
      detail: { pattern: type, strikes: s.count }
    });
    if (s.count >= policy.waf_strikes_to_block) {
      this.blockIp(ip, `waf:${type}`, policy.waf_block_ms);
      this.recordEvent('ip_temp_blocked', {
        severity: 'high', ip, method: req.method, path: req.url,
        detail: { reason: `waf:${type}`, strikes: s.count, duration_ms: policy.waf_block_ms }
      });
      return true;
    }
    return false;
  }

  /** 请求级安全检查：IP 封禁 + 路径/查询 WAF 特征 */
  checkRequest(req, url) {
    const ip = clientIp(req);
    const blocked = this.isBlocked(ip);
    const policy = securityPolicy();
    const target = `${url.pathname}${url.search || ''}`;
    let decoded = target;
    try { decoded = decodeURIComponent(target); } catch { /* 保留原始串 */ }

    if (blocked) {
      return {
        blocked: true,
        ip: ip,
        status: 429,
        code: 'IP_BLOCKED',
        message: '来源 IP 已被临时封禁，请稍后再试',
        retry_after_s: Math.max(1, Math.ceil((blocked.until - Date.now()) / 1000))
      };
    }

    let hit = null;
    for (const p of WAF_PATTERNS) {
      if (p.re.test(target) || p.re.test(decoded)) { hit = p; break; }
    }
    if (hit) {
      const nowBlocked = this.recordStrike(ip, hit.id, req);
      return {
        blocked: true,
        ip: ip,
        status: 403,
        code: 'WAF_BLOCKED',
        message: `请求被安全防护拦截（${hit.id}）`,
        pattern: hit.id,
        now_blocked: nowBlocked,
        retry_after_s: nowBlocked ? Math.ceil(policy.waf_block_ms / 1000) : null
      };
    }
    return { blocked: false, ip };
  }

  /** 载荷级安全检查：原型污染字段 */
  checkBody(body, req, ip) {
    const hits = findPrototypePollution(body);
    if (!hits.length) return null;
    const blocked = this.recordStrike(ip, 'prototype_pollution', req);
    return {
      blocked: true,
      status: 403,
      code: 'WAF_BLOCKED',
      message: '请求载荷包含被禁止的字段（疑似原型污染攻击）',
      pattern: 'prototype_pollution',
      fields: hits.slice(0, 5),
      now_blocked: blocked,
      retry_after_s: blocked ? Math.ceil(securityPolicy().waf_block_ms / 1000) : null
    };
  }

  loginKey(ip, email) {
    return `${ip}|${String(email || '').trim().toLowerCase()}`;
  }

  loginLocked(ip, email) {
    const policy = securityPolicy();
    const now = Date.now();
    const check = (map, key, limit) => {
      const b = map.get(key);
      if (!b) return null;
      if (now - b.last > policy.login_lock_ms) {
        map.delete(key);
        return null;
      }
      if (b.count >= limit) return { locked: true, retry_after_ms: Math.max(1000, b.last + policy.login_lock_ms - now), count: b.count };
      return null;
    };
    return check(this.loginFails, this.loginKey(ip, email), policy.login_max_failures)
      || check(this.ipLoginFails, ip, policy.login_ip_max_failures)
      || { locked: false, count: 0 };
  }

  recordLoginFailure(ip, email) {
    const policy = securityPolicy();
    const now = Date.now();
    const bump = (map, key) => {
      let b = map.get(key);
      if (!b || now - b.last > policy.login_lock_ms) b = { count: 0, first: now, last: now };
      b.count += 1;
      b.last = now;
      map.set(key, b);
      return b;
    };
    const key = this.loginKey(ip, email);
    const byAccount = bump(this.loginFails, key);
    const byIp = bump(this.ipLoginFails, ip);
    const locked = byAccount.count >= policy.login_max_failures || byIp.count >= policy.login_ip_max_failures;
    return { count: byAccount.count, ip_count: byIp.count, locked };
  }

  recordLoginSuccess(ip, email) {
    this.loginFails.delete(this.loginKey(ip, email));
  }

  loginStats() {
    const now = Date.now();
    const policy = securityPolicy();
    let accounts = 0;
    let accountsLocked = 0;
    for (const [key, b] of this.loginFails) {
      if (now - b.last > policy.login_lock_ms) { this.loginFails.delete(key); continue; }
      accounts += 1;
      if (b.count >= policy.login_max_failures) accountsLocked += 1;
    }
    let ips = 0;
    let ipsLocked = 0;
    for (const [ip, b] of this.ipLoginFails) {
      if (now - b.last > policy.login_lock_ms) { this.ipLoginFails.delete(ip); continue; }
      ips += 1;
      if (b.count >= policy.login_ip_max_failures) ipsLocked += 1;
    }
    return { accounts_with_failures: accounts, accounts_locked: accountsLocked, ips_with_failures: ips, ips_locked: ipsLocked };
  }
}

/** 安全审计：响应头 / CORS / 限流 / WAF / 登录锁定 / 最近攻击事件 */
export function buildSecurityAudit(db, guard) {
  const policy = securityPolicy();
  const now = Date.now();
  const since24h = new Date(now - 86_400_000).toISOString();
  const since7d = new Date(now - 7 * 86_400_000).toISOString();
  const groupEvents = (since) => db.prepare(`
    SELECT type, severity, COUNT(*) AS count FROM security_events
    WHERE created_at >= ? GROUP BY type, severity ORDER BY count DESC
  `).all(since).map((r) => ({ type: r.type, severity: r.severity, count: r.count }));
  const recentEvents = db.prepare('SELECT * FROM security_events ORDER BY id DESC LIMIT 20').all().map((r) => ({
    id: r.id, type: r.type, severity: r.severity, ip: r.ip, method: r.method, path: r.path,
    detail: parseJsonSafe(r.detail, null), created_at: r.created_at
  }));
  const tlsConfigured = process.env.AIEX_FORCE_HSTS === '1' || process.env.AIEX_TLS === '1';
  const checks = [
    { key: 'security_headers', label: '安全响应头（CSP / X-Frame-Options / nosniff / Referrer-Policy / Permissions-Policy）', ok: true, detail: '已启用（Web 页面附加 CSP）' },
    { key: 'cors_allowlist', label: 'CORS 仅允许同源或白名单来源', ok: true, detail: policy.cors_origins.length ? `白名单 ${policy.cors_origins.length} 个来源（AIEX_CORS_ORIGINS）` : '仅同源（未配置 AIEX_CORS_ORIGINS，不再返回 *）' },
    { key: 'waf', label: 'WAF 特征拦截（路径穿越 / SQL 注入 / XSS / LFI / 原型污染）', ok: true, detail: `连续 ${policy.waf_strikes_to_block} 次触发后临时封禁 ${Math.round(policy.waf_block_ms / 60000)} 分钟` },
    { key: 'login_lockout', label: '登录失败锁定', ok: policy.login_max_failures > 0 && policy.login_lock_ms > 0, detail: `单账号失败 ${policy.login_max_failures} 次或单 IP 失败 ${policy.login_ip_max_failures} 次后锁定 ${Math.round(policy.login_lock_ms / 60000)} 分钟` },
    { key: 'rate_limit', label: '接口限流', ok: true, detail: '读 2400/min · 写 240/min · 认证 120/min' },
    { key: 'body_limit', label: '请求体大小限制与 JSON 校验', ok: true, detail: `上限 ${Math.round(policy.max_body_bytes / 1024)}KB，非法 JSON 拒收` },
    { key: 'tls_hsts', label: 'HTTPS / HSTS', ok: tlsConfigured, detail: tlsConfigured ? '已启用（AIEX_FORCE_HSTS / AIEX_TLS）' : '生产部署需在反向代理启用 TLS 并设置 AIEX_FORCE_HSTS=1' }
  ];
  return {
    generated_at: nowIso(),
    overall: checks.every((c) => c.ok) ? 'ok' : 'warning',
    provider: 'security-guard-v1',
    policy: {
      login_max_failures: policy.login_max_failures,
      login_lock_ms: policy.login_lock_ms,
      login_ip_max_failures: policy.login_ip_max_failures,
      waf_strikes_to_block: policy.waf_strikes_to_block,
      waf_block_ms: policy.waf_block_ms,
      max_body_bytes: policy.max_body_bytes,
      cors_origins: policy.cors_origins
    },
    checks,
    active_blocks: guard ? guard.activeBlocks() : [],
    login_failures: guard ? guard.loginStats() : null,
    events_24h: groupEvents(since24h),
    events_7d: groupEvents(since7d),
    recent_events: recentEvents
  };
}

export function listSecurityEvents(db, { limit = 50, type = null } = {}) {
  const lim = clamp(Number.parseInt(limit, 10) || 50, 1, 200);
  const rows = type
    ? db.prepare('SELECT * FROM security_events WHERE type = ? ORDER BY id DESC LIMIT ?').all(String(type), lim)
    : db.prepare('SELECT * FROM security_events ORDER BY id DESC LIMIT ?').all(lim);
  return rows.map((r) => ({
    id: r.id, type: r.type, severity: r.severity, ip: r.ip, method: r.method, path: r.path,
    detail: parseJsonSafe(r.detail, null), created_at: r.created_at
  }));
}

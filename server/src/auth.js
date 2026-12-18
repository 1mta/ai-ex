import crypto from 'node:crypto';
import { newId, nowIso, sha256Hex, isEmail } from './util.js';

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 32).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const derived = crypto.scryptSync(password, parts[1], 32);
  const expected = Buffer.from(parts[2], 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export function scopesForRole(role) {
  const base = ['read', 'write:self'];
  if (role === 'admin' || role === 'reviewer') base.push('admin');
  return base;
}

export function generateToken() {
  const token = `aiex_${crypto.randomBytes(24).toString('hex')}`;
  return { token, hash: sha256Hex(token) };
}

export function publicUser(user) {
  return {
    id: user.id,
    email: user.email,
    display_name: user.display_name,
    role: user.role,
    status: user.status,
    created_at: user.created_at
  };
}

export function createUser(db, { email, password, display_name, role = 'user' }) {
  if (!isEmail(email)) return { error: { code: 'VALIDATION_ERROR', message: '邮箱格式不正确' } };
  if (typeof password !== 'string' || password.length < 8) {
    return { error: { code: 'VALIDATION_ERROR', message: '密码至少 8 位' } };
  }
  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email.toLowerCase());
  if (existing) return { error: { code: 'EMAIL_TAKEN', message: '该邮箱已注册' } };
  const user = {
    id: newId('usr'),
    email: email.toLowerCase(),
    password_hash: hashPassword(password),
    display_name: (display_name && String(display_name).trim().slice(0, 40)) || email.split('@')[0],
    role: ['user', 'reviewer', 'admin'].includes(role) ? role : 'user',
    status: 'active',
    created_at: nowIso()
  };
  db.prepare(`INSERT INTO users (id, email, password_hash, display_name, role, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
    user.id, user.email, user.password_hash, user.display_name, user.role, user.status, user.created_at
  );
  return { user };
}

export function issueToken(db, userId, { name = 'web-login', scopes, role }) {
  const { token, hash } = generateToken();
  const device = {
    id: newId('dev'),
    user_id: userId,
    name: String(name || 'device').slice(0, 80),
    token_hash: hash,
    scopes: JSON.stringify(scopes || scopesForRole(role || 'user')),
    created_at: nowIso()
  };
  db.prepare(`INSERT INTO device_tokens (id, user_id, name, token_hash, scopes, created_at)
    VALUES (?, ?, ?, ?, ?, ?)`).run(device.id, device.user_id, device.name, device.token_hash, device.scopes, device.created_at);
  return { token, device };
}

export function login(db, email, password) {
  if (!isEmail(email) || typeof password !== 'string') return null;
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(String(email).toLowerCase());
  if (!user || user.status !== 'active') return null;
  if (!verifyPassword(password, user.password_hash)) return null;
  const { token, device } = issueToken(db, user.id, { name: 'web-login', scopes: scopesForRole(user.role) });
  return { user, token, device };
}

export function authenticate(db, req) {
  const header = req.headers.authorization || '';
  const m = /^Bearer\s+(.+)$/i.exec(header);
  if (!m) return null;
  const hash = sha256Hex(m[1].trim());
  const row = db.prepare(`SELECT t.*, u.email, u.display_name, u.role, u.status AS user_status, u.created_at AS user_created_at
    FROM device_tokens t JOIN users u ON u.id = t.user_id
    WHERE t.token_hash = ?`).get(hash);
  if (!row || row.revoked_at || row.user_status !== 'active') return null;
  // 轻量更新最近使用时间（每分钟最多一次）
  const last = row.last_used_at ? Date.parse(row.last_used_at) : 0;
  if (Date.now() - last > 60_000) {
    db.prepare('UPDATE device_tokens SET last_used_at = ? WHERE id = ?').run(nowIso(), row.id);
  }
  return {
    user: {
      id: row.user_id,
      email: row.email,
      display_name: row.display_name,
      role: row.role,
      status: row.user_status,
      created_at: row.user_created_at
    },
    deviceId: row.id,
    scopes: JSON.parse(row.scopes || '[]')
  };
}

export function hasScope(auth, scope) {
  return Boolean(auth && (auth.scopes.includes(scope) || auth.scopes.includes('*')));
}

export function isAdmin(auth) {
  return Boolean(auth && (auth.user.role === 'admin' || auth.user.role === 'reviewer') && hasScope(auth, 'admin'));
}

export function audit(db, actorId, action, targetType, targetId, detail) {
  db.prepare(`INSERT INTO audit_logs (actor_id, action, target_type, target_id, detail, created_at)
    VALUES (?, ?, ?, ?, ?, ?)`).run(
    actorId || null, action, targetType || null, targetId || null,
    detail === undefined ? null : JSON.stringify(detail), nowIso()
  );
}

export function metric(db, type, userId, detail) {
  db.prepare('INSERT INTO metrics_events (type, user_id, detail, created_at) VALUES (?, ?, ?, ?)').run(
    type, userId || null, detail === undefined ? null : JSON.stringify(detail), nowIso()
  );
}

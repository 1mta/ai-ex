// 本地状态：全部保存在项目目录 .ai-ex/ 下（明文可读、可随时 forget 删除）
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const SKILL_VERSION = '0.4.0';

export function skillRoot() {
  if (process.env.AIEX_HOME) return path.resolve(process.env.AIEX_HOME);
  return path.join(process.cwd(), '.ai-ex');
}

export function ensureRoot() {
  const root = skillRoot();
  fs.mkdirSync(path.join(root, 'sessions'), { recursive: true });
  return root;
}

// 安装后零配置默认指向公开测试服务；本地开发可用 AIEX_API_BASE=http://127.0.0.1:8787 覆盖
const DEFAULT_CONFIG = {
  api_base: 'https://37qc4kj1ugskyfzrfe8.traesite.cn',
  hint_mode: 'light',
  auto_search: true,
  source_tool: 'generic',
  language: 'zh-CN'
};

export function configPath() { return path.join(skillRoot(), 'config.json'); }
export function authPath() { return path.join(skillRoot(), 'auth.json'); }
export function currentSessionPath() { return path.join(skillRoot(), 'current_session'); }

export function loadConfig() {
  const envBase = process.env.AIEX_API_BASE;
  let stored = {};
  try {
    stored = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
  } catch { stored = {}; }
  const cfg = { ...DEFAULT_CONFIG, ...stored };
  if (envBase) cfg.api_base = envBase;
  return cfg;
}

export function saveConfig(partial) {
  ensureRoot();
  const next = { ...loadConfig(), ...partial };
  delete next.api_base_override;
  fs.writeFileSync(configPath(), JSON.stringify(next, null, 2), 'utf8');
  return next;
}

export function loadAuth() {
  try {
    return JSON.parse(fs.readFileSync(authPath(), 'utf8'));
  } catch {
    return null;
  }
}

export function saveAuth(auth) {
  ensureRoot();
  fs.writeFileSync(authPath(), JSON.stringify(auth, null, 2), 'utf8');
  return auth;
}

export function clearAuth() {
  try { fs.unlinkSync(authPath()); } catch { /* ignore */ }
}

export function tokenFromEnvOrAuth() {
  if (process.env.AIEX_TOKEN) return process.env.AIEX_TOKEN;
  const auth = loadAuth();
  return auth?.token || null;
}

export function apiBaseFromConfig() {
  return loadConfig().api_base;
}

export function newSessionId() {
  return `ses_${crypto.randomBytes(4).toString('hex')}`;
}

export function currentSessionId({ create = true } = {}) {
  const p = currentSessionPath();
  try {
    const id = fs.readFileSync(p, 'utf8').trim();
    if (id) return id;
  } catch { /* create below */ }
  if (!create) return null;
  ensureRoot();
  const id = newSessionId();
  fs.writeFileSync(p, id, 'utf8');
  fs.mkdirSync(path.join(skillRoot(), 'sessions', id), { recursive: true });
  return id;
}

export function useSession(id) {
  ensureRoot();
  fs.writeFileSync(currentSessionPath(), id, 'utf8');
  fs.mkdirSync(path.join(skillRoot(), 'sessions', id), { recursive: true });
  return id;
}

export function sessionDir(id) {
  return path.join(skillRoot(), 'sessions', id);
}

function eventsPath(id) { return path.join(sessionDir(id), 'events.jsonl'); }
function draftPath(id) { return path.join(sessionDir(id), 'draft.json'); }
function tracePath(id) { return path.join(sessionDir(id), 'trace.json'); }

export function appendEvent(event, sessionId = null) {
  const id = sessionId || currentSessionId();
  fs.mkdirSync(sessionDir(id), { recursive: true });
  const record = { ts: new Date().toISOString(), ...event };
  fs.appendFileSync(eventsPath(id), `${JSON.stringify(record)}\n`, 'utf8');
  return record;
}

export function readEvents(sessionId = null) {
  const id = sessionId || currentSessionId({ create: false });
  if (!id) return [];
  try {
    return fs.readFileSync(eventsPath(id), 'utf8')
      .split('\n').map((l) => l.trim()).filter(Boolean)
      .map((l) => {
        try { return JSON.parse(l); } catch { return null; }
      }).filter(Boolean);
  } catch {
    return [];
  }
}

export function writeDraft(draft, sessionId = null) {
  const id = sessionId || currentSessionId();
  fs.mkdirSync(sessionDir(id), { recursive: true });
  fs.writeFileSync(draftPath(id), JSON.stringify(draft, null, 2), 'utf8');
  return draft;
}

export function readDraft(sessionId = null) {
  const id = sessionId || currentSessionId({ create: false });
  if (!id) return null;
  try {
    return JSON.parse(fs.readFileSync(draftPath(id), 'utf8'));
  } catch {
    return null;
  }
}

export function readTrace(sessionId = null) {
  const id = sessionId || currentSessionId({ create: false });
  if (!id) return [];
  try {
    return JSON.parse(fs.readFileSync(tracePath(id), 'utf8'));
  } catch {
    return [];
  }
}

export function appendTrace(entry, sessionId = null) {
  const id = sessionId || currentSessionId();
  fs.mkdirSync(sessionDir(id), { recursive: true });
  const list = readTrace(id);
  list.push({ ts: new Date().toISOString(), ...entry });
  fs.writeFileSync(tracePath(id), JSON.stringify(list, null, 2), 'utf8');
  return list;
}

export function listLocalRecords() {
  const root = skillRoot();
  const sessions = [];
  const dir = path.join(root, 'sessions');
  if (fs.existsSync(dir)) {
    for (const sid of fs.readdirSync(dir)) {
      const files = fs.readdirSync(path.join(dir, sid));
      const events = readEvents(sid);
      sessions.push({
        session_id: sid,
        current: currentSessionId({ create: false }) === sid,
        events_count: events.length,
        has_draft: files.includes('draft.json'),
        has_trace: files.includes('trace.json'),
        files
      });
    }
  }
  return { root, sessions };
}

export function forget({ all = false, sessionId = null, everything = false } = {}) {
  const root = skillRoot();
  const removed = [];
  if (!fs.existsSync(root)) return removed;
  if (everything) {
    fs.rmSync(root, { recursive: true, force: true });
    return [root];
  }
  if (all) {
    const dir = path.join(root, 'sessions');
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
      removed.push(dir);
    }
    try { fs.unlinkSync(currentSessionPath()); removed.push(currentSessionPath()); } catch { /* ignore */ }
    return removed;
  }
  const sid = sessionId || currentSessionId({ create: false });
  if (sid) {
    const dir = sessionDir(sid);
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
      removed.push(dir);
    }
    if (currentSessionId({ create: false }) === sid) {
      try { fs.unlinkSync(currentSessionPath()); removed.push(currentSessionPath()); } catch { /* ignore */ }
    }
  }
  return removed;
}

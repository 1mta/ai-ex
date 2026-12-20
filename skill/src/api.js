import { SKILL_VERSION, apiBaseFromConfig, tokenFromEnvOrAuth } from './store.js';

export class ApiClientError extends Error {
  constructor(message, { status = 0, code = 'NETWORK_ERROR', details = null, network = false } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
    this.network = network;
  }
}

export function apiBase(override) {
  const base = override || process.env.AIEX_API_BASE || apiBaseFromConfig();
  return String(base).replace(/\/+$/, '');
}

export async function apiRequest(pathname, { method = 'GET', body, token, timeoutMs = 5000, base } = {}) {
  const url = `${apiBase(base)}${pathname}`;
  const headers = {
    'User-Agent': `ai-ex-skill/${SKILL_VERSION}`,
    Accept: 'application/json'
  };
  const authToken = token === undefined ? tokenFromEnvOrAuth() : token;
  if (authToken) headers.Authorization = `Bearer ${authToken}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let res;
  try {
    res = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (err) {
    const timeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    throw new ApiClientError(timeout ? '请求超时' : `无法连接 Ai-ex 服务（${url}）`, {
      code: timeout ? 'TIMEOUT' : 'NETWORK_ERROR',
      network: true
    });
  }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  if (!res.ok) {
    const e = data?.error || {};
    throw new ApiClientError(e.message || `请求失败（HTTP ${res.status}）`, {
      status: res.status,
      code: e.code || `HTTP_${res.status}`,
      details: e.details || data
    });
  }
  return { data, headers: res.headers, status: res.status };
}

export async function apiGet(pathname, opts = {}) {
  return (await apiRequest(pathname, { ...opts, method: 'GET' })).data;
}

export async function apiPost(pathname, body, opts = {}) {
  return (await apiRequest(pathname, { ...opts, method: 'POST', body })).data;
}

export function updateRequired(headers) {
  return headers?.get?.('x-aiex-update-required') === '1';
}

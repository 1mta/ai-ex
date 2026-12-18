// 网站静态资源热更新：文件哈希版本、HTML 资源版本注入、文件监听与 SSE 推送
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { nowIso } from './util.js';

function listFiles(dir, base = '', out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    const rel = base ? `${base}/${entry.name}` : entry.name;
    if (entry.isDirectory()) listFiles(full, rel, out);
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

export function createWebHotReload(webDir) {
  let state = { version: 'dev', updated_at: nowIso(), assets: {} };
  const listeners = new Set();
  let watcher = null;
  let debounceTimer = null;

  function compute() {
    const files = listFiles(webDir).sort();
    const assets = {};
    const parts = [];
    for (const rel of files) {
      const hash = crypto.createHash('sha256').update(fs.readFileSync(path.join(webDir, rel))).digest('hex');
      assets[rel] = hash.slice(0, 12);
      parts.push(`${rel}:${hash}`);
    }
    const version = crypto.createHash('sha256').update(parts.join('\n')).digest('hex').slice(0, 12);
    return { version, updated_at: nowIso(), assets };
  }

  function snapshot() {
    return { ...state, assets: { ...state.assets } };
  }

  function notify() {
    const payload = snapshot();
    for (const cb of [...listeners]) {
      try { cb(payload); } catch { /* 单个订阅者异常不影响其他客户端 */ }
    }
  }

  function refresh() {
    let next;
    try {
      next = compute();
    } catch {
      return { changed: false, ...snapshot() };
    }
    const changed = next.version !== state.version;
    if (changed) {
      state = next;
      notify();
    }
    return { changed, ...snapshot() };
  }

  state = compute();

  // 尽量递归监听子目录；不支持时退回非递归监听
  const onFsEvent = () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      refresh();
    }, 150);
    debounceTimer.unref?.();
  };
  try {
    watcher = fs.watch(webDir, { recursive: true }, onFsEvent);
  } catch {
    try { watcher = fs.watch(webDir, onFsEvent); } catch { watcher = null; }
  }
  if (watcher) {
    watcher.on('error', () => { /* 忽略监听错误，手动刷新/重启仍可更新 */ });
    watcher.unref?.();
  }

  return {
    get state() { return snapshot(); },
    getVersion: () => state.version,
    assetVersion: (rel) => state.assets[String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '')] || null,
    refresh,
    subscribe(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    clientCount: () => listeners.size,
    renderHtml(html) {
      const jsVersion = state.assets['app.js'] || state.version;
      const cssVersion = state.assets['styles.css'] || state.version;
      let out = html
        .replace(/href="\/styles\.css(?:\?[^"]*)?"/g, `href="/styles.css?v=${cssVersion}"`)
        .replace(/src="\/app\.js(?:\?[^"]*)?"/g, `src="/app.js?v=${jsVersion}"`);
      const inject = `<script>window.__AIEX_WEB_VERSION__ = ${JSON.stringify(state.version)};</script>`;
      if (!out.includes('__AIEX_WEB_VERSION__')) {
        out = out.includes('</head>') ? out.replace('</head>', `  ${inject}\n</head>`) : `${inject}\n${out}`;
      }
      return out;
    },
    close() {
      if (debounceTimer) clearTimeout(debounceTimer);
      try { watcher?.close(); } catch { /* ignore */ }
    }
  };
}

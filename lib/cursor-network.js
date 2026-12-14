import fs from 'node:fs';
import path from 'node:path';
import {platform} from './platform.js';

// Cursor reports its HTTP transport choice in two shapes:
//
// - Cursor 3.34+ writes structured JSON lines to
//   `logs/<session>/window*/exthost/anysphere.cursor-always-local/Cursor Structured Logs.log`:
//     {"level":"info","key":"transport","message":"Transports rebuilt",
//      "metadata":{"mode":"http1_sse","http1Reason":"server_force_all",...}}
//   The 3.34+ grok-agents daemon also logs its `--http-compatibility` flag in
//   `~/.grok/agent-host-daemon/daemon.log`.
// - Older Cursor versions wrote a plain text `Cursor Agent Host Network
//   (debug).log` with `transports rebuilt (init): none -> http1_sse, http1
//   reason server_force_all`.
//
// New sources are preferred; the old log stays as a fallback for existing
// installations. Everything here degrades to null: a missing log, a renamed
// file or a future format change should never break the overview.
const LEGACY_LOG_PREFIX = 'Cursor Agent Host Network';
const STRUCTURED_LOG_PREFIX = 'Cursor Structured Logs';
const MAX_TAIL_BYTES = 256 * 1024;
const STRUCTURED_HEAD_BYTES = 64 * 1024;
const DAEMON_TAIL_BYTES = 256 * 1024;
const DAEMON_HEAD_BYTES = 64 * 1024;
const MAX_STRUCTURED_FILES = 8;
const MAX_LOG_DIRS = 5;
const MAX_DEPTH = 5;

export function cursorLogsDirFor(home, plat = platform, environment = process.env) {
  const p = plat === 'win32' ? path.win32 : path.posix;
  if (plat === 'darwin') return p.join(home, 'Library', 'Application Support', 'Cursor', 'logs');
  if (plat === 'win32') return p.join(environment.APPDATA || p.join(home, 'AppData', 'Roaming'), 'Cursor', 'logs');
  return p.join(home, '.config', 'Cursor', 'logs');
}

export function daemonLogCandidates(home, plat = platform, environment = process.env) {
  const p = plat === 'win32' ? path.win32 : path.posix;
  const roots = [];
  const custom = String(environment.MOLTEN_GLASS_DAEMON_DIR || '').trim();
  if (custom) {
    roots.push(custom);
    roots.push(p.join(custom, 'build-desktop'));
  }
  roots.push(p.join(home, '.grok', 'agent-host-daemon'));
  roots.push(p.join(home, '.grok', 'build-desktop'));
  roots.push(p.join(home, '.molten-glass'));
  return [...new Set(roots)].map((root) => p.join(root, 'daemon.log'));
}

function newestDirectories(root, count) {
  try {
    return fs.readdirSync(root, {withFileTypes: true})
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
      .reverse()
      .slice(0, count)
      .map((name) => path.join(root, name));
  } catch {
    return [];
  }
}

function collectLogs(directory, depth, found, matches) {
  if (depth > MAX_DEPTH) return;
  let entries;
  try { entries = fs.readdirSync(directory, {withFileTypes: true}); } catch { return; }
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      collectLogs(full, depth + 1, found, matches);
    } else if (entry.isFile() && entry.name.endsWith('.log') && matches(entry.name)) {
      try {
        const info = fs.statSync(full);
        found.push({file: full, mtimeMs: info.mtimeMs, size: info.size});
      } catch { /* raced with Cursor */ }
    }
  }
}

function collectNetworkLogs(directory, depth, found) {
  collectLogs(directory, depth, found, (name) => name.startsWith(LEGACY_LOG_PREFIX));
}

export function cursorNetworkLogFor(home, plat = platform, environment = process.env) {
  const found = [];
  for (const directory of newestDirectories(cursorLogsDirFor(home, plat, environment), MAX_LOG_DIRS)) {
    collectNetworkLogs(directory, 0, found);
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found[0]?.file || null;
}

function structuredLogCandidates(home, plat = platform, environment = process.env) {
  const found = [];
  for (const directory of newestDirectories(cursorLogsDirFor(home, plat, environment), MAX_LOG_DIRS)) {
    collectLogs(directory, 0, found, (name) => name.startsWith(STRUCTURED_LOG_PREFIX));
  }
  const unique = new Map();
  for (const entry of found) unique.set(entry.file, entry);
  return [...unique.values()]
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, MAX_STRUCTURED_FILES);
}

function readRange(file, offset, length) {
  if (length <= 0) return '';
  const buffer = Buffer.alloc(length);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, buffer, 0, length, offset);
  } finally {
    fs.closeSync(fd);
  }
  return buffer.toString('utf8');
}

function readHeadTail(file, headBytes, tailBytes) {
  let info;
  try { info = fs.statSync(file); } catch { return null; }
  if (!info.isFile()) return null;
  if (info.size <= headBytes + tailBytes) {
    return {head: readRange(file, 0, info.size), tail: '', updated: info.mtime.toISOString()};
  }
  let head = readRange(file, 0, headBytes);
  const tailStart = info.size - tailBytes;
  let tail = readRange(file, tailStart, tailBytes);
  // A tail that starts mid-line would show a partial record; drop it.
  const newline = tail.indexOf('\n');
  tail = newline >= 0 ? tail.slice(newline + 1) : '';
  if (head.length) head = head.replace(/\r$/, '');
  return {head, tail, updated: info.mtime.toISOString()};
}

function readTail(file) {
  let info;
  try { info = fs.statSync(file); } catch { return null; }
  if (!info.isFile()) return null;
  const start = Math.max(0, info.size - MAX_TAIL_BYTES);
  const length = info.size - start;
  let text = readRange(file, start, length);
  // A tail that starts mid-line would show a partial record; drop it.
  if (start > 0) {
    const newline = text.indexOf('\n');
    text = newline >= 0 ? text.slice(newline + 1) : '';
  }
  return {text, updated: info.mtime.toISOString()};
}

const REASONS = {
  server_force_all: {
    label: 'HTTP/1.1 · Grok Build 服务端强制',
    detail: 'Grok Build 服务端或桥接引擎下发了 http2Config=FORCE_ALL_DISABLED（GetServerConfig），客户端设置无法覆盖。这是服务端/桥接策略，不是桥接限制；如需 HTTP/2，请在控制台「请求协议选择」中选择「HTTP/2」，并重启引擎与 Grok Build。'
  },
  server_force_bidi: {
    label: 'HTTP/1.1 · 服务端禁用双向流',
    detail: 'Grok Build 服务端禁用了 HTTP/2 双向流，客户端因此回退到 HTTP/1.1。这是 Grok Build 的策略，不是桥接限制。'
  },
  client_disabled: {
    label: 'HTTP/1.1 · 客户端设置',
    detail: 'Grok Build 的启动设置或桥接「请求协议选择」写入了 cursor.general.disableHttp2 / disableHttp1SSE，客户端因此使用 HTTP/1.1 兼容模式。'
  },
  client_session_fallback: {
    label: 'HTTP/1.1 · 会话内回退',
    detail: 'HTTP/2 协商失败后，Grok Build 在本次会话内回退到 HTTP/1.1；重启 Grok Build 后可能重新尝试 HTTP/2。'
  }
};

// Builds the console-facing description for one transport observation.
// `protocol` uses Cursor's own names: http1_sse, http1_poll or http2.
export function describeTransport(protocol, reason, extra = {}) {
  let state;
  if (reason !== 'none' && REASONS[reason]) {
    state = {protocol, reason, ...REASONS[reason]};
  } else if (protocol === 'http2') {
    state = {
      protocol,
      reason,
      label: 'HTTP/2',
      detail: 'Grok Build 当前通过 HTTP/2 连接；控制台选择「HTTP/2」时引擎不再强制 HTTP/1.1，本地代理与引擎支持 h2 双向流。'
    };
  } else {
    state = {
      protocol,
      reason,
      label: protocol === 'http1_poll' ? 'HTTP/1.1 · 轮询' : 'HTTP/1.1',
      detail: 'Grok Build 当前使用 HTTP/1.1；桥接依赖该兼容模式让 AI 请求经过本地代理。'
    };
  }
  if (protocol === 'http1_poll' && state.label.startsWith('HTTP/1.1') && !state.label.includes('轮询')) {
    state.label = state.label.replace(/^HTTP\/1\.1/, 'HTTP/1.1 · 轮询');
  }
  return {...state, ...extra};
}

// ---- Cursor 3.34+ structured logs ----

export function parseStructuredNetworkLog(text) {
  let latest = null;
  for (const line of String(text || '').split('\n')) {
    if (!line.includes('Transports rebuilt')) continue;
    const brace = line.indexOf('{');
    if (brace < 0) continue;
    let parsed;
    try {
      parsed = JSON.parse(line.slice(brace));
    } catch {
      continue;
    }
    if (parsed?.message !== 'Transports rebuilt') continue;
    const metadata = parsed.metadata;
    if (!metadata || typeof metadata.mode !== 'string') continue;
    const timestamp = /^(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?)/.exec(line)?.[1] || '';
    const record = {
      protocol: metadata.mode,
      reason: typeof metadata.http1Reason === 'string' ? metadata.http1Reason : 'none',
      trigger: typeof metadata.trigger === 'string' ? metadata.trigger : '',
      timestamp
    };
    if (!latest || record.timestamp >= latest.timestamp) latest = record;
  }
  if (!latest) return null;
  return describeTransport(latest.protocol, latest.reason, {
    source: 'cursor-structured-log',
    trigger: latest.trigger || undefined,
    timestamp: latest.timestamp || undefined
  });
}

function structuredNetworkFor(home, plat, environment) {
  let best = null;
  for (const candidate of structuredLogCandidates(home, plat, environment)) {
    const slices = readHeadTail(candidate.file, STRUCTURED_HEAD_BYTES, MAX_TAIL_BYTES);
    if (!slices) continue;
    for (const text of [slices.tail, slices.head]) {
      const state = parseStructuredNetworkLog(text);
      if (!state) continue;
      const stamp = state.timestamp || slices.updated;
      if (!best || stamp >= best.stamp) best = {state, stamp};
      break;
    }
  }
  if (!best) return null;
  return {...best.state, updated: best.state.timestamp || best.stamp};
}

// ---- Cursor 3.34+ grok-agents daemon log ----

function lastStartedArgs(text) {
  const marker = 'started with [';
  const index = String(text || '').lastIndexOf(marker);
  if (index < 0) return null;
  const start = index + marker.length - 1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '[') depth += 1;
    else if (ch === ']') {
      depth -= 1;
      if (depth === 0) {
        try {
          const parsed = JSON.parse(text.slice(start, i + 1));
          return Array.isArray(parsed) ? parsed : null;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

// Reads the last `--http-compatibility` value from daemon.log startup lines.
// Absence of the flag is Grok Build's default HTTP/2.
export function daemonCompatibilityFromLog(text) {
  const args = lastStartedArgs(text);
  if (!args) return null;
  const index = args.indexOf('--http-compatibility');
  if (index < 0) return 'http2';
  const value = args[index + 1];
  if (value === 'http1.0' || value === 'http1.1' || value === 'http2') return value;
  return null;
}

export function parseDaemonNetworkLog(text) {
  const source = String(text || '');
  let protocol = null;
  let compatibility = null;
  let observed = null;
  for (const match of source.matchAll(/transport_?mode["']?\s*[:=]\s*["'](http2|http1_sse|http1_poll|websocket)["']/gi)) {
    observed = match[1];
  }
  const args = lastStartedArgs(source);
  if (args) {
    const index = args.indexOf('--http-compatibility');
    if (index < 0) {
      compatibility = 'http2';
      protocol = 'http2';
    } else {
      const value = args[index + 1];
      if (value === 'http1.0') {
        compatibility = 'http1.0';
        protocol = 'http1_poll';
      } else if (value === 'http1.1') {
        compatibility = 'http1.1';
        protocol = 'http1_sse';
      } else {
        compatibility = typeof value === 'string' ? value : '';
        protocol = 'http2';
      }
    }
  } else if (observed) {
    // No launch line in the readable slice: the last observed transport mode
    // is still better than reporting nothing.
    protocol = observed;
    compatibility = observed === 'http2' ? 'http2' : observed === 'http1_poll' ? 'http1.0' : 'http1.1';
  }
  if (!protocol) return null;
  const reason = protocol === 'http2' ? 'none' : 'client_disabled';
  const state = describeTransport(protocol, reason, {
    source: 'daemon-log',
    compatibility,
    observed: observed || undefined
  });
  if (observed && observed !== protocol) {
    state.detail += ` daemon 日志最近观测到的服务端 transportMode 为 ${observed}（来自响应头，仅作参考）。`;
  }
  return state;
}

function daemonNetworkFor(home, plat, environment) {
  for (const file of daemonLogCandidates(home, plat, environment)) {
    const slices = readHeadTail(file, DAEMON_HEAD_BYTES, DAEMON_TAIL_BYTES);
    if (!slices) continue;
    const text = slices.tail.includes('started with [')
      ? slices.tail
      : `${slices.head}\n${slices.tail}`;
    const state = parseDaemonNetworkLog(text);
    if (!state) continue;
    return {...state, updated: slices.updated};
  }
  return null;
}

// ---- Older Cursor Agent Host network log ----

const TRANSPORT = /transports rebuilt \([^)]*\):\s*\S+\s*->\s*(\S+),\s*http1 reason ([A-Za-z0-9_]+)/g;

export function parseCursorNetworkLog(text) {
  let last = null;
  for (const match of String(text || '').matchAll(TRANSPORT)) last = match;
  if (!last) return null;
  return describeTransport(last[1], last[2], {source: 'legacy-network-log'});
}

export function cursorNetworkFor(home, plat = platform, environment = process.env) {
  const structured = structuredNetworkFor(home, plat, environment);
  const daemon = daemonNetworkFor(home, plat, environment);
  if (daemon && structured) {
    if (daemon.protocol === structured.protocol) {
      // Both sources agree: keep the structured log's reason/trigger detail.
      return {...structured, daemonCompatibility: daemon.compatibility, observed: structured.observed || daemon.observed};
    }
    // The extension-host transport log can lag behind while its cached server
    // config refreshes; the grok-agents daemon args decide the transport used
    // by actual agent turns on 3.34+.
    return {
      ...daemon,
      detail: `${daemon.detail} 扩展宿主日志显示 ${structured.label}（可能仍是缓存的协议配置），以 grok-agents daemon 启动参数为准。`
    };
  }
  if (daemon) return daemon;
  if (structured) return structured;
  const file = cursorNetworkLogFor(home, plat, environment);
  if (!file) return null;
  const tail = readTail(file);
  if (!tail) return null;
  const parsed = parseCursorNetworkLog(tail.text);
  if (!parsed) return null;
  return {...parsed, updated: tail.updated};
}

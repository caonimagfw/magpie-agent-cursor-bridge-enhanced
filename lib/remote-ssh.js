import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {spawn} from 'node:child_process';
import {atomic} from './settings.js';
import platform from './platform.js';

// Standalone Agents Window (Molten) runs an agent host on the SSH server for
// Remote-SSH sessions. The host talks to Cursor from the remote machine and
// ignores the IDE setting `cursorAgentHost.remoteInferenceRoute`, so Magpie
// models picked in the local menu fail with "Unknown model ID". The bridge
// cannot change Cursor's binary, so it routes the remote host back through the
// local MITM proxy instead:
//   local bridge proxy <-- ssh -R -- remote 127.0.0.1:<port> <- remote host env
// The remote host gets the proxy/CA from its bash login profile (Molten runs
// every remote command through `bash --login`). The profile block is guarded
// by a loopback port probe so a stopped bridge never breaks official models.
export const DEFAULT_REMOTE_PORT = 18672;
export const REMOTE_MARKER_BEGIN = '# >>> magpie-cursor-bridge remote >>>';
export const REMOTE_MARKER_END = '# <<< magpie-cursor-bridge remote <<<';
export const REMOTE_DIR = '.magpie-cursor-bridge';
export const REMOTE_CA_NAME = 'ca.crt';
export const REMOTE_STATE_FILE = 'remote-ssh.json';
export const REMOTE_REQUEST_FILE = 'remote-ssh-request.json';
export const REMOTE_HOST_MAX = 64;
const HOST_PATTERN = /^[A-Za-z0-9._@:%[\]-]+$/;

export function validRemoteHost(host) {
  return typeof host === 'string' && host.length > 0 && host.length <= 256
    && !host.startsWith('-') && HOST_PATTERN.test(host);
}

export function validRemotePort(value) {
  const port = Number(value);
  return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : null;
}

export function normalizeRemoteSsh(input, strict = false) {
  const out = {hosts: [], port: DEFAULT_REMOTE_PORT};
  if (input === undefined || input === null || input === '') return out;
  if (typeof input !== 'object' || Array.isArray(input)) {
    if (strict) throw new Error('远程 SSH 设置格式无效');
    return out;
  }
  if (input.hosts !== undefined && input.hosts !== null && input.hosts !== '') {
    if (!Array.isArray(input.hosts)) {
      if (strict) throw new Error('远程 SSH 主机列表需为数组');
    } else {
      const seen = new Set();
      for (const item of input.hosts) {
        if (typeof item !== 'string') {
          if (strict) throw new Error('远程 SSH 主机名需为文本');
          continue;
        }
        const host = item.trim();
        if (!host) continue;
        if (!validRemoteHost(host)) {
          if (strict) throw new Error(`SSH 主机名格式无效：${host}`);
          continue;
        }
        if (seen.has(host)) continue;
        if (out.hosts.length >= REMOTE_HOST_MAX) {
          if (strict) throw new Error(`远程 SSH 主机最多 ${REMOTE_HOST_MAX} 台`);
          break;
        }
        seen.add(host);
        out.hosts.push(host);
      }
    }
  }
  if (input.port !== undefined && input.port !== null && input.port !== '') {
    const port = validRemotePort(input.port);
    if (port === null) {
      if (strict) throw new Error('远端代理端口需为 1024–65535 的整数');
    } else {
      out.port = port;
    }
  }
  return out;
}

function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function globRegExp(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`);
}

export function parseSshConfigHosts(text) {
  const hosts = [];
  const seen = new Set();
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^Host\s+(.+)$/i.exec(line);
    if (!match) continue;
    for (const token of match[1].trim().split(/\s+/)) {
      if (!token || token.startsWith('!') || /[*?]/.test(token)) continue;
      if (!validRemoteHost(token) || seen.has(token)) continue;
      seen.add(token);
      hosts.push(token);
    }
  }
  return hosts;
}

// Mirrors the portable parts of OpenSSH's Host parsing: `Include` with `~`
// expansion, relative paths and simple wildcards. Unreadable or cyclic files
// are skipped so a broken config never breaks the console.
export function sshConfigHosts({
  home = os.homedir(),
  file = path.join(home, '.ssh', 'config'),
  platformName = platform.platform,
  environment = process.env,
  readFileSync = fs.readFileSync,
  readdirSync = fs.readdirSync,
  realpathSync = fs.realpathSync
} = {}) {
  const p = platformName === 'win32' ? path.win32 : path.posix;
  const hosts = [];
  const seenHosts = new Set();
  const visited = new Set();
  const resolvePath = (value, base) => {
    const raw = String(value ?? '').trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
    if (!raw) return '';
    if (raw === '~') return home;
    if (raw.startsWith('~/') || raw.startsWith('~\\')) return p.join(home, raw.slice(2));
    if (raw.startsWith('~')) return raw; // another user's home is not ours to read
    return p.isAbsolute(raw) ? raw : p.resolve(p.dirname(base), raw);
  };
  const visit = (target, base) => {
    const resolved = resolvePath(target, base);
    if (!resolved) return;
    let files = [resolved];
    if (/[*?]/.test(p.basename(resolved))) {
      try {
        const dir = p.dirname(resolved);
        const pattern = globRegExp(p.basename(resolved));
        files = readdirSync(dir).filter((name) => pattern.test(name)).sort().map((name) => p.join(dir, name));
      } catch {
        files = [];
      }
    }
    for (const candidate of files) {
      let real = candidate;
      try { real = realpathSync(candidate); } catch { /* use the plain path for cycle detection */ }
      if (visited.has(real)) continue;
      visited.add(real);
      let text;
      try { text = readFileSync(candidate, 'utf8'); } catch { continue; }
      for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith('#')) continue;
        const include = /^Include\s+(.+)$/i.exec(line);
        if (include) {
          for (const token of include[1].trim().split(/\s+/)) visit(token, candidate);
          continue;
        }
        const match = /^Host\s+(.+)$/i.exec(line);
        if (!match) continue;
        for (const token of match[1].trim().split(/\s+/)) {
          if (!token || token.startsWith('!') || /[*?]/.test(token)) continue;
          if (!validRemoteHost(token) || seenHosts.has(token)) continue;
          seenHosts.add(token);
          hosts.push(token);
        }
      }
    }
  };
  visit(file, file);
  return hosts;
}

export function moltenHostsFileFor({home = os.homedir(), plat = platform.platform, environment = process.env} = {}) {
  return path.join(path.dirname(platform.cursorUserDirFor(home, plat, environment)), 'molten', 'ssh-hosts.json');
}

export function readMoltenHosts({home, plat, environment, file} = {}) {
  const target = file || moltenHostsFileFor({home, plat, environment});
  let data;
  try { data = JSON.parse(fs.readFileSync(target, 'utf8')); } catch { return []; }
  if (!Array.isArray(data)) return [];
  const out = [];
  const seen = new Set();
  for (const entry of data) {
    const host = typeof entry === 'string' ? entry : entry?.host;
    if (!validRemoteHost(host) || seen.has(host)) continue;
    seen.add(host);
    out.push(host);
  }
  return out;
}

export function discoverSshHosts({home = os.homedir(), plat = platform.platform, environment = process.env, sshFile, moltenFile} = {}) {
  const map = new Map();
  for (const name of sshConfigHosts({
    home,
    file: sshFile || path.join(home, '.ssh', 'config'),
    platformName: plat,
    environment
  })) {
    map.set(name, {name, sources: ['ssh-config']});
  }
  for (const name of readMoltenHosts({home, plat, environment, file: moltenFile})) {
    if (map.has(name)) map.get(name).sources.push('molten');
    else map.set(name, {name, sources: ['molten']});
  }
  return [...map.values()];
}

export function remoteEnvBlock({port = DEFAULT_REMOTE_PORT, dir = REMOTE_DIR} = {}) {
  const p = validRemotePort(port);
  if (p === null) throw new Error('invalid remote port');
  const ca = `$HOME/${dir}/${REMOTE_CA_NAME}`;
  return [
    REMOTE_MARKER_BEGIN,
    `if [ -n "\${BASH_VERSION:-}" ] && (exec 9<>/dev/tcp/127.0.0.1/${p}) 2>/dev/null; then`,
    `  export HTTPS_PROXY="http://127.0.0.1:${p}"`,
    `  export HTTP_PROXY="http://127.0.0.1:${p}"`,
    '  export NODE_USE_ENV_PROXY=1',
    `  export NODE_EXTRA_CA_CERTS="${ca}"`,
    '  export NO_PROXY="127.0.0.1,localhost,::1${NO_PROXY:+,$NO_PROXY}"',
    'fi',
    REMOTE_MARKER_END,
    ''
  ].join('\n');
}

function profileSelectionLines(create) {
  return [
    'target=',
    'for f in "$HOME/.bash_profile" "$HOME/.bash_login" "$HOME/.profile"; do',
    '  if [ -f "$f" ]; then target="$f"; break; fi',
    'done',
    ...create ? ['if [ -z "$target" ]; then target="$HOME/.bash_profile"; fi'] : []
  ];
}

function markerCountLines() {
  return [
    'if [ -f "$target" ]; then',
    '  bcount=$(awk -v b="$begin" \'$0==b{n++} END{print n+0}\' "$target")',
    '  ecount=$(awk -v e="$end" \'$0==e{n++} END{print n+0}\' "$target")',
    '  if [ "$bcount" != "$ecount" ]; then echo "corrupt bridge marker block in $target" >&2; exit 2; fi',
    'fi'
  ];
}

export function remoteInstallScript({port = DEFAULT_REMOTE_PORT, caPem, dir = REMOTE_DIR} = {}) {
  const p = validRemotePort(port);
  if (p === null) throw new Error('invalid remote port');
  if (typeof caPem !== 'string' || !caPem.trim()) throw new Error('bridge CA certificate is missing');
  const caLines = caPem.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trimEnd().split('\n');
  const block = remoteEnvBlock({port: p, dir}).replace(/\n$/, '').split('\n');
  return [
    'set -e',
    'umask 077',
    `begin=${shQuote(REMOTE_MARKER_BEGIN)}`,
    `end=${shQuote(REMOTE_MARKER_END)}`,
    `ca_dir="$HOME/${dir}"`,
    `ca_file="$ca_dir/${REMOTE_CA_NAME}"`,
    'mkdir -p "$ca_dir"',
    'cat > "$ca_file.tmp" <<\'MAGPIE_CA_CERT\'',
    ...caLines,
    'MAGPIE_CA_CERT',
    'chmod 600 "$ca_file.tmp"',
    'mv -f "$ca_file.tmp" "$ca_file"',
    ...profileSelectionLines(true),
    ...markerCountLines(),
    'dir=$(dirname "$target")',
    'tmp=$(mktemp "$dir/.magpie-bridge-profile.XXXXXX") || exit 1',
    'trap \'rm -f "$tmp"\' EXIT',
    'if [ -f "$target" ]; then',
    '  awk -v b="$begin" -v e="$end" \'$0==b{skip=1;next} $0==e{skip=0;next} !skip{print}\' "$target" > "$tmp"',
    'fi',
    'cat >> "$tmp" <<\'MAGPIE_BRIDGE_BLOCK\'',
    ...block,
    'MAGPIE_BRIDGE_BLOCK',
    'if [ -f "$target" ]; then',
    '  mode=$(stat -c %a "$target" 2>/dev/null || stat -f %Lp "$target" 2>/dev/null || true)',
    '  if [ -n "$mode" ]; then chmod "$mode" "$tmp" 2>/dev/null || true; fi',
    'fi',
    'if [ -L "$target" ]; then cat "$tmp" > "$target"; else mv -f "$tmp" "$target"; fi',
    ''
  ].join('\n');
}

export function remoteRemoveScript({dir = REMOTE_DIR} = {}) {
  return [
    'set -e',
    'umask 077',
    `begin=${shQuote(REMOTE_MARKER_BEGIN)}`,
    `end=${shQuote(REMOTE_MARKER_END)}`,
    ...profileSelectionLines(false),
    ...markerCountLines(),
    'if [ -n "$target" ] && [ -f "$target" ]; then',
    '  dir=$(dirname "$target")',
    '  tmp=$(mktemp "$dir/.magpie-bridge-profile.XXXXXX") || exit 1',
    '  trap \'rm -f "$tmp"\' EXIT',
    '  awk -v b="$begin" -v e="$end" \'$0==b{skip=1;next} $0==e{skip=0;next} !skip{print}\' "$target" > "$tmp"',
    '  if grep -q \'[^[:space:]]\' "$tmp"; then',
    '    if [ -L "$target" ]; then cat "$tmp" > "$target"; else mv -f "$tmp" "$target"; fi',
    '  else',
    '    if [ -L "$target" ]; then : > "$target"; else rm -f "$target"; fi',
    '  fi',
    'fi',
    `rm -f "$HOME/${dir}/${REMOTE_CA_NAME}"`,
    `rmdir "$HOME/${dir}" 2>/dev/null || true`,
    ''
  ].join('\n');
}

export function proxyPort(proxy) {
  if (typeof proxy !== 'string' || !proxy) return null;
  try {
    const url = new URL(proxy);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return null;
    return validRemotePort(url.port);
  } catch {
    return null;
  }
}

export function tunnelArgs({host, localPort, remotePort}) {
  if (!validRemoteHost(host)) throw new Error('invalid ssh host');
  const remote = validRemotePort(remotePort);
  const local = validRemotePort(localPort);
  if (remote === null || local === null) throw new Error('invalid remote tunnel port');
  return [
    '-N', '-T',
    '-o', 'BatchMode=yes',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'ConnectTimeout=10',
    '-R', `127.0.0.1:${remote}:127.0.0.1:${local}`,
    '--', host
  ];
}

export function remoteScriptArgs({host}) {
  if (!validRemoteHost(host)) throw new Error('invalid ssh host');
  return ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '--', host, 'sh', '-s'];
}

function trimError(value, limit = 320) {
  const lines = String(value || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const useful = lines.filter((line) => !/^debug\d:/.test(line)
    && !line.startsWith('Authenticated to ')
    && !line.startsWith('Transferred:')
    && !line.startsWith('Bytes per second:'));
  const text = (useful.length ? useful.slice(-2) : lines.slice(-2)).join('; ') || String(value || '').trim();
  return text.length > limit ? text.slice(0, limit) : text;
}

function describeSshFailure({stderr, error, code, signal}) {
  const detail = trimError(stderr) || trimError(error);
  if (detail) return detail;
  if (typeof code === 'number') return `ssh exited with code ${code}`;
  if (signal) return `ssh stopped by ${signal}`;
  return 'ssh failed';
}

function defaultRunSsh({ssh, host, script, timeoutMs = 15000}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(ssh, remoteScriptArgs({host}), {stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true});
    } catch (error) {
      resolve({code: null, stdout: '', stderr: '', error: String(error?.message || error)});
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch { /* already exited */ }
    }, timeoutMs);
    child.stdout?.setEncoding?.('utf8');
    child.stderr?.setEncoding?.('utf8');
    child.stdout?.on?.('data', (chunk) => { stdout = (stdout + chunk).slice(-64 * 1024); });
    child.stderr?.on?.('data', (chunk) => { stderr = (stderr + chunk).slice(-64 * 1024); });
    child.once?.('error', (error) => finish({code: null, stdout, stderr, error: String(error?.message || error)}));
    child.once?.('close', (code, signal) => finish({
      code: typeof code === 'number' ? code : null,
      stdout,
      stderr,
      error: timedOut ? 'ssh timed out' : (signal ? `ssh stopped by ${signal}` : null)
    }));
    try {
      child.stdin?.on?.('error', () => {});
      child.stdin?.end?.(script);
    } catch { /* reported through close/error */ }
  });
}

function compactRemoteState(data) {
  const hosts = {};
  if (data && typeof data === 'object' && data.hosts && typeof data.hosts === 'object') {
    for (const [host, value] of Object.entries(data.hosts)) {
      if (!validRemoteHost(host) || !value || typeof value !== 'object') continue;
      hosts[host] = {
        caHash: typeof value.caHash === 'string' ? value.caHash : null,
        remotePort: validRemotePort(value.remotePort),
        synced: value.synced === true,
        syncedAt: typeof value.syncedAt === 'string' ? value.syncedAt : null,
        cleanupError: typeof value.cleanupError === 'string' ? value.cleanupError : null
      };
    }
  }
  return {version: 1, hosts};
}

export function readRemoteState(root) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(root, REMOTE_STATE_FILE), 'utf8'));
    return data && typeof data === 'object' && data.hosts && typeof data.hosts === 'object'
      ? data
      : {version: 1, hosts: {}};
  } catch {
    return {version: 1, hosts: {}};
  }
}

export function createRemoteSshManager({
  root,
  home = os.homedir(),
  plat = platform.platform,
  environment = process.env,
  caFile = path.join(root, 'data', 'ca', 'ca.crt'),
  stateFile = path.join(root, REMOTE_STATE_FILE),
  requestFile = path.join(root, REMOTE_REQUEST_FILE),
  sshPath = null,
  findSsh = () => platform.findExecutable(['ssh'], {plat, environment}),
  spawnProcess = spawn,
  runSsh = defaultRunSsh,
  now = () => Date.now(),
  log = (message) => console.log(message),
  errorLog = (message) => console.error(message),
  retryBaseMs = 5000,
  retryMaxMs = 60000,
  syncRetryBaseMs = 5000,
  syncRetryMaxMs = 60000,
  manageExit = false
} = {}) {
  const runtime = new Map();
  let persisted;
  try {
    persisted = compactRemoteState(JSON.parse(fs.readFileSync(stateFile, 'utf8')));
  } catch {
    persisted = {version: 1, hosts: {}};
  }
  let enabledSet = new Set();
  let currentPort = DEFAULT_REMOTE_PORT;
  let currentCaHash = null;
  let lastStateSignature = '';
  let stopped = false;

  const resolveSsh = () => {
    if (sshPath) return sshPath;
    try { return findSsh(); } catch { return null; }
  };
  const recordFor = (host) => {
    let record = runtime.get(host);
    if (!record) {
      record = {
        host,
        child: null,
        stoppingChild: null,
        pid: null,
        tunnelTarget: null,
        tunnelRemotePort: null,
        tunnelState: 'stopped',
        tunnelError: null,
        tunnelNextAt: 0,
        tunnelBackoff: 0,
        syncRunning: false,
        syncError: null,
        syncNextAt: 0,
        syncBackoff: 0,
        cleanupRunning: false,
        cleanupError: null,
        cleanupAttempted: false
      };
      runtime.set(host, record);
    }
    return record;
  };
  const persistedFor = (host) => {
    let entry = persisted.hosts[host];
    if (!entry) {
      entry = {caHash: null, remotePort: null, synced: false, syncedAt: null, cleanupError: null};
      persisted.hosts[host] = entry;
    }
    return entry;
  };
  const stopTunnel = (record) => {
    const child = record.child;
    record.child = null;
    record.pid = null;
    record.tunnelTarget = null;
    record.tunnelRemotePort = null;
    record.tunnelError = null;
    record.tunnelState = 'stopped';
    if (child) {
      record.stoppingChild = child;
      try { child.kill(); } catch { /* already gone */ }
    }
  };

  const stateSnapshot = () => {
    const hosts = {};
    const names = new Set([...runtime.keys(), ...Object.keys(persisted.hosts || {})]);
    for (const host of names) {
      const enabled = enabledSet.has(host);
      const record = runtime.get(host);
      const store = persisted.hosts[host];
      const hasError = record?.tunnelError || record?.syncError || record?.cleanupError || store?.cleanupError;
      if (!enabled && !hasError && !store?.synced && !store?.caHash) continue;
      const syncOk = !!store?.synced && store.caHash === currentCaHash && store.remotePort === currentPort;
      hosts[host] = {
        enabled,
        status: !enabled ? 'stopped' : (record?.tunnelState || 'waiting'),
        pid: record?.pid ?? null,
        target: record?.tunnelTarget ?? null,
        tunnelError: record?.tunnelError ?? null,
        remotePort: currentPort,
        synced: syncOk,
        syncedAt: store?.syncedAt ?? null,
        syncStatus: record?.syncRunning ? 'running' : (record?.syncError ? 'error' : (syncOk ? 'ok' : 'pending')),
        syncError: record?.syncError ?? null,
        cleanupError: record?.cleanupError ?? store?.cleanupError ?? null
      };
    }
    return hosts;
  };
  const persistState = (force = false) => {
    const hosts = stateSnapshot();
    const signature = JSON.stringify(hosts);
    if (!force && signature === lastStateSignature) return;
    lastStateSignature = signature;
    try {
      fs.mkdirSync(path.dirname(stateFile), {recursive: true, mode: 0o700});
      atomic(stateFile, `${JSON.stringify({version: 1, updated: new Date(now()).toISOString(), hosts}, null, 2)}\n`, {mode: 0o600});
    } catch (error) {
      errorLog(`remote ssh state write failed: ${error.message}`);
    }
  };

  const startTunnel = (record, host, localPort, remotePort, target) => {
    const ssh = resolveSsh();
    if (!ssh) {
      record.tunnelState = 'error';
      record.tunnelError = '未找到 ssh 客户端';
      record.tunnelNextAt = now() + retryMaxMs;
      return;
    }
    let child;
    try {
      child = spawnProcess(ssh, tunnelArgs({host, localPort, remotePort}), {stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true});
    } catch (error) {
      record.tunnelState = 'error';
      record.tunnelError = String(error?.message || error).slice(0, 320);
      record.tunnelBackoff = record.tunnelBackoff ? Math.min(retryMaxMs, Math.max(retryBaseMs, record.tunnelBackoff * 2)) : retryBaseMs;
      record.tunnelNextAt = now() + record.tunnelBackoff;
      return;
    }
    let stderr = '';
    record.child = child;
    record.pid = child.pid ?? null;
    record.tunnelTarget = target;
    record.tunnelRemotePort = remotePort;
    record.tunnelState = 'starting';
    record.tunnelError = null;
    const onData = (chunk) => { stderr = (stderr + String(chunk)).slice(-4096); };
    child.stderr?.setEncoding?.('utf8');
    child.stderr?.on?.('data', onData);
    let settled = false;
    const settle = (result) => {
      if (settled) return;
      settled = true;
      if (record.stoppingChild === child) {
        record.stoppingChild = null;
        return;
      }
      if (record.child !== child) return;
      record.child = null;
      record.pid = null;
      record.tunnelTarget = null;
      record.tunnelRemotePort = null;
      record.tunnelState = 'error';
      record.tunnelError = describeSshFailure(result);
      record.tunnelBackoff = record.tunnelBackoff ? Math.min(retryMaxMs, Math.max(retryBaseMs, record.tunnelBackoff * 2)) : retryBaseMs;
      record.tunnelNextAt = now() + record.tunnelBackoff;
      errorLog(`remote ssh tunnel ${host} failed: ${record.tunnelError}`);
      persistState();
    };
    child.once?.('error', (error) => settle({stderr, error: String(error?.message || error), code: null, signal: null}));
    child.once?.('exit', (code, signal) => settle({stderr, error: null, code, signal}));
    child.once?.('spawn', () => {
      if (record.child !== child) return;
      record.tunnelState = 'running';
      record.tunnelError = null;
      record.tunnelBackoff = 0;
      record.tunnelNextAt = 0;
      persistState();
    });
  };

  const runSync = async (record, host, port, caPem, caHash) => {
    record.syncRunning = true;
    record.syncError = null;
    persistState();
    try {
      const ssh = resolveSsh();
      if (!ssh) throw new Error('未找到 ssh 客户端');
      const result = await runSsh({ssh, host, script: remoteInstallScript({port, caPem}), timeoutMs: 20000});
      if (result?.code !== 0) {
        throw new Error(describeSshFailure({stderr: result?.stderr, error: result?.error, code: result?.code, signal: result?.signal}));
      }
      const entry = persistedFor(host);
      entry.caHash = caHash;
      entry.remotePort = port;
      entry.synced = true;
      entry.syncedAt = new Date(now()).toISOString();
      entry.cleanupError = null;
      record.syncError = null;
      record.syncBackoff = 0;
      record.syncNextAt = 0;
      log(`remote ssh profile synced: ${host} (port ${port})`);
    } catch (error) {
      const message = String(error?.message || error).slice(0, 320);
      if (record.syncError !== message) errorLog(`remote ssh sync ${host} failed: ${message}`);
      record.syncError = message;
      record.syncBackoff = record.syncBackoff ? Math.min(syncRetryMaxMs, Math.max(syncRetryBaseMs, record.syncBackoff * 2)) : syncRetryBaseMs;
      record.syncNextAt = now() + record.syncBackoff;
    } finally {
      record.syncRunning = false;
      persistState();
    }
  };

  const runCleanup = async (record, host) => {
    record.cleanupRunning = true;
    record.cleanupAttempted = true;
    record.cleanupError = null;
    persistState();
    try {
      const ssh = resolveSsh();
      if (!ssh) throw new Error('未找到 ssh 客户端');
      const result = await runSsh({ssh, host, script: remoteRemoveScript(), timeoutMs: 15000});
      if (result?.code !== 0) {
        throw new Error(describeSshFailure({stderr: result?.stderr, error: result?.error, code: result?.code, signal: result?.signal}));
      }
      record.cleanupError = null;
      if (!enabledSet.has(host)) {
        delete persisted.hosts[host];
        runtime.delete(host);
      } else {
        // The user re-enabled the host while cleanup was in flight. Keep the
        // record alive; the next pass resynchronises the remote profile.
        const entry = persistedFor(host);
        entry.caHash = null;
        entry.remotePort = null;
        entry.synced = false;
        entry.syncedAt = null;
        entry.cleanupError = null;
      }
      log(`remote ssh profile removed: ${host}`);
    } catch (error) {
      const message = String(error?.message || error).slice(0, 320);
      if (record.cleanupError !== message) errorLog(`remote ssh cleanup ${host} failed: ${message}`);
      record.cleanupError = message;
      const entry = persistedFor(host);
      entry.cleanupError = message;
    } finally {
      record.cleanupRunning = false;
      persistState();
    }
  };

  const consumeRequests = () => {
    if (!requestFile) return;
    let requests;
    try {
      const text = fs.readFileSync(requestFile, 'utf8');
      fs.unlinkSync(requestFile);
      const parsed = JSON.parse(text);
      requests = Array.isArray(parsed) ? parsed : [parsed];
    } catch { return; }
    for (const request of requests) {
      if (!request || typeof request !== 'object' || request.action !== 'resync') continue;
      const host = request.host;
      const targets = host === '*' ? [...enabledSet] : (validRemoteHost(host) ? [host] : []);
      for (const target of targets) {
        if (!enabledSet.has(target)) continue;
        const store = persisted.hosts[target];
        if (store) {
          store.caHash = null;
          store.remotePort = null;
          store.synced = false;
          store.cleanupError = null;
        }
        const record = recordFor(target);
        record.syncError = null;
        record.syncNextAt = 0;
        record.syncBackoff = 0;
        log(`remote ssh resync requested: ${target}`);
      }
    }
  };

  const reconcile = ({settings = null, proxy = null, enabledHosts = null} = {}) => {
    if (stopped) return;
    const remote = normalizeRemoteSsh(settings?.remoteSsh);
    enabledSet = new Set(Array.isArray(enabledHosts) ? enabledHosts.filter(validRemoteHost) : remote.hosts);
    currentPort = remote.port;
    consumeRequests();
    let caPem = null;
    let caError = null;
    try { caPem = fs.readFileSync(caFile, 'utf8'); } catch { caError = '桥接 CA 证书尚未生成'; }
    currentCaHash = caPem === null ? null : crypto.createHash('sha256').update(caPem).digest('hex').slice(0, 16);
    const localPort = proxyPort(proxy);
    const proxyInvalid = !!proxy && localPort === null;

    for (const host of [...runtime.keys()]) {
      if (!enabledSet.has(host)) {
        const record = recordFor(host);
        if (record.child) stopTunnel(record);
        const store = persisted.hosts[host];
        if ((store?.synced || store?.caHash) && !record.cleanupRunning && !record.cleanupAttempted) {
          void runCleanup(record, host);
        } else if (!store && !record.cleanupRunning) {
          runtime.delete(host);
        }
      }
    }
    for (const host of Object.keys(persisted.hosts)) {
      if (!enabledSet.has(host) && !runtime.has(host)) {
        const record = recordFor(host);
        const store = persisted.hosts[host];
        if ((store.synced || store.caHash) && !record.cleanupRunning && !record.cleanupAttempted) {
          void runCleanup(record, host);
        } else if (!store.cleanupError && !record.cleanupRunning) {
          delete persisted.hosts[host];
          runtime.delete(host);
        }
      }
    }

    for (const host of enabledSet) {
      const record = recordFor(host);
      record.cleanupAttempted = false;
      if (record.cleanupRunning) continue;
      const store = persisted.hosts[host];
      if (store?.cleanupError && !record.cleanupRunning) {
        delete persisted.hosts[host];
        record.cleanupError = null;
      }
      if (!proxy) {
        if (record.child) stopTunnel(record);
        record.tunnelState = 'waiting';
        record.tunnelError = null;
      } else if (proxyInvalid) {
        if (record.child) stopTunnel(record);
        record.tunnelState = 'error';
        record.tunnelError = '本机桥接代理地址无效';
      } else {
        if (record.child && (record.tunnelTarget !== proxy || record.tunnelRemotePort !== currentPort)) {
          stopTunnel(record);
          record.tunnelNextAt = 0;
          record.tunnelBackoff = 0;
        }
        if (!record.child && now() >= record.tunnelNextAt) {
          startTunnel(record, host, localPort, currentPort, proxy);
        }
      }
      const needsSync = !store?.synced || store.caHash !== currentCaHash || store.remotePort !== currentPort;
      if (needsSync && !record.syncRunning) {
        if (caPem === null) {
          if (record.syncError !== caError) {
            record.syncError = caError;
            errorLog(`remote ssh sync ${host} skipped: ${caError}`);
          }
        } else if (now() >= record.syncNextAt) {
          void runSync(record, host, currentPort, caPem, currentCaHash);
        }
      } else if (!needsSync && record.syncError) {
        record.syncError = null;
      }
    }
    for (const host of [...runtime.keys()]) {
      if (!enabledSet.has(host) && !runtime.get(host)?.child && !persisted.hosts[host] && !runtime.get(host)?.cleanupError) {
        runtime.delete(host);
      }
    }
    persistState();
  };

  const shutdown = () => {
    stopped = true;
    for (const record of runtime.values()) {
      if (record.child) stopTunnel(record);
      record.tunnelState = 'stopped';
    }
    persistState(true);
  };

  const killChildren = () => {
    for (const record of runtime.values()) {
      try { record.child?.kill?.(); } catch { /* exiting */ }
    }
  };
  if (manageExit) process.once('exit', killChildren);

  return {reconcile, shutdown, readState: () => readRemoteState(root), _persisted: persisted};
}

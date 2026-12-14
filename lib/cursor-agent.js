import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import platform from './platform.js';
import {cursorAgentCompatibility} from './compatibility.js';
import {atomic, document, protocolFromSettings} from './settings.js';
import {daemonLogCandidates, daemonCompatibilityFromLog} from './cursor-network.js';
import {windowsLaunchEntryStatus} from './windows-launch.js';

// cursor-agent is the CLI sibling of the Cursor IDE. It does not read the IDE's
// settings.json, so the bridge cannot route it with http.proxy; the only
// injection point is the HTTPS_PROXY environment variable. This module owns the
// two artifacts that make that injection durable:
//
//   agent-env        a tiny shell/CMD file the supervisor rewrites whenever the
//                    proxy port changes (and removes when the bridge stops);
//   cursor-agent-bridge
//                    a wrapper that sources agent-env and then execs the real
//                    cursor-agent. The official binary is never modified, so an
//                    upgrade or `cursor-agent login` keeps working unchanged.
//
// The wrapper name is deliberately different from `cursor-agent`: exec-ing the
// same name would resolve to the wrapper again and recurse.
export const ENV_FILE = 'agent-env';
export const ENV_FILE_WIN = 'agent-env.cmd';
export const WRAPPER_NAME = 'cursor-agent-bridge';
export const ENTRY_NAME = 'cursor-agent';
export const ENTRY_BACKUP = 'cursor-agent-official';
// Only files that carry this marker are ever overwritten or deleted.
export const MARKER = '# Managed by Cursor Bridge';
// Shell hooks use their own begin/end markers so the block can be replaced or
// removed without touching anything else in the user's rc file.
export const HOOK_BEGIN = '# >>> cursor-bridge >>>';
export const HOOK_END = '# <<< cursor-bridge <<<';
// The Agents Window hook has a separate marker: it must survive the CLI
// takeover switch, which removes only the block above.
export const ENV_HOOK_BEGIN = '# >>> cursor-bridge agents-window >>>';
export const ENV_HOOK_END = '# <<< cursor-bridge agents-window <<<';

const joinFor = (plat) => (plat === 'win32' ? path.win32 : path.posix);
const isWin = (plat) => plat === 'win32';

function quotePosix(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

export function envFileFor(root, plat = platform.platform) {
  return joinFor(plat).join(root, isWin(plat) ? ENV_FILE_WIN : ENV_FILE);
}

// A POSIX env file is sourced by the wrapper; a Windows one is CALLed. Both
// only export what the supervisor actually knows: writing NODE_EXTRA_CA_CERTS
// before the CA exists would make Node refuse to start at all.
export function envText({proxy, caPath} = {}, plat = platform.platform) {
  const lines = [];
  if (!proxy) return '';
  if (isWin(plat)) {
    lines.push(`set "HTTPS_PROXY=${proxy}"`);
    if (caPath) lines.push(`set "NODE_EXTRA_CA_CERTS=${caPath}"`);
    lines.push('set "NODE_USE_ENV_PROXY=1"');
  } else {
    lines.push(`export HTTPS_PROXY=${quotePosix(proxy)}`);
    if (caPath) lines.push(`export NODE_EXTRA_CA_CERTS=${quotePosix(caPath)}`);
    lines.push('export NODE_USE_ENV_PROXY=1');
  }
  return `${lines.join('\n')}\n`;
}

export function writeAgentEnv(root, {proxy, caPath} = {}, plat = platform.platform) {
  const file = envFileFor(root, plat);
  const text = envText({proxy, caPath}, plat);
  if (!text) {
    removeAgentEnv(root, plat);
    return null;
  }
  fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
  // The supervisor calls this every few seconds to follow the proxy port; an
  // identical content would only churn the mtime (and any file watcher).
  try {
    if (fs.readFileSync(file, 'utf8') === text) return file;
  } catch { /* missing file: write it below */ }
  // The Windows launcher reads this file at every start; an atomic replace
  // prevents it from parsing a half-written `set` line during a port switch.
  atomic(file, text, {mode: 0o600});
  return file;
}

export function removeAgentEnv(root, plat = platform.platform) {
  try { fs.rmSync(envFileFor(root, plat), {force: true}); } catch { /* already gone */ }
}

// The wrapper is generated at runtime rather than shipped: stage() excludes
// bin/ from the release payload, and the env file path belongs to the install
// root, which is only known once the supervisor is running.
export function wrapperDirFor(root, home = os.homedir(), plat = platform.platform, environment = process.env) {
  const p = joinFor(plat);
  if (isWin(plat)) return p.join(root, 'bin');
  // ~/.local/bin is the convention both Cursor and most CLI installers use;
  // only prefer it when it is already on PATH, otherwise the link would be
  // invisible to the user's shell.
  const localBin = p.join(home, '.local', 'bin');
  const dirs = String(environment.PATH || '').split(p.delimiter).map((dir) => p.normalize(dir)).filter(Boolean);
  return dirs.includes(p.normalize(localBin)) ? localBin : p.join(root, 'bin');
}

export function wrapperPathFor(root, home = os.homedir(), plat = platform.platform, environment = process.env) {
  const p = joinFor(plat);
  return p.join(wrapperDirFor(root, home, plat, environment), isWin(plat) ? `${WRAPPER_NAME}.cmd` : WRAPPER_NAME);
}

function samePath(left, right, plat) {
  const p = joinFor(plat);
  const a = p.normalize(String(left || ''));
  const b = p.normalize(String(right || ''));
  return isWin(plat) ? a.toLowerCase() === b.toLowerCase() : a === b;
}

// setup decides where to install the wrapper from the PATH it inherits, while
// launchd/systemd and Magpie start with a minimal PATH. The same bridge can
// therefore compute different wrapper paths in different processes, so
// identity must come from the files on disk, not from the caller's PATH.
export function wrapperCandidatesFor(root, home = os.homedir(), plat = platform.platform) {
  const p = joinFor(plat);
  if (isWin(plat)) return [p.join(root, 'bin', `${WRAPPER_NAME}.cmd`)];
  return [
    p.join(home, '.local', 'bin', WRAPPER_NAME),
    p.join(root, 'bin', WRAPPER_NAME)
  ];
}

export function installedWrapperFor(root, home = os.homedir(), plat = platform.platform) {
  return wrapperCandidatesFor(root, home, plat).find((candidate) => readMarker(candidate)) || null;
}

// A path counts as ours when the file carries the marker, or when the file is
// gone but sits where setup installs it (another caller may name the other
// candidate). A file the user created themselves is never ours.
export function isBridgeWrapper(file, {root, home = os.homedir(), plat = platform.platform} = {}) {
  if (!file || typeof file !== 'string') return false;
  if (readMarker(file)) return true;
  try { fs.statSync(file); return false; } catch { /* missing file */ }
  return wrapperCandidatesFor(root, home, plat).some((candidate) => samePath(candidate, file, plat));
}

export function wrapperText({root, plat = platform.platform}) {
  const envFile = envFileFor(root, plat);
  if (isWin(plat)) {
    // CRLF keeps cmd.exe from mis-parsing the marker comment.
    return `@echo off\r\nrem ${MARKER.slice(2)}\r\nif exist "${envFile}" call "${envFile}"\r\ncursor-agent %*\r\n`;
  }
  return `#!/bin/sh\n${MARKER}\nENV_FILE=${quotePosix(envFile)}\n[ -f "$ENV_FILE" ] && . "$ENV_FILE"\nexec cursor-agent "$@"\n`;
}

function readMarker(file) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    // POSIX wrappers carry the "# Managed by..." marker. cmd.exe cannot parse
    // a leading "#", so the Windows wrapper stores the same text after `rem`.
    // Both spellings must count as ours, otherwise Windows never recognises
    // (or removes) a wrapper it created itself.
    return text.includes(MARKER) || text.includes(`rem ${MARKER.slice(2)}`);
  } catch { return false; }
}

// A same-name shell function is the only way to make plain `cursor-agent`
// pick up the proxy without replacing the official binary: `command
// cursor-agent` bypasses the function and calls the real executable. It only
// applies to interactive shells, which is exactly where a user types the CLI;
// scripts and IDE integrations keep their own environment.
export function shellConfigFor({home = os.homedir(), plat = platform.platform, environment = process.env} = {}) {
  if (isWin(plat)) return null;
  const p = joinFor(plat);
  const shell = String(environment.SHELL || '');
  if (shell.endsWith('/bash')) return p.join(home, '.bashrc');
  // fish has different function syntax; do not write a POSIX block into it.
  if (shell.endsWith('/fish')) return null;
  const dir = environment.ZDOTDIR ? p.join(environment.ZDOTDIR) : home;
  const zshrc = p.join(dir, '.zshrc');
  // setup also runs from a service/launcher where SHELL is unset; prefer an
  // rc file that already exists instead of creating a zshrc for a bash user.
  if (!shell) {
    const bashrc = p.join(home, '.bashrc');
    try { if (!fs.existsSync(zshrc) && fs.existsSync(bashrc)) return bashrc; } catch { /* fall through */ }
  }
  return zshrc;
}

export function shellHookText({root, home = os.homedir(), plat = platform.platform, environment = process.env} = {}) {
  const envFile = envFileFor(root, plat);
  return [
    HOOK_BEGIN,
    '# Managed by Cursor Bridge: route cursor-agent through the local bridge.',
    'cursor-agent() {',
    `  ENV_FILE=${quotePosix(envFile)}`,
    '  [ -f "$ENV_FILE" ] && . "$ENV_FILE"',
    '  command cursor-agent "$@"',
    '}',
    HOOK_END
  ].join('\n');
}

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Marker lines own the whole comment line. Matching them as raw substrings
// would let a user comment that merely quotes a marker pair with the block,
// and the rewrite would then span (and delete) their own content.
function withoutBlock(text, begin, end) {
  const pattern = new RegExp(`(?:^|\\n)[ \\t\\uFEFF]*${escapeRegExp(begin)}[ \\t]*\\r?\\n(?:[\\s\\S]*?\\r?\\n)?[ \\t]*${escapeRegExp(end)}[ \\t]*(?:\\r?\\n|$)`, 'g');
  return String(text || '').replace(pattern, '\n');
}

function withoutHook(text) {
  return withoutBlock(text, HOOK_BEGIN, HOOK_END);
}

// rc files are user-owned: the atomic replace keeps the mode an existing file
// already has, creates a new one 0644 (trimmed by the umask), keeps a symlink
// intact, and still works in a read-only directory with a writable rc file.
function writeRc(target, text) {
  atomic(target, text, {mode: 0o644, keepMode: true, followSymlinks: true, inPlaceFallback: true});
}

// A hand-edited rc file can leave a marker orphaned, duplicated or reversed.
// The rewrite can only locate the block by its marker lines, so in those files
// it would match across the user's own content (or append a second block).
// Classify the pair before any write: only "none" and "complete" are safe.
function hookStructure(text, begin, end) {
  const lines = String(text || '').split('\n').map((line) => line.trim());
  const count = (marker) => lines.filter((line) => line === marker).length;
  const begins = count(begin);
  const ends = count(end);
  if (!begins && !ends) return 'none';
  if (begins === 1 && ends === 1 && lines.indexOf(begin) < lines.indexOf(end)) return 'complete';
  return 'corrupt';
}

export function shellHookStatus({home = os.homedir(), plat = platform.platform, environment = process.env, file = null} = {}) {
  const target = file || shellConfigFor({home, plat, environment});
  if (!target) return {supported: false, path: null, installed: false};
  let text = '';
  try { text = fs.readFileSync(target, 'utf8'); } catch { /* rc file may not exist yet */ }
  const structure = hookStructure(text, HOOK_BEGIN, HOOK_END);
  if (structure === 'corrupt') return {supported: true, path: target, installed: false, reason: 'corrupt'};
  return {supported: true, path: target, installed: structure === 'complete'};
}

export function installShellHook({root, home = os.homedir(), plat = platform.platform, environment = process.env, file = null} = {}) {
  const target = file || shellConfigFor({home, plat, environment});
  if (!target) return {supported: false, path: null, installed: false};
  let current = '';
  try { current = fs.readFileSync(target, 'utf8'); } catch { /* create it below */ }
  const structure = hookStructure(current, HOOK_BEGIN, HOOK_END);
  if (structure === 'corrupt') {
    return {supported: true, path: target, installed: false, changed: false, reason: 'corrupt'};
  }
  // Refuse a "complete" classification the rewrite cannot locate: appending
  // would leave a second block behind and the next remove would span both.
  const stripped = withoutHook(current);
  if (structure === 'complete' && stripped === current) {
    return {supported: true, path: target, installed: false, changed: false, reason: 'corrupt'};
  }
  // Replacing an existing block makes the switch idempotent and lets an
  // upgrade refresh the env path without duplicating the function.
  const base = stripped.replace(/\n+$/, '');
  const next = `${base ? `${base}\n\n` : ''}${shellHookText({root, plat, environment})}\n`;
  // The supervisor calls this on every start; rewriting an identical rc file
  // would change its mtime for no reason.
  if (next === current) return {supported: true, path: target, installed: true, changed: false};
  writeRc(target, next);
  return {supported: true, path: target, installed: true, changed: true};
}

export function removeShellHook({home = os.homedir(), plat = platform.platform, environment = process.env, file = null} = {}) {
  const target = file || shellConfigFor({home, plat, environment});
  if (!target) return {supported: false, path: null, removed: false};
  let current;
  try { current = fs.readFileSync(target, 'utf8'); } catch { return {supported: true, path: target, removed: false}; }
  const structure = hookStructure(current, HOOK_BEGIN, HOOK_END);
  if (structure === 'corrupt') return {supported: true, path: target, removed: false, reason: 'corrupt'};
  if (structure === 'none') return {supported: true, path: target, removed: false};
  const next = withoutHook(current);
  if (next === current) return {supported: true, path: target, removed: false};
  writeRc(target, next);
  return {supported: true, path: target, removed: true};
}

// Cursor resolves its login shell environment at startup and hands the result
// to its own main process. The Agents Window daemon (`grok-agents`) reads
// neither settings.json nor the bridge's http.proxy, so this guarded block is
// the only injection point: normal terminals and other apps stay direct.
export function envHookText({root, plat = platform.platform} = {}) {
  if (isWin(plat)) return '';
  const envFile = quotePosix(envFileFor(root, plat));
  return [
    ENV_HOOK_BEGIN,
    "# Managed by Cursor Bridge: expose the bridge proxy to Cursor's own",
    '# process environment only while Cursor resolves the login shell environment.',
    `if [ "\${VSCODE_RESOLVING_ENVIRONMENT:-}" = "1" ] && [ -f ${envFile} ]; then`,
    `  . ${envFile}`,
    '  export NODE_USE_ENV_PROXY=1',
    '  export NO_PROXY="${NO_PROXY:+$NO_PROXY,}127.0.0.1,localhost,::1"',
    'fi',
    ENV_HOOK_END
  ].join('\n');
}

function withoutEnvHook(text) {
  return withoutBlock(text, ENV_HOOK_BEGIN, ENV_HOOK_END);
}

export function installEnvHook({root, home = os.homedir(), plat = platform.platform, environment = process.env, file = null} = {}) {
  if (isWin(plat)) return {supported: false, path: null, installed: false};
  const target = file || shellConfigFor({home, plat, environment});
  if (!target) return {supported: false, path: null, installed: false};
  let current = '';
  try { current = fs.readFileSync(target, 'utf8'); } catch { /* create it below */ }
  const structure = hookStructure(current, ENV_HOOK_BEGIN, ENV_HOOK_END);
  if (structure === 'corrupt') {
    return {supported: true, path: target, installed: false, changed: false, reason: 'corrupt'};
  }
  // Refuse a "complete" classification the rewrite cannot locate: appending
  // would leave a second block behind and the next remove would span both.
  const stripped = withoutEnvHook(current);
  if (structure === 'complete' && stripped === current) {
    return {supported: true, path: target, installed: false, changed: false, reason: 'corrupt'};
  }
  const base = stripped.replace(/\n+$/, '');
  const next = `${base ? `${base}\n\n` : ''}${envHookText({root, plat})}\n`;
  // The supervisor calls this on every start so an upgrade that only replaced
  // the plugin (magpie plugin update does not run setup) still gets the block.
  // Rewriting an identical rc file would change its mtime for no reason.
  if (next === current) return {supported: true, path: target, installed: true, changed: false};
  writeRc(target, next);
  return {supported: true, path: target, installed: true, changed: true};
}

export function removeEnvHook({home = os.homedir(), plat = platform.platform, environment = process.env, file = null} = {}) {
  if (isWin(plat)) return {supported: false, path: null, removed: false};
  const target = file || shellConfigFor({home, plat, environment});
  if (!target) return {supported: false, path: null, removed: false};
  let current;
  try { current = fs.readFileSync(target, 'utf8'); } catch { return {supported: true, path: target, removed: false}; }
  const structure = hookStructure(current, ENV_HOOK_BEGIN, ENV_HOOK_END);
  if (structure === 'corrupt') return {supported: true, path: target, removed: false, reason: 'corrupt'};
  if (structure === 'none') return {supported: true, path: target, removed: false};
  const next = withoutEnvHook(current);
  if (next === current) return {supported: true, path: target, removed: false};
  writeRc(target, next);
  return {supported: true, path: target, removed: true};
}

export function envHookStatus({home = os.homedir(), plat = platform.platform, environment = process.env, file = null} = {}) {
  if (isWin(plat)) return {supported: false, path: null, installed: false};
  const target = file || shellConfigFor({home, plat, environment});
  if (!target) return {supported: false, path: null, installed: false};
  let text = '';
  try { text = fs.readFileSync(target, 'utf8'); } catch { /* rc file may not exist yet */ }
  const structure = hookStructure(text, ENV_HOOK_BEGIN, ENV_HOOK_END);
  if (structure === 'corrupt') return {supported: true, path: target, installed: false, reason: 'corrupt'};
  return {supported: true, path: target, installed: structure === 'complete'};
}

// Some launchers (notably Orca's chat) spawn the CLI by its bare name and
// ignore every per-agent setting, so the only reliable injection point is the
// PATH entry itself. Replacing ~/.local/bin/cursor-agent keeps the official
// executable untouched: it is renamed to cursor-agent-official and the wrapper
// execs it after loading agent-env. A CLI self-update recreates the symlink,
// which setup detects and repairs by running installEntry again.
export function entryPathsFor({home = os.homedir(), plat = platform.platform, environment = process.env} = {}) {
  if (isWin(plat)) return null;
  const p = joinFor(plat);
  const dir = p.join(home, '.local', 'bin');
  return {dir, entry: p.join(dir, ENTRY_NAME), backup: p.join(dir, ENTRY_BACKUP)};
}

export function entryWrapperText({root, plat = platform.platform}) {
  const envFile = envFileFor(root, plat);
  return [
    '#!/bin/sh',
    MARKER,
    `ENV_FILE=${quotePosix(envFile)}`,
    '[ -f "$ENV_FILE" ] && . "$ENV_FILE"',
    'OFFICIAL="$(dirname "$0")/cursor-agent-official"',
    '[ -x "$OFFICIAL" ] || OFFICIAL=cursor-agent',
    'exec "$OFFICIAL" "$@"'
  ].join('\n') + '\n';
}

function entryIsWrapper(file) {
  try { return fs.readFileSync(file, 'utf8').includes(MARKER); } catch { return false; }
}

export function entryStatus({home = os.homedir(), plat = platform.platform, environment = process.env} = {}) {
  const paths = entryPathsFor({home, plat, environment});
  if (!paths) return {supported: false, installed: false, entry: null, backup: null};
  return {
    supported: true,
    entry: paths.entry,
    backup: paths.backup,
    installed: entryIsWrapper(paths.entry),
    entryPresent: fs.existsSync(paths.entry),
    officialPresent: fs.existsSync(paths.backup)
  };
}

export function installEntry({root, home = os.homedir(), plat = platform.platform, environment = process.env} = {}) {
  const paths = entryPathsFor({home, plat, environment});
  if (!paths) return {supported: false, installed: false};
  const {entry, backup} = paths;
  // A crash between the two renames below leaves the official launcher under
  // the backup name with no entry at all; put it back before deciding that the
  // CLI is simply missing in this location.
  if (!fs.existsSync(entry) && fs.existsSync(backup) && !entryIsWrapper(backup)) {
    fs.renameSync(backup, entry);
  }
  if (!fs.existsSync(entry)) {
    // There is nothing to intercept: the CLI is not installed in the
    // conventional location, or a previous install already moved it.
    return {supported: true, installed: false, reason: 'missing', path: entry};
  }
  if (entryIsWrapper(entry)) {
    return {supported: true, installed: true, path: entry, backup, changed: false, officialPresent: fs.existsSync(backup)};
  }
  // The entry is the official launcher (usually a symlink into the versioned
  // install). Stage the wrapper first, then swap the two names: a failed write
  // must never leave the user without a cursor-agent.
  const temp = `${entry}.${process.pid}.tmp`;
  let moved = false;
  try {
    const fd = fs.openSync(temp, 'w', 0o755);
    try { fs.writeFileSync(fd, entryWrapperText({root, plat})); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    try { fs.chmodSync(temp, 0o755); } catch { /* best effort */ }
    // The rename replaces an older backup atomically, so the previous one is
    // only dropped once the new official launcher is safely staged.
    fs.renameSync(entry, backup);
    moved = true;
    fs.renameSync(temp, entry);
  } catch (error) {
    if (moved) {
      try { fs.renameSync(backup, entry); } catch { /* the next install self-heals */ }
    }
    try { fs.rmSync(temp, {force: true}); } catch { /* temp was already renamed */ }
    throw error;
  }
  return {supported: true, installed: true, path: entry, backup, changed: true, officialPresent: true};
}

export function removeEntry({home = os.homedir(), plat = platform.platform, environment = process.env} = {}) {
  const paths = entryPathsFor({home, plat, environment});
  if (!paths) return {supported: false, removed: false};
  const {entry, backup} = paths;
  if (!entryIsWrapper(entry)) return {supported: true, removed: false, path: entry};
  if (!fs.existsSync(backup)) {
    // Without the preserved launcher the wrapper's `exec cursor-agent`
    // fallback can resolve to the wrapper again; drop it so the CLI cannot
    // recurse endlessly instead of failing with a clear "not found".
    fs.rmSync(entry, {force: true});
    return {supported: true, removed: true, path: entry, reason: 'missing-backup'};
  }
  fs.rmSync(entry, {force: true});
  fs.renameSync(backup, entry);
  return {supported: true, removed: true, path: entry};
}

export function installWrapper({root, home = os.homedir(), plat = platform.platform, environment = process.env} = {}) {
  const target = wrapperPathFor(root, home, plat, environment);
  if (fs.existsSync(target) && !readMarker(target)) {
    throw new Error(`已存在同名文件且不是桥接生成的：${target}`);
  }
  fs.mkdirSync(path.dirname(target), {recursive: true, mode: 0o700});
  fs.writeFileSync(target, wrapperText({root, plat}), {mode: 0o755});
  if (!isWin(plat)) {
    try { fs.chmodSync(target, 0o755); } catch { /* best effort */ }
  }
  const dirs = String(environment.PATH || '').split(joinFor(plat).delimiter)
    .map((dir) => joinFor(plat).normalize(dir)).filter(Boolean);
  return {path: target, onPath: dirs.includes(joinFor(plat).normalize(path.dirname(target)))};
}

export function removeWrapper({root, home = os.homedir(), plat = platform.platform, environment = process.env} = {}) {
  const target = wrapperPathFor(root, home, plat, environment);
  // A file the user created themselves must survive uninstall untouched.
  if (!readMarker(target)) return {removed: false, path: target};
  try {
    fs.rmSync(target, {force: true});
    return {removed: true, path: target};
  } catch {
    return {removed: false, path: target};
  }
}

// Cursor's installer links `cursor-agent` into ~/.local/bin, but a custom or
// portable install may only have the versioned directory. PATH wins; the
// versioned fallback keeps a fresh login shell working.
export function agentExecutable({home = os.homedir(), plat = platform.platform, environment = process.env} = {}) {
  const found = platform.findExecutable(isWin(plat) ? ['cursor-agent.exe', 'cursor-agent.cmd', 'cursor-agent'] : ['cursor-agent'], {plat, environment});
  if (found) return found;
  const p = joinFor(plat);
  const versions = p.join(home, '.local', 'share', 'cursor-agent', 'versions');
  try {
    const entries = fs.readdirSync(versions)
      .filter((name) => /^\d{4}\.\d{2}\.\d{2}/.test(name))
      .sort()
      .reverse();
    for (const name of entries) {
      const candidate = p.join(versions, name, isWin(plat) ? 'cursor-agent.exe' : 'cursor-agent');
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch { /* no versioned install */ }
  return null;
}

// --version starts a full Node process (~1 s), and the console polls status
// every few seconds, so the answer is cached briefly.
let versionCache = {key: '', at: 0, value: null};
export function agentVersion(executable, {timeout = 8000} = {}) {
  if (!executable) return null;
  if (versionCache.key === executable && Date.now() - versionCache.at < 60000) return versionCache.value;
  let value = null;
  try {
    const result = spawnSync(executable, ['--version'], {encoding: 'utf8', timeout, windowsHide: true});
    const text = `${result.stdout || ''}\n${result.stderr || ''}`.trim();
    const match = text.match(/\d{4}\.\d{2}\.\d{2}(?:-[0-9a-z]+)?/i);
    value = match ? match[0] : (text ? text.split(/\s+/)[0] : null);
  } catch { /* report "not detected" instead of failing the console */ }
  versionCache = {key: executable, at: Date.now(), value};
  return value;
}

function shellCommand({proxy, caPath, plat}) {
  if (!proxy) return '';
  if (isWin(plat)) {
    return `set "HTTPS_PROXY=${proxy}"${caPath ? ` && set "NODE_EXTRA_CA_CERTS=${caPath}"` : ''} && cursor-agent`;
  }
  return `HTTPS_PROXY=${quotePosix(proxy)}${caPath ? ` NODE_EXTRA_CA_CERTS=${quotePosix(caPath)}` : ''} cursor-agent`;
}

export function agentStatus({root, home = os.homedir(), plat = platform.platform, environment = process.env, proxy = null, caPath = null} = {}) {
  const executable = agentExecutable({home, plat, environment});
  const version = agentVersion(executable);
  const compatibility = cursorAgentCompatibility(version);
  const envFile = envFileFor(root, plat);
  // Report the wrapper that actually exists; another process may have
  // installed it under a candidate this process' PATH would not choose.
  const installedWrapper = installedWrapperFor(root, home, plat);
  const wrapperFile = installedWrapper || wrapperPathFor(root, home, plat, environment);
  const wrapperInstalled = !!installedWrapper;
  let envReady = false;
  try { envReady = fs.statSync(envFile).size > 0; } catch { /* bridge stopped */ }
  const p = joinFor(plat);
  const dirs = String(environment.PATH || '').split(p.delimiter).map((dir) => p.normalize(dir)).filter(Boolean);
  return {
    installed: !!executable,
    executable,
    version,
    compatibility,
    envFile,
    envReady,
    proxy,
    caPath,
    wrapperFile,
    wrapperInstalled,
    wrapperOnPath: wrapperInstalled && dirs.includes(p.normalize(path.dirname(wrapperFile))),
    // Shown verbatim in the console: the wrapper when present, otherwise the
    // one-off environment prefix so a user can try it before installing.
    command: wrapperInstalled ? WRAPPER_NAME : shellCommand({proxy, caPath, plat}),
    oneShot: shellCommand({proxy, caPath, plat}),
    shellHook: shellHookStatus({home, plat, environment}),
    envHook: envHookStatus({home, plat, environment}),
    // Windows has no shell rc hook; the console installs a process-level
    // launch entry instead. The POSIX field stays for the existing UI paths.
    windowsLaunch: windowsLaunchEntryStatus({root, home, environment, plat}),
    entry: entryStatus({home, plat, environment})
  };
}

// The Agents Window daemon (`grok-agents`) is the one part of Grok Build that
// never reads settings.json, so "is it actually using the bridge?" cannot be
// answered from our own configuration. These helpers read the live process:
// its command line, its proxy variables and the Statsig cache it starts from.
// They are read-only and never feed anything back into Grok Build.
export const AGENTS_WINDOW_DAEMON = 'grok-agents';
export const LOCAL_LOOP_GATE = 'agent_host_local_loop';
// Cursor's client hashes gate names as `hash * 31 + charCode`, truncated to
// u32; Molten looks the gate up by this decimal key.
export const LOCAL_LOOP_HASH = '1967931573';
export const GATE_OVERRIDE_FILE = 'feature-flag-overrides.json';

// Managed Grok Build keeps the daemon state under ~/.grok/agent-host-daemon
// and its Statsig cache under ~/.grok/build-desktop; the standalone build uses
// ~/.molten-glass for both. MOLTEN_GLASS_DAEMON_DIR wins when a user moved it.
// The hosted build appends /build-desktop to that override (gl() in the
// engine), while the standalone build uses the override directly.
export function statsigBootstrapCandidates({home = os.homedir(), environment = process.env, plat = platform.platform} = {}) {
  const p = joinFor(plat);
  const dirs = [];
  const custom = String(environment.MOLTEN_GLASS_DAEMON_DIR || '').trim();
  const hosted = String(environment.MOLTEN_GLASS_HOSTED || '') === '1';
  if (custom) {
    if (hosted) dirs.push(p.join(custom, 'build-desktop'));
    dirs.push(custom);
    if (!hosted) dirs.push(p.join(custom, 'build-desktop'));
  }
  dirs.push(p.join(home, '.grok', 'build-desktop'));
  dirs.push(p.join(home, '.molten-glass'));
  const files = [];
  for (const dir of [...new Set(dirs)]) {
    files.push(p.join(dir, 'cloud-blobs', 'statsig-bootstrap.json'));
    files.push(p.join(dir, 'statsig-bootstrap.json'));
  }
  // The Windows workbench evaluates gates into ~/.cursor/statsig-cache.json
  // (a nested {data: "<json>", userID} document); no ~/.grok tree exists on a
  // default Windows install.
  if (isWin(plat)) files.push(p.join(home, '.cursor', 'statsig-cache.json'));
  return [...new Set(files)];
}

// The cache stores gates by literal name; older builds may only carry the
// hashed key, and some versions wrap the value as `{value: false}`. Return
// null when neither is present so the caller can tell "unknown" apart from a
// real false.
//
// Two layouts exist: the Molten bootstrap is `{gates: {...}}`, while the
// Windows workbench keeps a stringified payload under `data` whose
// `feature_gates` map is keyed only by the hashed name.
function gateMapFor(data) {
  if (data?.gates && typeof data.gates === 'object' && !Array.isArray(data.gates)) return data.gates;
  if (data?.feature_gates && typeof data.feature_gates === 'object' && !Array.isArray(data.feature_gates)) return data.feature_gates;
  if (typeof data?.data === 'string') {
    try {
      const payload = JSON.parse(data.data);
      if (payload?.gates && typeof payload.gates === 'object' && !Array.isArray(payload.gates)) return payload.gates;
      if (payload?.feature_gates && typeof payload.feature_gates === 'object' && !Array.isArray(payload.feature_gates)) return payload.feature_gates;
    } catch { /* not this layout */ }
  }
  return null;
}

export function statsigLocalLoop(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const gates = gateMapFor(data);
    if (!gates) return null;
    const raw = Object.hasOwn(gates, LOCAL_LOOP_GATE) ? gates[LOCAL_LOOP_GATE] : gates[LOCAL_LOOP_HASH];
    if (typeof raw === 'boolean') return raw;
    if (raw && typeof raw === 'object' && typeof raw.value === 'boolean') return raw.value;
    return null;
  } catch { return null; }
}

// Both the managed (`~/.grok/build-desktop`) and standalone
// (`~/.molten-glass`) layouts can exist after a user switches builds. Prefer
// an explicit MOLTEN_GLASS_DAEMON_DIR, otherwise the file Grok Build wrote
// most recently — that is the one the running daemon is reading.
export function activeStatsigBootstrap({home = os.homedir(), environment = process.env, plat = platform.platform} = {}) {
  const existing = statsigBootstrapCandidates({home, environment, plat}).filter((file) => fs.existsSync(file));
  if (!existing.length) return null;
  const custom = String(environment.MOLTEN_GLASS_DAEMON_DIR || '').trim();
  if (custom) {
    const own = existing.find((file) => file.startsWith(custom));
    if (own) return own;
  }
  const mtime = (file) => { try { return fs.statSync(file).mtimeMs; } catch { return 0; } };
  return existing.sort((left, right) => mtime(right) - mtime(left))[0];
}

export function parseDaemonCommand(command) {
  const text = String(command || '');
  const compatibility = /(?:^|\s)--http-compatibility(?:=|\s+)(http2|http1\.1|http1\.0)(?=\s|$)/.exec(text);
  return {
    localLoop: /(^|\s)--local-loop(\s|$)/.test(text),
    httpCompatibility: compatibility ? compatibility[1] : null
  };
}

// `ps eww` and /proc/<pid>/environ both expose KEY=value tokens. Only the
// bridge-related keys are extracted; the rest of the process environment is
// never stored or shown.
export function parseDaemonEnv(text) {
  const found = {};
  const keys = ['HTTPS_PROXY', 'https_proxy', 'NODE_EXTRA_CA_CERTS', 'NODE_USE_ENV_PROXY'];
  for (const token of String(text || '').split(/\s+/)) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(token);
    if (!match) continue;
    if (keys.includes(match[1])) found[match[1]] = match[2];
  }
  return found;
}

function daemonPids() {
  try {
    const result = spawnSync('pgrep', ['-x', AGENTS_WINDOW_DAEMON], {encoding: 'utf8', timeout: 2000, windowsHide: true});
    if (result.status !== 0 || !result.stdout) return [];
    return String(result.stdout).trim().split(/\s+/).map(Number).filter((pid) => Number.isInteger(pid) && pid > 0);
  } catch { return []; }
}

function daemonCommand(pid) {
  try {
    const result = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], {encoding: 'utf8', timeout: 2000, windowsHide: true});
    return result.status === 0 ? String(result.stdout || '').trim() : '';
  } catch { return ''; }
}

// Returns the raw environment text plus whether it is trustworthy. Only
// Linux /proc/<pid>/environ holds another process' real environment; macOS
// `pgrep -fl` prints just the command line (never KEY=value pairs), so it
// cannot answer "which proxy did the daemon start with". An empty env is
// meaningful only when `read` is true.
function daemonEnvironment(pid, plat) {
  if (plat === 'linux') {
    try { return {text: fs.readFileSync(`/proc/${pid}/environ`).toString('utf8').split('\0').join(' '), read: true}; }
    catch { return {text: '', read: false}; }
  }
  // `ps eww` is the only remaining best-effort fallback; platforms that hide
  // other processes' environments simply yield no keys.
  try {
    const result = spawnSync('ps', ['eww', '-p', String(pid)], {encoding: 'utf8', timeout: 2000, windowsHide: true});
    return {text: result.status === 0 ? String(result.stdout || '') : '', read: false};
  } catch { return {text: '', read: false}; }
}

// `-a` is mandatory: without it lsof ORs the `-p` and `-i` selections and
// prints every ESTABLISHED TCP socket on the machine, which would turn another
// process' bridge connection into "proof" that this daemon uses the proxy.
export function daemonConnections(pid, proxy, exec = spawnSync) {
  let port = '';
  try { port = new URL(proxy).port; } catch { /* no proxy to match */ }
  try {
    const result = exec('lsof', ['-nP', '-a', '-p', String(pid), '-iTCP', '-sTCP:ESTABLISHED'], {encoding: 'utf8', timeout: 3000, windowsHide: true});
    if (result.status !== 0) return null;
    let viaProxy = 0;
    let direct = 0;
    for (const line of String(result.stdout || '').split('\n')) {
      if (/:443\b/.test(line)) direct += 1;
      else if (port && line.includes(`127.0.0.1:${port}`)) viaProxy += 1;
    }
    return {viaProxy, direct};
  } catch { return null; }
}

// Windows has no /proc and no lsof. The daemon writes molten-daemon.pid into
// its storage root; that is the cheapest source of truth. WMI/PowerShell is
// the fallback when the pid file is missing (or for a relocated build), and
// netstat supplies the same connection evidence lsof provides on POSIX.
function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error?.code === 'EPERM'; }
}

function daemonRootsFor({home, environment, plat}) {
  const p = joinFor(plat);
  const roots = [];
  const custom = String(environment.MOLTEN_GLASS_DAEMON_DIR || '').trim();
  if (custom) roots.push(custom);
  roots.push(p.join(home, '.grok', 'agent-host-daemon'));
  // Older hosted builds kept the daemon beside the Statsig cache; keep it as
  // a candidate so an upgraded install is still visible.
  roots.push(p.join(home, '.grok', 'build-desktop'));
  roots.push(p.join(home, '.molten-glass'));
  const all = [];
  for (const root of roots) {
    all.push(root);
    try {
      const backends = p.join(root, 'backends');
      for (const name of fs.readdirSync(backends)) all.push(p.join(backends, name));
    } catch { /* no custom backend directory */ }
  }
  return [...new Set(all)];
}

function windowsDaemonPidFiles({home, environment, plat}) {
  const p = joinFor(plat);
  const pids = [];
  for (const root of daemonRootsFor({home, environment, plat})) {
    try {
      const match = /^\s*(\d+)/.exec(fs.readFileSync(p.join(root, 'molten-daemon.pid'), 'utf8'));
      if (!match) continue;
      const pid = Number(match[1]);
      if (processAlive(pid) && !pids.includes(pid)) pids.push(pid);
    } catch { /* no pid file in this layout */ }
  }
  return pids;
}

function windowsProcessList({environment, plat}) {
  const powershell = platform.findExecutable(['powershell.exe', 'powershell', 'pwsh'], {plat, environment});
  if (!powershell) return [];
  const script = "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -match 'daemon\\.cjs|--process-title\\s+grok-agents|grok-agents' } | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress";
  try {
    const result = spawnSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {encoding: 'utf8', timeout: 4000, windowsHide: true});
    if (result.status !== 0 || !String(result.stdout || '').trim()) return [];
    const data = JSON.parse(String(result.stdout).trim());
    const list = Array.isArray(data) ? data : [data];
    return list
      .map((entry) => ({pid: Number(entry?.ProcessId), command: String(entry?.CommandLine || '')}))
      .filter((entry) => Number.isInteger(entry.pid) && entry.pid > 0);
  } catch { return []; }
}

function windowsDaemonProcesses({home, environment, plat}) {
  const processes = [];
  for (const pid of windowsDaemonPidFiles({home, environment, plat})) {
    const probe = platform.processCommandFor(pid, {plat, environment});
    let command = '';
    if (probe) {
      try {
        const result = spawnSync(probe.command, probe.args, {encoding: 'utf8', timeout: 3000, windowsHide: true});
        if (result.status === 0) command = String(result.stdout || '').trim();
      } catch { /* the pid file is still useful without a command line */ }
    }
    processes.push({pid, command});
  }
  return processes.length ? processes : windowsProcessList({environment, plat});
}

// Recent Grok Build builds run the agent host inside the app's Node services
// instead of a separate `grok-agents` daemon. Those processes still inherit the
// launch entry environment, so their sockets are the same evidence that the
// entry took effect. Match on the executable path to avoid counting an
// unrelated program that happens to share the name.
function windowsAppProcesses({target = '', environment, plat}) {
  const p = joinFor(plat);
  const executable = String(target || '').trim();
  if (!executable) return [];
  const powershell = platform.findExecutable(['powershell.exe', 'powershell', 'pwsh'], {plat, environment});
  if (!powershell) return [];
  const quote = (value) => `'${String(value).replace(/'/g, "''")}'`;
  const script = `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); Get-CimInstance Win32_Process | Where-Object { $_.Name -ieq ${quote(p.basename(executable))} -and (-not $_.ExecutablePath -or $_.ExecutablePath -ieq ${quote(executable)}) } | Select-Object ProcessId | ConvertTo-Json -Compress`;
  try {
    const result = spawnSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {encoding: 'utf8', timeout: 4000, windowsHide: true});
    if (result.status !== 0 || !String(result.stdout || '').trim()) return [];
    const data = JSON.parse(String(result.stdout).trim());
    const list = Array.isArray(data) ? data : [data];
    return list
      .map((entry) => Number(entry?.ProcessId))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
  } catch { return []; }
}

function windowsConnectionsForPids(pids, proxy, {environment, plat} = {}) {
  const wanted = new Set((Array.isArray(pids) ? pids : []).map(Number).filter((pid) => Number.isInteger(pid) && pid > 0));
  let port = '';
  try { port = new URL(String(proxy || '')).port; } catch { /* no proxy to match */ }
  if (!wanted.size || !port) return null;
  const p = joinFor(plat);
  const systemRoot = environment.SystemRoot || environment.windir || 'C:\\Windows';
  const netstat = platform.findExecutable([p.join(systemRoot, 'System32', 'netstat.exe'), 'netstat.exe', 'netstat'], {plat, environment});
  if (!netstat) return null;
  try {
    const result = spawnSync(netstat, ['-ano', '-p', 'tcp'], {encoding: 'utf8', timeout: 3000, windowsHide: true});
    if (result.status !== 0) return null;
    let viaProxy = 0;
    let direct = 0;
    for (const line of String(result.stdout || '').split(/\r?\n/)) {
      const match = /^\s*TCP\s+\S+:(\d+)\s+\S+:(\d+)\s+ESTABLISHED\s+(\d+)\s*$/i.exec(line);
      if (!match || !wanted.has(Number(match[3]))) continue;
      if (match[2] === port) viaProxy += 1;
      else if (match[2] === '443') direct += 1;
    }
    return {viaProxy, direct};
  } catch { return null; }
}

function windowsDaemonConnections(pid, proxy, options) {
  return windowsConnectionsForPids([pid], proxy, options);
}


function readDaemonLogRange(file, start, length) {
  let fd;
  try {
    const buffer = Buffer.alloc(Math.max(0, length));
    fd = fs.openSync(file, 'r');
    let read = 0;
    while (read < length) {
      const count = fs.readSync(fd, buffer, read, length - read, start + read);
      if (!count) break;
      read += count;
    }
    return buffer.subarray(0, read).toString('utf8');
  } catch { return ''; }
  finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* best effort */ } } }
}

// macOS hides argv behind the process title (`grok-agents`), so the daemon's
// own startup log is the only reliable source for the protocol it was launched
// with. A long-lived daemon's startup line can sit far before the tail; fall
// back to the head when the tail no longer carries one.
function daemonLogCompatibility({home, environment, plat}) {
  for (const file of daemonLogCandidates(home, plat, environment)) {
    let info;
    try { info = fs.statSync(file); } catch { continue; }
    if (!info.isFile()) continue;
    const fastStart = Math.max(0, info.size - 512 * 1024);
    let text = readDaemonLogRange(file, fastStart, info.size - fastStart);
    if (fastStart > 0 && !text.includes('started with [')) {
      const deepStart = Math.max(0, info.size - 4 * 1024 * 1024);
      text = readDaemonLogRange(file, deepStart, info.size - deepStart);
      if (deepStart > 0 && !text.includes('started with [')) {
        text = readDaemonLogRange(file, 0, Math.min(info.size, 256 * 1024)) + '\n' + text;
      }
    }
    const compatibility = daemonCompatibilityFromLog(text);
    if (compatibility) return {compatibility, file, updated: info.mtimeMs};
  }
  return null;
}

const daemonRestartAt = new Map();
const daemonMismatchAt = new Map();
const daemonSignalled = new Map();

// Grok Build 3.34+ only reads the HTTP compatibility flag when it spawns the
// grok-agents daemon; editing the two settings keys hot-switches the extension
// host transport but leaves the daemon on its old protocol. Stopping the
// daemon is enough: Grok Build respawns it within ~2 seconds with the current
// settings, so a protocol switch never needs the user to restart the app.
// Older builds keep the agent host in the extension, which already reacts to
// the same keys, and have no daemon to reconcile.
export function reconcileDaemonProtocol({
  home = os.homedir(),
  environment = process.env,
  plat = platform.platform,
  settingsFile = null,
  probes = null,
  kill = null,
  now = () => Date.now(),
  cooldownMs = 4000,
  // Grok Build's extension host needs a moment to notice the settings change.
  // Killing the daemon immediately makes it respawn with the stale protocol;
  // waiting briefly lets the first respawn already carry the new one.
  graceMs = 2500
} = {}) {
  const winProcesses = plat === 'win32' && !probes?.pids
    ? windowsDaemonProcesses({home, environment, plat})
    : null;
  const rawPids = probes?.pids
    ? probes.pids()
    : (winProcesses ? winProcesses.map((entry) => entry.pid) : daemonPids());
  const pids = [...new Set((rawPids || []).map(Number).filter((pid) => Number.isInteger(pid) && pid > 0))];
  if (!pids.length) return {active: false, restarted: false, expected: null, current: null, from: null, to: null, killed: []};
  let expected = null;
  try {
    const target = settingsFile || platform.current.cursorSettings(home);
    expected = protocolFromSettings(document(target).data);
  } catch {
    return {active: true, restarted: false, expected: null, current: null, from: null, to: null, killed: [], reason: 'settings-unreadable'};
  }
  let current = null;
  if (probes && Object.hasOwn(probes, 'compatibility')) {
    current = typeof probes.compatibility === 'function' ? probes.compatibility() : probes.compatibility;
  }
  if (!current) {
    const logged = probes?.log ? probes.log() : daemonLogCompatibility({home, environment, plat});
    current = typeof logged === 'string' ? logged : logged?.compatibility || null;
  }
  if (!current && (probes?.command || winProcesses)) {
    for (const pid of pids) {
      const command = probes?.command
        ? probes.command(pid)
        : winProcesses?.find((entry) => entry.pid === pid)?.command || '';
      const value = parseDaemonCommand(command).httpCompatibility;
      if (value) { current = value; break; }
    }
  }
  const result = {active: true, restarted: false, expected, current, from: current, to: expected, killed: []};
  const key = `${plat}:${home}:${expected}`;
  if (!expected || !current || expected === current) {
    daemonMismatchAt.delete(key);
    return result;
  }
  const time = now();
  const firstMismatch = daemonMismatchAt.get(key);
  if (firstMismatch === undefined) {
    daemonMismatchAt.set(key, time);
    if (graceMs > 0) return {...result, reason: 'grace'};
  } else if (graceMs > 0 && time - firstMismatch < graceMs) {
    return {...result, reason: 'grace'};
  }
  const last = daemonRestartAt.get(key);
  if (last !== undefined && time - last < cooldownMs) return {...result, reason: 'cooldown'};
  const killed = [];
  for (const pid of pids) {
    const pidKey = `${plat}:${home}:${pid}`;
    const signalled = daemonSignalled.get(pidKey);
    if (signalled !== undefined && time - signalled < 30000) continue;
    try {
      if (kill) kill(pid, 'SIGTERM');
      else process.kill(pid, 'SIGTERM');
      daemonSignalled.set(pidKey, time);
      killed.push(pid);
    } catch { /* already stopped */ }
  }
  if (killed.length) daemonRestartAt.set(key, time);
  if (!killed.length) return {...result, reason: 'awaiting-exit'};
  return {...result, restarted: true, killed};
}

//   hook-missing      the POSIX shell block is absent (upgrade never ran setup)
//   entry-missing     the Windows launch entry is absent (same upgrade case)
//   daemon-stopped    the entry/hook exists, Agents Window just is not open
//   local-loop-cached the daemon is stopped but its Statsig cache still says true
//   proxy-missing     the Linux /proc environment was read and has no bridge proxy
//   local-loop-on     the daemon still starts with --local-loop
//   connection-unverified  the environment could not be read (macOS/Windows)
//                     and no bridge socket was observed; the proxy is unproven,
//                     not missing
//   ok                the daemon (or, on Windows, the Grok Build app that hosts
//                     it) is using the bridge; direct 443 sockets are normal
export function agentsWindowHealth({hookInstalled, pid = null, command = '', env = {}, envRead = false, plat = null, entryInstalled = undefined, connections = null, statsig = null} = {}) {
  if (plat === 'win32') {
    const installed = entryInstalled === undefined ? hookInstalled : entryInstalled;
    if (!installed) return 'entry-missing';
    if (!pid) {
      if (statsig?.localLoop === true) return 'local-loop-cached';
      // Current Grok Build builds run the agent host inside the app's Node
      // services; the app's own socket to the bridge is the same proof as a
      // standalone daemon socket would be.
      if (connections && connections.viaProxy > 0) return 'ok';
      if (connections && connections.direct > 0) return 'connection-unverified';
      return 'daemon-stopped';
    }
    if (parseDaemonCommand(command).localLoop) return 'local-loop-on';
    if (connections && connections.viaProxy > 0) return 'ok';
    return 'connection-unverified';
  }
  if (!pid) return hookInstalled ? 'daemon-stopped' : 'hook-missing';
  if (parseDaemonCommand(command).localLoop) return 'local-loop-on';
  if (env.HTTPS_PROXY || env.https_proxy) return 'ok';
  // A live socket to the bridge is proof even when the environment is opaque.
  if (connections && connections.viaProxy > 0) return 'ok';
  // Only a successful Linux /proc read can prove the proxy variable is absent.
  // On macOS an empty env just means we could not look inside the process, and
  // direct 443 sockets are normal for a healthy daemon, so they cannot
  // override a definitive missing-proxy answer.
  if (envRead) return 'proxy-missing';
  return 'connection-unverified';
}

export function agentsWindowStatus({root = null, home = os.homedir(), plat = platform.platform, environment = process.env, proxy = null, probes = null} = {}) {
  const statsigFile = activeStatsigBootstrap({home, environment, plat});
  const p = joinFor(plat);
  const cached = statsigFile
    ? {
      file: statsigFile,
      localLoop: statsigLocalLoop(statsigFile),
      // Only the Molten bootstrap supports the sibling override file.
      repairable: p.basename(statsigFile) === 'statsig-bootstrap.json'
    }
    : null;
  if (isWin(plat)) {
    const entry = root
      ? windowsLaunchEntryStatus({root, home, environment, plat})
      : {supported: true, kind: 'windows-launch', installed: false, launcher: null, reason: 'root-missing'};
    const processes = windowsDaemonProcesses({home, environment, plat});
    const pid = processes[0]?.pid || null;
    const command = processes[0]?.command || '';
    const daemonConnections = pid && proxy ? windowsDaemonConnections(pid, proxy, {environment, plat}) : null;
    // A separate daemon is optional on Windows; the app itself hosts the
    // agents. Fall back to the app's sockets when no daemon process exists.
    const appPids = !pid && entry.installed && entry.target
      ? windowsAppProcesses({target: entry.target, environment, plat})
      : [];
    const appConnections = appPids.length && proxy
      ? windowsConnectionsForPids(appPids, proxy, {environment, plat})
      : null;
    const connections = daemonConnections || appConnections;
    const health = agentsWindowHealth({plat: 'win32', entryInstalled: entry.installed, pid, command, connections, statsig: cached});
    const hook = {supported: true, kind: 'windows-launch', installed: entry.installed, path: entry.launcher || null, entry};
    return {
      supported: true,
      health,
      pid,
      pids: processes.map((item) => item.pid),
      appPids,
      localLoop: parseDaemonCommand(command).localLoop || cached?.localLoop === true,
      command,
      // A non-elevated Windows process cannot read another process' environment.
      // The console uses the launch entry and the observed TCP connections
      // instead of claiming the daemon has (or lacks) a proxy variable.
      env: {},
      connections,
      hook,
      entry,
      statsig: cached
    };
  }
  const hook = envHookStatus({home, plat, environment});
  const pids = probes?.pids ? probes.pids() : daemonPids();
  if (!pids.length) {
    return {
      supported: true,
      health: agentsWindowHealth({hookInstalled: hook.installed}),
      hook,
      statsig: cached,
      pids: []
    };
  }
  const pid = pids[0];
  const command = probes?.command ? probes.command(pid) : daemonCommand(pid);
  const probe = probes?.environment ? probes.environment(pid, plat) : daemonEnvironment(pid, plat);
  const env = parseDaemonEnv(probe.text);
  const connections = proxy
    ? (probes?.connections ? probes.connections(pid, proxy) : daemonConnections(pid, proxy))
    : null;
  const health = agentsWindowHealth({hookInstalled: hook.installed, pid, command, env, envRead: probe.read, connections});
  return {
    supported: true,
    health,
    pid,
    pids,
    localLoop: parseDaemonCommand(command).localLoop,
    command,
    env: {proxy: env.HTTPS_PROXY || env.https_proxy || '', caPath: env.NODE_EXTRA_CA_CERTS || '', nodeUseEnvProxy: env.NODE_USE_ENV_PROXY === '1'},
    connections,
    hook,
    statsig: cached
  };
}

// Writes the gate override Grok Build's engine already understands. Only the
// console calls this, after the user explicitly asks to fix the daemon; the
// original file is backed up so uninstall can put it back.
export function fixAgentsWindowLocalLoop({home = os.homedir(), environment = process.env, plat = platform.platform} = {}) {
  const p = joinFor(plat);
  const statsig = activeStatsigBootstrap({home, environment, plat});
  if (!statsig) return {ok: false, reason: 'not-found'};
  // Only the Molten bootstrap has a sibling override file that the engine
  // reads. The Windows workbench cache is owned by the host; writing a
  // feature-flag-overrides.json next to it would have no effect.
  if (p.basename(statsig) !== 'statsig-bootstrap.json') return {ok: false, reason: 'unsupported-layout', statsig};
  const file = p.join(p.dirname(statsig), GATE_OVERRIDE_FILE);
  const backup = `${file}.cursor-bridge.bak`;
  const marker = `${file}.cursor-bridge-created`;
  const desired = {value: false, expiresAt: null};
  let current = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) current = parsed;
  } catch { /* missing or malformed: rewrite below */ }
  if (JSON.stringify(current[LOCAL_LOOP_GATE]) === JSON.stringify(desired)) {
    return {ok: true, path: file, backup: fs.existsSync(backup) ? backup : null, changed: false, statsig};
  }
  if (fs.existsSync(file)) {
    if (!fs.existsSync(backup)) fs.copyFileSync(file, backup);
  } else {
    fs.writeFileSync(marker, '');
  }
  atomic(file, `${JSON.stringify({...current, [LOCAL_LOOP_GATE]: desired}, null, 2)}\n`);
  return {ok: true, path: file, backup: fs.existsSync(backup) ? backup : null, changed: true, statsig};
}

// Reverses fixAgentsWindowLocalLoop: restore the backup when there is one,
// otherwise drop only the key the bridge added and remove the file when it
// becomes empty. A user's own overrides are never touched.
export function removeAgentsWindowLocalLoopFix({home = os.homedir(), environment = process.env, plat = platform.platform} = {}) {
  const p = joinFor(plat);
  for (const statsig of statsigBootstrapCandidates({home, environment, plat})) {
    if (p.basename(statsig) !== 'statsig-bootstrap.json') continue;
    const file = p.join(p.dirname(statsig), GATE_OVERRIDE_FILE);
    if (!fs.existsSync(file)) continue;
    const backup = `${file}.cursor-bridge.bak`;
    const marker = `${file}.cursor-bridge-created`;
    if (fs.existsSync(backup)) {
      fs.renameSync(backup, file);
      try { fs.rmSync(marker, {force: true}); } catch { /* marker is optional */ }
      return {removed: true, path: file, restored: true};
    }
    if (!fs.existsSync(marker)) continue;
    let data;
    try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
    if (data && typeof data === 'object' && !Array.isArray(data) && Object.hasOwn(data, LOCAL_LOOP_GATE)) delete data[LOCAL_LOOP_GATE];
    if (data && typeof data === 'object' && !Array.isArray(data) && Object.keys(data).length) atomic(file, `${JSON.stringify(data, null, 2)}\n`);
    else fs.rmSync(file, {force: true});
    try { fs.rmSync(marker, {force: true}); } catch { /* marker is optional */ }
    return {removed: true, path: file, restored: false};
  }
  return {removed: false};
}

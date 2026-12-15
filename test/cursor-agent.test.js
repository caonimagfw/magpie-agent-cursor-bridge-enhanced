import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {
  MARKER,
  WRAPPER_NAME,
  HOOK_BEGIN,
  HOOK_END,
  ENV_HOOK_BEGIN,
  ENV_HOOK_END,
  envText,
  envFileFor,
  writeAgentEnv,
  removeAgentEnv,
  wrapperText,
  wrapperPathFor,
  installWrapper,
  removeWrapper,
  shellConfigFor,
  shellHookStatus,
  installShellHook,
  removeShellHook,
  envHookText,
  envHookStatus,
  installEnvHook,
  removeEnvHook,
  statsigBootstrapCandidates,
  statsigLocalLoop,
  activeStatsigBootstrap,
  parseDaemonCommand,
  parseDaemonEnv,
  daemonConnections,
  agentsWindowHealth,
  agentsWindowStatus,
  fixAgentsWindowLocalLoop,
  removeAgentsWindowLocalLoopFix,
  reconcileDaemonProtocol,
  LOCAL_LOOP_GATE,
  LOCAL_LOOP_HASH,
  GATE_OVERRIDE_FILE,
  entryStatus,
  installEntry,
  removeEntry,
  agentExecutable,
  agentStatus
} from '../lib/cursor-agent.js';
import {cursorAgentCompatibility, CURSOR_AGENT_TESTED} from '../lib/compatibility.js';

function workspace(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-agent-'));
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));
  return {base, home: path.join(base, 'home'), root: path.join(base, 'root')};
}

test('envText exports the proxy and CA for POSIX shells', () => {
  const text = envText({proxy: 'http://127.0.0.1:58160', caPath: "/tmp/it's/ca.crt"}, 'darwin');
  assert.match(text, /export HTTPS_PROXY='http:\/\/127\.0\.0\.1:58160'/);
  assert.match(text, /export NODE_EXTRA_CA_CERTS='\/tmp\/it'\\''s\/ca\.crt'/);
  assert.match(text, /export NODE_USE_ENV_PROXY=1/);
});

test('envText uses set for cmd.exe', () => {
  const text = envText({proxy: 'http://127.0.0.1:58160', caPath: 'C:\\ca\\ca.crt'}, 'win32');
  assert.match(text, /set "HTTPS_PROXY=http:\/\/127\.0\.0\.1:58160"/);
  assert.match(text, /set "NODE_EXTRA_CA_CERTS=C:\\ca\\ca\.crt"/);
  assert.match(text, /set "NODE_USE_ENV_PROXY=1"/);
});

test('envText stays empty without a proxy so the wrapper falls back to direct', () => {
  assert.equal(envText({}, 'darwin'), '');
  assert.equal(envText({caPath: '/tmp/ca.crt'}, 'win32'), '');
});

test('writeAgentEnv and removeAgentEnv round-trip', (t) => {
  const {root} = workspace(t);
  const file = writeAgentEnv(root, {proxy: 'http://127.0.0.1:58160', caPath: '/tmp/ca.crt'});
  assert.equal(file, envFileFor(root));
  assert.match(fs.readFileSync(file, 'utf8'), /HTTPS_PROXY/);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
  removeAgentEnv(root);
  assert.equal(fs.existsSync(file), false);
});

test('writeAgentEnv skips an identical rewrite', (t) => {
  // The supervisor calls this every few seconds to follow the proxy port;
  // an unchanged env file must not churn its mtime on every round.
  const {root} = workspace(t);
  const env = {proxy: 'http://127.0.0.1:58160', caPath: '/tmp/ca.crt'};
  const file = writeAgentEnv(root, env);
  const frozen = new Date('2000-01-01T00:00:00Z');
  fs.utimesSync(file, frozen, frozen);
  assert.equal(writeAgentEnv(root, env), file);
  assert.equal(Math.floor(fs.statSync(file).mtimeMs), frozen.getTime());
  // A port switch still rewrites the file.
  assert.equal(writeAgentEnv(root, {...env, proxy: 'http://127.0.0.1:58161'}), file);
  assert.match(fs.readFileSync(file, 'utf8'), /58161/);
});

test('wrapperText sources the env file and execs the official CLI', () => {
  const text = wrapperText({root: '/tmp/root', plat: 'darwin'});
  assert.match(text, new RegExp(MARKER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(text, /ENV_FILE='\/tmp\/root\/agent-env'/);
  assert.match(text, /\. "\$ENV_FILE"/);
  assert.match(text, /exec cursor-agent "\$@"/);
});

test('wrapperText for Windows calls the CMD env file', () => {
  const text = wrapperText({root: 'C:\\root', plat: 'win32'});
  assert.match(text, /^@echo off\r\n/);
  assert.match(text, /call "C:\\root\\agent-env\.cmd"/);
  assert.match(text, /cursor-agent %\*/);
});

test('the Windows wrapper marker is recognised as bridge-managed', (t) => {
  // Windows writes `rem Managed by Cursor Bridge`; the shared marker check
  // must still treat it as ours, otherwise install shows "not installed" and
  // remove leaves the file behind. The POSIX layout is used to place the text
  // so this stays runnable on macOS/Linux CI too.
  if (process.platform === 'win32') return;
  const {home, root} = workspace(t);
  const target = wrapperPathFor(root, home, 'darwin', {PATH: ''});
  fs.mkdirSync(path.dirname(target), {recursive: true});
  fs.writeFileSync(target, wrapperText({root, plat: 'win32'}));
  const status = agentStatus({root, home, plat: 'darwin', environment: {PATH: ''}});
  assert.equal(status.wrapperInstalled, true);
  assert.equal(status.wrapperFile, target);
});

test('installWrapper prefers ~/.local/bin when it is on PATH', (t) => {
  // Windows has no user-writable bin convention and writes a .cmd wrapper
  // into the install root; that path is covered by the wrapperText test.
  if (process.platform === 'win32') return;
  const {home, root} = workspace(t);
  const localBin = path.join(home, '.local', 'bin');
  fs.mkdirSync(localBin, {recursive: true});
  const result = installWrapper({root, home, environment: {PATH: [localBin, '/usr/bin'].join(path.delimiter)}});
  assert.equal(result.path, path.join(localBin, WRAPPER_NAME));
  assert.equal(result.onPath, true);
  assert.match(fs.readFileSync(result.path, 'utf8'), new RegExp(MARKER.slice(2)));
});

test('installWrapper falls back to the install root when no PATH directory is usable', (t) => {
  if (process.platform === 'win32') return;
  const {home, root} = workspace(t);
  const result = installWrapper({root, home, environment: {PATH: ''}});
  assert.equal(result.path, path.join(root, 'bin', WRAPPER_NAME));
  assert.equal(result.onPath, false);
});

test('installWrapper refuses to overwrite a file it did not create', (t) => {
  const {home, root} = workspace(t);
  const target = wrapperPathFor(root, home, process.platform, {PATH: ''});
  fs.mkdirSync(path.dirname(target), {recursive: true});
  fs.writeFileSync(target, '#!/bin/sh\necho mine\n');
  assert.throws(() => installWrapper({root, home, environment: {PATH: ''}}), /不是桥接生成的/);
});

test('removeWrapper leaves foreign files and removes generated ones', (t) => {
  const {home, root} = workspace(t);
  const target = wrapperPathFor(root, home, process.platform, {PATH: ''});
  fs.mkdirSync(path.dirname(target), {recursive: true});
  fs.writeFileSync(target, '#!/bin/sh\necho mine\n');
  assert.deepEqual(removeWrapper({root, home, environment: {PATH: ''}}), {removed: false, path: target});
  assert.equal(fs.existsSync(target), true);

  fs.writeFileSync(target, `${MARKER}\n`);
  assert.deepEqual(removeWrapper({root, home, environment: {PATH: ''}}), {removed: true, path: target});
  assert.equal(fs.existsSync(target), false);
});

test('agentExecutable finds cursor-agent on PATH', (t) => {
  if (process.platform === 'win32') return;
  const {base, home} = workspace(t);
  const bin = path.join(base, 'bin');
  fs.mkdirSync(bin, {recursive: true});
  const executable = path.join(bin, 'cursor-agent');
  fs.writeFileSync(executable, '#!/bin/sh\necho 2026.11.19-f005e9d\n');
  fs.chmodSync(executable, 0o755);
  assert.equal(agentExecutable({home, environment: {PATH: bin}}), executable);
});

test('installEntry replaces the official cursor-agent entry and removeEntry restores it', (t) => {
  if (process.platform === 'win32') return;
  const {base, home} = workspace(t);
  const bin = path.join(home, '.local', 'bin');
  fs.mkdirSync(bin, {recursive: true});
  const officialTarget = path.join(base, 'official.js');
  fs.writeFileSync(officialTarget, '#!/bin/sh\necho official\n');
  fs.chmodSync(officialTarget, 0o755);
  const entry = path.join(bin, 'cursor-agent');
  fs.symlinkSync(officialTarget, entry);
  const root = path.join(base, 'root');

  const installed = installEntry({root, home, environment: {}});
  assert.equal(installed.installed, true);
  assert.equal(installed.changed, true);
  assert.match(fs.readFileSync(entry, 'utf8'), /Managed by Cursor Bridge/);
  assert.equal(fs.readlinkSync(path.join(bin, 'cursor-agent-official')), officialTarget);
  assert.equal(entryStatus({home, environment: {}}).installed, true);

  // Idempotent re-run.
  assert.equal(installEntry({root, home, environment: {}}).changed, false);

  // The wrapper execs the preserved official launcher.
  const run = spawnSync('/bin/sh', [entry], {encoding: 'utf8'});
  assert.match(run.stdout, /official/);

  // A CLI self-update recreates the symlink; setup repairs it by moving the
  // new target aside and reinstalling the wrapper.
  fs.rmSync(entry);
  fs.symlinkSync(officialTarget, entry);
  assert.equal(installEntry({root, home, environment: {}}).changed, true);

  const removed = removeEntry({home, environment: {}});
  assert.equal(removed.removed, true);
  assert.equal(fs.readlinkSync(entry), officialTarget);
});

test('installEntry restores a stranded official launcher before installing', (t) => {
  // A crash between the two renames leaves the official launcher under the
  // backup name and no entry; install must self-heal instead of reporting
  // the CLI as missing.
  if (process.platform === 'win32') return;
  const {base, home} = workspace(t);
  const bin = path.join(home, '.local', 'bin');
  fs.mkdirSync(bin, {recursive: true});
  const officialTarget = path.join(base, 'official.js');
  fs.writeFileSync(officialTarget, '#!/bin/sh\necho official\n');
  fs.chmodSync(officialTarget, 0o755);
  fs.symlinkSync(officialTarget, path.join(bin, 'cursor-agent-official'));
  const root = path.join(base, 'root');

  const installed = installEntry({root, home, environment: {}});
  assert.equal(installed.installed, true);
  assert.equal(installed.changed, true);
  assert.match(fs.readFileSync(path.join(bin, 'cursor-agent'), 'utf8'), /Managed by Cursor Bridge/);
  assert.equal(fs.readlinkSync(path.join(bin, 'cursor-agent-official')), officialTarget);

  const removed = removeEntry({home, environment: {}});
  assert.equal(removed.removed, true);
  assert.equal(fs.readlinkSync(path.join(bin, 'cursor-agent')), officialTarget);
});

test('removeEntry drops the wrapper when the official launcher is missing', (t) => {
  // The wrapper falls back to `exec cursor-agent`; with no backup and the
  // wrapper itself on PATH that resolves to the wrapper again.
  if (process.platform === 'win32') return;
  const {home} = workspace(t);
  const bin = path.join(home, '.local', 'bin');
  fs.mkdirSync(bin, {recursive: true});
  const entry = path.join(bin, 'cursor-agent');
  fs.writeFileSync(entry, `#!/bin/sh\n${MARKER}\n`);
  assert.deepEqual(removeEntry({home, environment: {}}), {
    supported: true,
    removed: true,
    path: entry,
    reason: 'missing-backup'
  });
  assert.equal(fs.existsSync(entry), false);
});

function officialEntry(t) {
  const {base, home} = workspace(t);
  const bin = path.join(home, '.local', 'bin');
  fs.mkdirSync(bin, {recursive: true});
  const officialTarget = path.join(base, 'official.js');
  fs.writeFileSync(officialTarget, '#!/bin/sh\necho official\n');
  fs.chmodSync(officialTarget, 0o755);
  const entry = path.join(bin, 'cursor-agent');
  fs.symlinkSync(officialTarget, entry);
  return {base, home, bin, entry, officialTarget};
}

test('installEntry keeps the official launcher when staging the wrapper fails', (t) => {
  if (process.platform === 'win32') return;
  const {base, home, bin, entry, officialTarget} = officialEntry(t);
  const originalOpen = fs.openSync;
  fs.openSync = (file, flags, mode) => {
    if (String(file).endsWith('.tmp')) {
      const error = new Error('no space left on device');
      error.code = 'ENOSPC';
      throw error;
    }
    return originalOpen(file, flags, mode);
  };
  try {
    assert.throws(() => installEntry({root: path.join(base, 'root'), home, environment: {}}), (error) => error.code === 'ENOSPC');
  } finally {
    fs.openSync = originalOpen;
  }
  assert.equal(fs.readlinkSync(entry), officialTarget, 'the official launcher is untouched');
  assert.equal(fs.existsSync(path.join(bin, 'cursor-agent-official')), false, 'no backup was created');
  assert.equal(fs.readdirSync(bin).some((name) => name.endsWith('.tmp')), false, 'the temp file was cleaned up');
});

test('installEntry keeps the official launcher when the entry swap fails', (t) => {
  if (process.platform === 'win32') return;
  const {base, home, bin, entry, officialTarget} = officialEntry(t);
  const originalRename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (String(from) === entry) {
      const error = new Error('permission denied');
      error.code = 'EACCES';
      throw error;
    }
    return originalRename(from, to);
  };
  try {
    assert.throws(() => installEntry({root: path.join(base, 'root'), home, environment: {}}), (error) => error.code === 'EACCES');
  } finally {
    fs.renameSync = originalRename;
  }
  assert.equal(fs.readlinkSync(entry), officialTarget, 'the official launcher is untouched');
  assert.equal(fs.existsSync(path.join(bin, 'cursor-agent-official')), false, 'no backup was created');
  assert.equal(fs.readdirSync(bin).some((name) => name.endsWith('.tmp')), false, 'the temp file was cleaned up');
});

test('installEntry rolls the backup back when the wrapper rename fails', (t) => {
  if (process.platform === 'win32') return;
  const {base, home, bin, entry, officialTarget} = officialEntry(t);
  const originalRename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (String(from).endsWith('.tmp')) {
      const error = new Error('i/o error');
      error.code = 'EIO';
      throw error;
    }
    return originalRename(from, to);
  };
  try {
    assert.throws(() => installEntry({root: path.join(base, 'root'), home, environment: {}}), (error) => error.code === 'EIO');
  } finally {
    fs.renameSync = originalRename;
  }
  assert.equal(fs.readlinkSync(entry), officialTarget, 'the backup was moved back to the entry');
  assert.equal(fs.existsSync(path.join(bin, 'cursor-agent-official')), false, 'the backup is gone after the rollback');
  assert.equal(fs.readdirSync(bin).some((name) => name.endsWith('.tmp')), false, 'the temp file was cleaned up');
});

test('agentStatus reports a missing CLI without throwing', (t) => {
  const {home, root} = workspace(t);
  const status = agentStatus({root, home, environment: {PATH: ''}});
  assert.equal(status.installed, false);
  assert.equal(status.version, null);
  assert.equal(status.compatibility.status, 'unknown');
  assert.equal(status.wrapperInstalled, false);
  assert.equal(status.envReady, false);
});

test('shell config follows SHELL and ZDOTDIR', () => {
  assert.equal(shellConfigFor({home: '/home/u', plat: 'darwin', environment: {SHELL: '/bin/bash'}}), path.posix.join('/home/u', '.bashrc'));
  assert.equal(shellConfigFor({home: '/home/u', plat: 'darwin', environment: {SHELL: '/bin/zsh'}}), path.posix.join('/home/u', '.zshrc'));
  assert.equal(shellConfigFor({home: '/home/u', plat: 'darwin', environment: {SHELL: '/bin/zsh', ZDOTDIR: '/zdot'}}), path.posix.join('/zdot', '.zshrc'));
  assert.equal(shellConfigFor({home: '/home/u', plat: 'darwin', environment: {SHELL: '/usr/bin/fish'}}), null);
  assert.equal(shellConfigFor({home: 'C:\\Users\\u', plat: 'win32', environment: {}}), null);
});

test('shell config prefers an existing bashrc when SHELL is unset', (t) => {
  const {home} = workspace(t);
  fs.mkdirSync(home, {recursive: true});
  fs.writeFileSync(path.join(home, '.bashrc'), '');
  // shellConfigFor builds POSIX paths for any non-win32 platform, so the
  // expectation must use posix.join even when the test runs on Windows.
  assert.equal(shellConfigFor({home, plat: 'darwin', environment: {}}), path.posix.join(home, '.bashrc'));
  fs.writeFileSync(path.join(home, '.zshrc'), '');
  assert.equal(shellConfigFor({home, plat: 'darwin', environment: {}}), path.posix.join(home, '.zshrc'));
});

test("shell hook is idempotent and keeps the user's rc content", (t) => {
  const {base} = workspace(t);
  const file = path.join(base, 'shellrc');
  fs.writeFileSync(file, '# user config\nexport PATH="$PATH:/x"\n');
  const first = installShellHook({root: '/tmp/root', file});
  assert.equal(first.supported, true);
  assert.equal(first.installed, true);
  assert.equal(first.changed, true);
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /# >>> cursor-bridge >>>/);
  assert.match(text, /cursor-agent\(\) \{/);
  assert.match(text, /command cursor-agent "\$@"/);
  assert.match(text, /export PATH="\$PATH:\/x"/);

  const second = installShellHook({root: '/tmp/root', file});
  assert.equal(second.changed, false);
  assert.equal((text.match(/# >>> cursor-bridge >>>/g) || []).length, 1);
});

test('shell hook install leaves an identical rc file untouched', (t) => {
  // setup runs installShellHook on every start; an unchanged rc file must not
  // be rewritten just because the supervisor restarted.
  const {base} = workspace(t);
  const file = path.join(base, 'shellrc');
  fs.writeFileSync(file, '# user config\n');
  assert.equal(installShellHook({root: '/tmp/root', file}).changed, true);
  const frozen = new Date('2000-01-01T00:00:00Z');
  fs.utimesSync(file, frozen, frozen);
  assert.equal(installShellHook({root: '/tmp/root', file}).changed, false);
  assert.equal(Math.floor(fs.statSync(file).mtimeMs), frozen.getTime());
});

test('rc hooks keep the mode of an existing file and create a new one 0644', (t) => {
  if (process.platform === 'win32') return;
  const {base} = workspace(t);
  const file = path.join(base, 'shellrc');
  fs.writeFileSync(file, '# user config\n', {mode: 0o640});
  fs.chmodSync(file, 0o640);
  installShellHook({root: '/tmp/root', file});
  assert.equal(fs.statSync(file).mode & 0o777, 0o640);
  installEnvHook({root: '/tmp/root', file, plat: 'darwin'});
  assert.equal(fs.statSync(file).mode & 0o777, 0o640);
  removeShellHook({file});
  assert.equal(fs.statSync(file).mode & 0o777, 0o640);

  // A fresh rc file gets the conventional dotfile mode instead of 0600.
  const fresh = path.join(base, 'freshrc');
  installShellHook({root: '/tmp/root', file: fresh});
  assert.equal(fs.statSync(fresh).mode & 0o777, 0o644 & ~process.umask());
});

test('rc hook install writes in place when the rc directory is read-only', {skip: process.platform === 'win32'}, (t) => {
  // A directory that forbids temp entries but a file the user can still write:
  // the old in-place write worked here, and the hook install must not regress.
  const {base} = workspace(t);
  const dir = path.join(base, 'readonly');
  fs.mkdirSync(dir);
  const file = path.join(dir, 'shellrc');
  fs.writeFileSync(file, '# user config\n');
  fs.chmodSync(dir, 0o555);
  try {
    const result = installShellHook({root: '/tmp/root', file});
    assert.equal(result.installed, true);
    assert.match(fs.readFileSync(file, 'utf8'), /# >>> cursor-bridge >>>/);
  } finally {
    fs.chmodSync(dir, 0o755);
  }
});

test('rc hooks write through a symlinked rc file and keep the link', (t) => {
  // Dotfile managers link .zshrc into a repository; the atomic replace must
  // land on the real file instead of turning the link into a regular file.
  if (process.platform === 'win32') return;
  const {base} = workspace(t);
  const real = path.join(base, 'dotfiles', 'zshrc');
  fs.mkdirSync(path.dirname(real), {recursive: true});
  fs.writeFileSync(real, '# user config\n');
  const link = path.join(base, 'zshrc');
  const relative = path.relative(base, real);
  fs.symlinkSync(relative, link);
  const installed = installShellHook({root: '/tmp/root', file: link});
  assert.equal(installed.installed, true);
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
  assert.equal(fs.readlinkSync(link), relative);
  assert.match(fs.readFileSync(real, 'utf8'), /# >>> cursor-bridge >>>/);
  assert.equal(removeShellHook({file: link}).removed, true);
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
  assert.doesNotMatch(fs.readFileSync(real, 'utf8'), /cursor-bridge/);
});

test('removeShellHook deletes only the managed block', (t) => {
  const {base} = workspace(t);
  const file = path.join(base, 'shellrc');
  fs.writeFileSync(file, '# user config\nexport PATH="$PATH:/x"\n');
  installShellHook({root: '/tmp/root', file});
  assert.equal(shellHookStatus({file}).installed, true);
  const result = removeShellHook({file});
  assert.equal(result.removed, true);
  const text = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(text, /cursor-bridge/);
  assert.match(text, /export PATH="\$PATH:\/x"/);
  assert.equal(shellHookStatus({file}).installed, false);
  // Removing twice is a no-op rather than an error.
  assert.equal(removeShellHook({file}).removed, false);
});

test('shell hook refuses an rc file with an orphaned BEGIN marker', (t) => {
  // The supervisor rewrites the hook on every start; appending a second block
  // next to an orphan makes a later remove span across the user's content.
  const {base} = workspace(t);
  const file = path.join(base, 'shellrc');
  const original = `# user config\n${HOOK_BEGIN}\nexport PATH="$PATH:/x"\n`;
  fs.writeFileSync(file, original);
  assert.deepEqual(installShellHook({root: '/tmp/root', file}), {
    supported: true,
    path: file,
    installed: false,
    changed: false,
    reason: 'corrupt'
  });
  assert.deepEqual(removeShellHook({file}), {
    supported: true,
    path: file,
    removed: false,
    reason: 'corrupt'
  });
  assert.equal(fs.readFileSync(file, 'utf8'), original);
});

test('shell hook refuses duplicated, unmatched or reversed markers', (t) => {
  const {base} = workspace(t);
  const file = path.join(base, 'shellrc');
  const block = `${HOOK_BEGIN}\nbody\n${HOOK_END}\n`;
  const cases = [
    `${HOOK_BEGIN}\nbody\n${HOOK_BEGIN}\nbody\n${HOOK_END}\n`,
    `${HOOK_BEGIN}\nbody\n${HOOK_END}\n${HOOK_END}\n`,
    `${HOOK_END}\nbody\n`,
    `${HOOK_END}\nbody\n${HOOK_BEGIN}\n`,
    `${block}${block}`,
    `${block}# user config\n${block}`
  ];
  for (const original of cases) {
    fs.writeFileSync(file, original);
    assert.equal(installShellHook({root: '/tmp/root', file}).reason, 'corrupt', original);
    assert.equal(removeShellHook({file}).reason, 'corrupt', original);
    assert.equal(fs.readFileSync(file, 'utf8'), original, original);
  }
});

test('hook status reports corrupt markers instead of claiming installed', (t) => {
  const {base} = workspace(t);
  const shell = path.join(base, 'shellrc');
  fs.writeFileSync(shell, `# user config\n${HOOK_BEGIN}\nexport PATH="$PATH:/x"\n`);
  assert.deepEqual(shellHookStatus({file: shell}), {supported: true, path: shell, installed: false, reason: 'corrupt'});
  const env = path.join(base, 'envrc');
  fs.writeFileSync(env, `# user config\n${ENV_HOOK_BEGIN}\nbody\n`);
  assert.deepEqual(envHookStatus({file: env, plat: 'darwin'}), {supported: true, path: env, installed: false, reason: 'corrupt'});
});

test('install then remove keeps blank lines outside the managed block', (t) => {
  const {base} = workspace(t);
  const file = path.join(base, 'shellrc');
  const original = '# top\n\n\n\nmiddle\n\n\n\n# bottom\nexport PATH="$PATH:/x"\n';
  fs.writeFileSync(file, original);
  assert.equal(installShellHook({root: '/tmp/root', file}).changed, true);
  // A second install replaces the block instead of appending another one.
  assert.equal(installShellHook({root: '/tmp/root', file}).changed, false);
  assert.equal(removeShellHook({file}).removed, true);
  const text = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(text, /cursor-bridge/);
  // Only the separator newlines around the block may change; removing the
  // block must not collapse runs of blank lines elsewhere in the file.
  assert.equal(text, `${original.replace(/\n+$/, '')}\n\n`);
});

test('a comment quoting a marker is not treated as a managed block', (t) => {
  // Markers are whole comment lines; a mention inside a sentence must neither
  // block installation nor widen the rewrite across the user's content.
  const {base} = workspace(t);
  const file = path.join(base, 'shellrc');
  const original = `# The hook starts with "# >>> cursor-bridge >>>" below.\nexport PATH="$PATH:/x"\n`;
  fs.writeFileSync(file, original);
  assert.equal(installShellHook({root: '/tmp/root', file}).installed, true);
  assert.equal(removeShellHook({file}).removed, true);
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /starts with "# >>> cursor-bridge >>>"/);
  assert.equal(text, `${original.replace(/\n+$/, '')}\n\n`);
});

test('a commented-out old block is preserved instead of being rewritten', (t) => {
  // Disabling the hook by commenting every line is a user edit, not a block
  // to replace: its notes must survive both install and remove.
  const {base} = workspace(t);
  const file = path.join(base, 'shellrc');
  const commented = `${HOOK_BEGIN}\n# my old notes\n${HOOK_END}\n`
    .split('\n')
    .map((line) => (line ? `#${line}` : line))
    .join('\n');
  fs.writeFileSync(file, `# user config\n${commented}`);
  assert.equal(installShellHook({root: '/tmp/root', file}).installed, true);
  assert.match(fs.readFileSync(file, 'utf8'), /## my old notes/);
  assert.equal(removeShellHook({file}).removed, true);
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /# user config/);
  assert.match(text, /## my old notes/);
  assert.doesNotMatch(text, /^# >>> cursor-bridge >>>$/m);
});

test('CRLF and BOM prefixed rc files are rewritten without deleting user content', (t) => {
  const {base} = workspace(t);
  const file = path.join(base, 'shellrc');
  const crlf = `# user config\r\n${HOOK_BEGIN}\r\nbody\r\n${HOOK_END}\r\nexport PATH="$PATH:/x"\r\n`;
  fs.writeFileSync(file, crlf);
  assert.equal(installShellHook({root: '/tmp/root', file}).installed, true);
  assert.equal(removeShellHook({file}).removed, true);
  let text = fs.readFileSync(file, 'utf8');
  assert.match(text, /# user config/);
  assert.match(text, /export PATH="\$PATH:\/x"/);
  assert.doesNotMatch(text, /cursor-bridge/);
  // A UTF-8 BOM ahead of the block must not hide it from the rewrite either.
  fs.writeFileSync(file, `\uFEFF${HOOK_BEGIN}\nbody\n${HOOK_END}\nuser line\n`);
  assert.equal(installShellHook({root: '/tmp/root', file}).installed, true);
  assert.equal(removeShellHook({file}).removed, true);
  text = fs.readFileSync(file, 'utf8');
  assert.match(text, /user line/);
  assert.doesNotMatch(text, /cursor-bridge/);
});

test('env hook only injects while Cursor resolves its shell environment', () => {
  const text = envHookText({root: '/tmp/root', plat: 'darwin'});
  assert.match(text, /# >>> cursor-bridge agents-window >>>/);
  assert.match(text, /VSCODE_RESOLVING_ENVIRONMENT:-/);
  assert.match(text, /\. '\/tmp\/root\/agent-env'/);
  assert.match(text, /export NODE_USE_ENV_PROXY=1/);
  assert.match(text, /export NO_PROXY=/);
  assert.match(text, /# <<< cursor-bridge agents-window <<</);
  assert.equal(envHookText({root: '/tmp/root', plat: 'win32'}), '');
});

test('Agents Window hook survives the CLI takeover switch and removes independently', (t) => {
  // The rc-file blocks are POSIX-only; Windows has no shell hook to preserve.
  if (process.platform === 'win32') return;
  const {base} = workspace(t);
  const file = path.join(base, 'shellrc');
  fs.writeFileSync(file, '# user config\n');
  assert.equal(installShellHook({root: '/tmp/root', file}).installed, true);
  const first = installEnvHook({root: '/tmp/root', file});
  assert.equal(first.supported, true);
  assert.equal(first.changed, true);
  assert.equal(envHookStatus({file}).installed, true);
  // Idempotent: a second install replaces the block instead of duplicating it.
  assert.equal(installEnvHook({root: '/tmp/root', file}).changed, false);
  let text = fs.readFileSync(file, 'utf8');
  assert.equal((text.match(/# >>> cursor-bridge agents-window >>>/g) || []).length, 1);

  // Switching the CLI takeover off must not remove the Agents Window injection.
  removeShellHook({file});
  text = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(text, /# >>> cursor-bridge >>>/);
  assert.match(text, /# >>> cursor-bridge agents-window >>>/);

  // Removing the env hook must leave the CLI takeover block alone.
  assert.equal(installShellHook({root: '/tmp/root', file}).installed, true);
  assert.equal(removeEnvHook({file}).removed, true);
  text = fs.readFileSync(file, 'utf8');
  assert.match(text, /# >>> cursor-bridge >>>/);
  assert.doesNotMatch(text, /agents-window/);
  assert.match(text, /# user config/);
  // Removing twice is a no-op rather than an error.
  assert.equal(removeEnvHook({file}).removed, false);
});

test('env hook install leaves an identical rc file untouched', (t) => {
  const {base} = workspace(t);
  const file = path.join(base, 'shellrc');
  fs.writeFileSync(file, '# user config\n');
  // Exercise the POSIX logic on every runner; the hook itself is not offered
  // on Windows, so the default plat would return supported:false there.
  assert.equal(installEnvHook({root: '/tmp/root', file, plat: 'darwin'}).changed, true);
  const frozen = new Date('2000-01-01T00:00:00Z');
  fs.utimesSync(file, frozen, frozen);
  assert.equal(installEnvHook({root: '/tmp/root', file, plat: 'darwin'}).changed, false);
  assert.equal(Math.floor(fs.statSync(file).mtimeMs), frozen.getTime());
});

test('env hook refuses an rc file with corrupt markers', (t) => {
  // installEnvHook runs on every supervisor start, so an orphaned block must
  // be refused instead of duplicated. plat is explicit: Windows skips the
  // rc hook entirely, but the POSIX logic is still worth testing there.
  const {base} = workspace(t);
  const file = path.join(base, 'shellrc');
  const block = `${ENV_HOOK_BEGIN}\nbody\n${ENV_HOOK_END}\n`;
  const cases = [
    `# user config\n${ENV_HOOK_BEGIN}\nbody\n`,
    `${ENV_HOOK_BEGIN}\nbody\n${ENV_HOOK_BEGIN}\nbody\n${ENV_HOOK_END}\n`,
    `${ENV_HOOK_BEGIN}\nbody\n${ENV_HOOK_END}\n${ENV_HOOK_END}\n`,
    `${ENV_HOOK_END}\nbody\n`,
    `${ENV_HOOK_END}\nbody\n${ENV_HOOK_BEGIN}\n`,
    `${block}${block}`,
    `${block}# user config\n${block}`
  ];
  for (const original of cases) {
    fs.writeFileSync(file, original);
    assert.equal(installEnvHook({root: '/tmp/root', file, plat: 'darwin'}).reason, 'corrupt', original);
    assert.equal(removeEnvHook({file, plat: 'darwin'}).reason, 'corrupt', original);
    assert.equal(fs.readFileSync(file, 'utf8'), original, original);
  }
});

test('env hook install then remove keeps blank lines outside the block', (t) => {
  const {base} = workspace(t);
  const file = path.join(base, 'shellrc');
  const original = '# top\n\n\n\nmiddle\n\n\n\n# bottom\nexport PATH="$PATH:/x"\n';
  fs.writeFileSync(file, original);
  assert.equal(installEnvHook({root: '/tmp/root', file, plat: 'darwin'}).changed, true);
  assert.equal(installEnvHook({root: '/tmp/root', file, plat: 'darwin'}).changed, false);
  assert.equal(removeEnvHook({file, plat: 'darwin'}).removed, true);
  const text = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(text, /agents-window/);
  assert.equal(text, `${original.replace(/\n+$/, '')}\n\n`);
});

test('Statsig cache candidates cover both Grok Build layouts and the override dir', () => {
  const home = '/home/u';
  const plain = statsigBootstrapCandidates({home, environment: {}, plat: 'darwin'});
  assert.ok(plain.includes('/home/u/.grok/build-desktop/cloud-blobs/statsig-bootstrap.json'));
  assert.ok(plain.includes('/home/u/.molten-glass/cloud-blobs/statsig-bootstrap.json'));
  const custom = statsigBootstrapCandidates({home, environment: {MOLTEN_GLASS_DAEMON_DIR: '/custom/daemon'}, plat: 'darwin'});
  assert.equal(custom[0], '/custom/daemon/cloud-blobs/statsig-bootstrap.json');
  // Windows uses the same layouts; the hosted build appends /build-desktop
  // when MOLTEN_GLASS_DAEMON_DIR is set (gl() in the engine).
  const windows = statsigBootstrapCandidates({home: 'C:\\Users\\u', environment: {}, plat: 'win32'});
  assert.ok(windows.includes(path.win32.join('C:', 'Users', 'u', '.grok', 'build-desktop', 'cloud-blobs', 'statsig-bootstrap.json')));
  assert.ok(windows.includes(path.win32.join('C:', 'Users', 'u', '.molten-glass', 'cloud-blobs', 'statsig-bootstrap.json')));
  // The Windows workbench uses its own nested cache instead of a ~/.grok tree.
  assert.ok(windows.includes(path.win32.join('C:', 'Users', 'u', '.cursor', 'statsig-cache.json')));
  const hostedCustom = statsigBootstrapCandidates({
    home: 'C:\\Users\\u',
    environment: {MOLTEN_GLASS_DAEMON_DIR: 'D:\\daemon', MOLTEN_GLASS_HOSTED: '1'},
    plat: 'win32'
  });
  assert.equal(hostedCustom[0], path.win32.join('D:', 'daemon', 'build-desktop', 'cloud-blobs', 'statsig-bootstrap.json'));
});

test('the Statsig cache exposes local-loop under either the literal or hashed key', (t) => {
  const {base} = workspace(t);
  const file = path.join(base, 'statsig.json');
  const write = (value) => {
    fs.writeFileSync(file, JSON.stringify(value));
    return statsigLocalLoop(file);
  };
  assert.equal(write({gates: {[LOCAL_LOOP_GATE]: true}}), true);
  assert.equal(write({gates: {[LOCAL_LOOP_HASH]: false}}), false);
  assert.equal(write({gates: {[LOCAL_LOOP_GATE]: {value: false}}}), false);
  assert.equal(write({gates: {}}), null);
  // The Windows workbench keeps a stringified payload under `data` and keys
  // the gates only by the hashed name.
  const payload = {feature_gates: {[LOCAL_LOOP_HASH]: {name: LOCAL_LOOP_HASH, value: true}}};
  assert.equal(write({data: JSON.stringify(payload), userID: 'u'}), true);
  payload.feature_gates[LOCAL_LOOP_HASH].value = false;
  assert.equal(write({data: JSON.stringify(payload), userID: 'u'}), false);
  fs.writeFileSync(file, '{');
  assert.equal(statsigLocalLoop(file), null);
});

test('the active Statsig cache follows the daemon dir or the newest file', (t) => {
  const {base} = workspace(t);
  const managed = path.join(base, '.grok', 'build-desktop', 'cloud-blobs', 'statsig-bootstrap.json');
  const local = path.join(base, '.molten-glass', 'cloud-blobs', 'statsig-bootstrap.json');
  for (const file of [managed, local]) {
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, JSON.stringify({gates: {}}));
  }
  const old = new Date('2000-01-01T00:00:00Z');
  fs.utimesSync(managed, old, old);
  fs.utimesSync(local, new Date('2001-01-01T00:00:00Z'), new Date('2001-01-01T00:00:00Z'));
  // The helper joins with the POSIX separator (the mock platform is darwin),
  // so compare normalised paths to keep the Windows runner in agreement.
  assert.equal(path.normalize(activeStatsigBootstrap({home: base, environment: {}, plat: 'darwin'})), path.normalize(local));
  // An explicit daemon dir wins even when the other file is newer.
  assert.equal(path.normalize(activeStatsigBootstrap({home: base, environment: {MOLTEN_GLASS_DAEMON_DIR: path.join(base, '.grok', 'build-desktop')}, plat: 'darwin'})), path.normalize(managed));
  assert.equal(activeStatsigBootstrap({home: path.join(base, 'empty'), environment: {}, plat: 'darwin'}), null);
});

test('daemon probes recognise local-loop, protocol flags and only keep bridge variables', () => {
  assert.equal(parseDaemonCommand('grok-agents --local-loop').localLoop, true);
  assert.equal(parseDaemonCommand('grok-agents').localLoop, false);
  assert.equal(parseDaemonCommand('grok-agents --local-loop=1').localLoop, false);
  assert.equal(parseDaemonCommand('grok-agents').httpCompatibility, null);
  assert.equal(parseDaemonCommand('grok-agents --http-compatibility http1.0').httpCompatibility, 'http1.0');
  assert.equal(parseDaemonCommand('grok-agents --http-compatibility=http1.1').httpCompatibility, 'http1.1');
  assert.equal(parseDaemonCommand('grok-agents --http-compatibility http2').httpCompatibility, 'http2');
  assert.deepEqual(
    parseDaemonEnv('FOO=bar HTTPS_PROXY=http://127.0.0.1:58160 NODE_EXTRA_CA_CERTS=/tmp/ca.crt NODE_USE_ENV_PROXY=1'),
    {HTTPS_PROXY: 'http://127.0.0.1:58160', NODE_EXTRA_CA_CERTS: '/tmp/ca.crt', NODE_USE_ENV_PROXY: '1'}
  );
});

test('daemon protocol reconciliation reloads only a mismatched daemon and respects cooldown', (t) => {
  const {base} = workspace(t);
  const settingsFile = path.join(base, 'settings.json');
  fs.writeFileSync(settingsFile, JSON.stringify({'cursor.general.disableHttp2': true, 'cursor.general.disableHttp1SSE': true}));
  const killed = [];
  let time = 1000;
  const run = (compatibility, pids = [4242]) => reconcileDaemonProtocol({
    home: base,
    plat: 'darwin',
    environment: {},
    settingsFile,
    probes: {pids: () => pids, compatibility},
    kill: (pid, signal) => killed.push([pid, signal]),
    now: () => time,
    graceMs: 0
  });
  assert.deepEqual(run('http2', []), {active: false, restarted: false, expected: null, current: null, from: null, to: null, killed: []});
  const match = run('http1.0');
  assert.equal(match.restarted, false);
  assert.equal(match.current, 'http1.0');
  assert.equal(match.expected, 'http1.0');
  const mismatch = run('http2');
  assert.equal(mismatch.restarted, true);
  assert.equal(mismatch.from, 'http2');
  assert.equal(mismatch.to, 'http1.0');
  assert.deepEqual(mismatch.killed, [4242]);
  assert.deepEqual(killed, [[4242, 'SIGTERM']]);
  const cooled = run('http2', [5555]);
  assert.equal(cooled.restarted, false);
  assert.equal(cooled.reason, 'cooldown');
  assert.equal(killed.length, 1);
  time += 5000;
  const retried = run('http2', [5555]);
  assert.equal(retried.restarted, true);
  assert.deepEqual(retried.killed, [5555]);
});

test('daemon protocol reconciliation waits for the settings change to settle before reloading', (t) => {
  const {base} = workspace(t);
  const settingsFile = path.join(base, 'settings.json');
  fs.writeFileSync(settingsFile, JSON.stringify({'cursor.general.disableHttp2': false, 'cursor.general.disableHttp1SSE': false}));
  const killed = [];
  let time = 1000;
  const run = () => reconcileDaemonProtocol({
    home: base,
    plat: 'darwin',
    environment: {},
    settingsFile,
    probes: {pids: () => [4242], compatibility: 'http1.0'},
    kill: (pid) => killed.push(pid),
    now: () => time
  });
  const first = run();
  assert.equal(first.restarted, false);
  assert.equal(first.reason, 'grace');
  assert.equal(killed.length, 0);
  time += 3000;
  const second = run();
  assert.equal(second.restarted, true);
  assert.deepEqual(killed, [4242]);
  const lingering = run();
  assert.equal(lingering.restarted, false);
  assert.equal(lingering.reason, 'cooldown');
  assert.deepEqual(killed, [4242], 'the same pid is not signalled twice');
});

test('daemon protocol reconciliation reads daemon.log startup flags', (t) => {
  const {base} = workspace(t);
  const settingsFile = path.join(base, 'settings.json');
  fs.writeFileSync(settingsFile, JSON.stringify({'cursor.general.disableHttp2': false, 'cursor.general.disableHttp1SSE': false}));
  const log = path.join(base, '.grok', 'agent-host-daemon', 'daemon.log');
  fs.mkdirSync(path.dirname(log), {recursive: true});
  fs.writeFileSync(log, `agent-host-daemon: process title "grok-agents", started with ${JSON.stringify(['--detached', '--http-compatibility', 'http1.1'])}`);
  const killed = [];
  const result = reconcileDaemonProtocol({
    home: base,
    plat: 'darwin',
    environment: {},
    settingsFile,
    probes: {pids: () => [99]},
    kill: (pid) => killed.push(pid),
    now: () => 1000,
    graceMs: 0
  });
  assert.equal(result.expected, 'http2');
  assert.equal(result.current, 'http1.1');
  assert.equal(result.restarted, true);
  assert.deepEqual(killed, [99]);
  fs.writeFileSync(log, 'agent-host-daemon: process title "grok-agents", started with ["--detached"]');
  const matched = reconcileDaemonProtocol({
    home: base,
    plat: 'darwin',
    environment: {},
    settingsFile,
    probes: {pids: () => [77], compatibility: null, command: () => 'grok-agents --http-compatibility http1.0'},
    kill: () => {},
    now: () => 999999
  });
  assert.equal(matched.current, 'http2', 'log startup flags win over a bare command line');
  assert.equal(matched.restarted, false);
});

test('daemon protocol reconciliation reads the newest startup flags beyond the tail window', (t) => {
  const {base} = workspace(t);
  const settingsFile = path.join(base, 'settings.json');
  fs.writeFileSync(settingsFile, JSON.stringify({'cursor.general.disableHttp2': false, 'cursor.general.disableHttp1SSE': false}));
  const log = path.join(base, '.grok', 'agent-host-daemon', 'daemon.log');
  fs.mkdirSync(path.dirname(log), {recursive: true});
  const padding = (lines) => '2026-12-15T00:00:00.000Z INFO keep-alive padding line\n'.repeat(lines);
  fs.writeFileSync(log, [
    `agent-host-daemon: started with ${JSON.stringify(['--http-compatibility', 'http1.1'])}`,
    padding(2000),
    'agent-host-daemon: started with ["--detached"]',
    padding(8000)
  ].join('\n'));
  const killed = [];
  const result = reconcileDaemonProtocol({
    home: base,
    plat: 'darwin',
    environment: {},
    settingsFile,
    probes: {pids: () => [99]},
    kill: (pid) => killed.push(pid),
    now: () => 1000,
    graceMs: 0
  });
  assert.equal(result.expected, 'http2');
  assert.equal(result.current, 'http2', 'the newest launch wins even past the tail window');
  assert.equal(result.restarted, false);
  assert.deepEqual(killed, []);
});

test('daemon protocol reconciliation falls back to the Windows command line', (t) => {
  const {base} = workspace(t);
  const settingsFile = path.join(base, 'settings.json');
  fs.writeFileSync(settingsFile, JSON.stringify({'cursor.general.disableHttp2': true, 'cursor.general.disableHttp1SSE': false}));
  const killed = [];
  const result = reconcileDaemonProtocol({
    home: base,
    plat: 'win32',
    environment: {},
    settingsFile,
    probes: {pids: () => [321], compatibility: null, command: () => 'grok-agents --http-compatibility http1.0'},
    kill: (pid) => killed.push(pid),
    now: () => 1000,
    graceMs: 0
  });
  assert.equal(result.expected, 'http1.1');
  assert.equal(result.current, 'http1.0');
  assert.equal(result.restarted, true);
  assert.deepEqual(killed, [321]);
});

test('Agents Window health names the layer that is actually wrong', () => {
  assert.equal(agentsWindowHealth({hookInstalled: false}), 'hook-missing');
  assert.equal(agentsWindowHealth({hookInstalled: true}), 'daemon-stopped');
  assert.equal(agentsWindowHealth({hookInstalled: true, pid: 1, command: 'grok-agents --local-loop', env: {HTTPS_PROXY: 'http://127.0.0.1:58160'}}), 'local-loop-on');
  assert.equal(agentsWindowHealth({hookInstalled: true, pid: 1, env: {}, envRead: true}), 'proxy-missing');
  // Direct 443 sockets belong to non-MITM domains and must not turn a healthy
  // daemon into a failure state.
  assert.equal(agentsWindowHealth({hookInstalled: true, pid: 1, env: {HTTPS_PROXY: 'http://127.0.0.1:58160'}}), 'ok');
});

test('Agents Window health treats an unreadable environment as unverified', () => {
  // A bridge socket is proof even when the process environment is opaque.
  assert.equal(agentsWindowHealth({hookInstalled: true, pid: 1, env: {}, connections: {viaProxy: 1, direct: 0}}), 'ok');
  // macOS cannot read another process' environment; an empty env is not proof
  // that the proxy variable is missing.
  assert.equal(agentsWindowHealth({hookInstalled: true, pid: 1, env: {}, connections: null}), 'connection-unverified');
  // A readable /proc environment that lacks the proxy is a real failure even
  // when the daemon also holds direct 443 sockets (those are normal).
  assert.equal(agentsWindowHealth({hookInstalled: true, pid: 1, plat: 'linux', env: {}, envRead: true, connections: {viaProxy: 0, direct: 1}}), 'proxy-missing');
  // Only a successful Linux /proc read makes an empty env a real failure.
  assert.equal(agentsWindowHealth({hookInstalled: true, pid: 1, plat: 'linux', env: {}, envRead: true, connections: null}), 'proxy-missing');
  // local-loop still wins over every other signal.
  assert.equal(agentsWindowHealth({hookInstalled: true, pid: 1, command: 'grok-agents --local-loop', env: {}, connections: {viaProxy: 1, direct: 0}}), 'local-loop-on');
});

test('daemon connection counting is scoped to the daemon pid', () => {
  const calls = [];
  const exec = (command, args, options) => {
    calls.push({command, args, options});
    return {status: 0, stdout: [
      'grok-agents 4242 user 24u IPv4 0x1 0t0 TCP 127.0.0.1:52222->127.0.0.1:58160 (ESTABLISHED)',
      'grok-agents 4242 user 25u IPv4 0x1 0t0 TCP 127.0.0.1:52223->93.184.216.34:443 (ESTABLISHED)'
    ].join('\n')};
  };
  assert.deepEqual(daemonConnections(4242, 'http://127.0.0.1:58160', exec), {viaProxy: 1, direct: 1});
  assert.equal(calls[0].command, 'lsof');
  // Without -a lsof ORs -p with -iTCP and prints every process' sockets, which
  // turned unrelated bridge connections into a false "daemon is routed".
  assert.ok(calls[0].args.includes('-a'), 'lsof must AND its pid and socket filters');
  assert.deepEqual(calls[0].args, ['-nP', '-a', '-p', '4242', '-iTCP', '-sTCP:ESTABLISHED']);
  // A failed probe stays unknown instead of reporting zero sockets.
  assert.equal(daemonConnections(4242, 'http://127.0.0.1:58160', () => ({status: 1, stdout: ''})), null);
});

test('Agents Window status forwards the environment read flag and connection evidence', (t) => {
  const {home} = workspace(t);
  const probes = (read, connections) => ({
    pids: () => [4242],
    command: () => '',
    environment: () => ({text: '', read}),
    connections: () => connections
  });
  const base = {home, plat: 'linux', environment: {PATH: ''}, proxy: 'http://127.0.0.1:58160'};
  // Linux /proc was readable and has no proxy: a definitive failure.
  assert.equal(agentsWindowStatus({...base, probes: probes(true, {viaProxy: 0, direct: 0})}).health, 'proxy-missing');
  // The same empty environment on an opaque platform is only unverified.
  assert.equal(agentsWindowStatus({...base, probes: probes(false, {viaProxy: 0, direct: 0})}).health, 'connection-unverified');
  // A bridge socket proves the routing even without the variable.
  assert.equal(agentsWindowStatus({...base, probes: probes(false, {viaProxy: 2, direct: 1})}).health, 'ok');
  const status = agentsWindowStatus({...base, probes: probes(true, {viaProxy: 0, direct: 1})});
  assert.equal(status.health, 'proxy-missing');
  assert.deepEqual(status.connections, {viaProxy: 0, direct: 1});
});

test('Agents Window health knows when the Windows launch entry is the missing layer', () => {
  assert.equal(agentsWindowHealth({plat: 'win32', entryInstalled: false}), 'entry-missing');
  assert.equal(agentsWindowHealth({plat: 'win32', entryInstalled: true}), 'daemon-stopped');
  assert.equal(agentsWindowHealth({plat: 'win32', entryInstalled: true, statsig: {localLoop: true}}), 'local-loop-cached');
  assert.equal(agentsWindowHealth({plat: 'win32', entryInstalled: true, pid: 1, command: 'x --local-loop'}), 'local-loop-on');
  assert.equal(agentsWindowHealth({plat: 'win32', entryInstalled: true, pid: 1, connections: {viaProxy: 1, direct: 0}}), 'ok');
  // Windows cannot read the daemon's environment; no socket is a hint, not a
  // proven proxy failure.
  assert.equal(agentsWindowHealth({plat: 'win32', entryInstalled: true, pid: 1, connections: {viaProxy: 0, direct: 1}}), 'connection-unverified');
  // Current builds host the agent inside the app instead of a separate daemon;
  // the app's own socket to the bridge is equally good evidence.
  assert.equal(agentsWindowHealth({plat: 'win32', entryInstalled: true, connections: {viaProxy: 2, direct: 0}}), 'ok');
  assert.equal(agentsWindowHealth({plat: 'win32', entryInstalled: true, connections: {viaProxy: 0, direct: 1}}), 'connection-unverified');
  assert.equal(agentsWindowHealth({plat: 'win32', entryInstalled: true, connections: {viaProxy: 0, direct: 0}}), 'daemon-stopped');
});

test('local-loop repair merges the override, backs it up and restores it', (t) => {
  const {base} = workspace(t);
  const daemon = path.join(base, 'daemon');
  const statsig = path.join(daemon, 'cloud-blobs', 'statsig-bootstrap.json');
  fs.mkdirSync(path.dirname(statsig), {recursive: true});
  fs.writeFileSync(statsig, JSON.stringify({gates: {[LOCAL_LOOP_GATE]: true}}));
  const override = path.join(path.dirname(statsig), GATE_OVERRIDE_FILE);
  // A user override already present must survive the merge.
  fs.writeFileSync(override, JSON.stringify({other: {value: true}}));
  const environment = {MOLTEN_GLASS_DAEMON_DIR: daemon};
  const fixed = fixAgentsWindowLocalLoop({home: base, environment, plat: 'darwin'});
  assert.equal(fixed.ok, true);
  assert.equal(fixed.changed, true);
  const data = JSON.parse(fs.readFileSync(override, 'utf8'));
  assert.deepEqual(data.other, {value: true});
  assert.deepEqual(data[LOCAL_LOOP_GATE], {value: false, expiresAt: null});
  assert.equal(fs.existsSync(`${override}.cursor-bridge.bak`), true);
  assert.equal(fixAgentsWindowLocalLoop({home: base, environment, plat: 'darwin'}).changed, false);
  const restored = removeAgentsWindowLocalLoopFix({home: base, environment, plat: 'darwin'});
  assert.equal(restored.removed, true);
  assert.equal(restored.restored, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(override, 'utf8')), {other: {value: true}});
});

test('local-loop repair does not follow a symlinked override into the dotfile', {skip: process.platform === 'win32'}, (t) => {
  // The backup is taken beside the link while the write replaces the link, so
  // the real dotfile must never receive the bridge's gate override.
  const {base} = workspace(t);
  const daemon = path.join(base, 'daemon');
  const statsig = path.join(daemon, 'cloud-blobs', 'statsig-bootstrap.json');
  fs.mkdirSync(path.dirname(statsig), {recursive: true});
  fs.writeFileSync(statsig, JSON.stringify({gates: {}}));
  const real = path.join(base, 'dotfiles', 'overrides.json');
  fs.mkdirSync(path.dirname(real), {recursive: true});
  fs.writeFileSync(real, JSON.stringify({other: {value: true}}));
  const override = path.join(path.dirname(statsig), GATE_OVERRIDE_FILE);
  fs.symlinkSync(real, override);
  const environment = {MOLTEN_GLASS_DAEMON_DIR: daemon};

  const fixed = fixAgentsWindowLocalLoop({home: base, environment, plat: 'darwin'});
  assert.equal(fixed.ok, true);
  assert.equal(fs.lstatSync(override).isSymbolicLink(), false, 'the write replaces the link instead of following it');
  assert.deepEqual(JSON.parse(fs.readFileSync(real, 'utf8')), {other: {value: true}}, 'the linked dotfile stays untouched');
  assert.deepEqual(JSON.parse(fs.readFileSync(override, 'utf8'))[LOCAL_LOOP_GATE], {value: false, expiresAt: null});

  const restored = removeAgentsWindowLocalLoopFix({home: base, environment, plat: 'darwin'});
  assert.equal(restored.restored, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(override, 'utf8')), {other: {value: true}});
  assert.deepEqual(JSON.parse(fs.readFileSync(real, 'utf8')), {other: {value: true}}, 'restoring never touches the dotfile either');
});

test('local-loop repair removes a file it created on its own', (t) => {
  const {base} = workspace(t);
  const daemon = path.join(base, 'daemon');
  const statsig = path.join(daemon, 'cloud-blobs', 'statsig-bootstrap.json');
  fs.mkdirSync(path.dirname(statsig), {recursive: true});
  fs.writeFileSync(statsig, JSON.stringify({gates: {}}));
  const environment = {MOLTEN_GLASS_DAEMON_DIR: daemon};
  assert.equal(fixAgentsWindowLocalLoop({home: base, environment, plat: 'darwin'}).ok, true);
  const override = path.join(path.dirname(statsig), GATE_OVERRIDE_FILE);
  assert.deepEqual(JSON.parse(fs.readFileSync(override, 'utf8'))[LOCAL_LOOP_GATE], {value: false, expiresAt: null});
  assert.equal(fs.existsSync(`${override}.cursor-bridge.bak`), false);
  assert.equal(removeAgentsWindowLocalLoopFix({home: base, environment, plat: 'darwin'}).removed, true);
  assert.equal(fs.existsSync(override), false);
  assert.equal(fs.existsSync(`${override}.cursor-bridge-created`), false);
});

test('local-loop repair refuses the Windows workbench cache layout', {skip: process.platform !== 'win32'}, (t) => {
  const {base} = workspace(t);
  const file = path.join(base, '.cursor', 'statsig-cache.json');
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, JSON.stringify({data: JSON.stringify({feature_gates: {}}), userID: 'u'}));
  const result = fixAgentsWindowLocalLoop({home: base, environment: {}, plat: 'win32'});
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'unsupported-layout');
  // Writing an override next to the host's cache would have no effect.
  assert.equal(fs.existsSync(path.join(base, '.cursor', GATE_OVERRIDE_FILE)), false);
});

test('cursor-agent compatibility uses its own tested build', () => {
  const tested = cursorAgentCompatibility('2026.11.19-f005e9d');
  assert.equal(tested.status, 'tested');
  assert.equal(tested.range, CURSOR_AGENT_TESTED.label);
  const older = cursorAgentCompatibility('2026.11.18-abc');
  assert.equal(older.status, 'older');
  const newer = cursorAgentCompatibility('2026.11.20-abc');
  assert.equal(newer.status, 'newer');
  assert.equal(cursorAgentCompatibility(null).status, 'unknown');
});

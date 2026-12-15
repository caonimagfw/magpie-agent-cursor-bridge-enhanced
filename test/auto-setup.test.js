import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {maybeAutoSetup, paths} from '../control/server.js';
import {version} from '../version.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function fakeHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-auto-setup-'));
  const previous = {
    CURSOR_BRIDGE_HOME: process.env.CURSOR_BRIDGE_HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_DATA_HOME: process.env.XDG_DATA_HOME,
    APPDATA: process.env.APPDATA,
    LOCALAPPDATA: process.env.LOCALAPPDATA
  };
  process.env.CURSOR_BRIDGE_HOME = home;
  if (process.platform === 'win32') {
    process.env.APPDATA = path.join(home, 'AppData', 'Roaming');
    process.env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
  } else {
    process.env.XDG_CONFIG_HOME = path.join(home, 'xdg-config');
    process.env.XDG_DATA_HOME = path.join(home, 'xdg-data');
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(home, {recursive: true, force: true});
  });
  const p = paths(repoRoot);
  fs.mkdirSync(p.root, {recursive: true});
  return p;
}

function fakeRelease(dir) {
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(path.join(dir, 'bridge.js'), '// staged bridge\n');
  return dir;
}

test('first install runs setup once and records success', async (t) => {
  const p = fakeHome(t);
  const release = fakeRelease(path.join(p.share, 'releases', 'test-release'));
  let calls = 0;
  const logs = [];
  const result = await maybeAutoSetup(repoRoot, {
    log: (line) => logs.push(line),
    setup: async (root) => {
      calls += 1;
      assert.equal(root, repoRoot);
      fs.writeFileSync(p.installation, JSON.stringify({version, release, source: repoRoot}));
      return {ok: true, stdout: 'installed', stderr: ''};
    }
  });
  assert.equal(calls, 1);
  assert.equal(result.state, 'ok');
  assert.equal(JSON.parse(fs.readFileSync(p.autoSetup, 'utf8')).state, 'ok');
  assert.ok(logs.some((line) => line.includes(`auto setup: installing v${version}`)));
  const again = await maybeAutoSetup(repoRoot, {
    setup: async () => {
      calls += 1;
      return {ok: true};
    }
  });
  assert.equal(again.state, 'skipped');
  assert.equal(again.reason, 'installed');
  assert.equal(calls, 1, 'an installed current version is not reinstalled');
});

test('a plugin upgrade runs setup again when the installed version differs', async (t) => {
  const p = fakeHome(t);
  const oldRelease = fakeRelease(path.join(p.share, 'releases', 'old-release'));
  fs.writeFileSync(p.installation, JSON.stringify({version: '0.0.1', release: oldRelease}));
  let calls = 0;
  const result = await maybeAutoSetup(repoRoot, {
    log: () => {},
    setup: async () => {
      calls += 1;
      const nextRelease = fakeRelease(path.join(p.share, 'releases', 'new-release'));
      fs.writeFileSync(p.installation, JSON.stringify({version, release: nextRelease}));
      return {ok: true};
    }
  });
  assert.equal(calls, 1);
  assert.equal(result.state, 'ok');
});

test('a failed attempt is recorded and not retried automatically for the same version', async (t) => {
  const p = fakeHome(t);
  let calls = 0;
  const result = await maybeAutoSetup(repoRoot, {
    log: () => {},
    setup: async () => {
      calls += 1;
      return {ok: false, error: '证书未受信任', stdout: 'installing', stderr: 'cert error'};
    }
  });
  assert.equal(result.state, 'failed');
  assert.equal(result.error, '证书未受信任');
  const saved = JSON.parse(fs.readFileSync(p.autoSetup, 'utf8'));
  assert.equal(saved.state, 'failed');
  assert.match(saved.log, /cert error/);
  const again = await maybeAutoSetup(repoRoot, {
    log: () => {},
    setup: async () => {
      calls += 1;
      return {ok: true};
    }
  });
  assert.equal(again.state, 'failed');
  assert.equal(calls, 1, 'a reported failure waits for a manual retry');
});

test('a generic exit error carries the installer output line', async (t) => {
  fakeHome(t);
  const result = await maybeAutoSetup(repoRoot, {
    log: () => {},
    setup: async () => ({
      ok: false,
      error: '命令退出码 1',
      stdout: 'preparing\n',
      stderr: '原生引擎下载失败：HTTP 404 Not Found\n'
    })
  });
  assert.equal(result.state, 'failed');
  assert.match(result.error, /^命令退出码 1：原生引擎下载失败：HTTP 404 Not Found/);
});

test('a live installer from another host process blocks a duplicate attempt', async (t) => {
  const p = fakeHome(t);
  fs.writeFileSync(p.autoSetup, JSON.stringify({version, state: 'running', pid: 4242, startedAt: new Date().toISOString()}));
  let calls = 0;
  const result = await maybeAutoSetup(repoRoot, {
    log: () => {},
    alive: (pid) => pid === 4242,
    setup: async () => {
      calls += 1;
      return {ok: true};
    }
  });
  assert.equal(result.state, 'running');
  assert.equal(calls, 0);
});

test('a dead installer record is replaced by a fresh attempt', async (t) => {
  const p = fakeHome(t);
  fs.writeFileSync(p.autoSetup, JSON.stringify({version, state: 'running', pid: 4242, startedAt: new Date().toISOString()}));
  let calls = 0;
  const result = await maybeAutoSetup(repoRoot, {
    log: () => {},
    alive: () => false,
    setup: async () => {
      calls += 1;
      return {ok: true};
    }
  });
  assert.equal(calls, 1);
  assert.equal(result.state, 'ok');
});

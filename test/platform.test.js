import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  pathsFor,
  systemdUnitFor,
  enginePathFor,
  engineRelativePathFor,
  integrityKeyFor,
  magpieConfigDirFor,
  connectionFilesFor,
  cursorSettingsFor,
  cursorArgvFor,
  nssDatabaseFor,
  cursorDirFor,
  cursorDirCandidatesFor,
  cursorExeFor,
  cursorVersionFrom,
  sqlite3For,
  bashFor
} from '../lib/platform.js';

const win = path.win32;

test('paths follow the macOS layout and keep XDG ignored there', () => {
  const layout = pathsFor('/Users/u', 'darwin', {XDG_CONFIG_HOME: '/xdg'});
  assert.equal(layout.config, path.posix.join('/Users/u', '.config', 'magpie-cursor-bridge'));
  assert.equal(layout.share, path.posix.join('/Users/u', '.local', 'share', 'magpie-cursor-bridge'));
  assert.equal(layout.plist, path.posix.join('/Users/u', 'Library', 'LaunchAgents', 'local.magpie.cursor-bridge.plist'));
});

test('paths follow XDG on linux', () => {
  const layout = pathsFor('/home/u', 'linux', {XDG_CONFIG_HOME: '/xdg/c', XDG_DATA_HOME: '/xdg/d'});
  assert.equal(layout.config, '/xdg/c/magpie-cursor-bridge');
  assert.equal(layout.share, '/xdg/d/magpie-cursor-bridge');
  assert.equal(layout.plist, null);
  assert.equal(layout.systemdUnit, '/xdg/c/systemd/user/local.magpie.cursor-bridge.service');
  assert.equal(layout.autostart, layout.systemdUnit);
  const fallback = pathsFor('/home/u', 'linux', {});
  assert.equal(fallback.config, path.posix.join('/home/u', '.config', 'magpie-cursor-bridge'));
  assert.equal(fallback.share, path.posix.join('/home/u', '.local', 'share', 'magpie-cursor-bridge'));
  assert.equal(fallback.systemdUnit, path.posix.join('/home/u', '.config', 'systemd', 'user', 'local.magpie.cursor-bridge.service'));
});

test('paths follow APPDATA on windows', () => {
  const environment = {
    APPDATA: win.join('C:', 'Users', 'u', 'AppData', 'Roaming'),
    LOCALAPPDATA: win.join('C:', 'Users', 'u', 'AppData', 'Local')
  };
  const layout = pathsFor(win.join('C:', 'Users', 'u'), 'win32', environment);
  assert.equal(layout.config, win.join(environment.APPDATA, 'magpie-cursor-bridge'));
  assert.equal(layout.share, win.join(environment.LOCALAPPDATA, 'magpie-cursor-bridge'));
  assert.equal(layout.plist, null);
  assert.equal(
    layout.autostart,
    win.join(environment.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'local.magpie.cursor-bridge.vbs')
  );
});

test('magpie config directory follows each platform', () => {
  assert.equal(magpieConfigDirFor('/Users/u', 'darwin', {}), path.posix.join('/Users/u', '.config', 'magpie'));
  assert.equal(magpieConfigDirFor('/home/u', 'linux', {XDG_CONFIG_HOME: '/xdg/c'}), '/xdg/c/magpie');
  // Magpie reports `~/.config/magpie` through `magpie data` on Windows too;
  // %APPDATA%\magpie is only honored when that directory already exists.
  assert.equal(
    magpieConfigDirFor(win.join('C:', 'Users', 'u'), 'win32', {APPDATA: win.join('C:', 'AppData', 'Roaming')}),
    win.join('C:', 'Users', 'u', '.config', 'magpie')
  );
});

test('magpie config directory discovers portable data dirs and env overrides first', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-portable-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const home = path.join(root, 'home');
  const natural = path.join(home, '.config', 'magpie');
  const portableData = path.join(root, 'Magpie', 'data');
  const pluginDir = path.join(portableData, 'plugins', 'node_modules', 'magpie-agent-cursor-bridge');
  fs.mkdirSync(natural, {recursive: true});
  fs.mkdirSync(pluginDir, {recursive: true});
  fs.writeFileSync(path.join(natural, 'plugins.json'), '{"plugins":[]}');
  fs.writeFileSync(path.join(portableData, 'gateway.json'), '{"addr":"127.0.0.1:3425"}');

  // Portable data directory with a live gateway.json wins over an empty or
  // plugins-only natural directory when hinted from the plugin install path.
  assert.equal(magpieConfigDirFor(home, process.platform, {}, {hints: [pluginDir]}), portableData);
  // A hint at the portable app root finds its sibling data/ directory too.
  assert.equal(magpieConfigDirFor(home, process.platform, {}, {hints: [path.join(root, 'Magpie')]}), portableData);
  // Explicit MAGPIE_DATA_DIR overrides standard directories even without hints.
  assert.equal(magpieConfigDirFor(home, process.platform, {MAGPIE_DATA_DIR: portableData}), portableData);
});

test('autostart follows each platform service manager', () => {
  // Linux uses a systemd user unit as both the runtime definition and the
  // login entry; macOS keeps its LaunchAgent plist.
  assert.equal(
    pathsFor('/home/u', 'linux', {}).autostart,
    path.posix.join('/home/u', '.config', 'systemd', 'user', 'local.magpie.cursor-bridge.service')
  );
  assert.equal(
    pathsFor('/Users/u', 'darwin', {}).autostart,
    path.posix.join('/Users/u', 'Library', 'LaunchAgents', 'local.magpie.cursor-bridge.plist')
  );
});

test('engine payload follows each platform architecture', () => {
  assert.equal(enginePathFor('/pkg', 'linux', 'x64'), '/pkg/bin/linux-x64/cursor-magpie-bridge');
  assert.equal(enginePathFor('/pkg', 'linux', 'arm64'), '/pkg/bin/linux-arm64/cursor-magpie-bridge');
  // macOS arm64 keeps the historical single-file path; Intel ships beside it.
  assert.equal(enginePathFor('/pkg', 'darwin', 'arm64'), '/pkg/bin/cursor-magpie-bridge');
  assert.equal(enginePathFor('/pkg', 'darwin', 'x64'), '/pkg/bin/darwin-x64/cursor-magpie-bridge');
  assert.equal(enginePathFor('/pkg', 'win32'), win.join('/pkg', 'bin', 'win32-x64', 'cursor-magpie-bridge.exe'));
  assert.equal(enginePathFor('/pkg', 'win32', 'arm64'), win.join('/pkg', 'bin', 'win32-x64', 'cursor-magpie-bridge.exe'));
  // The staged release mirrors the relative path, so a downloaded engine can
  // be copied to exactly the place bridge.js resolves.
  assert.equal(engineRelativePathFor('linux', 'x64'), path.posix.join('bin', 'linux-x64', 'cursor-magpie-bridge'));
  assert.equal(engineRelativePathFor('darwin', 'arm64'), path.posix.join('bin', 'cursor-magpie-bridge'));
  assert.equal(engineRelativePathFor('darwin', 'x64'), path.posix.join('bin', 'darwin-x64', 'cursor-magpie-bridge'));
  assert.equal(engineRelativePathFor('win32', 'arm64'), win.join('bin', 'win32-x64', 'cursor-magpie-bridge.exe'));
  assert.equal(systemdUnitFor('/home/u', 'linux', {XDG_CONFIG_HOME: '/xdg/c'}), '/xdg/c/systemd/user/local.magpie.cursor-bridge.service');
  assert.equal(systemdUnitFor('/Users/u', 'darwin', {}), null);
});

test('integrity keys name the engine enginePathFor actually selects', () => {
  // Windows ships one x64 engine (also emulated on ARM64), so an ARM64 host
  // must verify win32-x64 instead of a missing win32-arm64 digest (P1-13).
  assert.equal(integrityKeyFor('win32', 'arm64'), 'win32-x64');
  assert.equal(integrityKeyFor('win32', 'x64'), 'win32-x64');
  assert.equal(integrityKeyFor('darwin', 'arm64'), 'darwin-arm64');
  assert.equal(integrityKeyFor('darwin', 'x64'), 'darwin-x64');
  assert.equal(integrityKeyFor('linux', 'arm64'), 'linux-arm64');
  assert.equal(integrityKeyFor('linux', 'x64'), 'linux-x64');
});

test('linux certificate trust lives entirely in the user profile', () => {
  assert.equal(cursorArgvFor('/home/u', 'linux', {}), path.posix.join('/home/u', '.config', 'Cursor', 'argv.json'));
  assert.equal(cursorArgvFor('/home/u', 'linux', {XDG_CONFIG_HOME: '/xdg/c'}), '/xdg/c/Cursor/argv.json');
  assert.equal(cursorArgvFor('/Users/u', 'darwin', {}), null);
  assert.equal(nssDatabaseFor('/home/u', 'linux'), path.posix.join('/home/u', '.pki', 'nssdb'));
  assert.equal(nssDatabaseFor('/Users/u', 'darwin'), null);
});

test('windows connection lookup also reads the agent sandbox fallback', () => {
  const home = win.join('C:', 'Users', 'u');
  const environment = {APPDATA: win.join('C:', 'Users', 'u', 'AppData', 'Roaming')};
  assert.deepEqual(connectionFilesFor(home, 'win32', environment), [
    win.join(environment.APPDATA, 'magpie-cursor-bridge', 'connection.json'),
    win.join(home, '.config', 'magpie-cursor-bridge', 'connection.json')
  ]);
  assert.deepEqual(
    connectionFilesFor('/Users/u', 'darwin', {}),
    [path.posix.join('/Users/u', '.config', 'magpie-cursor-bridge', 'connection.json')]
  );
  // Magpie's sandbox always expands ~ and writes under ~/.config, so that
  // historical path wins; XDG is only a fallback for a moved profile.
  assert.deepEqual(
    connectionFilesFor('/home/u', 'linux', {XDG_CONFIG_HOME: '/xdg/c'}),
    ['/home/u/.config/magpie-cursor-bridge/connection.json', '/xdg/c/magpie-cursor-bridge/connection.json']
  );
  assert.deepEqual(
    connectionFilesFor('/home/u', 'linux', {}),
    ['/home/u/.config/magpie-cursor-bridge/connection.json']
  );
});

test('cursor settings and install directory follow each platform', () => {
  assert.equal(
    cursorSettingsFor('/Users/u', 'darwin', {}),
    path.posix.join('/Users/u', 'Library', 'Application Support', 'Cursor', 'User', 'settings.json')
  );
  assert.equal(
    cursorSettingsFor('/home/u', 'linux', {XDG_CONFIG_HOME: '/xdg/c'}),
    '/xdg/c/Cursor/User/settings.json'
  );
  assert.equal(
    cursorSettingsFor(win.join('C:', 'Users', 'u'), 'win32', {APPDATA: win.join('C:', 'Roaming')}),
    win.join('C:', 'Roaming', 'Cursor', 'User', 'settings.json')
  );
  assert.equal(cursorDirFor('/Users/u', 'darwin', {}), '/Applications/Cursor.app');
  assert.equal(
    cursorDirFor(win.join('C:', 'Users', 'u'), 'win32', {LOCALAPPDATA: win.join('C:', 'Local')}),
    win.join('C:', 'Local', 'Programs', 'cursor')
  );
  assert.equal(cursorDirFor('/home/u', 'linux', {}), 'cursor');
});

test('Windows installation discovery checks Program Files before LocalAppData', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-programfiles-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const local = path.join(dir, 'Local');
  const programFiles = path.join(dir, 'Program Files');
  const environment = {ProgramFiles: programFiles, LOCALAPPDATA: local};
  const candidates = cursorDirCandidatesFor('C:\\Users\\u', 'win32', environment);
  assert.equal(candidates[0], win.join(programFiles, 'cursor'));
  assert.ok(candidates.includes(win.join(local, 'Programs', 'cursor')));
  assert.ok(candidates.includes(win.join(local, 'Programs', 'Grok Build')));
  // cursorDirFor picks the first directory that exists. On non-Windows hosts a
  // win32 join turns the POSIX temp path into a relative one, so run the probe
  // from inside the temp directory: the leftovers stay there and t.after
  // removes them instead of dropping them into the repository.
  const previous = process.cwd();
  process.chdir(dir);
  try {
    fs.mkdirSync(win.join(local, 'Programs', 'Grok Build'), {recursive: true});
    assert.equal(cursorDirFor('C:\\Users\\u', 'win32', environment), win.join(local, 'Programs', 'Grok Build'));
    // cursorExeFor accepts the names Grok Build has shipped under.
    fs.writeFileSync(win.join(local, 'Programs', 'Grok Build', 'Grok Build.exe'), '');
    assert.equal(
      cursorExeFor('C:\\Users\\u', 'win32', environment),
      win.join(local, 'Programs', 'Grok Build', 'Grok Build.exe')
    );
  } finally {
    process.chdir(previous);
  }
  // Other platforms have no Windows executable probe.
  assert.equal(cursorExeFor('/Users/u', 'darwin', {}), null);
  assert.equal(cursorExeFor('/home/u', 'linux', {}), null);
});

test('cursor version is read from the macOS and Windows/Linux layouts', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-version-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const mac = path.join(dir, 'Cursor.app');
  fs.mkdirSync(path.join(mac, 'Contents', 'Resources', 'app'), {recursive: true});
  fs.writeFileSync(path.join(mac, 'Contents', 'Resources', 'app', 'package.json'), JSON.stringify({version: '3.30.20'}));
  assert.equal(cursorVersionFrom(mac), '3.30.20');
  const flat = path.join(dir, 'cursor');
  fs.mkdirSync(path.join(flat, 'resources', 'app'), {recursive: true});
  fs.writeFileSync(path.join(flat, 'resources', 'app', 'package.json'), JSON.stringify({version: '3.29.1'}));
  assert.equal(cursorVersionFrom(flat), '3.29.1');
  assert.equal(cursorVersionFrom(path.join(dir, 'missing')), null);
});

test('capability probes stay null when the platform cannot provide them', () => {
  const empty = {PATH: '', PATHEXT: '.EXE'};
  assert.equal(sqlite3For({plat: 'win32', environment: empty}), null);
  assert.equal(bashFor({plat: 'win32', environment: empty}), null);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {
  WINDOWS_DEDICATED_NAME,
  WINDOWS_LAUNCHER_NAME,
  WINDOWS_LAUNCH_MARKER,
  WINDOWS_SHORTCUT_BACKUP,
  launcherBuffer,
  launcherText,
  shortcutArguments,
  windowsLaunchPaths,
  isOurShortcut,
  parseInstalledShortcuts,
  pickGrokBuildTarget,
  registryGrokBuildPaths,
  discoverGrokBuildExe,
  grokBuildVersionFor,
  GROK_BUILD_VERSION_CACHE_MS,
  installWindowsLaunchEntry,
  removeWindowsLaunchEntry,
  windowsLaunchEntryStatus
} from '../lib/windows-launch.js';

const win = path.win32;
const IS_WIN = process.platform === 'win32';

// The launcher and shortcut helpers must never touch the real Start Menu in
// tests: APPDATA/ProgramData point at a throwaway home.
function workspace(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-winlaunch-'));
  t.after(() => fs.rmSync(base, {recursive: true, force: true, maxRetries: 10, retryDelay: 100}));
  const home = path.join(base, 'home');
  const environment = {
    ...process.env,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    ProgramData: path.join(base, 'ProgramData')
  };
  const root = path.join(environment.APPDATA, 'magpie-cursor-bridge');
  return {base, home, environment, root};
}

const psQuote = (value) => `'${String(value ?? '').replace(/'/g, "''")}'`;

function powershell(script) {
  const result = spawnSync('powershell.exe', [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')
  ], {encoding: 'utf8', windowsHide: true, timeout: 30000});
  assert.equal(result.status, 0, result.stderr || String(result.error));
  return result.stdout.trim();
}

function createShortcutFile(file, {target, args = '', cwd = '', icon = ''}) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  powershell(`
$ErrorActionPreference = 'Stop'
$ws = New-Object -ComObject WScript.Shell
$s = $ws.CreateShortcut(${psQuote(file)})
$s.TargetPath = ${psQuote(target)}
$s.Arguments = ${psQuote(args)}
$s.WorkingDirectory = ${psQuote(cwd)}
$s.IconLocation = ${psQuote(icon)}
$s.Save()
`);
}

function readShortcutFile(file) {
  const json = powershell(`
$ErrorActionPreference = 'Stop'
$ws = New-Object -ComObject WScript.Shell
$s = $ws.CreateShortcut(${psQuote(file)})
[pscustomobject]@{
  target = [string]$s.TargetPath
  arguments = [string]$s.Arguments
  workingDirectory = [string]$s.WorkingDirectory
  iconLocation = [string]$s.IconLocation
} | ConvertTo-Json -Compress
`);
  return JSON.parse(json);
}

test('the Windows launcher reads the env file and only exports bridge variables', () => {
  const text = launcherText({target: 'C:\\Program Files\\Cursor\\Cursor.exe', envFile: 'C:\\Users\\A & B\\agent-env.cmd'});
  assert.ok(text.startsWith(WINDOWS_LAUNCH_MARKER));
  assert.match(text, /Option Explicit/);
  assert.ok(text.includes('envFile = "C:\\Users\\A & B\\agent-env.cmd"'));
  assert.ok(text.includes('exePath = "C:\\Program Files\\Cursor\\Cursor.exe"'));
  for (const key of ['HTTPS_PROXY', 'HTTP_PROXY', 'NODE_EXTRA_CA_CERTS', 'NODE_USE_ENV_PROXY', 'NO_PROXY']) {
    assert.ok(text.includes(`key = "${key}"`), `${key} is whitelisted`);
  }
  // The launcher mirrors the POSIX hook: force Node's proxy support and keep
  // the bridge and other local services out of the proxy.
  assert.match(text, /env\("NODE_USE_ENV_PROXY"\) = "1"/);
  assert.match(text, /env\("NO_PROXY"\) = noProxy & "127\.0\.0\.1,localhost,::1"/);
  assert.match(text, /WScript\.Arguments/);
  assert.match(text, /shell\.Run QuoteArg\(exePath\) & childArgs, 1, False/);
  // It must never rewrite the user's environment or launch a different app.
  assert.doesNotMatch(text, /SetEnvironmentVariable|registry|RegWrite/i);
});

test('launcher paths escape VBScript quotes and survive non-ASCII directories', () => {
  const text = launcherText({target: 'C:\\A "quoted"\\Cursor.exe', envFile: 'C:\\用户\\agent-env.cmd'});
  assert.ok(text.includes('exePath = "C:\\A ""quoted""\\Cursor.exe"'));
  assert.ok(text.includes('envFile = "C:\\用户\\agent-env.cmd"'));
});

test('the launcher is stored as UTF-16LE with a BOM', () => {
  const buffer = launcherBuffer('abc');
  assert.deepEqual([...buffer.subarray(0, 2)], [0xff, 0xfe]);
  assert.equal(buffer.subarray(2).toString('utf16le'), 'abc');
});

test('shortcut arguments keep the launcher first and the original flags after it', () => {
  assert.equal(
    shortcutArguments('C:\\bridge\\grok-build-launch.vbs'),
    '//B //Nologo "C:\\bridge\\grok-build-launch.vbs"'
  );
  assert.equal(
    shortcutArguments('C:\\bridge\\grok-build-launch.vbs', ' --new-window '),
    '//B //Nologo "C:\\bridge\\grok-build-launch.vbs" --new-window'
  );
});

test('the launch entry builds per-user Start Menu paths from APPDATA', () => {
  const home = win.join('C:', 'Users', 'u');
  const environment = {APPDATA: win.join(home, 'AppData', 'Roaming'), ProgramData: win.join('C:', 'ProgramData')};
  const paths = windowsLaunchPaths({root: win.join(home, 'bridge'), home, environment, plat: 'win32'});
  const programs = win.join(environment.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs');
  assert.equal(paths.launcher, win.join(home, 'bridge', WINDOWS_LAUNCHER_NAME));
  assert.equal(paths.envFile, win.join(home, 'bridge', 'agent-env.cmd'));
  assert.equal(paths.userPrograms, programs);
  assert.equal(paths.startup, win.join(programs, 'Startup'));
  assert.equal(paths.dedicated, win.join(programs, WINDOWS_DEDICATED_NAME));
  assert.equal(paths.allUsersPrograms, win.join('C:', 'ProgramData', 'Microsoft', 'Windows', 'Start Menu', 'Programs'));
});

test('shortcut ownership only recognises our launcher', () => {
  const launcher = 'C:\\bridge\\grok-build-launch.vbs';
  assert.equal(isOurShortcut({target: 'C:\\Windows\\System32\\wscript.exe', arguments: `//B //Nologo "${launcher}"`}, launcher), true);
  // A launcher path that moved with an upgraded bridge is still ours.
  assert.equal(isOurShortcut({target: 'C:\\Windows\\System32\\wscript.exe', arguments: `//B //Nologo "D:\\old\\${WINDOWS_LAUNCHER_NAME}"`}, launcher), true);
  assert.equal(isOurShortcut({target: 'C:\\Program Files\\Cursor\\Cursor.exe', arguments: ''}, launcher), false);
  assert.equal(isOurShortcut({target: 'C:\\Windows\\System32\\wscript.exe', arguments: '//B other.vbs'}, launcher), false);
});

test('installations JSON tolerates a BOM and single-item arrays', () => {
  const single = parseInstalledShortcuts(`\uFEFF${JSON.stringify({
    shortcuts: {path: 'C:\\a.lnk', target: 'C:\\Cursor.exe'},
    registry: {displayName: 'Grok Build'}
  })}`);
  assert.equal(single.shortcuts.length, 1);
  assert.equal(single.registry.length, 1);
  assert.deepEqual(parseInstalledShortcuts('not json'), {shortcuts: [], registry: []});
  assert.deepEqual(parseInstalledShortcuts(''), {shortcuts: [], registry: []});
});

test('the exe picker prefers a real cursor.exe shortcut and keeps a last-resort guess', () => {
  const exists = (file) => ['C:\\Program Files\\Cursor\\Cursor.exe', 'C:\\Local\\Grok Build\\Grok Build.exe'].includes(file);
  const picked = pickGrokBuildTarget({
    shortcuts: [
      {target: 'C:\\Other\\Cursor.exe'},
      {target: 'C:\\Program Files\\Cursor\\Cursor.exe'}
    ],
    knownPaths: ['C:\\Program Files\\Cursor\\Cursor.exe', 'C:\\Local\\Grok Build\\Grok Build.exe'],
    exists
  });
  assert.equal(picked.target, 'C:\\Program Files\\Cursor\\Cursor.exe');
  assert.equal(picked.source, 'shortcut');
  // Nothing exists on disk: still return the best guess so setup can report
  // which path it expected instead of failing without a reason.
  const fallback = pickGrokBuildTarget({shortcuts: [{target: 'C:\\Other\\Cursor.exe'}], knownPaths: [], exists: () => false});
  assert.equal(fallback.target, 'C:\\Other\\Cursor.exe');
  assert.equal(pickGrokBuildTarget({shortcuts: [], knownPaths: [], exists: () => false}), null);
});

test('the Windows launch entry is inert on other platforms', () => {
  const input = {root: '/tmp/x', home: '/tmp/h', environment: {}, plat: 'linux'};
  assert.deepEqual(installWindowsLaunchEntry(input), {supported: false, installed: false, kind: 'windows-launch'});
  assert.deepEqual(removeWindowsLaunchEntry(input), {supported: false, removed: false, kind: 'windows-launch'});
  assert.deepEqual(windowsLaunchEntryStatus(input), {supported: false, installed: false, kind: 'windows-launch'});
});

test('Windows takeover rewrites the official shortcut, is idempotent, and restores it', {skip: !IS_WIN, timeout: 120000}, (t) => {
  const {home, environment, root} = workspace(t);
  const paths = windowsLaunchPaths({root, home, environment, plat: 'win32'});
  const target = path.join(home, 'Programs', 'cursor', 'Cursor.exe');
  fs.mkdirSync(path.dirname(target), {recursive: true});
  fs.writeFileSync(target, 'fake');
  const official = path.join(paths.userPrograms, 'Grok Build.lnk');
  // Cursor's installer leaves the icon as ",0" (meaning "the target's icon").
  createShortcutFile(official, {target, args: '--existing-flag', cwd: path.dirname(target), icon: ',0'});
  const shortcuts = [{
    path: official,
    target,
    arguments: '--existing-flag',
    workingDirectory: path.dirname(target),
    iconLocation: ',0'
  }];

  const installed = installWindowsLaunchEntry({root, home, environment, plat: 'win32', target, shortcuts});
  assert.equal(installed.installed, true);
  assert.equal(installed.changed, true);
  assert.equal(installed.shortcuts.length, 1);
  assert.equal(installed.allUsers.length, 0);
  assert.equal(fs.existsSync(`${official}${WINDOWS_SHORTCUT_BACKUP}`), true, 'the official shortcut is backed up');

  const manifest = JSON.parse(fs.readFileSync(paths.manifest, 'utf8'));
  assert.equal(manifest.shortcuts[0].originalArgs, '--existing-flag');
  assert.equal(manifest.shortcuts[0].original.arguments, '--existing-flag');

  const rewritten = readShortcutFile(official);
  assert.equal(win.basename(rewritten.target).toLowerCase(), 'wscript.exe');
  assert.ok(rewritten.arguments.includes(paths.launcher));
  assert.ok(rewritten.arguments.includes('--existing-flag'), 'original flags are preserved');
  // A bare ",0" would resolve against wscript.exe; the icon must follow the app.
  assert.equal(rewritten.iconLocation.toLowerCase(), `${target},0`.toLowerCase());

  const status = windowsLaunchEntryStatus({root, home, environment, plat: 'win32'});
  assert.equal(status.installed, true);
  assert.equal(status.targetExists, true);
  assert.deepEqual(status.shortcuts, [official]);
  assert.equal(status.needsRepair, false);

  // Setup runs on every bridge start; an already-correct shortcut must not be
  // rewritten (that would churn the Start Menu on each launch).
  const again = installWindowsLaunchEntry({
    root,
    home,
    environment,
    plat: 'win32',
    target,
    shortcuts: [{path: official, ...rewritten}]
  });
  assert.equal(again.installed, true);
  assert.equal(again.changed, false);
  const manifestAgain = JSON.parse(fs.readFileSync(paths.manifest, 'utf8'));
  assert.equal(manifestAgain.shortcuts[0].originalArgs, '--existing-flag', 'a second pass must not record the launcher args as original');

  // A locked-down PowerShell must not make setup drop the recorded shortcut
  // and create a fresh fallback: the official entry could never be restored.
  const blockedExec = () => ({status: 1, stdout: '', stderr: 'blocked by policy'});
  const blocked = installWindowsLaunchEntry({root, home, environment, plat: 'win32', target, exec: blockedExec});
  assert.equal(blocked.installed, true);
  assert.equal(blocked.changed, false);
  assert.equal(blocked.reason, 'enumeration-failed');
  const blockedRemove = removeWindowsLaunchEntry({root, home, environment, plat: 'win32', exec: blockedExec});
  assert.equal(blockedRemove.removed, false);
  assert.equal(blockedRemove.reason, 'enumeration-failed');
  assert.equal(fs.existsSync(paths.launcher), true);
  assert.equal(fs.existsSync(`${official}${WINDOWS_SHORTCUT_BACKUP}`), true);

  const removed = removeWindowsLaunchEntry({root, home, environment, plat: 'win32'});
  assert.equal(removed.removed, true);
  assert.deepEqual(removed.restored, [official]);
  assert.deepEqual(removed.stranded, []);
  const restored = readShortcutFile(official);
  // PowerShell may store the long path even when the shortcut was created
  // with an 8.3 short path, so compare the resolved files rather than strings.
  assert.equal(fs.realpathSync.native(restored.target).toLowerCase(), fs.realpathSync.native(target).toLowerCase());
  assert.equal(restored.arguments, '--existing-flag');
  assert.equal(fs.existsSync(`${official}${WINDOWS_SHORTCUT_BACKUP}`), false);
  assert.equal(fs.existsSync(paths.launcher), false);
  assert.equal(fs.existsSync(paths.manifest), false);
  assert.equal(windowsLaunchEntryStatus({root, home, environment, plat: 'win32'}).installed, false);
});

test('a second install keeps an empty original argument list from the first pass', {skip: !IS_WIN, timeout: 60000}, (t) => {
  const {home, environment, root} = workspace(t);
  const paths = windowsLaunchPaths({root, home, environment, plat: 'win32'});
  const target = win.join(home, 'Programs', 'cursor', 'Cursor.exe');
  fs.mkdirSync(win.dirname(target), {recursive: true});
  fs.writeFileSync(target, 'fake');
  const shortcut = win.join(paths.userPrograms, 'Cursor.lnk');
  fs.mkdirSync(paths.userPrograms, {recursive: true});
  fs.writeFileSync(shortcut, 'placeholder');
  // A first pass may have stored the launcher arguments in `originalArgs`
  // because the official shortcut had none. `original.arguments` is the
  // reliable record and must win so a later rewrite does not pass `//B
  // //Nologo "launcher.vbs"` to Cursor.exe.
  fs.mkdirSync(root, {recursive: true});
  fs.writeFileSync(paths.manifest, JSON.stringify({
    version: '0.2.51',
    launcher: paths.launcher,
    target,
    shortcuts: [{
      path: shortcut,
      backup: `${shortcut}${WINDOWS_SHORTCUT_BACKUP}`,
      created: false,
      originalArgs: shortcutArguments(paths.launcher),
      original: {target, arguments: '', workingDirectory: win.dirname(target), iconLocation: ',0'}
    }],
    dedicated: null,
    allUsers: []
  }));
  const result = installWindowsLaunchEntry({
    root,
    home,
    environment,
    plat: 'win32',
    target,
    shortcuts: [{
      path: shortcut,
      target: 'C:\\Windows\\System32\\wscript.exe',
      arguments: shortcutArguments(paths.launcher),
      iconLocation: `${target},0`,
      workingDirectory: win.dirname(target)
    }]
  });
  assert.equal(result.installed, true);
  const manifest = JSON.parse(fs.readFileSync(paths.manifest, 'utf8'));
  assert.equal(manifest.shortcuts[0].originalArgs, '');
});

test('an app update to the official shortcut refreshes the backup and original args', {skip: !IS_WIN, timeout: 120000}, (t) => {
  const {home, environment, root} = workspace(t);
  const paths = windowsLaunchPaths({root, home, environment, plat: 'win32'});
  const target = path.join(home, 'Programs', 'cursor', 'Cursor.exe');
  fs.mkdirSync(path.dirname(target), {recursive: true});
  fs.writeFileSync(target, 'fake');
  const official = path.join(paths.userPrograms, 'Grok Build.lnk');
  createShortcutFile(official, {target, args: '--old-flag', cwd: path.dirname(target), icon: ',0'});
  const first = installWindowsLaunchEntry({root, home, environment, plat: 'win32', target, shortcuts: [{path: official, ...readShortcutFile(official)}]});
  assert.equal(first.changed, true);
  assert.equal(JSON.parse(fs.readFileSync(paths.manifest, 'utf8')).shortcuts[0].originalArgs, '--old-flag');

  // The app updater rewrites its official shortcut with new flags. A later
  // takeover must back up and record the updated command line, not the one
  // from before the update (P2-22).
  createShortcutFile(official, {target, args: '--new-flag', cwd: path.dirname(target), icon: ',0'});
  const second = installWindowsLaunchEntry({root, home, environment, plat: 'win32', target, shortcuts: [{path: official, ...readShortcutFile(official)}]});
  assert.equal(second.changed, true);
  assert.equal(JSON.parse(fs.readFileSync(paths.manifest, 'utf8')).shortcuts[0].originalArgs, '--new-flag');
  const backup = `${official}${WINDOWS_SHORTCUT_BACKUP}`;
  const backupCopy = path.join(path.dirname(official), 'backup-read.lnk');
  fs.copyFileSync(backup, backupCopy);
  try { assert.equal(readShortcutFile(backupCopy).arguments, '--new-flag'); } finally { fs.rmSync(backupCopy, {force: true}); }

  const removed = removeWindowsLaunchEntry({root, home, environment, plat: 'win32'});
  assert.equal(removed.removed, true);
  assert.equal(readShortcutFile(official).arguments, '--new-flag', 'uninstall restores the updated official command line');
});

test('remove recognises an equivalent path alias of the recorded shortcut', {skip: !IS_WIN, timeout: 60000}, (t) => {
  const {base, home, environment, root} = workspace(t);
  const paths = windowsLaunchPaths({root, home, environment, plat: 'win32'});
  const target = path.join(home, 'Programs', 'cursor', 'Cursor.exe');
  fs.mkdirSync(path.dirname(target), {recursive: true});
  fs.writeFileSync(target, 'fake');
  const official = path.join(paths.userPrograms, 'Grok Build.lnk');
  createShortcutFile(official, {
    target: 'C:\\Windows\\System32\\wscript.exe',
    args: shortcutArguments(paths.launcher),
    icon: `${target},0`
  });
  const backup = `${official}${WINDOWS_SHORTCUT_BACKUP}`;
  fs.writeFileSync(backup, 'original shortcut bytes');

  // Windows can return the same file as an 8.3 short name or through a
  // junction while the manifest recorded the other form. Enumeration must not
  // silently skip its own shortcut, or uninstall leaves a wscript entry.
  const alias = path.join(base, 'alias programs');
  powershell(`New-Item -ItemType Junction -Path ${psQuote(alias)} -Target ${psQuote(paths.userPrograms)} | Out-Null`);
  t.after(() => { try { fs.rmdirSync(alias); } catch { /* already gone */ } });
  fs.mkdirSync(path.dirname(paths.manifest), {recursive: true});
  fs.writeFileSync(paths.manifest, JSON.stringify({
    version: '0.2.51',
    launcher: paths.launcher,
    target,
    shortcuts: [{
      path: path.join(alias, 'Grok Build.lnk'),
      backup: path.join(alias, 'Grok Build.lnk.cursor-bridge.bak'),
      created: false,
      originalArgs: '',
      original: {target, arguments: '', workingDirectory: path.dirname(target), iconLocation: ',0'}
    }],
    dedicated: null,
    allUsers: []
  }));

  const removed = removeWindowsLaunchEntry({root, home, environment, plat: 'win32'});
  assert.equal(removed.removed, true);
  assert.equal(removed.restored.length, 1);
  assert.equal(removed.stranded.length, 0);
  assert.equal(fs.readFileSync(official, 'utf8'), 'original shortcut bytes');
  assert.equal(fs.existsSync(backup), false);
});

test('Windows installs a dedicated Start Menu entry when no per-user shortcut exists', {skip: !IS_WIN, timeout: 120000}, (t) => {
  const {home, environment, root} = workspace(t);
  const paths = windowsLaunchPaths({root, home, environment, plat: 'win32'});
  const target = path.join(home, 'Programs', 'cursor', 'Cursor.exe');
  fs.mkdirSync(path.dirname(target), {recursive: true});
  fs.writeFileSync(target, 'fake');

  const installed = installWindowsLaunchEntry({root, home, environment, plat: 'win32', target, shortcuts: []});
  assert.equal(installed.installed, true);
  assert.ok(installed.dedicated?.path);
  assert.equal(win.basename(installed.dedicated.path), WINDOWS_DEDICATED_NAME);
  assert.equal(fs.existsSync(installed.dedicated.path), true);
  const shortcut = readShortcutFile(installed.dedicated.path);
  assert.equal(win.basename(shortcut.target).toLowerCase(), 'wscript.exe');
  assert.equal(shortcut.workingDirectory.toLowerCase(), path.dirname(target).toLowerCase());
  assert.equal(shortcut.iconLocation.toLowerCase(), `${target},0`.toLowerCase());

  const status = windowsLaunchEntryStatus({root, home, environment, plat: 'win32'});
  assert.equal(status.installed, true);
  assert.equal(status.dedicated, installed.dedicated.path);

  // A missing launcher is reported as a repairable state, not a silent break.
  fs.rmSync(paths.launcher);
  const broken = windowsLaunchEntryStatus({root, home, environment, plat: 'win32'});
  assert.equal(broken.installed, false);
  assert.equal(broken.needsRepair, true);

  const repaired = installWindowsLaunchEntry({root, home, environment, plat: 'win32', target, shortcuts: []});
  assert.equal(repaired.installed, true);
  assert.equal(repaired.changed, true);
  assert.equal(fs.existsSync(paths.launcher), true);

  const removed = removeWindowsLaunchEntry({root, home, environment, plat: 'win32'});
  assert.equal(removed.removed, true);
  assert.equal(fs.existsSync(installed.dedicated.path), false);
  assert.equal(fs.existsSync(paths.launcher), false);
  assert.equal(fs.existsSync(paths.manifest), false);
});

test('the launcher exports the bridge environment to the app it starts', {skip: !IS_WIN, timeout: 60000}, async (t) => {
  const {base} = workspace(t);
  const output = path.join(base, 'child.txt');
  const child = path.join(base, 'child.vbs');
  const envFile = path.join(base, 'agent-env.cmd');
  const launcher = path.join(base, WINDOWS_LAUNCHER_NAME);
  const vbs = (value) => `"${String(value).replace(/"/g, '""')}"`;
  fs.writeFileSync(child, launcherBuffer([
    'Option Explicit',
    'Dim shell, fso, f',
    'Set shell = CreateObject("WScript.Shell")',
    'Set fso = CreateObject("Scripting.FileSystemObject")',
    `Set f = fso.CreateTextFile(${vbs(output)}, True)`,
    'f.WriteLine shell.ExpandEnvironmentStrings("%HTTPS_PROXY%")',
    'f.WriteLine shell.ExpandEnvironmentStrings("%NODE_EXTRA_CA_CERTS%")',
    'f.WriteLine shell.ExpandEnvironmentStrings("%NODE_USE_ENV_PROXY%")',
    'f.WriteLine shell.ExpandEnvironmentStrings("%NO_PROXY%")',
    'f.WriteLine WScript.Arguments(0)',
    'f.Close'
  ].join('\r\n') + '\r\n'));
  // The real agent-env.cmd is UTF-8; a BOM is tolerated, quoted
  // assignments are parsed, and NODE_USE_ENV_PROXY is implicit: the launcher
  // forces it whenever a proxy exists.
  fs.writeFileSync(envFile, `\uFEFF${[
    '@echo off',
    'set "HTTPS_PROXY=http://127.0.0.1:58160"',
    'set NODE_EXTRA_CA_CERTS=C:\\certs\\ca.crt',
    'set NO_PROXY=example.com'
  ].join('\r\n')}\r\n`, 'utf8');
  fs.writeFileSync(launcher, launcherBuffer(launcherText({target: child, envFile})));

  const cscript = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cscript.exe');
  const result = spawnSync(cscript, ['//B', '//Nologo', launcher, 'hello world'], {encoding: 'utf8', timeout: 30000, windowsHide: true});
  assert.equal(result.status, 0, result.stderr || String(result.error));

  const expected = ['http://127.0.0.1:58160', 'C:\\certs\\ca.crt', '1', 'example.com,127.0.0.1,localhost,::1', 'hello world'];
  // cscript returns before the launched WScript child writes its file, and the
  // child creates the file before filling it: wait for all five lines.
  const deadline = Date.now() + 20000;
  let lines = [];
  while (Date.now() < deadline) {
    if (fs.existsSync(output)) {
      lines = fs.readFileSync(output, 'utf8').replace(/\r/g, '').split('\n');
      if (lines.length >= expected.length && lines[expected.length - 1] === expected[expected.length - 1]) break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.deepEqual(lines.slice(0, expected.length), expected);
});

test('registry records resolve install locations and icons on non-default drives', () => {
  const paths = registryGrokBuildPaths([
    {displayName: 'Grok Build', displayIcon: '"D:\\Apps\\Grok Build\\Cursor.exe",0', installLocation: 'E:\\Grok'},
    {displayName: 'Cursor', installLocation: 'F:\\Cursor'}
  ]);
  assert.ok(paths.includes('D:\\Apps\\Grok Build\\Cursor.exe'));
  assert.ok(paths.includes('E:\\Grok\\Cursor.exe'));
  assert.ok(paths.includes('E:\\Grok\\Grok Build.exe'));
  assert.ok(paths.includes('E:\\Grok\\grok-build.exe'));
  assert.ok(paths.includes('F:\\Cursor\\Cursor.exe'));
});

test('discovery recognises a Start Menu shortcut outside Program Files', () => {
  const target = 'D:\\Apps\\Grok Build\\Cursor.exe';
  const discovered = discoverGrokBuildExe({
    plat: 'win32',
    home: 'C:\\Users\\probe',
    environment: {ProgramFiles: 'C:\\Missing Programs', LOCALAPPDATA: 'C:\\Users\\probe\\AppData\\Local'},
    shortcuts: [{path: 'C:\\Users\\probe\\Start Menu\\Grok Build.lnk', target}],
    exists: (file) => file === target
  });
  assert.equal(discovered.target, target);
  assert.equal(discovered.source, 'shortcut');
});

test('version lookup prefers the default install and never scans elsewhere', () => {
  let scans = 0;
  const discover = () => { scans += 1; return {target: 'D:\\Apps\\Grok Build\\Cursor.exe'}; };
  assert.equal(grokBuildVersionFor({
    plat: 'win32',
    home: 'C:\\probe-default',
    direct: () => '3.34.19',
    discover
  }), '3.34.19');
  assert.equal(scans, 0);
  // Non-Windows platforms never fall back to the Windows-only scan.
  assert.equal(grokBuildVersionFor({
    plat: 'darwin',
    home: '/Users/probe-default',
    direct: () => null,
    discover
  }), null);
  assert.equal(scans, 0);
});

test('version lookup falls back to non-default install discovery and caches the scan', () => {
  const target = 'D:\\Apps\\Grok Build\\Cursor.exe';
  let scans = 0;
  const calls = [];
  const discover = (options) => {
    scans += 1;
    calls.push(options);
    return {target};
  };
  const dirs = [];
  const versionFrom = (directory) => { dirs.push(directory); return '3.34.19'; };
  const input = {
    plat: 'win32',
    root: 'C:\\Users\\probe-1\\AppData\\Roaming\\magpie-cursor-bridge',
    home: 'C:\\Users\\probe-1',
    environment: {
      APPDATA: 'C:\\Users\\probe-1\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\Users\\probe-1\\AppData\\Local'
    },
    direct: () => null,
    discover,
    versionFrom,
    now: 1000
  };
  assert.equal(grokBuildVersionFor(input), '3.34.19');
  assert.deepEqual(dirs, ['D:\\Apps\\Grok Build']);
  assert.equal(calls[0].root, input.root);
  // The overview is polled every few seconds: reuse the scan within the TTL.
  assert.equal(grokBuildVersionFor({...input, now: 1000 + GROK_BUILD_VERSION_CACHE_MS - 1}), '3.34.19');
  assert.equal(scans, 1);
  assert.equal(grokBuildVersionFor({...input, now: 1000 + GROK_BUILD_VERSION_CACHE_MS}), '3.34.19');
  assert.equal(scans, 2);
  // Probe failures must report "not detected" instead of breaking the console.
  assert.equal(grokBuildVersionFor({
    ...input,
    home: 'C:\\Users\\probe-2',
    discover: () => { throw new Error('PowerShell blocked'); }
  }), null);
  assert.equal(grokBuildVersionFor({
    ...input,
    home: 'C:\\Users\\probe-3',
    discover: () => ({target: null}),
    versionFrom
  }), null);
  // Explicit shortcut lists bypass the production cache.
  assert.equal(grokBuildVersionFor({
    ...input,
    home: 'C:\\Users\\probe-4',
    shortcuts: [],
    cache: false,
    discover
  }), '3.34.19');
  assert.equal(scans, 3);
});

test('Windows version lookup reads a non-default install recorded in the launch manifest', {skip: !IS_WIN, timeout: 60000}, (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-nondefault-'));
  t.after(() => fs.rmSync(base, {recursive: true, force: true, maxRetries: 10, retryDelay: 100}));
  const home = path.join(base, 'home');
  const root = path.join(base, 'bridge');
  const environment = {
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    ProgramData: path.join(base, 'ProgramData'),
    ProgramFiles: path.join(base, 'Program Files'),
    'ProgramFiles(x86)': path.join(base, 'Program Files (x86)')
  };
  const install = path.join(base, 'Games', 'Grok Build');
  const exe = path.join(install, 'Cursor.exe');
  fs.mkdirSync(path.join(install, 'resources', 'app'), {recursive: true});
  fs.writeFileSync(exe, 'fake');
  fs.writeFileSync(path.join(install, 'resources', 'app', 'package.json'), JSON.stringify({version: '3.34.19'}));
  fs.mkdirSync(root, {recursive: true});
  fs.writeFileSync(path.join(root, 'windows-launch.json'), JSON.stringify({target: exe}));

  // shortcuts: [] skips the real Start Menu / registry scan so the test
  // exercises only the manifest fallback with temporary paths.
  const discovered = discoverGrokBuildExe({root, home, environment, plat: 'win32', shortcuts: []});
  assert.equal(discovered.target, exe);
  assert.equal(grokBuildVersionFor({
    root,
    home,
    environment,
    plat: 'win32',
    shortcuts: [],
    cache: false
  }), '3.34.19');
});

test('Windows version lookup finds a non-default shortcut through real Start Menu enumeration', {skip: !IS_WIN, timeout: 120000}, (t) => {
  const {base, home, root} = workspace(t);
  const install = path.join(base, 'CustomDrive', 'Grok Build');
  const exe = path.join(install, 'Cursor.exe');
  fs.mkdirSync(path.join(install, 'resources', 'app'), {recursive: true});
  fs.writeFileSync(exe, 'fake');
  fs.writeFileSync(path.join(install, 'resources', 'app', 'package.json'), JSON.stringify({version: '3.34.21'}));
  const environment = {
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    ProgramData: path.join(base, 'ProgramData'),
    ProgramFiles: path.join(base, 'Program Files'),
    'ProgramFiles(x86)': path.join(base, 'Program Files (x86)'),
    SystemRoot: process.env.SystemRoot,
    windir: process.env.windir,
    SystemDrive: process.env.SystemDrive,
    USERPROFILE: home,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    PATH: process.env.PATH
  };
  const programs = win.join(environment.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs');
  createShortcutFile(win.join(programs, 'Grok Build.lnk'), {target: exe, cwd: install, icon: ',0'});
  assert.equal(grokBuildVersionFor({
    root,
    home,
    environment,
    plat: 'win32',
    cache: false
  }), '3.34.21');
});

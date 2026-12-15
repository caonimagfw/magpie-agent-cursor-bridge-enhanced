import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {atomic} from './settings.js';
import platform from './platform.js';
import {version} from '../version.js';

// Grok Build on Windows does not resolve a login-shell environment (VS Code
// skips shellEnv on win32), and the Agents Window daemon only inherits its
// parent process environment. The only injection point is therefore a
// process-level launch entry: a tiny WScript launcher reads the bridge's
// agent-env.cmd at launch, exports the proxy/CA into its own process, and
// starts Cursor.exe. This module owns that launcher and the per-user Start
// Menu shortcuts that point at it. It never changes the system proxy, the
// global user environment, or the official Grok Build binary.
export const WINDOWS_LAUNCHER_NAME = 'grok-build-launch.vbs';
export const WINDOWS_LAUNCH_MANIFEST = 'windows-launch.json';
export const WINDOWS_LAUNCH_MARKER = "' Managed by Cursor Bridge";
export const WINDOWS_ENV_FILE = 'agent-env.cmd';
export const WINDOWS_DEDICATED_NAME = 'Grok Build (Magpie Bridge).lnk';
export const WINDOWS_SHORTCUT_BACKUP = '.cursor-bridge.bak';

// Names Grok Build has shipped its main executable under. Used by discovery so
// an installation outside Program Files / LocalAppData is still recognised.
const GROK_BUILD_EXE_NAMES = ['Cursor.exe', 'Grok Build.exe', 'grok-build.exe'];
// The console overview polls status every few seconds; discovering an install
// outside the default directories spawns PowerShell, so remember the answer
// briefly (including a negative one).
export const GROK_BUILD_VERSION_CACHE_MS = 60 * 1000;
let grokBuildVersionCache = {key: '', at: 0, value: null};

const joinFor = (plat) => (plat === 'win32' ? path.win32 : path.posix);
const isWin = (plat) => plat === 'win32';

function defaultExec(command, args, options = {}) {
  return spawnSync(command, args, {encoding: 'utf8', windowsHide: true, ...options});
}

function powershellFor({plat = platform.platform, environment = process.env} = {}) {
  return platform.findExecutable(['powershell.exe', 'powershell', 'pwsh'], {plat, environment});
}

function wscriptFor({plat = platform.platform, environment = process.env} = {}) {
  if (!isWin(plat)) return null;
  const p = joinFor(plat);
  const systemRoot = environment.SystemRoot || environment.windir || 'C:\\Windows';
  return platform.findExecutable([p.join(systemRoot, 'System32', 'wscript.exe'), 'wscript.exe'], {plat, environment});
}

function psQuote(value) {
  return `'${String(value ?? '').replace(/'/g, "''")}'`;
}

function runPowerShell(script, {exec = defaultExec, environment = process.env, plat = platform.platform, timeout = 15000} = {}) {
  const powershell = powershellFor({plat, environment});
  if (!powershell) return {status: null, stdout: '', stderr: '', error: new Error('PowerShell not found')};
  const args = [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')
  ];
  try {
    const result = exec(powershell, args, {optional: true, timeout, encoding: 'utf8', windowsHide: true});
    return {
      status: result?.status ?? null,
      stdout: String(result?.stdout || ''),
      stderr: String(result?.stderr || ''),
      error: result?.error || null
    };
  } catch (error) {
    return {status: null, stdout: '', stderr: '', error};
  }
}

// Paths are embedded in VBScript double-quoted literals; only the quote
// character needs doubling. Non-ASCII paths are safe because the launcher is
// written as UTF-16LE with a BOM.
function vbsString(value) {
  return `"${String(value ?? '').replace(/"/g, '""')}"`;
}

export function launcherText({target, envFile}) {
  // `Option Explicit` plus a marker on line one; launcherIsOurs() reads this
  // file as UTF-16LE. Keep the marker in sync with WINDOWS_LAUNCH_MARKER.
  return [
    WINDOWS_LAUNCH_MARKER,
    'Option Explicit',
    'Dim shell, fso, env, envFile, exePath, stream, text, lines, line, key, value, eq, noProxy, i, childArgs',
    'Set shell = CreateObject("WScript.Shell")',
    'Set fso = CreateObject("Scripting.FileSystemObject")',
    'Set env = shell.Environment("Process")',
    `envFile = ${vbsString(envFile)}`,
    `exePath = ${vbsString(target)}`,
    '',
    "' Read the bridge environment file as UTF-8. ADODB.Stream is present on",
    "' supported Windows versions; if it is unavailable the launcher still",
    "' starts Grok Build directly rather than blocking the app.",
    'If fso.FileExists(envFile) Then',
    '  On Error Resume Next',
    '  Set stream = CreateObject("ADODB.Stream")',
    '  If Err.Number = 0 Then',
    '    stream.Type = 2',
    '    stream.Charset = "utf-8"',
    '    stream.Open',
    '    stream.LoadFromFile envFile',
    '    text = stream.ReadText',
    '    If Len(text) > 0 Then',
    '      If AscW(Left(text, 1)) = 65279 Then text = Mid(text, 2)',
    '    End If',
    '    stream.Close',
    '  End If',
    '  Err.Clear',
    '  On Error GoTo 0',
    '  If Len(text) > 0 Then',
    '    lines = Split(Replace(text, vbCrLf, vbLf), vbLf)',
    '    For Each line In lines',
    '      line = Trim(line)',
    '      If Len(line) > 4 Then',
    '        If LCase(Left(line, 4)) = "set " Then',
    '          line = Trim(Mid(line, 5))',
    '          If Left(line, 1) = Chr(34) And Right(line, 1) = Chr(34) Then',
    '            line = Mid(line, 2, Len(line) - 2)',
    '          End If',
    '          eq = InStr(line, "=")',
    '          If eq > 1 Then',
    '            key = UCase(Trim(Left(line, eq - 1)))',
    '            value = Mid(line, eq + 1)',
    '            If key = "HTTPS_PROXY" Or key = "HTTP_PROXY" Or key = "NODE_EXTRA_CA_CERTS" Or key = "NODE_USE_ENV_PROXY" Or key = "NO_PROXY" Then',
    '              env(key) = value',
    '            End If',
    '          End If',
    '        End If',
    '      End If',
    '    Next',
    '  End If',
    'End If',
    '',
    "' Match the POSIX hook: when a proxy is present, let Node use it and keep",
    "' the bridge's own loopback traffic out of the proxy.",
    'If Len(env("HTTPS_PROXY")) > 0 Then',
    '  env("NODE_USE_ENV_PROXY") = "1"',
    '  noProxy = env("NO_PROXY")',
    '  If InStr(1, noProxy, "127.0.0.1", vbTextCompare) = 0 Then',
    '    If Len(noProxy) > 0 Then noProxy = noProxy & ","',
    '    env("NO_PROXY") = noProxy & "127.0.0.1,localhost,::1"',
    '  End If',
    'End If',
    '',
    'If Not fso.FileExists(exePath) Then',
    '  MsgBox "Grok Build was not found at:" & vbCrLf & exePath & vbCrLf & vbCrLf & "Reinstall Grok Build or run the bridge setup again.", 16, "Cursor Bridge"',
    '  WScript.Quit 1',
    'End If',
    '',
    'childArgs = ""',
    'For i = 0 To WScript.Arguments.Count - 1',
    '  childArgs = childArgs & " " & QuoteArg(WScript.Arguments(i))',
    'Next',
    'shell.Run QuoteArg(exePath) & childArgs, 1, False',
    '',
    'Function QuoteArg(value)',
    '  QuoteArg = Chr(34) & Replace(value, Chr(34), Chr(34) & Chr(34)) & Chr(34)',
    'End Function'
  ].join('\r\n') + '\r\n';
}

export function launcherBuffer(text) {
  return Buffer.from(`\uFEFF${text}`, 'utf16le');
}

export function shortcutArguments(launcher, originalArgs = '') {
  const suffix = String(originalArgs || '').trim();
  return `//B //Nologo "${launcher}"${suffix ? ` ${suffix}` : ''}`;
}

export function windowsLaunchPaths({root, home = os.homedir(), environment = process.env, plat = platform.platform} = {}) {
  const p = joinFor(plat);
  const roaming = environment.APPDATA || p.join(home, 'AppData', 'Roaming');
  const programData = environment.ProgramData || environment.PROGRAMDATA || p.join('C:', 'ProgramData');
  const userPrograms = p.join(roaming, 'Microsoft', 'Windows', 'Start Menu', 'Programs');
  const allUsersPrograms = p.join(programData, 'Microsoft', 'Windows', 'Start Menu', 'Programs');
  return {
    launcher: p.join(root, WINDOWS_LAUNCHER_NAME),
    manifest: p.join(root, WINDOWS_LAUNCH_MANIFEST),
    envFile: p.join(root, WINDOWS_ENV_FILE),
    userPrograms,
    allUsersPrograms,
    startup: p.join(userPrograms, 'Startup'),
    allUsersStartup: p.join(allUsersPrograms, 'Startup'),
    dedicated: p.join(userPrograms, WINDOWS_DEDICATED_NAME)
  };
}

function launcherIsOurs(file) {
  try { return fs.readFileSync(file, 'utf16le').includes(WINDOWS_LAUNCH_MARKER); } catch { return false; }
}

function writeLauncherFile(file, text) {
  const body = launcherBuffer(text);
  try { if (fs.readFileSync(file).equals(body)) return false; } catch { /* create below */ }
  atomic(file, body);
  return true;
}

function readManifest(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
  } catch { return null; }
}

function writeManifest(file, data) {
  atomic(file, `${JSON.stringify(data, null, 2)}\n`);
}

function samePath(left, right, plat = 'win32') {
  const p = joinFor(plat);
  const a = p.normalize(String(left || ''));
  const b = p.normalize(String(right || ''));
  return compareKey(a, plat) === compareKey(b, plat);
}

// Windows can hand back the same file as either an 8.3 short path
// (C:\Users\RUNNER~1\...) or its long form. PowerShell enumeration returns
// whichever form it resolved, while the manifest records the setup path, so
// string comparison alone makes remove() miss its own shortcuts. realpath
// canonicalises existing files; non-existent paths fall back to resolve().
function compareKey(value, plat = 'win32') {
  const p = joinFor(plat);
  const file = String(value || '');
  if (!isWin(plat)) return p.resolve(file);
  try {
    return fs.realpathSync.native(file).toLowerCase();
  } catch {
    return p.resolve(file).toLowerCase();
  }
}

function isUnder(file, directory, plat = 'win32') {
  const p = joinFor(plat);
  const child = compareKey(file, plat);
  const parent = compareKey(directory, plat);
  return child === parent || child.startsWith(`${parent}${p.sep}`);
}

export function isOurShortcut(shortcut, launcher) {
  const args = String(shortcut?.arguments || '');
  const target = String(shortcut?.target || '');
  const targetName = path.win32.basename(target).toLowerCase();
  return args.toLowerCase().includes(String(launcher || '').toLowerCase())
    || (targetName === 'wscript.exe' && args.toLowerCase().includes(WINDOWS_LAUNCHER_NAME.toLowerCase()));
}

// PowerShell reads the Start Menu shortcuts and the uninstall registry in one
// pass. Reading is side-effect free; only install/remove call it on Windows.
function installationsScript(directories) {
  return `
$ErrorActionPreference = 'SilentlyContinue'
# Enumeration returns paths; Windows PowerShell would otherwise encode stdout
# with the OEM code page and mangle non-ASCII user profiles.
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$ws = New-Object -ComObject WScript.Shell
$shortcuts = @()
foreach ($dir in @(${directories.map(psQuote).join(',')})) {
  if (-not (Test-Path -LiteralPath $dir)) { continue }
  Get-ChildItem -LiteralPath $dir -Recurse -Filter *.lnk -Force | ForEach-Object {
    try {
      $s = $ws.CreateShortcut($_.FullName)
      $shortcuts += [pscustomobject]@{
        path = $_.FullName
        target = [string]$s.TargetPath
        arguments = [string]$s.Arguments
        workingDirectory = [string]$s.WorkingDirectory
        iconLocation = [string]$s.IconLocation
      }
    } catch { }
  }
}
$registry = @()
$roots = @(
  'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
  'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
  'HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'
)
foreach ($item in Get-ItemProperty $roots -ErrorAction SilentlyContinue) {
  if ([string]$item.DisplayName -match 'Grok Build|Cursor') {
    $registry += [pscustomobject]@{
      displayName = [string]$item.DisplayName
      displayIcon = [string]$item.DisplayIcon
      installLocation = [string]$item.InstallLocation
    }
  }
}
[pscustomobject]@{shortcuts = @($shortcuts); registry = @($registry)} | ConvertTo-Json -Compress -Depth 6
`;
}

function rewriteShortcutScript({file, wscript, launcher, originalArgs, shortcut}) {
  const args = shortcutArguments(launcher, originalArgs);
  return `
$ErrorActionPreference = 'Stop'
$ws = New-Object -ComObject WScript.Shell
$s = $ws.CreateShortcut(${psQuote(file)})
$s.TargetPath = ${psQuote(wscript)}
$s.Arguments = ${psQuote(args)}
$s.WorkingDirectory = ${psQuote(shortcut?.workingDirectory || '')}
$s.IconLocation = ${psQuote(shortcut?.iconLocation || '')}
$s.Save()
`;
}

function createShortcutScript({file, wscript, launcher, target}) {
  return `
$ErrorActionPreference = 'Stop'
$ws = New-Object -ComObject WScript.Shell
$s = $ws.CreateShortcut(${psQuote(file)})
$s.TargetPath = ${psQuote(wscript)}
$s.Arguments = ${psQuote(shortcutArguments(launcher))}
$s.WorkingDirectory = ${psQuote(path.win32.dirname(target))}
$s.IconLocation = ${psQuote(`${target},0`)}
$s.Description = 'Grok Build with the Magpie Cursor Bridge proxy environment'
$s.Save()
`;
}

export function parseInstalledShortcuts(text) {
  const trimmed = String(text || '').trim().replace(/^\uFEFF/, '');
  if (!trimmed) return {shortcuts: [], registry: []};
  try {
    const data = JSON.parse(trimmed);
    const shortcuts = Array.isArray(data?.shortcuts) ? data.shortcuts : (data?.shortcuts ? [data.shortcuts] : []);
    const registry = Array.isArray(data?.registry) ? data.registry : (data?.registry ? [data.registry] : []);
    return {
      shortcuts: shortcuts.filter((entry) => entry && typeof entry === 'object' && entry.path),
      registry: registry.filter((entry) => entry && typeof entry === 'object')
    };
  } catch {
    return {shortcuts: [], registry: []};
  }
}

function readInstallations({home, environment, plat, exec}) {
  if (!isWin(plat)) return {shortcuts: [], registry: []};
  const paths = windowsLaunchPaths({root: os.tmpdir(), home, environment, plat});
  const result = runPowerShell(installationsScript([paths.userPrograms, paths.allUsersPrograms]), {exec, environment, plat});
  if (result.status !== 0) return {shortcuts: [], registry: [], error: result.error || result.stderr};
  return parseInstalledShortcuts(result.stdout);
}

export function pickGrokBuildTarget({shortcuts = [], knownPaths = [], exists = fs.existsSync} = {}) {
  const p = path.win32;
  const names = new Set(GROK_BUILD_EXE_NAMES.map((name) => name.toLowerCase()));
  const candidates = [];
  for (const shortcut of shortcuts) {
    const target = String(shortcut?.target || '').trim();
    if (!target) continue;
    const name = p.basename(target).toLowerCase();
    if (!names.has(name)) continue;
    candidates.push({target, source: 'shortcut', rank: name === 'cursor.exe' ? 0 : 1});
  }
  for (const target of knownPaths) {
    const value = String(target || '').trim();
    if (!value) continue;
    const name = p.basename(value).toLowerCase();
    if (!names.has(name)) continue;
    candidates.push({target: value, source: 'known-path', rank: name === 'cursor.exe' ? 0 : 1});
  }
  const existing = [];
  for (const candidate of candidates) {
    try { if (exists(candidate.target)) existing.push(candidate); } catch { /* keep looking */ }
  }
  const pool = existing.length ? existing : candidates;
  pool.sort((left, right) => (left.rank - right.rank) || ((left.source === 'shortcut' ? 0 : 1) - (right.source === 'shortcut' ? 0 : 1)));
  return pool[0] || null;
}

export function registryGrokBuildPaths(registry) {
  const p = path.win32;
  const paths = [];
  for (const item of registry || []) {
    const icon = String(item.displayIcon || '').replace(/,\s*\d+\s*$/, '').replace(/^"+|"+$/g, '').trim();
    if (/\.exe$/i.test(icon)) paths.push(icon);
    const location = String(item.installLocation || '').trim();
    if (!location) continue;
    for (const name of GROK_BUILD_EXE_NAMES) paths.push(p.join(location, name));
  }
  return paths;
}

// A previous Windows launch-entry takeover rewrote the Start Menu shortcut to
// `wscript.exe`, so scanning shortcuts can no longer see Cursor.exe. The
// manifest still records the real target, which keeps discovery working on a
// non-default drive even when the uninstall registry entry is missing.
function manifestGrokBuildPaths({root, home, environment, plat}) {
  if (!root || !isWin(plat)) return [];
  const target = String(readManifest(windowsLaunchPaths({root, home, environment, plat}).manifest)?.target || '').trim();
  return target ? [target] : [];
}

function knownGrokBuildPaths({home, environment, plat}) {
  const p = joinFor(plat);
  const paths = [];
  const found = platform.cursorExeFor?.(home, plat, environment);
  if (found) paths.push(found);
  const programRoots = [environment.ProgramFiles, environment.PROGRAMFILES, environment['ProgramFiles(x86)']].filter(Boolean);
  const local = environment.LOCALAPPDATA || p.join(home, 'AppData', 'Local');
  for (const base of programRoots) {
    for (const name of ['cursor', 'Cursor', 'Grok Build']) {
      for (const exe of GROK_BUILD_EXE_NAMES) paths.push(p.join(base, name, exe));
    }
  }
  for (const name of ['cursor', 'Cursor', 'Grok Build']) {
    for (const exe of GROK_BUILD_EXE_NAMES) paths.push(p.join(local, 'Programs', name, exe));
  }
  return [...new Set(paths)];
}

export function discoverGrokBuildExe({
  root = null,
  home = os.homedir(),
  environment = process.env,
  plat = platform.platform,
  exec = defaultExec,
  shortcuts = null,
  exists = fs.existsSync
} = {}) {
  if (!isWin(plat)) return {supported: false, target: null, source: 'unsupported', shortcuts: [], knownPaths: [], registry: []};
  const installations = shortcuts !== null ? {shortcuts: shortcuts.filter(Boolean), registry: []} : readInstallations({home, environment, plat, exec});
  const knownPaths = [
    ...registryGrokBuildPaths(installations.registry),
    ...manifestGrokBuildPaths({root, home, environment, plat}),
    ...knownGrokBuildPaths({home, environment, plat})
  ];
  const picked = pickGrokBuildTarget({shortcuts: installations.shortcuts, knownPaths, exists});
  return {
    supported: true,
    target: picked?.target || null,
    source: picked?.source || 'missing',
    shortcuts: installations.shortcuts,
    knownPaths,
    registry: installations.registry,
    error: installations.error || null
  };
}

function isUserShortcut(shortcut, paths, plat) {
  return isUnder(shortcut.path, paths.userPrograms, plat) && !isUnder(shortcut.path, paths.startup, plat);
}

function isAllUsersShortcut(shortcut, paths, plat) {
  return isUnder(shortcut.path, paths.allUsersPrograms, plat) && !isUnder(shortcut.path, paths.allUsersStartup, plat);
}

function uniqueShortcutPath(directory, name, p, exists) {
  const candidate = p.join(directory, name);
  if (!exists(candidate)) return candidate;
  const stem = name.replace(/\.lnk$/i, '');
  for (let index = 2; index < 100; index += 1) {
    const next = p.join(directory, `${stem} (${index}).lnk`);
    if (!exists(next)) return next;
  }
  return p.join(directory, `${stem} (${Date.now()}).lnk`);
}

// The args the official shortcut carried before the bridge touched it. An
// empty string is a valid value, so `||` must not fall through to the
// launcher arguments recorded by a previous pass.
function originalArgumentsFor(prior, shortcut) {
  if (prior?.original && Object.hasOwn(prior.original, 'arguments')) return String(prior.original.arguments || '').trim();
  if (prior && Object.hasOwn(prior, 'originalArgs')) return String(prior.originalArgs ?? '').trim();
  return String(shortcut?.arguments || '').trim();
}

function shortcutIconFor(shortcut, target) {
  const value = String(shortcut?.iconLocation || '').trim();
  // `,0` means "the target's icon"; after the target becomes wscript.exe that
  // would show a script icon, so point at Cursor again.
  return !value || value.startsWith(',') ? `${target},0` : value;
}

export function installWindowsLaunchEntry({
  root,
  home = os.homedir(),
  environment = process.env,
  plat = platform.platform,
  exec = defaultExec,
  takeover = true,
  target = null,
  shortcuts = null
} = {}) {
  if (!isWin(plat)) return {supported: false, installed: false, kind: 'windows-launch'};
  const p = joinFor(plat);
  const paths = windowsLaunchPaths({root, home, environment, plat});
  const installations = shortcuts !== null
    ? {shortcuts: shortcuts.filter(Boolean), registry: []}
    : readInstallations({home, environment, plat, exec});
  const discovered = target
    ? {target, source: 'explicit'}
    : pickGrokBuildTarget({
      shortcuts: installations.shortcuts,
      knownPaths: [
        ...registryGrokBuildPaths(installations.registry),
        ...manifestGrokBuildPaths({root, home, environment, plat}),
        ...knownGrokBuildPaths({home, environment, plat})
      ]
    });
  const exe = String(discovered?.target || '').trim();
  if (!exe) {
    return {supported: true, installed: false, kind: 'windows-launch', reason: 'exe-missing', launcher: paths.launcher};
  }
  const wscript = wscriptFor({plat, environment})
    || p.join(environment.SystemRoot || environment.windir || 'C:\\Windows', 'System32', 'wscript.exe');
  const previous = readManifest(paths.manifest);
  // If a previous install is recorded but the Start Menu cannot be enumerated,
  // do not guess: creating a fresh fallback would drop the taken-over official
  // shortcut from the manifest and uninstall would never restore it. Leave the
  // existing entry untouched and let the console report the failure.
  if (installations.error && previous) {
    const live = (Array.isArray(previous.shortcuts) ? previous.shortcuts : []).filter((entry) => entry?.path && fs.existsSync(entry.path));
    const dedicatedLive = Boolean(previous.dedicated?.path && fs.existsSync(previous.dedicated.path));
    return {
      supported: true,
      installed: launcherIsOurs(paths.launcher) && Boolean(live.length || dedicatedLive),
      kind: 'windows-launch',
      launcher: paths.launcher,
      manifest: paths.manifest,
      target: String(previous.target || ''),
      changed: false,
      shortcuts: live,
      dedicated: dedicatedLive ? previous.dedicated : null,
      allUsers: Array.isArray(previous.allUsers) ? previous.allUsers : [],
      failed: [],
      reason: 'enumeration-failed'
    };
  }
  const changedLauncher = writeLauncherFile(paths.launcher, launcherText({target: exe, envFile: paths.envFile}));
  const previousByPath = new Map((Array.isArray(previous?.shortcuts) ? previous.shortcuts : []).map((entry) => [compareKey(entry.path, plat), entry]));
  const allShortcuts = Array.isArray(installations.shortcuts) ? installations.shortcuts : [];
  const userShortcuts = allShortcuts.filter((shortcut) => isUserShortcut(shortcut, paths, plat));
  const allUsers = allShortcuts.filter((shortcut) => isAllUsersShortcut(shortcut, paths, plat));
  const kept = [];
  const failed = [];
  let changed = changedLauncher || !previous;

  if (takeover) {
    for (const shortcut of userShortcuts) {
      const ours = isOurShortcut(shortcut, paths.launcher);
      const sameExe = samePath(shortcut.target, exe, plat);
      if (!ours && !sameExe) continue;
      const prior = previousByPath.get(compareKey(shortcut.path, plat));
      const backup = prior?.backup || `${shortcut.path}${WINDOWS_SHORTCUT_BACKUP}`;
      const currentArgs = String(shortcut.arguments || '');
      const current = currentArgs.toLowerCase().includes(String(paths.launcher).toLowerCase());
      // A previous takeover has a manifest record, but the shortcut now points
      // at the app again: the app updater rewrote it, so its arguments are the
      // new official values. Refresh the backup and the recorded original;
      // otherwise uninstall restores the pre-update command line and loses the
      // flags the update introduced (P2-22).
      const refreshed = !ours && sameExe && Boolean(prior) && !current;
      const originalArgs = refreshed ? currentArgs.trim() : originalArgumentsFor(prior, shortcut);
      const original = refreshed
        ? {
          target: String(shortcut.target || ''),
          arguments: currentArgs,
          workingDirectory: String(shortcut.workingDirectory || ''),
          iconLocation: String(shortcut.iconLocation || '')
        }
        : (prior?.original || {
          target: String(shortcut.target || ''),
          arguments: String(shortcut.arguments || ''),
          workingDirectory: String(shortcut.workingDirectory || ''),
          iconLocation: String(shortcut.iconLocation || '')
        });
      const iconValue = String(shortcut.iconLocation || '').trim();
      // `,0` points at the current target, which is now wscript.exe; rewrite
      // the icon even when the launcher arguments are already correct.
      const iconNeedsFix = current && (!iconValue || iconValue.startsWith(','));
      if (!current || iconNeedsFix) {
        try {
          if (refreshed || !fs.existsSync(backup)) fs.copyFileSync(shortcut.path, backup);
        } catch (error) {
          failed.push({path: shortcut.path, error: String(error?.message || error)});
          continue;
        }
        const result = rewriteShortcut({
          file: shortcut.path,
          wscript,
          launcher: paths.launcher,
          originalArgs,
          shortcut: {...shortcut, iconLocation: shortcutIconFor(shortcut, exe)},
          exec,
          environment,
          plat
        });
        if (!result.ok) {
          try { if (fs.existsSync(backup)) fs.copyFileSync(backup, shortcut.path); } catch { /* best effort */ }
          failed.push({path: shortcut.path, error: result.error});
          continue;
        }
        changed = true;
      }
      kept.push({
        path: shortcut.path,
        backup: fs.existsSync(backup) ? backup : (prior?.backup || null),
        created: false,
        originalArgs,
        original
      });
    }
  }

  // If no per-user official shortcut could be taken over (no shortcut, only an
  // all-users shortcut, or takeover disabled), create one clearly named
  // fallback entry. It lives beside the user's other Start Menu entries.
  let dedicated = previous?.dedicated || null;
  if (!kept.length) {
    const existing = dedicated?.path && fs.existsSync(dedicated.path);
    if (!existing) {
      const file = uniqueShortcutPath(paths.userPrograms, WINDOWS_DEDICATED_NAME, p, fs.existsSync);
      const result = createShortcut({file, wscript, launcher: paths.launcher, target: exe, exec, environment, plat});
      if (result.ok) {
        dedicated = {path: file, created: true};
        changed = true;
      } else {
        dedicated = null;
        failed.push({path: file, error: result.error});
      }
    }
  }

  if (dedicated?.path && !fs.existsSync(dedicated.path)) dedicated = null;
  const installed = Boolean(launcherIsOurs(paths.launcher) && (kept.length || dedicated));
  const manifest = {
    version,
    launcher: paths.launcher,
    envFile: paths.envFile,
    target: exe,
    wscript,
    shortcuts: kept,
    dedicated,
    allUsers: allUsers.map((shortcut) => ({path: shortcut.path, target: String(shortcut.target || '')})),
    failed,
    updatedAt: new Date().toISOString()
  };
  if (installed) writeManifest(paths.manifest, manifest);
  else {
    try { fs.rmSync(paths.manifest, {force: true}); } catch { /* no stale manifest */ }
  }
  return {
    supported: true,
    installed,
    kind: 'windows-launch',
    launcher: paths.launcher,
    manifest: installed ? paths.manifest : null,
    target: exe,
    changed,
    shortcuts: kept,
    dedicated,
    allUsers: manifest.allUsers,
    failed,
    reason: installed ? undefined : 'entry-failed'
  };
}

function rewriteShortcut({file, wscript, launcher, originalArgs, shortcut, exec, environment, plat}) {
  const result = runPowerShell(rewriteShortcutScript({file, wscript, launcher, originalArgs, shortcut}), {exec, environment, plat});
  if (result.status === 0) return {ok: true};
  return {ok: false, error: result.error?.message || result.stderr || `PowerShell exit ${result.status}`};
}

function createShortcut({file, wscript, launcher, target, exec, environment, plat}) {
  fs.mkdirSync(path.win32.dirname(file), {recursive: true});
  const result = runPowerShell(createShortcutScript({file, wscript, launcher, target}), {exec, environment, plat});
  if (result.status === 0) return {ok: true};
  return {ok: false, error: result.error?.message || result.stderr || `PowerShell exit ${result.status}`};
}

export function removeWindowsLaunchEntry({
  root,
  home = os.homedir(),
  environment = process.env,
  plat = platform.platform,
  exec = defaultExec
} = {}) {
  if (!isWin(plat)) return {supported: false, removed: false, kind: 'windows-launch'};
  const paths = windowsLaunchPaths({root, home, environment, plat});
  const manifest = readManifest(paths.manifest);
  const installations = readInstallations({home, environment, plat, exec});
  if (installations.error && (manifest || fs.existsSync(paths.launcher))) {
    // Without PowerShell we cannot prove the current shortcut still points at
    // our launcher (or find it at all). Removing it anyway could leave a broken
    // Start Menu entry, so keep everything and let setup report the failure.
    return {supported: true, removed: false, kind: 'windows-launch', reason: 'enumeration-failed', error: String(installations.error?.message || installations.error)};
  }
  const currentByPath = new Map((installations.shortcuts || []).map((entry) => [compareKey(entry.path, plat), entry]));
  const restored = [];
  const removedFiles = [];
  // Shortcuts Windows refused to update or delete (Explorer/AV holds a lock).
  // They still point at our launcher, so the launcher must survive below.
  const stranded = [];
  const recorded = Array.isArray(manifest?.shortcuts) ? manifest.shortcuts : [];
  for (const entry of recorded) {
    const current = currentByPath.get(compareKey(entry.path, plat));
    if (!current || !isOurShortcut(current, paths.launcher)) continue;
    if (entry.created) {
      try { fs.rmSync(entry.path, {force: true}); removedFiles.push(entry.path); } catch { stranded.push(entry.path); }
    } else {
      const backup = entry.backup || `${entry.path}${WINDOWS_SHORTCUT_BACKUP}`;
      try {
        if (fs.existsSync(backup)) {
          fs.copyFileSync(backup, entry.path);
          restored.push(entry.path);
          fs.rmSync(backup, {force: true});
        } else {
          // No original was preserved (a partial upgrade): an uninstall must
          // not leave a shortcut pointing at a launcher that no longer exists.
          fs.rmSync(entry.path, {force: true});
          removedFiles.push(entry.path);
        }
      } catch {
        // Restoring the original failed. Deleting our entry is the next best
        // option; if even that fails, keep the launcher (below) so the
        // remaining shortcut still starts Grok Build.
        try { fs.rmSync(entry.path, {force: true}); removedFiles.push(entry.path); }
        catch { stranded.push(entry.path); }
      }
    }
  }
  if (manifest?.dedicated?.path) {
    const current = currentByPath.get(compareKey(manifest.dedicated.path, plat));
    if (current && isOurShortcut(current, paths.launcher)) {
      try { fs.rmSync(manifest.dedicated.path, {force: true}); removedFiles.push(manifest.dedicated.path); } catch { stranded.push(manifest.dedicated.path); }
    } else if (!current && !manifest.dedicated.created) {
      // The file disappeared with the app: nothing to restore.
    }
  }
  // A manifest is not guaranteed after a partial upgrade. Scanning for our
  // launcher catches those installs without ever touching a foreign shortcut.
  if (!manifest) {
    for (const current of installations.shortcuts || []) {
      if (!isUserShortcut(current, paths, plat) || !isOurShortcut(current, paths.launcher)) continue;
      const backup = `${current.path}${WINDOWS_SHORTCUT_BACKUP}`;
      try {
        if (fs.existsSync(backup)) {
          fs.copyFileSync(backup, current.path);
          restored.push(current.path);
          fs.rmSync(backup, {force: true});
        } else {
          fs.rmSync(current.path, {force: true});
          removedFiles.push(current.path);
        }
      } catch {
        try { fs.rmSync(current.path, {force: true}); removedFiles.push(current.path); }
        catch { stranded.push(current.path); }
      }
    }
  }
  // A stranded shortcut still points at this launcher; deleting the launcher
  // would break the user's Start Menu entry, so keep it until a retry works.
  if (!stranded.length) {
    try { fs.rmSync(paths.launcher, {force: true}); } catch { /* already gone */ }
  }
  try { fs.rmSync(paths.manifest, {force: true}); } catch { /* already gone */ }
  return {
    supported: true,
    removed: true,
    kind: 'windows-launch',
    launcher: paths.launcher,
    restored,
    removedShortcuts: removedFiles,
    stranded
  };
}

// The console overview shows the installed Grok Build version. Default
// locations are probed directly by platform.cursorVersionFor(); an installer
// that chose another drive or folder is found through the same registry /
// Start Menu / launch-manifest discovery used by the launch entry. That scan
// spawns PowerShell, so its result (including null) is cached briefly.
export function grokBuildVersionFor({
  root = null,
  home = os.homedir(),
  environment = process.env,
  plat = platform.platform,
  exec = defaultExec,
  shortcuts = null,
  now = Date.now(),
  cache = true,
  direct = () => platform.cursorVersionFor(home, plat, environment),
  discover = discoverGrokBuildExe,
  versionFrom = (directory) => platform.cursorVersionFrom(directory)
} = {}) {
  const known = direct();
  if (known) return known;
  if (!isWin(plat)) return null;
  const key = [
    root || '',
    home || '',
    environment.LOCALAPPDATA || '',
    environment.APPDATA || '',
    environment.ProgramData || environment.PROGRAMDATA || '',
    environment.ProgramFiles || environment.PROGRAMFILES || '',
    environment['ProgramFiles(x86)'] || ''
  ].join('|');
  if (cache && shortcuts === null && grokBuildVersionCache.key === key && now - grokBuildVersionCache.at < GROK_BUILD_VERSION_CACHE_MS) {
    return grokBuildVersionCache.value;
  }
  let value = null;
  try {
    const discovered = discover({root, home, environment, plat, exec, shortcuts});
    const target = String(discovered?.target || '').trim();
    if (target) value = versionFrom(path.win32.dirname(target));
  } catch {
    value = null;
  }
  if (cache && shortcuts === null) grokBuildVersionCache = {key, at: now, value};
  return value;
}

export function windowsLaunchEntryStatus({
  root,
  home = os.homedir(),
  environment = process.env,
  plat = platform.platform
} = {}) {
  if (!isWin(plat)) return {supported: false, installed: false, kind: 'windows-launch'};
  const paths = windowsLaunchPaths({root, home, environment, plat});
  const manifest = readManifest(paths.manifest);
  const launcher = launcherIsOurs(paths.launcher);
  const shortcuts = Array.isArray(manifest?.shortcuts) ? manifest.shortcuts : [];
  const dedicated = manifest?.dedicated || null;
  const liveShortcuts = shortcuts.filter((entry) => entry?.path && fs.existsSync(entry.path));
  const dedicatedExists = Boolean(dedicated?.path && fs.existsSync(dedicated.path));
  const target = String(manifest?.target || '');
  const targetExists = target ? fs.existsSync(target) : false;
  const installed = Boolean(launcher && manifest && (liveShortcuts.length || dedicatedExists));
  return {
    supported: true,
    kind: 'windows-launch',
    installed,
    launcher: paths.launcher,
    manifest: paths.manifest,
    target,
    targetExists,
    shortcuts: liveShortcuts.map((entry) => entry.path),
    dedicated: dedicatedExists ? dedicated.path : null,
    allUsers: Array.isArray(manifest?.allUsers) ? manifest.allUsers : [],
    needsRepair: Boolean((launcher || fs.existsSync(paths.manifest) || shortcuts.length || dedicated) && !installed) || (installed && !targetExists)
  };
}

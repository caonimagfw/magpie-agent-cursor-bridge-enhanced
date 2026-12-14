import fs from 'node:fs';
import path from 'node:path';
import {createRequire} from 'node:module';
// Vendored UMD build: it loads unchanged under Node and Magpie's Bun, unlike
// the package's ESM entry which relies on extensionless imports.
const require = createRequire(import.meta.url);
const { parse, modify, applyEdits } = require('../vendor/jsonc-parser/lib/umd/main.js');

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function replace(temp, file) {
  for (let attempt = 0; ; attempt += 1) {
    try { fs.renameSync(temp, file); return; } catch (error) {
      // Windows refuses to rename over a file another process has open
      // (EPERM/EBUSY). Back off briefly and retry instead of losing the write.
      const retry = process.platform === 'win32'
        && ['EPERM', 'EBUSY', 'EACCES'].includes(error.code)
        && attempt < 4;
      if (!retry) throw error;
      sleep(20 * (attempt + 1));
    }
  }
}
// Rename replaces the named dirent, so writing to a symlinked dotfile would
// lose the link itself. Callers that manage user dotfiles ask for writeTarget
// explicitly; secret-bearing configs keep the default replace semantics so a
// link into a dotfiles repository never receives an API key.
function writeTarget(file) {
  try {
    if (!fs.lstatSync(file).isSymbolicLink()) return file;
  } catch { return file; }
  try { return fs.realpathSync(file); } catch { /* dangling link */ }
  try { return path.resolve(path.dirname(file), fs.readlinkSync(file)); } catch { return file; }
}
// Options:
// - mode: permission bits for the replacement (default 0600). The umask still
//   trims a newly created file, exactly like the old open()-with-mode did.
// - keepMode: reuse the target's existing bits (a user-owned rc file must not
//   be tightened or loosened).
// - followSymlinks: write through a link instead of replacing it (rc files).
// - inPlaceFallback: when the directory forbids creating temp entries, fall
//   back to writing the target itself (a read-only rc dir with a writable rc).
export function atomic(file, text, {mode = 0o600, keepMode = false, followSymlinks = false, inPlaceFallback = false} = {}) {
  const target = followSymlinks ? writeTarget(file) : file;
  let fileMode = mode & ~process.umask();
  if (keepMode) {
    try { fileMode = fs.statSync(target).mode & 0o777; } catch { /* new file */ }
  }
  fs.mkdirSync(path.dirname(target), {recursive:true, mode:0o700});
  const temp = `${target}.${process.pid}.tmp`;
  try {
    const fd = fs.openSync(temp, 'w', fileMode);
    try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    // open() applies mode only to a fresh temp and the umask may trim it; a
    // temp left by a crashed write keeps its old bits. Normalise before rename.
    try { fs.chmodSync(temp, fileMode); } catch { /* best effort outside POSIX */ }
    replace(temp, target);
  } catch (error) {
    try { fs.rmSync(temp, {force: true}); } catch { /* temp was already renamed */ }
    if (!inPlaceFallback || !['EACCES', 'EPERM', 'EXDEV'].includes(error.code)) throw error;
    fs.writeFileSync(target, text, {mode: fileMode});
    try { fs.chmodSync(target, fileMode); } catch { /* best effort outside POSIX */ }
  }
}
// The supervisor re-reads Cursor's settings every couple of seconds. Reading a
// 10–50 KB file is cheap; parsing JSONC repeatedly is not. Cache the parsed
// document by its text instead of a stat signature: Windows may report the same
// timestamp for two same-size writes in quick succession, which made the old
// mtime-based cache hand back the previous document.
const documents = new Map();
export function document(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { text = '{}\n'; }
  const cached = documents.get(file);
  if (cached && cached.text === text) return {text: cached.text, data: cached.data};
  const errors = [];
  const data = parse(text, errors, {allowTrailingComma:true});
  if (errors.length || !data || Array.isArray(data) || typeof data !== 'object') throw new Error('invalid settings JSONC');
  documents.set(file, {text, data});
  return {text, data};
}
const equal = (a,b) => JSON.stringify(a) === JSON.stringify(b);
const state = (data,k) => Object.hasOwn(data,k) ? {exists:true,value:data[k]} : {exists:false};
function edit(text,k,s) {
  return applyEdits(text, modify(text,[k],s.exists ? s.value : undefined,{formattingOptions:{insertSpaces:true,tabSize:2,eol:text.includes('\r\n')?'\r\n':'\n'}}));
}
// The whole-file restore is only safe while the snapshot still describes this
// file: applying our recorded values to originalText must reproduce the text
// on disk. A journal left by an older bridge refreshed appliedText without
// rebasing originalText, so this check keeps its stale snapshot from being
// written back over edits made while connected.
function snapshotMatches(journal, data) {
  try {
    let text = journal.originalText;
    for (const [key,entry] of Object.entries(journal.entries || {})) text = edit(text,key,entry.applied);
    const errors = [];
    const parsed = parse(text, errors, {allowTrailingComma:true});
    return !errors.length && equal(parsed, data);
  } catch { return false; }
}
// While connected, Cursor's AI hosts must go through the local proxy; a
// bypass entry for them (or a bare "*") makes every Magpie model unreachable.
// Keep the user's other direct routes and drop only entries that would
// disable the takeover itself.
function bypassesBridge(entry) {
  const value=entry.trim().toLowerCase();
  if(value==='*') return true;
  const host=value.startsWith('*.')?value.slice(2):value.startsWith('.')?value.slice(1):value;
  return host==='cursor.sh'||host.endsWith('.cursor.sh');
}
function managedNoProxy(value) {
  if(!Array.isArray(value)) return [];
  return value.filter((entry)=>typeof entry!=='string'||!bypassesBridge(entry));
}
// 0.2.66 stopped writing http.proxyKerberosServicePrincipal: the key takes a
// Kerberos service principal name, not a proxy URL, and the local proxy never
// challenges with 407 + Negotiate. Journals from older versions still record
// the URL in this key, so the first round restores the user's value instead of
// leaving a bogus setting behind until the next disconnect.
const RETIRED_PROXY_KEYS=['http.proxyKerberosServicePrincipal'];
// Both old (extension host) and new (3.34+ grok-agents daemon) Grok Build read
// these two keys; the daemon maps them to --http-compatibility. `auto` leaves
// them untouched (and retires entries a previous bridge pinned), while each
// explicit mode writes both keys so no stale disableHttp1SSE leaks in.
const PROTOCOL_KEYS=['cursor.general.disableHttp2','cursor.general.disableHttp1SSE'];
function protocolSettings(protocol) {
  if (protocol === 'http1.1') return {'cursor.general.disableHttp2':true,'cursor.general.disableHttp1SSE':false};
  if (protocol === 'http1.0') return {'cursor.general.disableHttp2':true,'cursor.general.disableHttp1SSE':true};
  if (protocol === 'http2') return {'cursor.general.disableHttp2':false,'cursor.general.disableHttp1SSE':false};
  return {};
}
// Mirrors the two settings keys Grok Build reads (its "HTTP Compatibility
// Mode" picker writes the same pair). Absent keys follow Grok Build's default
// HTTP/2.
export function protocolFromSettings(data) {
  const disableHttp2 = data?.['cursor.general.disableHttp2'];
  if (disableHttp2 !== true) return 'http2';
  return data?.['cursor.general.disableHttp1SSE'] === true ? 'http1.0' : 'http1.1';
}
// A user can switch "HTTP Compatibility Mode" inside Grok Build while the
// bridge is connected. Those two keys then differ from what the bridge last
// wrote; adopt the user's choice instead of pausing the proxy, keeping their
// values as the new restore baseline so disconnecting does not undo it.
export function adoptExternalProtocol(settings, journalFile, configuredProtocol = 'auto') {
  if (configuredProtocol === 'auto') return null;
  let journal;
  try { journal = JSON.parse(fs.readFileSync(journalFile, 'utf8')); } catch { return null; }
  if (journal.settings !== settings) return null;
  const {text, data} = document(settings);
  let changed = false;
  for (const key of PROTOCOL_KEYS) {
    const entry = journal.entries?.[key];
    if (entry && !equal(state(data, key), entry.applied)) { changed = true; break; }
  }
  if (!changed) return null;
  const protocol = protocolFromSettings(data);
  for (const key of PROTOCOL_KEYS) {
    const current = state(data, key);
    journal.entries[key] = {before: current, applied: current};
  }
  journal.appliedText = text;
  let originalText = text;
  for (const [key, entry] of Object.entries(journal.entries)) originalText = edit(originalText, key, entry.before);
  journal.originalText = originalText;
  atomic(journalFile, JSON.stringify(journal, null, 2));
  return protocol;
}
const REMOTE_ROUTE='cursorAgentHost.remoteInferenceRoute';
function needsLocalRoute(data) {
  return !Object.hasOwn(data,REMOTE_ROUTE) || data[REMOTE_ROUTE]==='auto';
}

// This setting is machine-overridable. Unlike the application proxy it is
// read from the selected profile, which can differ from User/settings.json.
// Only visit existing SSH profiles. Never follow a path supplied by a URI.
// __proto__ passes the character check but would hit the object prototype
// setter when used as a journal key, so it is rejected here once for every
// id-keyed map (profiles and skipped).
function profileFile(settings,id) {
  if (typeof id!=='string' || id==='__proto__' || !/^[a-zA-Z0-9_-]+$/.test(id)) return;
  const user = path.dirname(settings);
  const file = path.join(user,'profiles',id,'settings.json');
  try {
    if (fs.realpathSync(file)===path.join(fs.realpathSync(user),'profiles',id,'settings.json') &&
        fs.statSync(file).isFile()) return file;
  } catch { /* a removed profile must not be recreated */ }
}
function planProfileRoutes(journal,data) {
  const writes = [];
  const shared = data['workbench.settings.applyToAllProfiles'];
  if (Array.isArray(shared) && shared.includes(REMOTE_ROUTE)) return writes;
  const storage = path.join(path.dirname(journal.settings),'globalStorage','storage.json');
  if (!fs.existsSync(storage)) return writes;
  let registry;
  try { registry = document(storage).data; } catch { return writes; }
  const ssh = new Set(Object.entries(registry.profileAssociations?.workspaces || {})
    .filter(([uri])=>/^vscode-remote:\/\/ssh-remote(?:%2b|\+)/i.test(uri))
    .map(([,id])=>id));
  if (!Array.isArray(registry.userDataProfiles)) return writes;
  for (const profile of registry.userDataProfiles) {
    const id = profile?.location;
    if (!ssh.has(id) || profile.useDefaultFlags?.settings) continue;
    // Own keys only: a plain truthiness check would treat inherited names
    // such as constructor as an already-managed profile.
    if (Object.hasOwn(journal.remoteProfiles || {},id)
      || Object.hasOwn(journal.remoteRouteSkipped || {},id)) continue;
    const file = profileFile(journal.settings,id);
    if (!file) continue;
    let current;
    try { current = document(file); } catch { continue; }
    if (!needsLocalRoute(current.data)) continue;
    const updated = edit(current.text,REMOTE_ROUTE,{exists:true,value:'always'});
    journal.remoteProfiles ??= {};
    journal.remoteProfiles[id] = {before:state(current.data,REMOTE_ROUTE),originalText:current.text,appliedText:updated};
    writes.push({id,file,text:current.text,updated});
  }
  return writes;
}

export function applyProxy(settings, journalFile, proxy, protocol = 'auto') {
  const {text,data} = document(settings);
  const previous = fs.existsSync(journalFile) ? JSON.parse(fs.readFileSync(journalFile,'utf8')) : null;
  if (previous && previous.settings !== settings) throw new Error('journal settings path differs');
  const journal = previous || {settings,entries:{},originalText:text};
  // The managed value must be derived from the user's own list, not from what
  // the bridge wrote last round: merging into our own output would keep
  // re-adding entries the user has since removed.
  const userNoProxy=journal.entries['http.noProxy']?.before||state(data,'http.noProxy');
  const protocolDesired=protocolSettings(protocol);
  const desired = {
    'http.proxy':proxy,
    'http.proxySupport':'on',
    'http.experimental.systemCertificatesV2':true,
    'http.noProxy':userNoProxy.exists?managedNoProxy(userNoProxy.value):[],
    ...protocolDesired
  };
  // Remote-SSH's Agent Host can see http.proxy but its loopback belongs to
  // the server. Route AgentService via the editor's built-in local transport.
  // Leave explicit choices alone. A live edit opts out until disconnect
  // without pausing the local proxy or undoing that edit on restore.
  const route = journal.entries[REMOTE_ROUTE];
  if (route && !equal(state(data,REMOTE_ROUTE),route.applied)) {
    delete journal.entries[REMOTE_ROUTE];
    journal.remoteRouteOverridden = true;
  }
  if (!journal.remoteRouteOverridden && (route || needsLocalRoute(data))) {
    desired[REMOTE_ROUTE] = 'always';
  }
  let updated = text;
  for (const [key,value] of Object.entries(desired)) {
    const applied = value === undefined ? {exists:false} : {exists:true,value};
    const prior = journal.entries[key];
    if (prior && !equal(state(data,key),prior.applied)) {
      // Name the key and both values: "changed externally" alone left issue #18
      // (Clash proxy toggling) impossible to diagnose from the console output.
      const found = state(data,key);
      throw new Error(`Cursor proxy settings changed externally (${key}: expected ${JSON.stringify(prior.applied.value)}, found ${JSON.stringify(found.exists ? found.value : null)}); bridge paused`);
    }
    journal.entries[key] = {before:prior?.before || state(data,key), applied};
    updated = edit(updated,key,applied);
  }
  // Durable undo information precedes the settings write. The journal's
  // originalText describes the text the bridge last wrote; once the file on
  // disk differs, the user edited something while connected. Rebuild the undo
  // snapshot from their current text (undoing just our keys) even when this
  // round rewrites the managed values too (an engine restart can move the
  // proxy to a new port): otherwise appliedText absorbs their edit while
  // originalText stays stale and the restore fast path drops it.
  if (previous && previous.appliedText !== text) {
    journal.originalText=text;
    for (const [key,entry] of Object.entries(journal.entries)) journal.originalText=edit(journal.originalText,key,entry.before);
  }
  // Retire keys the bridge used to manage. Only a value the bridge itself
  // wrote is reverted; a user edit made while connected wins and is kept.
  // Protocol keys follow the mode: `auto` stops managing the two Cursor
  // settings earlier bridges pinned to HTTP/1.1.
  let retired=false;
  for (const key of [...RETIRED_PROXY_KEYS,...PROTOCOL_KEYS]) {
    if (Object.hasOwn(protocolDesired,key)) continue;
    const entry=journal.entries[key];
    if (!entry) continue;
    if (equal(state(data,key),entry.applied)) updated=edit(updated,key,entry.before);
    delete journal.entries[key];
    retired=true;
  }
  const profiles = planProfileRoutes(journal,data);
  if (previous && updated===text && previous.appliedText===updated && !retired && !profiles.length) return;
  journal.appliedText=updated;
  atomic(journalFile,JSON.stringify(journal,null,2));
  if (updated !== text) atomic(settings,updated);
  let profileFailed=false;
  for (const profile of profiles) {
    try {
      if (fs.readFileSync(profile.file,'utf8')===profile.text) atomic(profile.file,profile.updated,{keepMode:true});
    } catch (error) {
      // Remote routing is an extra hop, not part of the proxy takeover: a
      // profile that cannot be rewritten must not pause the bridge or leave
      // an undo record behind for a write that never landed. The next
      // connection retries; the console log names the profile and reason.
      delete journal.remoteProfiles[profile.id];
      (journal.remoteRouteSkipped ??= {})[profile.id]=error.message;
      profileFailed=true;
      console.error(`[bridge] Remote-SSH route skipped for profile ${profile.id}: ${error.message}`);
    }
  }
  if (profileFailed) atomic(journalFile,JSON.stringify(journal,null,2));
}
export function restoreProxy(journalFile) {
  if (!fs.existsSync(journalFile)) return [];
  const journal=JSON.parse(fs.readFileSync(journalFile,'utf8'));
  const skipped=[];
  for (const [id,entry] of Object.entries(journal.remoteProfiles || {})) {
    const file = profileFile(journal.settings,id);
    if (!file) continue;
    try {
      const {text,data} = document(file);
      if (data[REMOTE_ROUTE]==='always') {
        const original = text===entry.appliedText ? entry.originalText : edit(text,REMOTE_ROUTE,entry.before);
        atomic(file,original,{keepMode:true});
      } else if (!equal(state(data,REMOTE_ROUTE),entry.before)) skipped.push(`profiles/${id}/${REMOTE_ROUTE}`);
    } catch { skipped.push(`profiles/${id}/${REMOTE_ROUTE}`); }
  }
  const {text,data}=document(journal.settings);
  if (text===journal.appliedText && typeof journal.originalText==='string' && snapshotMatches(journal,data)) {
    atomic(journal.settings,journal.originalText);fs.unlinkSync(journalFile);return skipped;
  }
  let updated=text;
  for (const [key,entry] of Object.entries(journal.entries)) {
    if (equal(state(data,key),entry.applied)) updated=edit(updated,key,entry.before);
    else if (!equal(state(data,key),entry.before)) skipped.push(key);
  }
  if (updated!==text) atomic(journal.settings,updated);
  fs.unlinkSync(journalFile);
  return skipped;
}

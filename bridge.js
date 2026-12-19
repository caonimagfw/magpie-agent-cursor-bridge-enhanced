#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn,execFileSync} from 'node:child_process';
import {atomic,applyProxy,adoptExternalProtocol,restoreProxy} from './lib/settings.js';
import {gatewayModels,resolveConnection,magpieGatewayBase} from './lib/config.js';
import {read as readBridgeSettings,write as writeBridgeSettings,applyModelPreferences} from './lib/bridge-settings.js';
import platform from './lib/platform.js';
import {createSupervisor} from './lib/supervisor.js';
import {acquireSupervisorLock} from './lib/supervisor-lock.js';
import {DEFAULT_CACHE_DISK_LIMIT_BYTES,listIdleConversationIds,pruneDatabase} from './control/database.js';
import {cursorStorePaths,findDeletedComposers} from './control/cursor-store.js';
import {runRetentionWorker} from './lib/retention.js';
import {writeAgentEnv,removeAgentEnv,installEnvHook,reconcileDaemonProtocol} from './lib/cursor-agent.js';
import {withLoopbackNoProxy} from './lib/engine-env.js';
import {syncGrokConfig} from './lib/grok-cli.js';
import {installWindowsLaunchEntry} from './lib/windows-launch.js';
import {reconcileOrca} from './lib/orca.js';
import {createRemoteSshManager} from './lib/remote-ssh.js';
import {version} from './version.js';

const packageDir=path.dirname(fileURLToPath(import.meta.url));
const root=process.env.CURSOR_BRIDGE_ROOT||platform.current.paths().config;
const settings=process.env.CURSOR_BRIDGE_SETTINGS||platform.current.cursorSettings();
const file=name=>path.join(root,name);
let lastStatus='';
// Set as soon as a termination signal arrives, before the loop drains and the
// engine is torn down. Every later status publish must also honour it so a
// still-running start() cannot re-write the injected files after the signal.
let stopping=false;
// cursor-agent cannot read Cursor's settings.json, so its injection point is a
// sourced environment file. Keeping it in lockstep with status.json means the
// port is always current and a stopped/error bridge never leaves the CLI
// pointing at a dead proxy.
function syncAgentEnv(extra) {
  const proxy=typeof extra.proxy==='string'&&extra.proxy?extra.proxy:null;
  if(stopping||!proxy) { removeAgentEnv(root); return; }
  const caPath=file('data/ca/ca.crt');
  writeAgentEnv(root,{proxy,caPath:fs.existsSync(caPath)?caPath:null});
}
// `magpie plugin update` replaces the plugin without running setup, so an
// upgraded install can reach the new supervisor with the 0.2.46 Agents Window
// block still missing from the user's shell rc. Re-assert it on every start:
// installEnvHook replaces its own marked block and leaves an identical file
// untouched, so this is safe to run unconditionally.
function ensureAgentsWindowHook() {
  try {
    if(platform.IS_WIN) {
      // Windows has no shell rc hook: install/repair the process-level Start
      // Menu launcher so a later Grok Build launch inherits the proxy and CA.
      const home=process.env.CURSOR_BRIDGE_HOME||os.homedir();
      const result=installWindowsLaunchEntry({root,home});
      if(result.changed) console.log(`agents-window windows launch entry installed: ${result.launcher}`);
      else if(!result.installed) console.log(`agents-window windows launch entry skipped: ${result.reason||'unknown'}`);
      return;
    }
    const result=installEnvHook({root});
    if(result.changed) console.log(`agents-window environment hook installed: ${result.path}`);
    else if(result.reason==='corrupt') console.error(`agents-window environment hook skipped: ${result.path} has a corrupt bridge marker block`);
  } catch(error) {
    // A missing rc file or an unsupported shell must never stop the bridge.
    console.error(`agents-window environment hook skipped: ${error.message}`);
  }
}
// Grok's TUI ignores the bridge proxy for model discovery: once config.toml
// defines [model.*] tables it stops fetching the remote catalogue. The Magpie
// models therefore enter through a marked block in ~/.grok/config.toml, kept
// in step with connection.json here. A missing Magpie connection removes the
// block so grok falls back to its official menu.
function syncGrokCli(state) {
  // Only a live connection may inject models; paused/error/stopped must put
  // the official grok menu back so a dead gateway cannot trap the CLI. The
  // saved intent wins over both: a user who switched the takeover off must
  // stay off after a reconnect or a supervisor restart.
  let connection=null;
  if(!stopping&&state==='connected') {
    try {connection=JSON.parse(connectionText());} catch { /* no live connection */ }
  }
  const home=process.env.CURSOR_BRIDGE_HOME||os.homedir();
  const saved=readBridgeSettings(root);
  let result;
  try {result=syncGrokConfig({home,connection,takeover:saved.grokTakeover,preferences:saved});} catch(error) {result={ok:false,reason:'error',error:String(error?.message||error)};}
  if(result.changed) console.log(`grok models injected: ${result.path} (${result.models} models)`);
  else if(result.removed) console.log(`grok models restored: ${result.path}`);
  else if(!result.ok&&result.reason!=='not-installed') console.error(`grok models sync skipped: ${result.error||result.reason}`);
}
const status=(state,extra={})=>{const signature=JSON.stringify({version,state,...extra});if(signature!==lastStatus){atomic(file('status.json'),JSON.stringify({version,state,...extra,updated:new Date().toISOString()},null,2));lastStatus=signature;syncAgentEnv(extra);syncGrokCli(state);}};
// On Windows Magpie's agent sandbox writes connection.json to its own
// fallback path (see connectionFilesFor); accept the first file that exists.
// A rooted install (tests, portable copies) must not fall back to the real
// profile, so its own connection.json is tried first.
const connectionFiles=process.env.CURSOR_BRIDGE_ROOT
  ?[file('connection.json'),...platform.current.connectionFiles()]
  :platform.current.connectionFiles();
function connectionText() {
  for(const candidate of connectionFiles) {
    try {return fs.readFileSync(candidate,'utf8');} catch { /* try the next candidate */ }
  }
  return '{}';
}
const MAGPIE_FALLBACK_GATEWAY='http://127.0.0.1:3425';
const homeDir=()=>process.env.CURSOR_BRIDGE_HOME||os.homedir();
function magpieHints() {
  try {
    const installation=JSON.parse(fs.readFileSync(file('installation.json'),'utf8'));
    return [installation?.magpieDir,installation?.source].filter(Boolean);
  } catch { return []; }
}
// Cached "Magpie has no provider models yet" probe. A fresh install has no
// connection.json and no catalogue; that is the standby state where the engine
// still starts and waits for models, instead of treating the bridge as
// disconnected. A failed probe keeps the last answer so a transient outage
// does not flip a disconnected bridge into standby.
let catalogueProbe={at:0,value:null};
async function magpieHasNoModels() {
  const now=Date.now();
  if(catalogueProbe.value!==null&&now-catalogueProbe.at<5000) return catalogueProbe.value;
  const base=magpieGatewayBase(platform.current.magpieConfigDir(homeDir(),{hints:magpieHints()}));
  if(!base) return catalogueProbe.value??false;
  try {
    const response=await fetch(`${base}/v1/models`,{signal:AbortSignal.timeout(3000),redirect:'error'});
    if(!response.ok) throw new Error(`HTTP ${response.status}`);
    const body=await response.json();
    if(!Array.isArray(body?.data)) throw new Error('invalid model response');
    catalogueProbe={at:now,value:body.data.length===0};
    return catalogueProbe.value;
  } catch {
    // Cache the fallback briefly with the others so an unreachable gateway is
    // not probed on every two-second loop.
    catalogueProbe={at:now,value:catalogueProbe.value??false};
    return catalogueProbe.value;
  }
}
function magpieGatewayV1() {
  const base=magpieGatewayBase(platform.current.magpieConfigDir(homeDir(),{hints:magpieHints()}))||MAGPIE_FALLBACK_GATEWAY;
  return `${base}/v1`;
}
async function readConnection() {
  return resolveConnection(connectionText(), {
    gateway: magpieGatewayV1(),
    empty: await magpieHasNoModels()
  });
}
const wait=ms=>new Promise(r=>setTimeout(r,ms));
// On Windows both launch paths (Startup VBS and the detached spawn from setup)
// discard stdio, so the supervisor.log / supervisor-error.log the console reads
// would stay empty exactly when a user needs them. Mirror console output into
// those files there; launchd and systemd already capture stdout/stderr.
function mirrorConsoleToFiles() {
  const limit=4*1024*1024;
  const open=(name)=>{
    const target=file(name);
    try {
      try {if(fs.statSync(target).size>limit) fs.renameSync(target,`${target}.1`);} catch { /* first run */ }
      const fd=fs.openSync(target,'a',0o600);
      return (text)=>{try {fs.writeSync(fd,text);} catch { /* logging must never take the supervisor down */ }};
    } catch { return ()=>{}; }
  };
  const out=open('supervisor.log');
  const err=open('supervisor-error.log');
  const format=(values)=>values.map((value)=>typeof value==='string'?value:(value instanceof Error?value.stack:String(value))).join(' ');
  for(const method of ['log','info','debug']) {
    const original=console[method].bind(console);
    console[method]=(...values)=>{out(`${new Date().toISOString()} ${format(values)}\n`);original(...values);};
  }
  for(const method of ['warn','error']) {
    const original=console[method].bind(console);
    console[method]=(...values)=>{err(`${new Date().toISOString()} ${format(values)}\n`);original(...values);};
  }
}
// The Orca reconcile runs every 30 seconds and usually has nothing to do.
// Log only when its outcome changes, so a pending retry while Orca stays open
// does not fill supervisor.log.
let lastOrcaLog='';
function applyOrcaTakeover(takeover) {
  let result;
  const home=process.env.CURSOR_BRIDGE_HOME||os.homedir();
  try { result=reconcileOrca({root,home,takeover}); }
  catch(error) { result={ok:false,reason:'error',error:String(error?.message||error)}; }
  const signature=JSON.stringify({takeover,ok:result.ok,changed:!!result.changed,pending:result.pending||'',reason:result.reason||''});
  if(signature===lastOrcaLog) return;
  lastOrcaLog=signature;
  if(result.reason==='missing') return;
  if(result.reason==='wrapper-missing') { console.error('orca cursor override skipped: cursor-agent wrapper is not installed'); return; }
  if(result.reason==='foreign-override') { console.error('orca cursor override skipped: a custom cursor command is configured'); return; }
  if(result.reason==='error') { console.error(`orca cursor override failed: ${result.error}`); return; }
  if(result.pending==='running') { console.log(`orca cursor override ${takeover==='on'?'install':'removal'} deferred until Orca exits`); return; }
  if(result.changed) console.log(`orca cursor override ${takeover==='on'?'installed':'removed'}: ${result.path}`);
}
// Native diagnostics stay local: 0600 file next to the other bridge state,
// rotated at the size the control panel configured (default 4 MiB). Writes go
// through a descriptor so rotation happens while the supervisor runs; a stream
// created once would let engine.log grow without bound until the next restart.
let engineLogFd=null;
let engineLogSize=0;
let engineLogLimit=0;
function openEngineLog() {
  if(engineLogFd!==null) return engineLogFd;
  const log=file('engine.log');
  if(!engineLogLimit) engineLogLimit=readBridgeSettings(root).logLimitMB*1024*1024;
  try {engineLogSize=fs.statSync(log).size;} catch {engineLogSize=0;}
  if(engineLogSize>engineLogLimit) {
    try {fs.renameSync(log,file('engine.log.1'));} catch {}
    engineLogSize=0;
  }
  engineLogFd=fs.openSync(log,'a',0o600);
  return engineLogFd;
}
function appendEngineLog(chunk) {
  try {
    const fd=openEngineLog();
    fs.writeSync(fd,chunk);
    engineLogSize+=chunk.length;
    if(engineLogSize>engineLogLimit) {
      try {fs.closeSync(fd);} catch {}
      engineLogFd=null;
      try {fs.renameSync(file('engine.log'),file('engine.log.1'));} catch {}
      engineLogSize=0;
    }
  } catch { /* logging must never take the supervisor down */ }
}
// A reused pid must not look like a live supervisor: match the command line too.
// "unknown" means the pid exists but its command line could not be inspected; a
// transient probe failure must not be mistaken for a dead owner and reclaimed.
function isLiveSupervisor(pid) {
  if(!Number.isInteger(pid)||pid<=0||pid===process.pid) return false;
  try {process.kill(pid,0);} catch(error) {
    // ESRCH: the pid no longer exists. Anything else (EPERM) means the process
    // is there but cannot be signalled; let the command-line probe decide.
    if(error?.code==='ESRCH') return false;
  }
  try {
    const probe=platform.current.processCommand(pid);
    if(!probe) return 'unknown';
    const line=execFileSync(probe.command,probe.args,{encoding:'utf8',stdio:['ignore','pipe','ignore'],windowsHide:true}).trim();
    return line.includes('bridge.js')&&line.includes('supervise');
  } catch {return 'unknown';}
}
const command=process.argv[2]||'status';
if(command==='status') {
  console.log(fs.existsSync(file('status.json'))?fs.readFileSync(file('status.json'),'utf8'):'未安装或尚未运行');
} else if(command==='restore') {
  console.log(JSON.stringify({preservedExternalChanges:restoreProxy(file('settings-journal.json'))}));
} else if(command==='retain') {
  // Internal: the supervisor runs automatic retention here, in a separate
  // runtime process, so a synchronous prune can never block its event loop.
  const target=process.argv[3]||root;
  const tracesDays=Number(process.argv[4])||0;
  const sessionsDays=Number(process.argv[5])||0;
  const dbPath=path.join(target,'data/bridge.db');
  const dataDir=path.join(target,'data');
  let deletedConversationIds=[];
  try {
    const idleIds=await listIdleConversationIds(dbPath,{limit:500});
    if(idleIds.length) {
      const store=cursorStorePaths(process.env.CURSOR_BRIDGE_HOME||os.homedir());
      deletedConversationIds=await findDeletedComposers(store.stateDb,idleIds);
    }
  } catch { /* read-only consistency check is best effort */ }
  const gcBlobs=async()=>{
    const raw=execFileSync(platform.enginePathFor(packageDir),['--gc-blobs'],{
      env:withLoopbackNoProxy({...process.env,CURSOR_BYOK_DATA_DIR:dataDir}),
      encoding:'utf8',
      timeout:60000,
      windowsHide:true
    });
    const line=String(raw||'').trim().split(/\r?\n/).filter(Boolean).at(-1)||'{}';
    return JSON.parse(line);
  };
  const result=await pruneDatabase(dbPath,{tracesDays,sessionsDays,diskLimitBytes:DEFAULT_CACHE_DISK_LIMIT_BYTES,deletedConversationIds,gcBlobs,check:false});
  process.stdout.write(JSON.stringify(result));
} else if(command==='supervise') {
  fs.mkdirSync(root,{recursive:true,mode:0o700});
  if(!platform.IS_WIN) process.umask(0o077);
  if(platform.IS_WIN) mirrorConsoleToFiles();
  ensureAgentsWindowHook();
  const lock=file('supervisor.lock');
  // mkdir is the atomic claim; the helper writes our pid right after it, waits
  // out a lock that is still initializing, and reclaims only a dead owner.
  const lockHandle=await acquireSupervisorLock(lock,{isLive:isLiveSupervisor});
  let ending=false;
  // Lite mode starts from an empty in-memory database, so the proxy port cannot
  // be read back from SQLite. Carry the last port across restarts: Cursor does
  // not re-read http.proxy until it restarts.
  let preferredProxyPort='';
  try {const last=JSON.parse(fs.readFileSync(file('status.json'),'utf8'));const url=new URL(last.proxy);if(url.port) preferredProxyPort=url.port;} catch {}
  const remoteSsh=createRemoteSshManager({
    root,
    home:homeDir(),
    plat:platform.platform,
    environment:process.env,
    log:message=>console.log(`[bridge] ${message}`),
    errorLog:message=>console.error(`[bridge] ${message}`),
    manageExit:true
  });
  const supervisor=createSupervisor({
    initialProxyPort:preferredProxyPort,
    readSettings:()=>readBridgeSettings(root),
    readConnection,
    // gatewayModels returns the whole connection object; only its models array
    // takes the display-name and order overrides. With an empty catalogue
    // (standby without provider models) the engine starts without contacting
    // the gateway and hot-loads models as soon as Magpie connects them.
    fetchCatalogue:async(connection,config)=>{
      const agentReview={mode:config.agentReview?.mode||'official',model:config.agentReview?.model||'',budget:config.agentReview?.budget||'standard',instructions:config.agentReview?.instructions||''};
      const autoReview={mode:config.autoReview?.mode||'official',model:config.autoReview?.model||''};
      if(!connection.models.length) return {...connection,agentReview,autoReview};
      const catalogue=await gatewayModels(connection);
      return {...catalogue,agentReview,autoReview,models:applyModelPreferences(catalogue.models,{modelNames:config.modelNames,modelOrder:config.modelOrder,modelHidden:config.modelHidden,modelEndpoints:config.modelEndpoints,keep:connection.model})};
    },
    writeEffective:text=>atomic(file('effective.json'),text),
    // status.json always advertises the configured mode, so the control panel
    // can tell "saved but not yet applied" apart from the running engine's mode.
    publish:(state,extra)=>status(state,extra),
    // Both directions adapt without restarting Grok Build: console changes
    // write the Cursor keys, while a change made inside Grok Build's own
    // "HTTP Compatibility Mode" is adopted here instead of pausing the proxy.
    // The grok-agents daemon reads its protocol only at spawn, so it is
    // reloaded whenever the effective setting moves ahead of its log.
    applyProxy:proxy=>{
      const journal=file('settings-journal.json');
      const configured=readBridgeSettings(root).httpProtocol||'auto';
      const adopted=adoptExternalProtocol(settings,journal,configured);
      if(adopted&&adopted!==configured) {
        writeBridgeSettings(root,{...readBridgeSettings(root),httpProtocol:adopted});
        console.log(`[bridge] adopted Grok Build HTTP protocol: ${adopted}`);
      }
      const result=applyProxy(settings,journal,proxy,adopted||configured);
      try {
        const synced=reconcileDaemonProtocol({home:process.env.CURSOR_BRIDGE_HOME||os.homedir(),environment:process.env,plat:platform.platform,settingsFile:settings});
        if(synced.restarted) console.log(`[bridge] reloaded grok-agents for HTTP protocol ${synced.from} -> ${synced.to}`);
      } catch(error) {
        console.error(`[bridge] grok-agents protocol reload skipped: ${error.message}`);
      }
      return result;
    },
    restoreProxy:()=>restoreProxy(file('settings-journal.json')),
    // Automatic retention runs online: it batches deletes and never stops the
    // engine or vacuums. It runs in a worker process because Bun's SQLite is
    // synchronous and blocking this loop also stops draining the engine's log
    // pipe. The result is kept for the console.
    pruneDatabase:({tracesDays,sessionsDays})=>runRetentionWorker({
      runtime:process.execPath,
      bridge:path.join(packageDir,'bridge.js'),
      root,
      tracesDays,
      sessionsDays
    }),
    findDeletedLiteSessions:async(ids)=>{
      const store=cursorStorePaths(process.env.CURSOR_BRIDGE_HOME||os.homedir());
      return findDeletedComposers(store.stateDb,ids);
    },
    onPrune:result=>atomic(file('retention.json'),JSON.stringify(result,null,2)),
    reconcileOrca:({takeover})=>applyOrcaTakeover(takeover),
    reconcileRemoteSsh:state=>remoteSsh.reconcile(state),
    // The engine stays in follow-client mode so switching protocols never
    // restarts it; explicit choices are enforced through Cursor's settings
    // keys (and the relaunched daemon), not through GetServerConfig.
    spawnEngine:({mode,subagentMode,showOfficialModels,memoryLimitMB,preferredProxyPort:port})=>spawn(platform.enginePathFor(packageDir),[file('effective.json')],{
      env:withLoopbackNoProxy({...process.env,CURSOR_BYOK_DATA_DIR:file('data'),CURSOR_BRIDGE_RUN_MODE:mode,CURSOR_BRIDGE_SUBAGENT_MODE:subagentMode,CURSOR_BRIDGE_OFFICIAL_MODELS:showOfficialModels?'1':'0',CURSOR_BRIDGE_MEMORY_LIMIT_MB:String(memoryLimitMB||512),CURSOR_BRIDGE_HTTP_PROTOCOL:'auto',...(port?{CURSOR_BRIDGE_PROXY_PORT:port}:{})}),stdio:['pipe','pipe','pipe'],windowsHide:true
    }),
    // Native diagnostics can contain request information; keep them in a private local file.
    onEngineStderr:appendEngineLog,
    wait,
    isEnding:()=>ending
  });
  for(const signal of ['SIGTERM','SIGINT']) process.on(signal,()=>{
    if(ending) return;
    ending=true;
    // Detach the injected files the moment the signal arrives instead of
    // waiting for the finally block: tearing the engine down can take up to
    // engineStopTimeoutMs (12s), longer than the console's stop grace window,
    // and a SIGKILL in that window would leave the Agents Window hook pointing
    // at a dead proxy port (issue #37). The removal is synchronous and every
    // later publish skips re-writing while stopping.
    stopping=true;
    try { removeAgentEnv(root); } catch { /* best effort before shutdown */ }
    try { syncGrokCli('stopped'); } catch { /* best effort before shutdown */ }
  });
  try {
    await supervisor.run();
  } finally {
    remoteSsh.shutdown();
    lockHandle.release();
  }
} else {throw new Error('usage: node bridge.js status|supervise|restore|retain');}

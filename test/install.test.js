import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import zlib from 'node:zlib';
import {paths,payload,verifyPackage,verifyPackageFiles,verifyEngine,initializeCertificate,stage,pruneReleases,activate,plistText,systemdUnitText,windowsLauncherScript,installWindowsAutostart,removeWindowsAutostart,windowsRunCommand,windowsAutostartRegistered,windowsAutostartLeft,writeCursorAuthority,cursorAuthority,trustLinuxNss,writeLinuxTrustMarker,nssNickname,bootstrap,stopJob,acquireInstallerLock,releaseInstallerLock,installerLockOwner,windowsSuperviseTaskName,windowsSuperviseTaskXml,windowsTaskLauncherScript,windowsTaskLauncherFile,registerWindowsTask,deleteWindowsTask,windowsScriptBuffer,activationRollbackFor,restoreWindowsActivation,restoreLinuxUnit,systemdUnitEnabled,windowsActivationSnapshot,repositorySlug,pluginRegistration} from '../lib/install.js';
import {ensureEngine,pruneEngineCache,engineAssetName,engineAssetCompression,engineBinaryName,engineAssetUrl,engineCachePath} from '../lib/engine-assets.js';
import platformModule from '../lib/platform.js';
import {version} from '../version.js';
const source=fileURLToPath(new URL('..',import.meta.url));
const engine=platformModule.enginePathFor(source);
const runtimeName=platformModule.runtimeNameFor();
const IS_WIN=platformModule.IS_WIN;
const IS_DARWIN=platformModule.IS_DARWIN;
const IS_LINUX=platformModule.IS_LINUX;
// Windows keeps a just-executed engine image (verifyPackage runs it) or an
// antivirus scan locked for a moment; without retries the cleanup fails with
// EPERM even though the test itself passed.
const temp=t=>{const p=fs.mkdtempSync(path.join(os.tmpdir(),'bridge-install-test-'));t.after(()=>fs.rmSync(p,{recursive:true,force:true,maxRetries:10,retryDelay:100}));return p;};
// pathsFor() resolves the Windows layout from %APPDATA%/%LOCALAPPDATA%, not
// from the home argument, so tests must point those at the temporary home or
// they write into the real installation.
const fakePaths=t=>{
 const home=temp(t);
 const env={};
 for(const key of ['APPDATA','LOCALAPPDATA']) env[key]=process.env[key];
 if(IS_WIN) {
  process.env.APPDATA=path.join(home,'AppData','Roaming');
  process.env.LOCALAPPDATA=path.join(home,'AppData','Local');
 }
 t.after(()=>{for(const key of Object.keys(env)) {if(env[key]===undefined) delete process.env[key];else process.env[key]=env[key];}});
 return paths(home);
};
const hash=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const init=root=>spawnSync(engine,['--init-ca'],{encoding:'utf8',env:{...process.env,CURSOR_BYOK_DATA_DIR:root}});
const fakeVersion='0.2.24';
const fakeExec=(stdout=fakeVersion)=>(cmd,args,options)=>({status:0,stdout:`${stdout}\n`,stderr:''});
// The engine is a release asset now, so installer tests build their own small
// package copy and a matching integrity.json instead of depending on a
// 50-80 MB binary in the checkout.
function packageFixture(t) {
 const dir=temp(t);
 for(const name of [...payload,'integrity.json']) fs.cpSync(path.join(source,name),path.join(dir,name),{recursive:true});
 const engineFile=platformModule.enginePathFor(dir);
 fs.mkdirSync(path.dirname(engineFile),{recursive:true});
 fs.writeFileSync(engineFile,`fake-engine-${fakeVersion}`);
 const digest=hash(engineFile);
 const key=platformModule.integrityKeyFor();
 const suffix=key.startsWith('win32-')?'.exe':'';
 const integrity=JSON.parse(fs.readFileSync(path.join(dir,'integrity.json'),'utf8'));
 integrity.version=version;
 integrity.engineVersion=fakeVersion;
 integrity.engine=digest;
 integrity.platforms={[key]:digest};
 integrity.engineAssets={baseUrl:'https://example.test/releases/download',files:{[key]:{release:`v${version}`,name:`cursor-magpie-bridge-${fakeVersion}-${key}${suffix}`}}};
 delete integrity.platformEngineVersions;
 fs.writeFileSync(path.join(dir,'integrity.json'),JSON.stringify(integrity,null,2)+'\n');
 return {dir,engine:engineFile,digest,key,integrity};
}
test('fresh machines generate distinct CAs without a BYOK install, database or trust changes',{skip:!fs.existsSync(engine)},t=>{
 const root=temp(t),one=path.join(root,'one'),two=path.join(root,'two');
 assert.equal(init(one).status,0);assert.equal(init(two).status,0);
 assert.equal(JSON.parse(init(one).stdout).ca,'untrusted');
 assert.notEqual(hash(path.join(one,'ca/ca.key')),hash(path.join(two,'ca/ca.key')));
 if(!IS_WIN) {
  assert.equal(fs.statSync(path.join(one,'ca/ca.key')).mode&0o777,0o600);
  assert.equal(fs.statSync(path.join(one,'ca')).mode&0o777,0o700);
 }
 const before=hash(path.join(one,'ca/ca.key'));assert.equal(init(one).status,0);assert.equal(hash(path.join(one,'ca/ca.key')),before);
 assert.deepEqual(fs.readdirSync(one),['ca']);
 fs.unlinkSync(path.join(one,'ca/ca.crt'));assert.notEqual(init(one).status,0);assert.equal(hash(path.join(one,'ca/ca.key')),before);
});
test('package metadata pins the engine version and asset plan',()=>{
 const integrity=JSON.parse(fs.readFileSync(path.join(source,'integrity.json'),'utf8'));
 assert.equal(integrity.version,version);
 assert.equal(integrity.engineVersion,'0.2.42');
 // Every platform was rebuilt for this release, so no per-platform pin remains.
 assert.equal(integrity.platformEngineVersions,undefined);
 for(const key of ['darwin-arm64','darwin-x64','win32-x64','linux-x64','linux-arm64']) {
  assert.ok(integrity.platforms[key],key);
  assert.ok(integrity.engineAssets.files[key].release,key);
  assert.ok(integrity.engineAssets.files[key].name.startsWith(`cursor-magpie-bridge-${integrity.engineVersion}-${key}`),key);
  assert.ok(integrity.engineAssets.files[key].name.endsWith('.gz'),`${key} ships a gzip-compressed asset`);
 }
});
test('verifyPackage validates a downloaded engine against integrity.json',t=>{
 const fixture=packageFixture(t);
 assert.equal(verifyPackage(fixture.dir,fakeExec()).version,version);
 assert.throws(()=>verifyPackage(fixture.dir,fakeExec('0.2.23')),/版本不一致/);
 fs.writeFileSync(fixture.engine,'tampered');
 assert.throws(()=>verifyPackage(fixture.dir,fakeExec()),/校验失败/);
});
test('certificate trust uses SSL policy and argument arrays, and refuses failed authorization',{skip:!IS_DARWIN},t=>{
 const p=fakePaths(t),calls=[];let trusted=false;
 const exec=(cmd,args,options)=>{calls.push({cmd,args,options});if(args[0]==='--init-ca')return {status:0,stdout:'{"ca":"untrusted"}'};if(args[0]==='add-trusted-cert'){trusted=true;return {status:0};}return {status:trusted?0:1};};
 initializeCertificate(engine,p,exec);
 assert.equal(calls.filter(c=>c.args[0]==='add-trusted-cert').length,1);
 assert.deepEqual(calls.at(-1).args.slice(-2),['-p','ssl']);
 calls.length=0;initializeCertificate(engine,p,exec);assert.equal(calls.some(c=>c.args[0]==='add-trusted-cert'),false);
 trusted=false;assert.throws(()=>initializeCertificate(engine,p,exec,{trust:false}),/尚未受信任/);
 assert.throws(()=>initializeCertificate(engine,p,(cmd,args)=>args[0]==='--init-ca'?{stdout:'{}'}:{status:1}),/信任未完成/);
});
test('windows certificate trust elevates once and verifies the machine Root store',{skip:!IS_WIN},t=>{
 const p=fakePaths(t);
 fs.mkdirSync(path.join(p.root,'data/ca'),{recursive:true});
 fs.writeFileSync(path.join(p.root,'data/ca/ca.crt'),`-----BEGIN CERTIFICATE-----\n${Buffer.from('test-certificate-body').toString('base64')}\n-----END CERTIFICATE-----\n`);
 const calls=[];let elevated=false,elevations=0;
 const exec=(cmd,args)=>{
  calls.push({cmd,args});
  if(args[0]==='--init-ca')return {status:0,stdout:'{"ca":"untrusted"}'};
  const script=String(args.at(-1)||'');
  if(script.includes('Start-Process')){elevated=true;elevations+=1;return {status:0,stdout:''};}
  const thumb=(script.match(/eq '([0-9A-F]+)'/)||[])[1]||'';
  return {status:0,stdout:elevated?thumb:''};
 };
 initializeCertificate(engine,p,exec);
 assert.equal(elevations,1,'one UAC elevation');
 const add=calls.find(c=>String(c.args.at(-1)||'').includes("'-addstore'"));
 assert.ok(add,'certutil -addstore runs elevated');
 assert.match(String(add.args.at(-1)),/'-addstore','Root'/);
 initializeCertificate(engine,p,exec);
 assert.equal(elevations,1,'an already trusted CA skips the prompt');
 assert.throws(()=>initializeCertificate(engine,p,exec,{trust:false}),/尚未受信任/);
});
test('windows trust fails clearly when the administrator prompt is declined',{skip:!IS_WIN},t=>{
 const p=fakePaths(t);
 fs.mkdirSync(path.join(p.root,'data/ca'),{recursive:true});
 fs.writeFileSync(path.join(p.root,'data/ca/ca.crt'),`-----BEGIN CERTIFICATE-----\n${Buffer.from('declined-certificate').toString('base64')}\n-----END CERTIFICATE-----\n`);
 const exec=(cmd,args)=>args[0]==='--init-ca'?{status:0,stdout:'{"ca":"untrusted"}'}:{status:1,stdout:'',stderr:'canceled'};
 assert.throws(()=>initializeCertificate(engine,p,exec),/管理员确认/);
});
test('service plist escapes paths and uses an installed runtime, independent of nvm and Magpie cache',t=>{
 const p=fakePaths(t);const xml=plistText(p,'/tmp/A & B/runtime','/tmp/A < B/release');
 assert.match(xml,/A &amp; B/);assert.match(xml,/A &lt; B/);assert.doesNotMatch(xml,/nvm|\.cache/);
});
test('linux service unit quotes paths, restarts on failure and appends logs',{skip:!IS_LINUX},t=>{
 const p=fakePaths(t);
 const unit=systemdUnitText(p,'/tmp/A & B/runtime','/tmp/A < B/release');
 assert.match(unit,/ExecStart="\/tmp\/A & B\/runtime" "\/tmp\/A < B\/release\/bridge\.js" supervise/);
 assert.match(unit,/Restart=on-failure/);
 assert.match(unit,/RestartSec=5/);
 assert.match(unit,/WantedBy=default\.target/);
 assert.match(unit,/Environment="CURSOR_BRIDGE_ROOT=/);
 assert.match(unit,/supervisor\.log/);
 assert.match(unit,/supervisor-error\.log/);
});
test('cursor argv.json keeps user comments while pointing at the bridge CA',t=>{
 const p=fakePaths(t),file=path.join(p.home,'.config/Cursor/argv.json');
 fs.mkdirSync(path.dirname(file),{recursive:true});
 fs.writeFileSync(file,'{\n  // generated by Cursor\n  "locale": "en"\n}\n');
 assert.equal(writeCursorAuthority(file,path.join(p.root,'data/ca/ca.crt')),true);
 assert.equal(writeCursorAuthority(file,path.join(p.root,'data/ca/ca.crt')),false);
 const text=fs.readFileSync(file,'utf8');
 assert.match(text,/generated by Cursor/);
 assert.match(text,/"locale": "en"/);
 assert.equal(cursorAuthority(file),path.join(p.root,'data/ca/ca.crt'));
});
test('linux NSS import creates the store, replaces the nickname and reports failure',t=>{
 const p=fakePaths(t);
 const database=path.join(p.home,'.pki/nssdb');
 const cert=path.join(p.home,'ca.crt');fs.writeFileSync(cert,'CERT');
 const calls=[];
 const exec=(cmd,args)=>{
  calls.push(args);
  const key=args.find(arg=>String(arg).startsWith('sql:'))||'';
  const dir=String(key).replace(/^sql:/,'');
  if(args.includes('-N')) {fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,'cert9.db'),'db');return {status:0};}
  return {status:0};
 };
 const result=trustLinuxNss(cert,p.home,exec,{database,certutil:'/usr/bin/certutil'});
 assert.equal(result.imported,true);
 assert.ok(calls.some(args=>args.includes('-D')&&args.includes(nssNickname)));
 assert.ok(calls.some(args=>args.includes('-A')&&args.includes('C,,')));
 assert.equal(trustLinuxNss(cert,p.home,()=>({status:1}),{database,certutil:null}).reason,'no-certutil');
});
test('linux trust marker hashes exactly what the engine re-reads',t=>{
 const p=fakePaths(t);fs.mkdirSync(path.join(p.root,'data/ca'),{recursive:true});
 const cert=path.join(p.root,'data/ca/ca.crt');fs.writeFileSync(cert,'  CERT  \n');
 const file=writeLinuxTrustMarker(cert,p.root);
 assert.equal(JSON.parse(fs.readFileSync(file,'utf8')).sha256,createHash('sha256').update('CERT').digest('hex'));
});
test('linux activation falls back to a detached supervisor when no user manager answers',{skip:!IS_LINUX,timeout:15000},async t=>{
 const p=fakePaths(t);
 const release=path.join(p.target,'releases','test');
 fs.mkdirSync(path.join(release,'bin'),{recursive:true});
 fs.writeFileSync(path.join(release,'bridge.js'),'// bridge');
 fs.writeFileSync(path.join(release,'bin',runtimeName),'fake');
 const exec=(cmd,args)=>({status:args.includes('show-environment')?1:0,stdout:'',stderr:''});
 let launched=0;
 const launch=()=>{launched++;fs.mkdirSync(path.join(p.root,'supervisor.lock'),{recursive:true});fs.writeFileSync(path.join(p.root,'supervisor.lock/pid'),String(process.pid));};
 await activate(p,release,'',exec,launch);
 assert.equal(launched,1);
 const unit=fs.readFileSync(p.systemdUnit,'utf8');
 assert.match(unit,/ExecStart=.*bridge\.js" supervise/);
 assert.match(unit,/WantedBy=default\.target/);
});
test('staging reuses identical releases and never overwrites a running one',t=>{
 const p=fakePaths(t);const fakeRuntime=path.join(p.home,'runtime');fs.writeFileSync(fakeRuntime,'test');
 const fixture=packageFixture(t);
 const stagedEngine=platformModule.engineRelativePathFor();
 const one=stage(fixture.dir,p,version,fakeRuntime,fixture.engine),two=stage(fixture.dir,p,version,fakeRuntime,fixture.engine);
 assert.equal(two,one,'identical payloads reuse the staged copy');
 assert.equal(hash(path.join(one,stagedEngine)),fixture.digest);
 assert.ok(fs.existsSync(path.join(two,'vendor/jsonc-parser/package.json')));
 if(!IS_WIN) assert.equal(fs.statSync(path.join(two,'bin',runtimeName)).mode&0o777,0o755);
 // A different runtime identity or plugin version must stage a fresh copy.
 fs.writeFileSync(fakeRuntime,'test-v2');
 const changedRuntime=stage(fixture.dir,p,version,fakeRuntime,fixture.engine);
 assert.notEqual(changedRuntime,one);
 const changedVersion=stage(fixture.dir,p,`${version}-next`,fakeRuntime,fixture.engine);
 assert.notEqual(changedVersion,one);
});
test('release pruning keeps only the activated release',t=>{
 const p=fakePaths(t);const dir=path.join(p.target,'releases');
 for(const name of ['old-a','old-b','keep']) fs.mkdirSync(path.join(dir,name),{recursive:true});
 assert.equal(pruneReleases(p,path.join(dir,'keep')),2);
 assert.deepEqual(fs.readdirSync(dir),['keep']);
});
test('windows activation writes a Startup launcher and falls back when the scheduled task is unavailable',{skip:!IS_WIN},async t=>{
 const p=fakePaths(t);
 fs.mkdirSync(path.join(p.root,'supervisor.lock'),{recursive:true});
 fs.writeFileSync(path.join(p.root,'supervisor.lock/pid'),'999999');
 const release=path.join(p.target,'releases','test');
 fs.mkdirSync(path.join(release,'bin'),{recursive:true});
 fs.writeFileSync(path.join(release,'bridge.js'),'// bridge');
 fs.writeFileSync(path.join(release,'bin',runtimeName),'fake');
 let launched=0;
 // The scheduled task is not available in this test; activation must fall
 // back to the detached spawn instead of waiting for a task process.
 const exec=(cmd,args)=>({status:['/Create','/Run'].includes(args[0])?1:0});
 const launch=(releaseDir)=>{launched++;fs.mkdirSync(path.join(p.root,'supervisor.lock'),{recursive:true});fs.writeFileSync(path.join(p.root,'supervisor.lock/pid'),String(process.pid));};
 const activation=await activate(p,release,'',exec,launch);
 assert.equal(launched,1);
 assert.equal(activation.launch,'process');
 assert.equal(activation.autostart.kind,'startup');
 const bytes=fs.readFileSync(p.autostart);
 assert.deepEqual([...bytes.subarray(0,2)],[0xFF,0xFE],'WScript reads UTF-16LE only with a BOM');
 const text=bytes.subarray(2).toString('utf16le');
 assert.match(text,/bridge\.js/);
 assert.match(text,/, 0, False/);
 assert.equal(fs.readFileSync(path.join(p.root,'supervisor.lock/pid'),'utf8'),String(process.pid));
});
test('windows activation prefers the scheduled task so Magpie host swaps cannot kill the bridge',{skip:!IS_WIN},async t=>{
 const p=fakePaths(t);
 const release=path.join(p.target,'releases','test');
 fs.mkdirSync(path.join(release,'bin'),{recursive:true});
 fs.writeFileSync(path.join(release,'bridge.js'),'// bridge');
 fs.writeFileSync(path.join(release,'bin',runtimeName),'fake');
 let launched=0;
 const exec=(cmd,args)=>{
  if(args[0]==='/Run') {
   // Task Scheduler starts the supervisor outside this process tree; simulate
   // the resulting lock so activation can observe the live process.
   fs.mkdirSync(path.join(p.root,'supervisor.lock'),{recursive:true});
   fs.writeFileSync(path.join(p.root,'supervisor.lock/pid'),String(process.pid));
  }
  return {status:0};
 };
 const launch=()=>{launched++;};
 const activation=await activate(p,release,'',exec,launch);
 assert.equal(activation.launch,'task');
 assert.equal(launched,0,'no direct spawn when the task started the supervisor');
});
test('windows task XML runs the hidden launcher on demand without a time limit',{skip:!IS_WIN},()=>{
 const launcher='C:\\Users\\A & B\\magpie-cursor-bridge\\supervise-task.vbs';
 const xml=windowsSuperviseTaskXml(launcher);
 assert.match(xml,/LogonType>InteractiveToken/);
 assert.match(xml,/RunLevel>LeastPrivilege/);
 assert.match(xml,/ExecutionTimeLimit>PT0S/);
 assert.match(xml,/AllowStartOnDemand>true/);
 assert.match(xml,/MultipleInstancesPolicy>IgnoreNew/);
 assert.match(xml,/wscript\.exe/);
 assert.match(xml,/\/\/B \/\/Nologo "C:\\Users\\A &amp; B\\magpie-cursor-bridge\\supervise-task\.vbs"/);
 assert.doesNotMatch(xml,/<Triggers>.+/,'an on-demand task needs no trigger');
 const script=windowsTaskLauncherScript('C:\\Users\\A & B\\releases\\v1','C:\\Program Files\\bridge\\runtime.exe');
 assert.match(script,/""C:\\Program Files\\bridge\\runtime\.exe""/);
 assert.match(script,/supervise", 0, True/,'the hidden launch waits so the task lives as long as the supervisor');
});
test('windows task registration writes a UTF-16 XML file and keeps a hidden launcher',{skip:!IS_WIN},t=>{
 const p=fakePaths(t);
 let seen=null;
 const exec=(cmd,args)=>{
  const file=args[args.indexOf('/XML')+1];
  seen={args,bytes:fs.readFileSync(file)};
  return {status:0};
 };
 const result=registerWindowsTask(p,'C:\\releases\\v1','C:\\runtime.exe',exec);
 assert.equal(result.ok,true);
 assert.deepEqual(seen.args.slice(0,2),['/Create','/XML']);
 assert.equal(seen.args.at(-1),'/F');
 assert.equal(seen.args[seen.args.indexOf('/TN')+1],windowsSuperviseTaskName());
 assert.equal(seen.bytes[0],0xFF);assert.equal(seen.bytes[1],0xFE);
 assert.match(seen.bytes.toString('utf16le'),/supervise-task\.vbs/);
 assert.equal(fs.existsSync(path.join(p.root,'supervise-task.xml')),false);
 const launcher=windowsTaskLauncherFile(p);
 const launcherBytes=fs.readFileSync(launcher);
 assert.deepEqual([...launcherBytes.subarray(0,2)],[0xFF,0xFE]);
 assert.match(launcherBytes.subarray(2).toString('utf16le'),/, 0, True/);
 deleteWindowsTask(p,()=>({status:0}));
 assert.equal(fs.existsSync(launcher),false,'uninstall removes the task launcher');
});
test('windows autostart falls back to the Run key when the Startup folder is blocked',{skip:!IS_WIN},t=>{
 const p=fakePaths(t);
 const calls=[];
 const exec=(cmd,args)=>{calls.push(args);return {status:0,stdout:'local.magpie.cursor-bridge'};};
 const write=(file,body)=>{
  if(file===p.autostart) throw new Error('blocked by security software');
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,body);
 };
 const result=installWindowsAutostart(p,'C:\\releases\\v0','C:\\Program Files\\magpie\\runtime.exe',{exec,write,log:()=>{}});
 assert.equal(result.kind,'run');
 const launcher=path.join(p.root,'supervisor-launch.vbs');
 assert.ok(fs.existsSync(launcher));
 assert.match(fs.readFileSync(launcher).subarray(2).toString('utf16le'),/supervise", 0, False/);
 const add=calls.find((args)=>args[0]==='add');
 assert.ok(add,'the Run value is written');
 assert.equal(add[1],platformModule.windowsRunKey);
 assert.deepEqual(add.slice(2,7),['/v','local.magpie.cursor-bridge','/t','REG_SZ','/d']);
 assert.equal(add[7],windowsRunCommand(launcher));
 assert.equal(windowsAutostartRegistered(p,{exec}),true);
});
test('windows setup keeps starting the service when every autostart mechanism is blocked',{skip:!IS_WIN},t=>{
 const p=fakePaths(t);
 const result=installWindowsAutostart(p,'C:\\releases\\v0','C:\\runtime.exe',{
  exec:()=>({status:1,stdout:''}),
  write:()=>{throw new Error('blocked by security software');},
  log:()=>{}
 });
 assert.equal(result.kind,'none');
 assert.match(result.error,/blocked by security software/);
 assert.equal(windowsAutostartRegistered(p,{exec:()=>({status:1})}),false);
});
test('windows uninstall removes both autostart forms',{skip:!IS_WIN},t=>{
 const p=fakePaths(t);
 fs.mkdirSync(path.dirname(p.autostart),{recursive:true});
 fs.mkdirSync(p.root,{recursive:true});
 fs.writeFileSync(p.autostart,'launcher');
 fs.writeFileSync(path.join(p.root,'supervisor-launch.vbs'),'launcher');
 const calls=[];
 const removed=removeWindowsAutostart(p,{exec:(cmd,args)=>{calls.push(args);return {status:0};}});
 assert.equal(removed.length,2);
 assert.equal(fs.existsSync(p.autostart),false);
 assert.equal(fs.existsSync(path.join(p.root,'supervisor-launch.vbs')),false);
 assert.ok(calls.some((args)=>args[0]==='delete'&&args.includes('/v')));
});
test('windows launcher hides the console window and doubles embedded quotes',()=>{
 const script=windowsLauncherScript('C:\\Users\\u\\releases\\v','C:\\Program Files\\magpie\\runtime.exe');
 assert.match(script,/CreateObject\("WScript\.Shell"\)\.Run/);
 assert.match(script,/""C:\\Program Files\\magpie\\runtime\.exe""/);
 assert.match(script,/supervise", 0, False/);
});
test('windows launchers are UTF-16LE with a BOM so non-ASCII user paths survive WScript',()=>{
 const logon=windowsScriptBuffer(windowsLauncherScript('C:\\Users\\张三\\releases\\v1','C:\\Program Files\\magpie\\runtime.exe'));
 assert.deepEqual([...logon.subarray(0,2)],[0xFF,0xFE]);
 const text=logon.subarray(2).toString('utf16le');
 assert.match(text,/张三/);
 // Quote doubling and the no-wait flag stay part of the encoded script.
 assert.match(text,/""C:\\Program Files\\magpie\\runtime\.exe""/);
 assert.match(text,/supervise", 0, False/);
 const task=windowsScriptBuffer(windowsTaskLauncherScript('C:\\Users\\张三\\releases\\v1','C:\\Program Files\\bridge\\runtime.exe'));
 assert.deepEqual([...task.subarray(0,2)],[0xFF,0xFE]);
 const taskText=task.subarray(2).toString('utf16le');
 assert.match(taskText,/张三/);
 assert.match(taskText,/supervise", 0, True/);
});
test('activation rollback plan restores the previous Windows release and its autostart',()=>{
 assert.deepEqual(activationRollbackFor('win32',{release:'C:\\releases\\old',autostart:true}),{release:'C:\\releases\\old',restart:true,autostart:true});
 assert.deepEqual(activationRollbackFor('win32',{release:'C:\\releases\\old',autostart:false}),{release:'C:\\releases\\old',restart:true,autostart:false});
 assert.deepEqual(activationRollbackFor('win32',{}),{release:null,restart:false,autostart:false});
});
test('activation rollback plan re-enables a Linux unit only when it was enabled',()=>{
 assert.deepEqual(activationRollbackFor('linux',{unit:'[Unit]',enabled:true}),{unit:'[Unit]',restoreUnit:true,enable:true});
 assert.deepEqual(activationRollbackFor('linux',{unit:'[Unit]',enabled:false}),{unit:'[Unit]',restoreUnit:true,enable:false});
 assert.deepEqual(activationRollbackFor('linux',{unit:null,enabled:true}),{unit:null,restoreUnit:false,enable:false});
});
test('systemd enable state is captured before an upgrade touches the unit',()=>{
 assert.equal(systemdUnitEnabled('/usr/bin/systemctl',()=>({status:0,stdout:'enabled\n'})),true);
 assert.equal(systemdUnitEnabled('/usr/bin/systemctl',()=>({status:0,stdout:'disabled\n'})),false);
 assert.equal(systemdUnitEnabled('/usr/bin/systemctl',()=>({status:0,stdout:'static\n'})),false);
 assert.equal(systemdUnitEnabled('/usr/bin/systemctl',()=>({status:1,stdout:'enabled\n'})),false);
 assert.equal(systemdUnitEnabled(null),false);
});
test('windows activation snapshot records the previous release and login entry',t=>{
 const p=fakePaths(t);
 const release=path.join(p.target,'releases','old');
 fs.mkdirSync(path.join(release,'bin'),{recursive:true});
 fs.mkdirSync(p.root,{recursive:true});
 fs.writeFileSync(path.join(release,'bridge.js'),'// bridge');
 fs.writeFileSync(path.join(release,'bin',runtimeName),'fake');
 fs.writeFileSync(path.join(p.root,'installation.json'),JSON.stringify({release})+'\n');
 const startup=path.join(p.home,'Startup','local.magpie.cursor-bridge.vbs');
 fs.mkdirSync(path.dirname(startup),{recursive:true});
 fs.writeFileSync(startup,'entry');
 const snapshot=windowsActivationSnapshot({...p,autostart:startup},()=>({status:1,stdout:''}));
 assert.deepEqual(snapshot,{release,autostart:true});
 // A remembered release that no longer exists is not a rollback target.
 fs.rmSync(path.join(release,'bin',runtimeName));
 assert.deepEqual(windowsActivationSnapshot({...p,autostart:startup},()=>({status:1,stdout:''})),{release:null,autostart:true});
});
test('windows rollback starts the previous release and leaves its login entry behind',async t=>{
 const p=fakePaths(t);
 const startup=path.join(p.home,'AppData','Roaming','Microsoft','Windows','Start Menu','Programs','Startup','local.magpie.cursor-bridge.vbs');
 const release=path.join(p.target,'releases','old');
 fs.mkdirSync(path.join(release,'bin'),{recursive:true});
 fs.writeFileSync(path.join(release,'bridge.js'),'// bridge');
 fs.writeFileSync(path.join(release,'bin',runtimeName),'fake');
 const launches=[];
 const exec=()=>({status:1,stdout:''});
 const launch=(directory)=>{
  launches.push(directory);
  fs.mkdirSync(path.join(p.root,'supervisor.lock'),{recursive:true});
  fs.writeFileSync(path.join(p.root,'supervisor.lock/pid'),String(process.pid));
 };
 const layout={...p,autostart:startup};
 const plan=activationRollbackFor('win32',{release,autostart:true});
 await restoreWindowsActivation(layout,plan,exec,launch);
 assert.deepEqual(launches,[release]);
 const bytes=fs.readFileSync(startup);
 assert.deepEqual([...bytes.subarray(0,2)],[0xFF,0xFE]);
 assert.match(bytes.subarray(2).toString('utf16le'),/releases[\\/]old/);
});
test('windows rollback keeps the previous login entry when the old supervisor also fails',async t=>{
 const p=fakePaths(t);
 const startup=path.join(p.home,'Startup','local.magpie.cursor-bridge.vbs');
 const release=path.join(p.target,'releases','old');
 fs.mkdirSync(path.join(release,'bin'),{recursive:true});
 fs.writeFileSync(path.join(release,'bridge.js'),'// bridge');
 fs.writeFileSync(path.join(release,'bin',runtimeName),'fake');
 const layout={...p,autostart:startup};
 const plan=activationRollbackFor('win32',{release,autostart:true});
 // startWindowsSupervisor's timeout path removes the autostart entry and then
 // throws. Mirror that end state inside launch so the explicit fallback in
 // restoreWindowsActivation is what keeps the login entry alive.
 const launch=()=>{fs.rmSync(startup,{force:true});throw new Error('old release cannot start');};
 await assert.doesNotReject(restoreWindowsActivation(layout,plan,()=>({status:1,stdout:''}),launch));
 assert.ok(fs.existsSync(startup),'the failed start removed the entry; the rollback must write it back');
 const bytes=fs.readFileSync(startup);
 assert.deepEqual([...bytes.subarray(0,2)],[0xFF,0xFE]);
 assert.match(bytes.subarray(2).toString('utf16le'),/releases[\\/]old/);
});
test('linux rollback restores the unit and re-enables it only when it was enabled',t=>{
 const p=fakePaths(t);
 const unit=path.join(p.home,'.config','systemd','user','local.magpie.cursor-bridge.service');
 fs.mkdirSync(path.dirname(unit),{recursive:true});
 fs.writeFileSync(unit,'new unit');
 const calls=[];
 const exec=(command,args)=>{calls.push(args);return {status:0,stdout:''};};
 const enabledPlan=activationRollbackFor('linux',{unit:'old unit',enabled:true});
 restoreLinuxUnit(unit,enabledPlan,{exec,systemctl:'/usr/bin/systemctl'});
 assert.equal(fs.readFileSync(unit,'utf8'),'old unit');
 assert.ok(calls.some(args=>args.includes('daemon-reload')));
 assert.ok(calls.some(args=>args.includes('enable')&&args.includes('--now')),'a previously enabled unit is enabled again');
 calls.length=0;
 restoreLinuxUnit(unit,activationRollbackFor('linux',{unit:'old unit',enabled:false}),{exec,systemctl:'/usr/bin/systemctl'});
 assert.ok(calls.some(args=>args.includes('daemon-reload')));
 assert.equal(calls.some(args=>args.includes('enable')),false,'a disabled unit stays disabled');
 calls.length=0;
 restoreLinuxUnit(unit,activationRollbackFor('linux',{unit:null,enabled:true}),{exec,systemctl:'/usr/bin/systemctl'});
 assert.equal(fs.existsSync(unit),false,'a unit created by this upgrade is removed');
 assert.equal(calls.some(args=>args.includes('enable')),false);
});
test('linux upgrade that falls back to a detached process keeps a previously enabled unit enabled',async t=>{
 const p=fakePaths(t);
 const unit=path.join(p.home,'.config','systemd','user','local.magpie.cursor-bridge.service');
 fs.mkdirSync(path.dirname(unit),{recursive:true});
 fs.writeFileSync(unit,'old unit');
 const release=path.join(p.target,'releases','new');
 fs.mkdirSync(path.join(release,'bin'),{recursive:true});
 fs.writeFileSync(path.join(release,'bridge.js'),'// bridge');
 fs.writeFileSync(path.join(release,'bin',runtimeName),'fake');
 const original={IS_WIN:platformModule.IS_WIN,IS_LINUX:platformModule.IS_LINUX,systemctlFor:platformModule.systemctlFor};
 platformModule.IS_WIN=false;
 platformModule.IS_LINUX=true;
 platformModule.systemctlFor=()=>'/bin/systemctl';
 t.after(()=>{
  platformModule.IS_WIN=original.IS_WIN;
  platformModule.IS_LINUX=original.IS_LINUX;
  platformModule.systemctlFor=original.systemctlFor;
 });
 const calls=[];
 const exec=(command,args)=>{
  calls.push(args);
  if(args.includes('is-enabled')) return {status:0,stdout:'enabled\n'};
  if(args.includes('show-environment')) return {status:0,stdout:''};
  // The user manager answers but refuses to start the unit.
  if(args.includes('enable')&&args.includes('--now')) return {status:1,stdout:'',stderr:'unit failed'};
  return {status:0,stdout:''};
 };
 const launch=()=>{
  fs.mkdirSync(path.join(p.root,'supervisor.lock'),{recursive:true});
  fs.writeFileSync(path.join(p.root,'supervisor.lock/pid'),String(process.pid));
 };
 // The successful activation returns through the detached fallback; it must
 // restore the login autostart instead of leaving the unit disabled.
 await activate({...p,systemdUnit:unit},release,'gui/501',exec,launch);
 assert.ok(calls.some(args=>args.includes('enable')&&!args.includes('--now')),'the previously enabled unit is enabled again for the next login');
 assert.ok(calls.some(args=>args.includes('stop')),'the failed unit is stopped before the detached fallback');
});
test('failed activation restores previous launch configuration and restarts previous release',{skip:!IS_DARWIN,timeout:15000},async t=>{
 const p=fakePaths(t);fs.mkdirSync(path.dirname(p.plist),{recursive:true});fs.writeFileSync(p.plist,'previous');
 let bootstraps=0;const exec=(cmd,args)=>{
  if(args[0]==='bootstrap'){
   bootstraps++;
   if(bootstraps>5) {
    // activate() now waits for the supervisor to appear, as Windows and
    // Linux already did; a successful bootstrap must leave a live lock.
    fs.mkdirSync(path.join(p.root,'supervisor.lock'),{recursive:true});
    fs.writeFileSync(path.join(p.root,'supervisor.lock','pid'),String(process.pid));
    return {status:0};
   }
   return {status:1};
  }
  return {status:1};
 };
 await assert.rejects(activate(p,'/new/release','gui/999',exec),/未能启动/);
 assert.equal(fs.readFileSync(p.plist,'utf8'),'previous');assert.equal(bootstraps,6);
});
test('activation continues when the proxy journal cannot be restored',{skip:!IS_DARWIN,timeout:15000},async t=>{
 const p=fakePaths(t);
 // A malformed settings.json makes restoreProxy() throw after the old service
 // is already stopped; activate() must still write the new plist and start it,
 // otherwise an upgrade leaves "后台服务未加载" with no runnable bridge.
 fs.mkdirSync(p.root,{recursive:true});
 const settings=path.join(p.root,'cursor-settings.json');
 fs.writeFileSync(settings,'{\n  "http.proxy": "http://127.0.0.1:58160",\n');
 fs.writeFileSync(path.join(p.root,'settings-journal.json'),JSON.stringify({
  settings,
  entries:{'http.proxy':{before:{exists:false},applied:{exists:true,value:'http://127.0.0.1:58160'}}},
  originalText:'{}\n',
  appliedText:'stale'
 }));
 let bootstraps=0;
 const exec=(cmd,args)=>{
  if(args[0]==='bootstrap'){
   bootstraps++;
   fs.mkdirSync(path.join(p.root,'supervisor.lock'),{recursive:true});
   fs.writeFileSync(path.join(p.root,'supervisor.lock','pid'),String(process.pid));
   return {status:0};
  }
  return {status:1};
 };
 await activate(p,'/new/release','gui/999',exec);
 assert.equal(bootstraps,1);
 assert.match(fs.readFileSync(p.plist,'utf8'),/\/new\/release\/bridge\.js/);
 assert.ok(fs.existsSync(path.join(p.root,'settings-journal.json')),'the unreadable journal is kept for the supervisor to retry');
});
test('bootstrap kickstarts a registered job that launchd kept without a process',{skip:!IS_DARWIN,timeout:15000},async t=>{
 const p=fakePaths(t);
 const calls=[];
 const exec=(cmd,args)=>{
  calls.push(args[0]);
  if(args[0]==='bootstrap') return {status:5,stdout:'',stderr:''};
  if(args[0]==='print') return {status:0,stdout:'state = stopped\n'};
  if(args[0]==='kickstart') return {status:0,stdout:'',stderr:''};
  return {status:1};
 };
 await bootstrap(p,'gui/999',exec);
 assert.equal(calls.filter((name)=>name==='bootstrap').length,5);
 assert.ok(calls.includes('kickstart'),'a registered-job bootstrap failure falls back to kickstart');
});
test('bootstrap fails clearly when launchd does not know the job',{skip:!IS_DARWIN,timeout:15000},async t=>{
 const p=fakePaths(t);
 const calls=[];
 const exec=(cmd,args)=>{calls.push(args[0]);return {status:1};};
 await assert.rejects(bootstrap(p,'gui/999',exec),/未能启动/);
 assert.ok(!calls.includes('kickstart'),'kickstart is only tried for a registered job');
});
test('stopJob does not wait for a stopped registration without a pid',{skip:!IS_DARWIN,timeout:5000},async t=>{
 const p=fakePaths(t);
 const started=Date.now();
 const exec=()=>({status:0,stdout:'state = stopped\n'});
 await stopJob(p,'gui/999',exec);
 assert.ok(Date.now()-started<2000,'a stopped job must not block setup for the 20s registration window');
});
test('a stale installer lock is reclaimed while a live owner still blocks',t=>{
 const dir=temp(t);
 const lock=path.join(dir,'installer.lock');
 fs.mkdirSync(lock);
 fs.writeFileSync(path.join(lock,'pid'),'99999999');
 acquireInstallerLock(lock);
 assert.equal(installerLockOwner(lock),process.pid,'the stale lock is taken over');
 releaseInstallerLock(lock);
 assert.equal(fs.existsSync(lock),false);
 fs.mkdirSync(lock);
 fs.writeFileSync(path.join(lock,'pid'),String(process.pid));
 assert.throws(()=>acquireInstallerLock(lock),/另一个安装程序/);
});
test('installer lock is one owned file and is never released by another owner',t=>{
 const dir=temp(t);
 const lock=path.join(dir,'installer.lock');
 // A stale single-file lock (the new layout) is reclaimed too.
 fs.writeFileSync(lock,'99999999');
 acquireInstallerLock(lock);
 assert.equal(fs.statSync(lock).isFile(),true,'the claim is a single O_EXCL file');
 assert.equal(installerLockOwner(lock),process.pid);
 assert.throws(()=>acquireInstallerLock(lock),/另一个安装程序/);
 // A lock now owned by someone else must survive this process' release.
 fs.writeFileSync(lock,'99999999');
 assert.equal(releaseInstallerLock(lock),false);
 assert.equal(fs.existsSync(lock),true);
 fs.writeFileSync(lock,String(process.pid));
 assert.equal(releaseInstallerLock(lock),true);
 assert.equal(fs.existsSync(lock),false);
});
test('windows uninstall reports autostart files that survived removal',{skip:!IS_WIN},t=>{
 const p=fakePaths(t);
 fs.mkdirSync(path.dirname(p.autostart),{recursive:true});
 fs.mkdirSync(p.root,{recursive:true});
 fs.writeFileSync(p.autostart,'launcher');
 fs.writeFileSync(path.join(p.root,'supervisor-launch.vbs'),'launcher');
 assert.deepEqual(windowsAutostartLeft(p).sort(),[p.autostart,path.join(p.root,'supervisor-launch.vbs')].sort());
 removeWindowsAutostart(p,{exec:()=>({status:0})});
 assert.deepEqual(windowsAutostartLeft(p),[]);
});

test('GitHub installation stages the vendored JSONC parser without npm install',t=>{
 const p=fakePaths(t);const home=p.home,parent=path.join(home,'node_modules'),plugin=path.join(parent,'magpie-agent-cursor-bridge');
 const fixture=packageFixture(t);
 fs.mkdirSync(parent,{recursive:true});
 fs.cpSync(fixture.dir,plugin,{recursive:true});
 const engineFile=platformModule.enginePathFor(plugin);
 assert.equal(verifyPackage(plugin,fakeExec()).version,version);
 const runtime=path.join(home,'runtime');fs.writeFileSync(runtime,'test');
 const release=stage(plugin,p,version,runtime,engineFile);
 assert.ok(fs.existsSync(path.join(release,'vendor/jsonc-parser/lib/umd/main.js')));
 assert.equal(stage(plugin,p,version,runtime,engineFile),release,'a second setup reuses the release');
 fs.appendFileSync(path.join(plugin,'lib/config.js'),'\n// development change\n');
 assert.notEqual(stage(plugin,p,version,runtime,engineFile),release,'changed plugin sources stage a fresh release');
});

test('engine asset names and URLs follow engineVersion and per-platform release pins',()=>{
 const integrity={version:'1.2.3',engineVersion:'0.2.24',engineAssets:{baseUrl:'https://example.test/releases/download',files:{}}};
 assert.equal(engineAssetName(integrity,'darwin-arm64'),'cursor-magpie-bridge-0.2.24-darwin-arm64');
 assert.equal(engineAssetName(integrity,'win32-x64'),'cursor-magpie-bridge-0.2.24-win32-x64.exe');
 assert.equal(engineAssetUrl(integrity,'linux-x64'),'https://example.test/releases/download/v1.2.3/cursor-magpie-bridge-0.2.24-linux-x64');
 const pinned={...integrity,engineAssets:{...integrity.engineAssets,files:{'linux-x64':{release:'v1.0.0',name:'custom-linux'}}}};
 assert.equal(engineAssetUrl(pinned,'linux-x64'),'https://example.test/releases/download/v1.0.0/custom-linux');
 assert.equal(engineAssetUrl({version:'1.2.3'},'linux-x64'),null);
 // The .gz suffix marks a gzip-compressed release asset; the plain binary name
 // drops it for the cache and offline directories.
 const packed={...integrity,engineAssets:{...integrity.engineAssets,files:{'win32-x64':{release:'v1.2.3',name:'cursor-magpie-bridge-0.2.24-win32-x64.exe.gz'}}}};
 assert.equal(engineAssetCompression(packed,'win32-x64'),'gzip');
 assert.equal(engineBinaryName(packed,'win32-x64'),'cursor-magpie-bridge-0.2.24-win32-x64.exe');
 assert.equal(engineAssetCompression(integrity,'win32-x64'),'');
 assert.equal(engineBinaryName(integrity,'win32-x64'),'cursor-magpie-bridge-0.2.24-win32-x64.exe');
});
test('ensureEngine unpacks a gzip asset and caches the plain binary',async t=>{
 const p=fakePaths(t);const fixture=packageFixture(t);
 const key=platformModule.integrityKeyFor();
 const suffix=key.startsWith('win32-')?'.exe':'';
 const plain=`cursor-magpie-bridge-${fakeVersion}-${key}${suffix}`;
 const integrity={...fixture.integrity,engineAssets:{...fixture.integrity.engineAssets,files:{[key]:{release:`v${version}`,name:`${plain}.gz`}}}};
 const archive=zlib.gzipSync(fs.readFileSync(fixture.engine));
 fs.rmSync(fixture.engine);
 const url=engineAssetUrl(integrity,key,{});
 let downloads=0;
 const download=async(seen,target)=>{downloads+=1;assert.equal(seen,url);fs.writeFileSync(target,archive);};
 const result=await ensureEngine({source:fixture.dir,p,integrity,download,environment:{}});
 assert.equal(result.origin,'download');
 assert.equal(result.path,path.join(p.target,'engine-cache',key,plain));
 assert.equal(hash(result.path),fixture.digest);
 assert.deepEqual(fs.readdirSync(path.dirname(result.path)),[plain],'no archive or temp files remain');
 const second=await ensureEngine({source:fixture.dir,p,integrity,download,environment:{}});
 assert.equal(second.origin,'cache');
 assert.equal(downloads,1);
});
test('ensureEngine accepts a plain offline binary for a gzip asset name',async t=>{
 const p=fakePaths(t);const fixture=packageFixture(t);
 const key=platformModule.integrityKeyFor();
 const suffix=key.startsWith('win32-')?'.exe':'';
 const plain=`cursor-magpie-bridge-${fakeVersion}-${key}${suffix}`;
 const integrity={...fixture.integrity,engineAssets:{...fixture.integrity.engineAssets,files:{[key]:{release:`v${version}`,name:`${plain}.gz`}}}};
 const directory=temp(t);
 fs.cpSync(fixture.engine,path.join(directory,plain));
 fs.writeFileSync(fixture.engine,'stale-engine');
 const result=await ensureEngine({source:fixture.dir,p,integrity,environment:{CURSOR_BRIDGE_ENGINE_ASSET_DIR:directory}});
 assert.equal(result.origin,'local');
 assert.equal(result.path,path.join(directory,plain));
 assert.equal(hash(result.path),fixture.digest);
});
test('ensureEngine rejects a broken gzip asset without leaking temp files',async t=>{
 const p=fakePaths(t);const fixture=packageFixture(t);
 const key=platformModule.integrityKeyFor();
 const suffix=key.startsWith('win32-')?'.exe':'';
 const plain=`cursor-magpie-bridge-${fakeVersion}-${key}${suffix}`;
 const integrity={...fixture.integrity,engineAssets:{...fixture.integrity.engineAssets,files:{[key]:{release:`v${version}`,name:`${plain}.gz`}}}};
 fs.rmSync(fixture.engine);
 await assert.rejects(
  ensureEngine({source:fixture.dir,p,integrity,download:async(seen,target)=>fs.writeFileSync(target,'not-a-gzip-archive'),environment:{}}),
  /原生引擎下载失败/
 );
 const cacheDir=path.dirname(engineCachePath(p,integrity,key));
 assert.deepEqual(fs.existsSync(cacheDir)?fs.readdirSync(cacheDir):[],[]);
});
test('ensureEngine rejects a gzip asset whose unpacked binary does not match',async t=>{
 const p=fakePaths(t);const fixture=packageFixture(t);
 const key=platformModule.integrityKeyFor();
 const suffix=key.startsWith('win32-')?'.exe':'';
 const plain=`cursor-magpie-bridge-${fakeVersion}-${key}${suffix}`;
 const integrity={...fixture.integrity,engineAssets:{...fixture.integrity.engineAssets,files:{[key]:{release:`v${version}`,name:`${plain}.gz`}}}};
 fs.rmSync(fixture.engine);
 const archive=zlib.gzipSync(Buffer.from('wrong-engine'));
 await assert.rejects(
  ensureEngine({source:fixture.dir,p,integrity,download:async(seen,target)=>fs.writeFileSync(target,archive),environment:{}}),
  /SHA-256 不匹配/
 );
 const cacheDir=path.dirname(engineCachePath(p,integrity,key));
 assert.deepEqual(fs.existsSync(cacheDir)?fs.readdirSync(cacheDir):[],[]);
});
test('ensureEngine prefers a verified offline asset over a stale source binary',async t=>{
 const p=fakePaths(t);const fixture=packageFixture(t);
 const key=platformModule.integrityKeyFor();
 const good=path.join(temp(t),engineAssetName(fixture.integrity,key));
 fs.cpSync(fixture.engine,good);
 // A developer checkout binary that no longer matches integrity.json must be
 // skipped instead of trusted.
 fs.writeFileSync(fixture.engine,'stale-engine');
 const result=await ensureEngine({source:fixture.dir,p,integrity:fixture.integrity,environment:{CURSOR_BRIDGE_ENGINE_ASSET_DIR:path.dirname(good)}});
 assert.equal(result.origin,'local');
 assert.equal(hash(result.path),fixture.digest);
});
test('ensureEngine downloads into the cache once and reuses it',async t=>{
 const p=fakePaths(t);const fixture=packageFixture(t);
 const key=platformModule.integrityKeyFor();
 const sourceAsset=path.join(temp(t),'asset');
 fs.cpSync(fixture.engine,sourceAsset);
 fs.rmSync(fixture.engine);
 const url=engineAssetUrl(fixture.integrity,key,{});
 let downloads=0;
 const download=async(seen,target)=>{downloads+=1;assert.equal(seen,url);fs.copyFileSync(sourceAsset,target);};
 const first=await ensureEngine({source:fixture.dir,p,integrity:fixture.integrity,download,environment:{}});
 assert.equal(first.origin,'download');
 assert.equal(first.path,engineCachePath(p,fixture.integrity,key));
 assert.equal(hash(first.path),fixture.digest);
 const second=await ensureEngine({source:fixture.dir,p,integrity:fixture.integrity,download,environment:{}});
 assert.equal(second.origin,'cache');
 assert.equal(downloads,1,'a verified cache entry is reused');
});
test('ensureEngine rejects a downloaded file whose hash does not match',async t=>{
 const p=fakePaths(t);const fixture=packageFixture(t);
 fs.rmSync(fixture.engine);
 await assert.rejects(
  ensureEngine({source:fixture.dir,p,integrity:fixture.integrity,download:async(seen,target)=>fs.writeFileSync(target,'wrong-engine'),environment:{}}),
  /SHA-256 不匹配/
 );
});
test('engine cache pruning keeps the engine that was just staged',t=>{
 const p=fakePaths(t);const key=platformModule.integrityKeyFor();
 const keep=path.join(p.target,'engine-cache',key,'current');
 fs.mkdirSync(path.dirname(keep),{recursive:true});
 fs.writeFileSync(keep,'keep');
 fs.writeFileSync(path.join(path.dirname(keep),'old'),'old');
 fs.mkdirSync(path.join(p.target,'engine-cache','other-key'),{recursive:true});
 fs.writeFileSync(path.join(p.target,'engine-cache','other-key','old'),'old');
 assert.equal(pruneEngineCache(p,keep),2);
 assert.deepEqual(fs.readdirSync(path.dirname(keep)),['current']);
 assert.equal(fs.existsSync(path.join(p.target,'engine-cache','other-key')),false);
});

test('plugin registration recognises GitHub and npm specs as the same package',()=>{
 const manifest={name:'magpie-agent-cursor-bridge',repository:{url:'git+https://github.com/kingchen95272025/magpie-agent-cursor-bridge-enhanced.git'}};
 const slug=repositorySlug(manifest);
 assert.equal(slug,'kingchen95272025/magpie-agent-cursor-bridge-enhanced');
 const base={manifest,slug,source:'/src/pkg',target:'/share/pkg'};
 assert.equal(pluginRegistration('github:kingchen95272025/magpie-agent-cursor-bridge-enhanced',base).github,true);
 assert.equal(pluginRegistration('github:kingchen95272025/magpie-agent-cursor-bridge-enhanced#v0.2.70',base).github,true);
 assert.equal(pluginRegistration('https://github.com/kingchen95272025/magpie-agent-cursor-bridge-enhanced#v0.2.94',base).github,true);
 assert.equal(pluginRegistration('git+https://github.com/kingchen95272025/magpie-agent-cursor-bridge-enhanced.git',base).github,true);
 assert.equal(pluginRegistration('kingchen95272025/magpie-agent-cursor-bridge-enhanced#v0.2.94',base).github,true);
 assert.equal(pluginRegistration('github:other/repo',base).github,false);
 assert.equal(pluginRegistration('magpie-agent-cursor-bridge@0.2.70',base).npm,true);
 assert.equal(pluginRegistration('magpie-agent-cursor-bridge',base).npm,true);
 assert.equal(pluginRegistration('/src/pkg',base).source,true);
 assert.equal(pluginRegistration(pathToFileURL(path.resolve('/src/pkg')).href,base).source,true);
 assert.equal(pluginRegistration('/share/pkg',base).target,true);
 assert.equal(pluginRegistration('github:kingchen95272025/magpie-agent-cursor-bridge-enhanced',base).path,false);

 const otherDir=fs.mkdtempSync(path.join(os.tmpdir(),'magpie-manual-plugin-'));
 try {
   fs.writeFileSync(path.join(otherDir,'package.json'),JSON.stringify({name:'magpie-agent-cursor-bridge'}));
   const matched=pluginRegistration(otherDir,base);
   assert.equal(matched.otherPath,true);
   assert.equal(matched.path,true);
 } finally {
   fs.rmSync(otherDir,{recursive:true,force:true});
 }
});

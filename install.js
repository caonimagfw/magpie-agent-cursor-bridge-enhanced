#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {atomic,restoreProxy} from './lib/settings.js';
import {paths,run,verifyPackageFiles,verifyEngine,initializeCertificate,stage,activate,stopJob,pruneReleases,removeWindowsAutostart,windowsAutostartLeft,deleteWindowsTask,acquireInstallerLock,releaseInstallerLock,repositorySlug,pluginRegistration} from './lib/install.js';
import {ensureEngine,pruneEngineCache} from './lib/engine-assets.js';
import {installWrapper,removeWrapper,installShellHook,removeShellHook,installEnvHook,removeEnvHook,installEntry,removeEntry,removeAgentsWindowLocalLoopFix} from './lib/cursor-agent.js';
import {installWindowsLaunchEntry,removeWindowsLaunchEntry} from './lib/windows-launch.js';
import {syncGrokConfig,removeGrokConfig} from './lib/grok-cli.js';
import {removeOrca,reconcileOrca} from './lib/orca.js';
import {read as readBridgeSettings} from './lib/bridge-settings.js';
import {normalizeRemoteSsh, remoteRemoveScript, remoteScriptArgs} from './lib/remote-ssh.js';
import platform from './lib/platform.js';
const source=path.dirname(fileURLToPath(import.meta.url));
const manifest=JSON.parse(fs.readFileSync(path.join(source,'package.json'),'utf8'));
const command=process.argv[2]||'setup';
const p=paths(os.homedir());
try {
  if(command==='--help'||command==='-h') console.log(`Usage: bash setup.command [setup|status|uninstall|--version]\nsetup: install/update the paired plugin and service.\nmacOS uses a LaunchAgent; Windows uses a Startup-folder launcher (no administrator rights needed) and falls back to the HKCU Run key when security software blocks it; Linux uses a systemd user unit and falls back to a detached supervisor when no user manager is reachable.`);
  else if(command==='--version') console.log(manifest.version);
  else if(command==='status') {
    console.log(fs.existsSync(path.join(p.root,'status.json'))?fs.readFileSync(path.join(p.root,'status.json'),'utf8'):'未安装或尚未运行');
  } else {
    if(!['setup','uninstall'].includes(command)) throw new Error('未知命令；使用 --help 查看用法');
    if(!platform.IS_DARWIN&&!platform.IS_WIN&&!platform.IS_LINUX) throw new Error(`当前平台（${platform.platform}）暂不支持自动安装后台服务；控制台可在源码目录直接使用，原生引擎需要对应平台的构建产物`);
    if(platform.IS_DARWIN&&!['arm64','x64'].includes(process.arch)) throw new Error(`macOS 发布物仅包含 arm64 与 x64 原生引擎，无法在 ${process.arch} 上运行`);
    if(platform.IS_WIN&&!['x64','arm64'].includes(process.arch)) throw new Error(`当前发布物仅包含 Windows x64 原生引擎，无法在 ${process.arch} 上运行`);
    if(platform.IS_LINUX&&!['x64','arm64'].includes(process.arch)) throw new Error(`Linux 发布物仅包含 x64/arm64 原生引擎，无法在 ${process.arch} 上运行`);
    const domain=platform.IS_DARWIN?`gui/${process.getuid()}`:'';
    const magpie=platform.current.magpieExecutable();
    const magpieReady=!!magpie&&fs.existsSync(magpie);
    if(platform.IS_DARWIN&&!magpieReady) throw new Error('请先将 Magpie 安装到 /Applications');
    fs.mkdirSync(p.root,{recursive:true,mode:0o700});fs.chmodSync(p.root,0o700);
    // One installer owns both certificate initialization and service activation.
    // A lock left by a setup that was killed with the console is reclaimed.
    const lock=path.join(p.root,'installer.lock');
    acquireInstallerLock(lock);
    try {
      if(command==='uninstall') {
        if(magpieReady) run(magpie,['cursor-bridge','default'],{optional:true});
        await stopJob(p,domain);restoreProxy(path.join(p.root,'settings-journal.json'));
        // Remote-SSH profiles live on the user's servers; remove the bridge's
        // guarded block and CA from each enabled host best-effort. Missing
        // network/auth is reported but never blocks the local uninstall.
        let remoteCleaned=0,remoteFailed=[];
        try {
          const remote=normalizeRemoteSsh(readBridgeSettings(p.root).remoteSsh);
          if(remote.hosts.length) {
            const ssh=platform.findExecutable(['ssh'],{plat:platform.platform,environment:process.env});
            if(ssh) {
              for(const host of remote.hosts) {
                const result=spawnSync(ssh,remoteScriptArgs({host}),{input:remoteRemoveScript(),encoding:'utf8',timeout:10000,windowsHide:true});
                if(result.status===0) remoteCleaned++; else remoteFailed.push(host);
              }
            } else remoteFailed=[...remote.hosts];
          }
        } catch { remoteFailed=['remote-ssh']; }
        for(const name of ['remote-ssh.json','remote-ssh-request.json']) { try { fs.unlinkSync(path.join(p.root,name)); } catch { /* not present */ } }
        if(platform.IS_WIN) {
          removeWindowsAutostart(p);deleteWindowsTask(p);
          // Security software can keep the launcher open; deleting it is
          // best-effort, so never report a clean uninstall while a login entry
          // would start the bridge again (P2-45).
          const autostartLeft=windowsAutostartLeft(p);
          if(autostartLeft.length) console.warn(`警告：登录自启文件未能删除（${autostartLeft.join('、')}），可能被安全软件占用；下次登录可能再次启动桥接，请在释放占用后手动删除。`);
        }
        if(platform.IS_LINUX) {
          const unit=p.systemdUnit||platform.current.systemdUnit(p.home);
          if(unit&&fs.existsSync(unit)) {
            fs.unlinkSync(unit);
            const systemctl=platform.current.systemctl();
            if(systemctl) run(systemctl,['--user','daemon-reload'],{optional:true,timeout:30000});
          }
        }
        if(magpieReady) run(magpie,['plugin','rm',p.target],{optional:true});
        if(p.plist&&fs.existsSync(p.plist)) fs.unlinkSync(p.plist);
        // Only the wrapper this bridge generated is removed; a same-named file
        // created by the user is left untouched.
        const wrapper=removeWrapper({root:p.root});
        const hook=removeShellHook();
        const envHook=removeEnvHook();
        // Windows has no rc hook; restore the per-user Start Menu shortcuts
        // that were pointed at the bridge launcher.
        const launchEntry=platform.IS_WIN?removeWindowsLaunchEntry({root:p.root,home:p.home}):null;
        if(launchEntry&&!launchEntry.removed) console.log(`Windows 启动入口未能自动恢复（${launchEntry.reason||launchEntry.error||'未知原因'}）；请在控制台检查开始菜单入口。`);
        if(launchEntry?.stranded?.length) console.log(`Windows 开始菜单入口被占用，暂未完全恢复（${launchEntry.stranded.join('、')}）；已保留启动器以免入口失效，稍后重新卸载可重试。`);
        // The gate override is only ever written by the console's explicit
        // repair button; undo it so uninstall leaves Grok Build as it was.
        const gateFix=removeAgentsWindowLocalLoopFix();
        const orca=removeOrca({root:p.root});
        const entry=removeEntry();
        const grok=removeGrokConfig({home:p.home});
        if(remoteFailed.length) console.warn(`警告：以下远端 SSH 主机的代理环境未能自动清理（${remoteFailed.join('、')}），请手动移除 ~/.magpie-cursor-bridge/ 与登录 profile 中的 magpie-cursor-bridge remote 标记块。`);
        console.log(`后台已卸载，Grok Build 代理已还原${wrapper.removed?'，Cursor CLI 包装器已移除':''}${hook.removed?'，Cursor 直接接管已关闭':''}${envHook.removed?'，Agents Window 代理环境注入已移除':''}${launchEntry?.restored?.length?'，Windows 开始菜单入口已恢复':''}${gateFix.removed?'，local-loop 覆盖已恢复':''}${orca.ok&&orca.removed?'，Orca 配置已清理':''}${entry.removed?(entry.reason==='missing-backup'?'，已删除 cursor-agent 包装器（官方备份缺失，请重新安装 CLI）':'，官方 cursor-agent 入口已恢复'):''}${grok.removed?'，grok 自定义模型配置已移除':''}${remoteCleaned?`，已清理 ${remoteCleaned} 台远端 SSH 配置`:''}。若从 Magpie 插件页安装，请同时移除该插件。证书、数据及恢复记录保留。`);
      } else {
        // Validate the text payload first: a broken package must fail before a
        // multi-megabyte engine download. The engine itself is resolved from a
        // local asset directory, a source checkout, the cache, or a release asset.
        const pkg=verifyPackageFiles(source);
        const engine=await ensureEngine({source,p,integrity:pkg.integrity});
        verifyEngine(source,engine.path,run,pkg.integrity);
        initializeCertificate(engine.path,p);
        // Copy the runtime locally so Magpie cache cleanup cannot break the LaunchAgent.
        const release=stage(source,p,manifest.version,process.execPath,engine.path);
        // A package installed by Magpie is already registered; ZIP installs register a stable local descriptor.
        const magpieDir=platform.current.magpieConfigDir(p.home,{hints:[source,process.cwd()]});
        const packagePath=path.join(magpieDir,'plugins','node_modules',manifest.name);
        // Magpie also registers a plugin by its local path (this repository), so
        // a missing npm-style copy does not mean the descriptor is unregistered.
        let registered=process.env.CURSOR_BRIDGE_HOST_LOADED==='1'
          ||(fs.existsSync(packagePath)&&fs.realpathSync(packagePath)===fs.realpathSync(source));
        let duplicates=[];
        try {
          const list=JSON.parse(fs.readFileSync(path.join(magpieDir,'plugins.json'),'utf8')).plugins||[];
          const slug=repositorySlug(manifest);
          const registrations=list.map(entry=>pluginRegistration(entry?.spec,{manifest,source,target:p.target,slug}));
          const ours=registrations.filter(registration=>registration.path||registration.github||registration.npm);
          duplicates=ours;
          // A GitHub, npm, or manual local registration is the same plugin;
          // adding the stable local copy beside it would load the agent twice
          // and conflict. A target-only entry is the stable copy itself and
          // still needs the refresh/copy below, so it does not count as
          // registered here.
          registered=registered||ours.some(registration=>registration.source||registration.otherPath||registration.github||registration.npm);
        } catch { /* no plugins.json yet */ }
        // A leftover registration of the stable copy beside a live source
        // registration loads the plugin twice: both control hosts fight over
        // the same port and Magpie logs an agent-id conflict every reload.
        if(duplicates.length>1) console.log(`注意：Magpie 中登记了 ${duplicates.length} 份本插件（${duplicates.map(entry=>entry.spec).join('、')}）。请保留一份并移除其余条目，否则两个控制服务会争用同一端口。`);
        if(registered) {
          // Already registered (normally the source directory itself). Leave
          // it alone: `magpie plugin rm` matches by plugin name, so removing
          // the stable copy would also drop this very registration.
        } else {
          // The registered descriptor needs the agent, the Agents-page panel,
          // the control host and the shared modules those files import.
          for(const name of ['control','ui','lib','vendor']) fs.cpSync(path.join(source,name),path.join(p.target,name),{recursive:true,force:true});
          atomic(path.join(p.target,'agent.js'),fs.readFileSync(path.join(source,'agent.js'),'utf8'));
          atomic(path.join(p.target,'agent-platform.js'),fs.readFileSync(path.join(source,'agent-platform.js'),'utf8'));
          atomic(path.join(p.target,'version.js'),fs.readFileSync(path.join(source,'version.js'),'utf8'));
          atomic(path.join(p.target,'package.json'),JSON.stringify({name:manifest.name,version:manifest.version,type:'module',main:manifest.main,magpie:manifest.magpie,homepage:manifest.homepage,repository:manifest.repository},null,2));
          atomic(path.join(p.target,'control-location.json'),JSON.stringify({source},null,2));
          if(magpieReady) run(magpie,['plugin','add',p.target]);
          else console.log(`未找到 Magpie 可执行文件，请从 Magpie 插件页手动添加：${p.target}`);
        }
        await activate(p,release,domain);
        // Every platform stages the host runtime (~100 MB) on a version change;
        // keeping only the active release stops a handful of clicks from
        // filling the disk. stage() reuses an identical release, so this also
        // removes the copies older builds left behind.
        pruneReleases(p,release);
        // The staged release owns its engine copy; older cached downloads are
        // dead weight once activation succeeded.
        pruneEngineCache(p,engine.path);
        const knownMagpieDir=(fs.existsSync(path.join(magpieDir,'gateway.json'))||fs.existsSync(path.join(magpieDir,'plugins.json')))?magpieDir:undefined;
        atomic(path.join(p.root,'installation.json'),JSON.stringify({version:manifest.version,release,source,...(knownMagpieDir?{magpieDir:knownMagpieDir}:{}),installed:new Date().toISOString()},null,2));
        // The wrapper is cheap and idempotent, and it is what lets the CLI use
        // the same models. A missing cursor-agent is not an install failure: the
        // wrapper simply forwards to it once the user installs the CLI.
        let cliWrapper=null;
        try { cliWrapper=installWrapper({root:p.root}); } catch(error) { console.log(`Cursor CLI 包装器未安装：${error.message}`); }
        // Direct takeover is on by default (the user can switch it off in the
        // console): a marked function block makes plain `cursor-agent` read the
        // bridge environment without touching the official binary.
        let cliHook=null;
        try { cliHook=installShellHook({root:p.root}); if(cliHook.reason==='corrupt') console.log(`Cursor CLI 直接接管未启用：${cliHook.path} 中的桥接标记块已损坏，请手工修复`); } catch(error) { console.log(`Cursor CLI 直接接管未启用：${error.message}`); }
        // The Agents Window daemon ignores settings.json and the bridge's
        // http.proxy. On POSIX, Cursor's resolved login-shell environment is
        // the injection point; Windows skips that resolution entirely, so a
        // process-level Start Menu launcher is installed instead. Both are
        // independent of the CLI takeover switch above.
        let envHook=null;
        try { envHook=installEnvHook({root:p.root}); if(envHook.reason==='corrupt') console.log(`Agents Window 代理环境注入未启用：${envHook.path} 中的桥接标记块已损坏，请手工修复`); } catch(error) { console.log(`Agents Window 代理环境注入未启用：${error.message}`); }
        let windowsLaunch=null;
        if(platform.IS_WIN) {
          try { windowsLaunch=installWindowsLaunchEntry({root:p.root,home:p.home}); }
          catch(error) { console.log(`Windows 启动入口未安装：${error.message}`); }
        }
        console.log(`已安装 v${manifest.version}，后台已启动。未配置供应商模型时以「等待模型」待机运行；在 Magpie → Agents 选择 Grok Build（Cursor）· Magpie Bridge 和模型后会自动同步，首次连接后重启 Grok Build。`);
        if(cliWrapper) console.log(cliWrapper.onPath
          ? '已安装 cursor-agent 包装器：用 cursor-agent-bridge 启动命令行版即可使用同一套模型。'
          : `已安装 cursor-agent 包装器（${cliWrapper.path}），该目录不在 PATH；可在控制台「Cursor CLI 接管」中复制完整启动命令。`);
        if(cliHook?.installed) console.log(`已在 ${cliHook.path} 启用「接管 Cursor CLI」；重新打开终端后直接输入 cursor-agent 即可，无需额外命令。`);
        if(envHook?.installed) console.log(`已启用 Agents Window 代理环境注入（${envHook.path}）；完全退出并重开 Grok Build 后生效。`);
        if(platform.IS_WIN) {
          if(windowsLaunch?.installed) console.log(`已安装 Windows 启动入口（${windowsLaunch.launcher}）；完全退出 Grok Build 后从开始菜单「Grok Build」或「Grok Build (Magpie Bridge)」启动，Agents Window 才会继承桥接代理。`);
          else if(windowsLaunch?.reason==='exe-missing') console.log('未找到 Grok Build 安装位置，跳过 Windows 启动入口；启动一次 Grok Build 后可在控制台点「安装/修复 Windows 启动入口」。');
          else if(windowsLaunch) console.log(`Windows 启动入口未安装（${windowsLaunch.reason||'未知原因'}）；可在控制台「Cursor CLI 接管」中重试。`);
        }
        // Orca's chat spawns `cursor-agent acp` directly, so it needs the
        // wrapper as its command override. Orca rewrites its data file on
        // exit, hence the "quit and re-run setup" hint when it is open.
        // Orca ignores per-agent settings for its ACP/chat path, so the PATH
        // entry is the reliable injection point: every launcher that resolves
        // the bare command name now gets the wrapper and its environment.
        const entry=installEntry({root:p.root});
        if(entry.installed) console.log(`已把 ${entry.path} 指向桥接包装器（官方入口保留为 ${entry.backup}）：Orca 聊天等直接调用 cursor-agent 的程序也会接管。`);
        else if(entry.reason==='missing') console.log('未找到 ~/.local/bin/cursor-agent（可能尚未安装 Cursor CLI），跳过入口接管。');
        // Grok's TUI filters the bridge's BYOK models, so it gets its own
        // injection: a marked [model.*] block pointing at the Magpie gateway.
        // A missing connection or an absent grok install is skipped, not an error.
        let grokConnection=null;
        for(const candidate of platform.current.connectionFiles(p.home)) {
          try {grokConnection=JSON.parse(fs.readFileSync(candidate,'utf8'));break;} catch { /* next candidate */ }
        }
        const grokSettings=readBridgeSettings(p.root);
        const grok=syncGrokConfig({home:p.home,connection:grokConnection,takeover:grokSettings.grokTakeover,preferences:grokSettings});
        if(grok.changed) console.log(`已为 grok 写入 ${grok.models} 个 Magpie 模型端点（${grok.path}）；重新打开 grok 即可在菜单选择。`);
        else if(grok.reason==='conflict') console.log(`未接管 grok：${grok.path} 中已有手动定义的 magpie-* 模型，请在控制台「Grok CLI 接管」中处理。`);
        else if(grok.reason==='no-connection') console.log('尚未连接 Magpie 模型，grok 模型端点将在连接后由后台自动写入。');
        // Keep Orca's native settings as a best-effort fallback for versions
        // that do honour them; the entry above covers the ones that do not.
        // The console stores the user's choice in bridge-settings.json, so a
        // re-run of setup must not silently turn a disabled takeover back on.
        const orcaTakeover=readBridgeSettings(p.root).orcaTakeover;
        const orca=reconcileOrca({root:p.root,takeover:orcaTakeover});
        if(orca.reason==='foreign-override') console.log('Orca 已配置自定义 cursor 命令，跳过兜底接管。');
        else if(orca.pending==='running') console.log(`Orca 正在运行，已记录${orcaTakeover==='on'?'接管':'取消接管'}意图，退出 Orca 后自动生效。`);
        else if(orca.changed) console.log(`${orcaTakeover==='on'?'同时写入':'已按设置移除'} Orca 的 Grok Build 启动配置：${orca.path}`);
      }
    } finally {releaseInstallerLock(lock);}
  }
} catch(error) {console.error(error.message);process.exitCode=1;}

import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import zlib from 'node:zlib';
import platform from './platform.js';

// The engine binary is no longer committed to the plugin repository. setup
// resolves it in this order: an explicit local asset directory (offline /
// mirror), a developer checkout's bin/ (source builds), the per-version cache,
// and finally a GitHub Release asset pinned by integrity.json. Release assets
// may be gzip-compressed (`.gz` suffix) to shrink the download; the cache and
// local candidates keep the plain executable name.
const ASSET_DIR_ENV='CURSOR_BRIDGE_ENGINE_ASSET_DIR';
const BASE_URL_ENV='CURSOR_BRIDGE_ENGINE_BASE_URL';

export function sha256File(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// A release rebuilt only when its sources change keeps its own engineVersion;
// a platform that was not rebuilt for a plugin release keeps the older pin.
export function engineVersionFor(integrity,key=platform.integrityKeyFor()) {
  return integrity?.platformEngineVersions?.[key]||integrity?.engineVersion||integrity?.version||'';
}

export function engineAssetName(integrity,key=platform.integrityKeyFor()) {
  const entry=integrity?.engineAssets?.files?.[key];
  if(entry?.name) return entry.name;
  const version=engineVersionFor(integrity,key);
  const suffix=key.startsWith('win32-')?'.exe':'';
  return `cursor-magpie-bridge-${version}-${key}${suffix}`;
}

// The asset name is the single source of truth: a `.gz` suffix means the
// release hosts a gzip-compressed binary. Older integrity.json files without
// the suffix keep downloading raw executables.
export function engineAssetCompression(integrity,key=platform.integrityKeyFor()) {
  return engineAssetName(integrity,key).endsWith('.gz')?'gzip':'';
}

// Name of the plain executable: the downloaded archive is unpacked to this
// name in the cache and offline asset directories.
export function engineBinaryName(integrity,key=platform.integrityKeyFor()) {
  const name=engineAssetName(integrity,key);
  return engineAssetCompression(integrity,key)==='gzip'?name.slice(0,-3):name;
}

export function engineAssetRelease(integrity,key=platform.integrityKeyFor()) {
  const entry=integrity?.engineAssets?.files?.[key];
  return entry?.release||integrity?.engineAssets?.release||(integrity?.version?`v${integrity.version}`:'');
}

export function engineAssetUrl(integrity,key=platform.integrityKeyFor(),environment=process.env) {
  const base=String(environment[BASE_URL_ENV]||integrity?.engineAssets?.baseUrl||'').replace(/\/+$/,'');
  const release=engineAssetRelease(integrity,key);
  if(!base||!release) return null;
  return `${base}/${release}/${engineAssetName(integrity,key)}`;
}

export function engineCachePath(p,integrity,key=platform.integrityKeyFor()) {
  return path.join(p.target,'engine-cache',key,engineBinaryName(integrity,key));
}

function expectedDigest(integrity,key) {
  return integrity?.platforms?.[key]||(key==='darwin-arm64'?integrity?.engine:null)||null;
}

function localCandidates(source,p,integrity,key,environment) {
  const name=engineAssetName(integrity,key);
  const binary=engineBinaryName(integrity,key);
  const candidates=[];
  const directory=environment[ASSET_DIR_ENV];
  if(directory) {
    candidates.push(path.join(directory,name));
    // An offline directory normally holds the plain executable; accept that
    // name beside the release asset name (and the old portable name).
    if(binary!==name) candidates.push(path.join(directory,binary));
    const plain=path.basename(platform.engineRelativePathFor());
    candidates.push(path.join(directory,plain));
  }
  // A source checkout keeps its locally built engine here. It is the normal
  // path for development and for a package that still bundles binaries.
  candidates.push(platform.enginePathFor(source));
  candidates.push(engineCachePath(p,integrity,key));
  return [...new Set(candidates)];
}

function runCommand(command,args,options={}) {
  return spawnSync(command,args,{encoding:'utf8',windowsHide:true,...options});
}

function curlExecutable() {
  return platform.findExecutable(['curl']);
}

// curl knows proxy environment variables, redirects and retries; fetch is the
// fallback for a host without curl. Both write to a caller-owned temp file so a
// failed or truncated download can never replace a verified cache entry.
export async function defaultDownload(url,target,{exec=runCommand}={}) {
  const curl=curlExecutable();
  if(curl) {
    const result=exec(curl,['-fL','--retry','3','--retry-delay','1','--connect-timeout','20','--max-time','900','--progress-bar','-o',target,url],{optional:true,stdio:'inherit',timeout:960000});
    if(result?.status===0) {
      if(fs.existsSync(target)&&fs.statSync(target).size>0) return;
    }
    try {fs.rmSync(target,{force:true});} catch { /* fall through to fetch */ }
  }
  const response=await fetch(url,{redirect:'follow'});
  if(!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`);
  const handle=fs.openSync(target,'w',0o600);
  try {
    for await (const chunk of response.body) fs.writeSync(handle,chunk);
  } finally {
    fs.closeSync(handle);
  }
}

// Synchronous on purpose: a streaming pipeline that fails leaves the output
// file handle open for a moment, and Windows refuses to delete that temp file
// (the cleanup in the catch block would silently leave it behind). Engine
// archives are tens of megabytes and unpacked once per install.
function gunzipFile(source,destination) {
  fs.writeFileSync(destination,zlib.gunzipSync(fs.readFileSync(source)),{mode:0o600});
}

// Returns {path,digest,origin}. Throws with the download URL and the offline
// hint when no candidate matches; the caller prints this message verbatim.
export async function ensureEngine({source,p,integrity,log=console.log,exec=runCommand,download=defaultDownload,environment=process.env}={}) {
  if(!integrity) throw new Error('缺少 integrity.json，无法校验原生引擎');
  const key=platform.integrityKeyFor();
  const expected=expectedDigest(integrity,key);
  if(!expected) throw new Error(`桥接程序校验失败（${key}）：integrity.json 缺少该平台的摘要`);
  const rejected=[];
  for(const candidate of localCandidates(source,p,integrity,key,environment)) {
    if(!fs.existsSync(candidate)) continue;
    try {
      const digest=sha256File(candidate);
      if(digest!==expected) {
        rejected.push(`${candidate}（SHA-256 不匹配）`);
        continue;
      }
      const cache=engineCachePath(p,integrity,key);
      return {path:candidate,digest,origin:path.resolve(candidate)===path.resolve(cache)?'cache':'local'};
    } catch(error) {
      rejected.push(`${candidate}（${error.message}）`);
    }
  }
  const url=engineAssetUrl(integrity,key,environment);
  if(!url) {
    throw new Error(`未找到可用的原生引擎（${key}），且 integrity.json 没有配置下载地址。请把 ${engineBinaryName(integrity,key)} 放到 ${environment[ASSET_DIR_ENV]||ASSET_DIR_ENV} 指定的目录，或在源码目录执行对应平台的构建脚本。`);
  }
  const target=engineCachePath(p,integrity,key);
  fs.mkdirSync(path.dirname(target),{recursive:true,mode:0o700});
  const temp=`${target}.download-${process.pid}-${Date.now().toString(36)}`;
  const unpacked=`${temp}.unpacked`;
  log(`正在下载原生引擎（${key}，${engineAssetName(integrity,key)}）…`);
  try {
    await download(url,temp);
    let binary=temp;
    if(engineAssetCompression(integrity,key)) {
      gunzipFile(temp,unpacked);
      binary=unpacked;
    }
    const digest=sha256File(binary);
    if(digest!==expected) throw new Error(`下载文件的 SHA-256 不匹配（${digest} != ${expected}）`);
    fs.chmodSync(binary,0o755);
    fs.renameSync(binary,target);
    // The compressed archive has done its job; never leave it in the cache.
    if(binary!==temp) fs.rmSync(temp,{force:true});
    log(`原生引擎已下载并通过校验（${key}）`);
    return {path:target,digest,origin:'download'};
  } catch(error) {
    for(const leftover of [temp,unpacked]) { try {fs.rmSync(leftover,{force:true});} catch { /* best effort */ } }
    const details=rejected.length?`\n已跳过的本地候选：${rejected.join('；')}`:'';
    throw new Error(`原生引擎下载失败：${error.message}\n地址：${url}${details}\n请检查网络或代理；也可把 ${engineBinaryName(integrity,key)} 放到 ${environment[ASSET_DIR_ENV]||ASSET_DIR_ENV} 指定的目录后重试。`);
  }
}

// Keep only the engine that was just staged. The cache is keyed by the asset
// name, so an unchanged engine is reused across plugin releases.
export function pruneEngineCache(p,keep) {
  const root=path.join(p.target,'engine-cache');
  let keys=[];
  try {keys=fs.readdirSync(root,{withFileTypes:true});} catch {return 0;}
  let removed=0;
  for(const entry of keys) {
    const directory=path.join(root,entry.name);
    if(!entry.isDirectory()) {
      try {fs.rmSync(directory,{force:true});removed+=1;} catch { /* in use */ }
      continue;
    }
    let files=[];
    try {files=fs.readdirSync(directory);} catch {continue;}
    for(const name of files) {
      const full=path.join(directory,name);
      if(path.resolve(full)===path.resolve(keep)) continue;
      try {fs.rmSync(full,{recursive:true,force:true});removed+=1;} catch { /* in use */ }
    }
    try {if(fs.readdirSync(directory).length===0) fs.rmdirSync(directory);} catch { /* not empty */ }
  }
  return removed;
}

export default {
  ensureEngine,
  pruneEngineCache,
  engineAssetName,
  engineAssetCompression,
  engineBinaryName,
  engineAssetRelease,
  engineAssetUrl,
  engineVersionFor,
  engineCachePath,
  defaultDownload,
  sha256File,
};

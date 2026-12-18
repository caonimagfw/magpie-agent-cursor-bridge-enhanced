import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {spawnSync} from 'node:child_process';
import {
  DEFAULT_REMOTE_PORT,
  REMOTE_MARKER_BEGIN,
  REMOTE_MARKER_END,
  normalizeRemoteSsh,
  validRemoteHost,
  validRemotePort,
  parseSshConfigHosts,
  sshConfigHosts,
  discoverSshHosts,
  moltenHostsFileFor,
  remoteEnvBlock,
  remoteInstallScript,
  remoteRemoveScript,
  proxyPort,
  tunnelArgs,
  remoteScriptArgs,
  createRemoteSshManager,
  readRemoteState
} from '../lib/remote-ssh.js';
import platformModule from '../lib/platform.js';
import {normalize, defaults} from '../lib/bridge-settings.js';

function workspace(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-remote-ssh-'));
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));
  return {base, home: path.join(base, 'home'), root: path.join(base, 'root')};
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

function fakeSpawn() {
  const calls = [];
  const children = [];
  const spawnProcess = (command, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.pid = 4000 + children.length;
    child.killed = false;
    child.kill = () => {
      if (child.killed) return;
      child.killed = true;
      child.emit('exit', 0, null);
    };
    calls.push({command, args, options, child});
    children.push(child);
    return child;
  };
  return {spawnProcess, calls, children};
}

test('remote ssh settings default off and validate host/port', () => {
  assert.deepEqual(normalizeRemoteSsh(undefined), {hosts: [], port: DEFAULT_REMOTE_PORT});
  assert.deepEqual(defaults.remoteSsh, {hosts: [], port: DEFAULT_REMOTE_PORT});
  assert.deepEqual(normalize({}).remoteSsh, {hosts: [], port: DEFAULT_REMOTE_PORT});
  assert.deepEqual(normalizeRemoteSsh({hosts: ['gpu', 'gpu', ' user@host '], port: '18700'}), {hosts: ['gpu', 'user@host'], port: 18700});
  assert.deepEqual(normalizeRemoteSsh({hosts: ['-bad', 'host with space', 3], port: 80}), {hosts: [], port: 18672});
  assert.throws(() => normalizeRemoteSsh({hosts: ['-bad']}, true), /主机名格式无效/);
  assert.throws(() => normalizeRemoteSsh({port: 80}, true), /1024–65535/);
  assert.equal(validRemoteHost('user@example.com'), true);
  assert.equal(validRemoteHost('--evil'), false);
  assert.equal(validRemotePort(18672), 18672);
  assert.equal(validRemotePort(65535), 65535);
  assert.equal(validRemotePort(65536), null);
});

test('ssh hosts are discovered from config Include files and Molten history', (t) => {
  const {home} = workspace(t);
  const sshDir = path.join(home, '.ssh');
  fs.mkdirSync(path.join(sshDir, 'conf.d'), {recursive: true});
  fs.writeFileSync(path.join(sshDir, 'config'), [
    '# main',
    'Include conf.d/*.conf',
    'Host gpu *.wild !excluded',
    '  HostName 10.0.0.1',
    'Host cpu'
  ].join('\n'));
  fs.writeFileSync(path.join(sshDir, 'conf.d', 'extra.conf'), 'Host extra\n');
  const env = {APPDATA: path.join(home, 'Roaming'), XDG_CONFIG_HOME: path.join(home, 'xdg')};
  const molten = moltenHostsFileFor({home, plat: process.platform, environment: env});
  fs.mkdirSync(path.dirname(molten), {recursive: true});
  fs.writeFileSync(molten, JSON.stringify([{host: 'gpu'}, {host: 'lab'}, {host: '-bad'}, 'plain']));
  assert.deepEqual(parseSshConfigHosts('Host a b\nHost *.x !y\nHost c'), ['a', 'b', 'c']);
  const fromConfig = sshConfigHosts({home, file: path.join(sshDir, 'config'), platformName: process.platform, environment: env});
  assert.deepEqual(fromConfig.sort(), ['cpu', 'extra', 'gpu']);
  const hosts = discoverSshHosts({home, plat: process.platform, environment: env});
  assert.deepEqual(hosts.map((entry) => entry.name).sort(), ['cpu', 'extra', 'gpu', 'lab', 'plain']);
  const gpu = hosts.find((entry) => entry.name === 'gpu');
  assert.deepEqual(gpu.sources, ['ssh-config', 'molten']);
});

test('remote env block and tunnel arguments are guarded and bounded', () => {
  const block = remoteEnvBlock({port: 18672});
  assert.match(block, new RegExp(REMOTE_MARKER_BEGIN));
  assert.match(block, new RegExp(REMOTE_MARKER_END));
  assert.match(block, /\/dev\/tcp\/127\.0\.0\.1\/18672/);
  assert.doesNotMatch(block, /exec 3>&-/);
  assert.match(block, /\(exec 9<>\/dev\/tcp/);
  assert.match(block, /export HTTPS_PROXY="http:\/\/127\.0\.0\.1:18672"/);
  assert.match(block, /export NODE_EXTRA_CA_CERTS="\$HOME\/\.magpie-cursor-bridge\/ca\.crt"/);
  assert.match(block, /NODE_USE_ENV_PROXY=1/);
  assert.match(block, /NO_PROXY="127\.0\.0\.1,localhost,::1\$\{NO_PROXY:\+,\$NO_PROXY\}"/);
  assert.throws(() => remoteEnvBlock({port: 80}), /invalid remote port/);
  assert.deepEqual(tunnelArgs({host: 'gpu', localPort: 18671, remotePort: 18672}), [
    '-N', '-T',
    '-o', 'BatchMode=yes',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'ConnectTimeout=10',
    '-R', '127.0.0.1:18672:127.0.0.1:18671',
    '--', 'gpu'
  ]);
  assert.throws(() => tunnelArgs({host: '-x', localPort: 18671, remotePort: 18672}), /invalid ssh host/);
  assert.deepEqual(remoteScriptArgs({host: 'gpu'}), ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '--', 'gpu', 'sh', '-s']);
  assert.equal(proxyPort('http://127.0.0.1:18671'), 18671);
  assert.equal(proxyPort('http://localhost:18671'), 18671);
  assert.equal(proxyPort('http://10.0.0.2:18671'), null);
  assert.equal(proxyPort('not-a-url'), null);
});

test('remote install/remove scripts are idempotent and restore the original profile', (t) => {
  const bash = platformModule.findExecutable(['bash', 'sh']);
  if (!bash) return;
  const {base} = workspace(t);
  const home = path.join(base, 'remote-home');
  fs.mkdirSync(home, {recursive: true});
  const original = '# user profile\nexport EDITOR=vim\n';
  fs.writeFileSync(path.join(home, '.profile'), original);
  const caPem = '-----BEGIN CERTIFICATE-----\nREMOTE_TEST_CA\n-----END CERTIFICATE-----\n';
  const install = remoteInstallScript({port: 18672, caPem});
  const remove = remoteRemoveScript();
  const run = (script) => spawnSync(bash, ['-s'], {input: script, env: {...process.env, HOME: home}, encoding: 'utf8'});
  let result = run(install);
  assert.equal(result.status, 0, result.stderr);
  const profile = path.join(home, '.profile');
  const afterInstall = fs.readFileSync(profile, 'utf8');
  assert.match(afterInstall, /export EDITOR=vim/);
  assert.equal((afterInstall.match(new RegExp(REMOTE_MARKER_BEGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length, 1);
  assert.equal((afterInstall.match(new RegExp(REMOTE_MARKER_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length, 1);
  assert.equal(fs.readFileSync(path.join(home, '.magpie-cursor-bridge', 'ca.crt'), 'utf8').trim(), caPem.trim());
  assert.equal(fs.existsSync(path.join(home, '.bash_profile')), false);
  result = run(install);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(profile, 'utf8'), afterInstall);
  result = run(remove);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(profile, 'utf8'), original);
  assert.equal(fs.existsSync(path.join(home, '.magpie-cursor-bridge')), false);

  // No existing profile: create .bash_profile, then remove the empty file.
  const fresh = path.join(base, 'fresh-home');
  fs.mkdirSync(fresh, {recursive: true});
  const freshRun = (script) => spawnSync(bash, ['-s'], {input: script, env: {...process.env, HOME: fresh}, encoding: 'utf8'});
  assert.equal(freshRun(install).status, 0);
  assert.equal(fs.existsSync(path.join(fresh, '.bash_profile')), true);
  assert.equal(freshRun(remove).status, 0);
  assert.equal(fs.existsSync(path.join(fresh, '.bash_profile')), false);

  // A corrupt marker block must not be silently rewritten.
  const broken = path.join(base, 'broken-home');
  fs.mkdirSync(broken, {recursive: true});
  const brokenText = `# keep\n${REMOTE_MARKER_BEGIN}\nexport X=1\n`;
  fs.writeFileSync(path.join(broken, '.profile'), brokenText);
  const brokenResult = spawnSync(bash, ['-s'], {input: install, env: {...process.env, HOME: broken}, encoding: 'utf8'});
  assert.equal(brokenResult.status, 2);
  assert.equal(fs.readFileSync(path.join(broken, '.profile'), 'utf8'), brokenText);
});

test('manager starts an ssh tunnel for the current proxy port and syncs the remote profile', async (t) => {
  const {root} = workspace(t);
  fs.mkdirSync(path.join(root, 'data', 'ca'), {recursive: true});
  fs.writeFileSync(path.join(root, 'data', 'ca', 'ca.crt'), 'CA-CERT');
  const {spawnProcess, calls, children} = fakeSpawn();
  const sshCalls = [];
  const manager = createRemoteSshManager({
    root,
    caFile: path.join(root, 'data', 'ca', 'ca.crt'),
    findSsh: () => '/usr/bin/ssh',
    spawnProcess,
    runSsh: async (call) => { sshCalls.push(call); return {code: 0, stdout: '', stderr: ''}; },
    now: () => 1000
  });
  const settings = {remoteSsh: {hosts: ['gpu'], port: 18672}};
  manager.reconcile({settings, proxy: 'http://127.0.0.1:18671'});
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args.slice(-4), ['-R', '127.0.0.1:18672:127.0.0.1:18671', '--', 'gpu']);
  assert.equal(sshCalls.length, 1);
  assert.match(sshCalls[0].script, /MAGPIE_CA_CERT/);
  assert.match(sshCalls[0].script, /MAGPIE_BRIDGE_BLOCK/);
  assert.equal(sshCalls[0].host, 'gpu');
  children[0].emit('spawn');
  await tick();
  const state = manager.readState();
  assert.equal(state.hosts.gpu.status, 'running');
  assert.equal(state.hosts.gpu.enabled, true);
  assert.equal(state.hosts.gpu.syncStatus, 'ok');
  assert.equal(state.hosts.gpu.synced, true);
  assert.equal(readRemoteState(root).hosts.gpu.pid, 4000);

  // A local proxy port change restarts the tunnel with the new target, but the
  // remote profile stays at the same remote port and does not re-sync.
  manager.reconcile({settings, proxy: 'http://127.0.0.1:18699'});
  assert.equal(children[0].killed, true);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].args.slice(-4), ['-R', '127.0.0.1:18672:127.0.0.1:18699', '--', 'gpu']);
  children[1].emit('spawn');
  await tick();
  assert.equal(sshCalls.length, 1);

  // A remote port change rewrites the remote profile block and restarts the
  // tunnel on the new remote port.
  manager.reconcile({settings: {remoteSsh: {hosts: ['gpu'], port: 18700}}, proxy: 'http://127.0.0.1:18699'});
  assert.equal(children[1].killed, true);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2].args.slice(-4), ['-R', '127.0.0.1:18700:127.0.0.1:18699', '--', 'gpu']);
  children[2].emit('spawn');
  await tick();
  assert.equal(sshCalls.length, 2);
  assert.match(sshCalls[1].script, /127\.0\.0\.1\/18700/);

  // Disconnecting the bridge stops the tunnel but leaves the guarded remote
  // block in place; disabling the host removes the block and CA.
  manager.reconcile({settings: {remoteSsh: {hosts: ['gpu'], port: 18700}}, proxy: null});
  const waiting = manager.readState();
  assert.equal(waiting.hosts.gpu.status, 'waiting');
  assert.equal(sshCalls.length, 2);
  manager.reconcile({settings: {remoteSsh: {hosts: [], port: 18700}}, proxy: null});
  await tick();
  assert.equal(sshCalls.length, 3);
  assert.match(sshCalls[2].script, /rmdir "\$HOME\/\.magpie-cursor-bridge"/);
  const cleaned = manager.readState();
  assert.equal(cleaned.hosts.gpu, undefined);
  manager.shutdown();
});

test('manager handles tunnel failures, resync requests, and clears stale cleanup errors', async (t) => {
  const {root} = workspace(t);
  fs.mkdirSync(path.join(root, 'data', 'ca'), {recursive: true});
  fs.writeFileSync(path.join(root, 'data', 'ca', 'ca.crt'), 'CA-CERT');
  const {spawnProcess, calls, children} = fakeSpawn();
  const sshCalls = [];
  let allowSync = true;
  let clock = 1000;
  const manager = createRemoteSshManager({
    root,
    caFile: path.join(root, 'data', 'ca', 'ca.crt'),
    findSsh: () => '/usr/bin/ssh',
    spawnProcess,
    runSsh: async (call) => {
      sshCalls.push(call);
      if (!allowSync) {
        return {code: 255, stdout: '', stderr: 'Permission denied (publickey).'};
      }
      return {code: 0, stdout: '', stderr: ''};
    },
    now: () => clock
  });
  const settings = {remoteSsh: {hosts: ['gpu'], port: 18672}};
  manager.reconcile({settings, proxy: 'http://127.0.0.1:18671'});
  children[0].emit('spawn');
  children[0].stderr.write('Permission denied (publickey).\n');
  children[0].emit('exit', 255, null);
  let state = manager.readState();
  assert.equal(state.hosts.gpu.status, 'error');
  assert.match(state.hosts.gpu.tunnelError, /Permission denied/);
  manager.reconcile({settings, proxy: 'http://127.0.0.1:18671'});
  assert.equal(calls.length, 1, 'retry is delayed by backoff');
  clock += 6000;
  manager.reconcile({settings, proxy: 'http://127.0.0.1:18671'});
  assert.equal(calls.length, 2);
  children[1].emit('spawn');
  await tick();
  state = manager.readState();
  assert.equal(state.hosts.gpu.status, 'running');

  // A resync request rewrites the remote profile even when the CA hash is
  // unchanged.
  fs.writeFileSync(path.join(root, 'remote-ssh-request.json'), JSON.stringify({action: 'resync', host: 'gpu'}));
  manager.reconcile({settings, proxy: 'http://127.0.0.1:18671'});
  await tick();
  assert.equal(sshCalls.length, 2);

  // A failing sync is reported and retried later; disabling still attempts
  // cleanup, and re-enabling clears the stale cleanup error.
  allowSync = false;
  manager.reconcile({settings: {remoteSsh: {hosts: ['gpu'], port: 18700}}, proxy: 'http://127.0.0.1:18671'});
  await tick();
  state = manager.readState();
  assert.equal(state.hosts.gpu.syncStatus, 'error');
  assert.match(state.hosts.gpu.syncError, /Permission denied/);
  manager.reconcile({settings: {remoteSsh: {hosts: [], port: 18700}}, proxy: 'http://127.0.0.1:18671'});
  await tick();
  state = manager.readState();
  assert.match(state.hosts.gpu.cleanupError, /Permission denied/);
  allowSync = true;
  manager.reconcile({settings: {remoteSsh: {hosts: ['gpu'], port: 18700}}, proxy: 'http://127.0.0.1:18671'});
  await tick();
  state = manager.readState();
  assert.equal(state.hosts.gpu.cleanupError, null);
  manager.shutdown();
});

test('manager reports a missing CA and waits for the bridge proxy before tunneling', async (t) => {
  const {root} = workspace(t);
  const {spawnProcess, calls} = fakeSpawn();
  const sshCalls = [];
  const manager = createRemoteSshManager({
    root,
    caFile: path.join(root, 'data', 'ca', 'ca.crt'),
    findSsh: () => '/usr/bin/ssh',
    spawnProcess,
    runSsh: async (call) => { sshCalls.push(call); return {code: 0, stdout: '', stderr: ''}; }
  });
  const settings = {remoteSsh: {hosts: ['gpu'], port: 18672}};
  manager.reconcile({settings, proxy: null});
  assert.equal(calls.length, 0);
  assert.equal(sshCalls.length, 0);
  let state = manager.readState();
  assert.equal(state.hosts.gpu.status, 'waiting');
  assert.match(state.hosts.gpu.syncError, /CA 证书/);
  fs.mkdirSync(path.join(root, 'data', 'ca'), {recursive: true});
  fs.writeFileSync(path.join(root, 'data', 'ca', 'ca.crt'), 'CA-CERT');
  manager.reconcile({settings, proxy: 'http://127.0.0.1:18671'});
  assert.equal(calls.length, 1);
  assert.equal(sshCalls.length, 1);
  manager.shutdown();
});

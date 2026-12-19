import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {execFileSync, spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createControlServer, createTtlCache, paths, readConnection, resetBridge, parseBridgeProcesses, readUpdateState, stopBridge} from '../control/server.js';
import {HOOK_BEGIN, envFileFor} from '../lib/cursor-agent.js';
import {BLOCK_BEGIN, BLOCK_END} from '../lib/grok-cli.js';
import platformModule from '../lib/platform.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SQLITE = platformModule.current.sqlite3();

function fakeHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-control-'));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  // pathsFor() reads %APPDATA% on Windows, so point the environment at the
  // temporary home as well; CURSOR_BRIDGE_HOME alone is not enough there.
  const env = {};
  for (const key of ['APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME']) env[key] = process.env[key];
  if (process.platform === 'win32') {
    process.env.APPDATA = path.join(home, 'AppData', 'Roaming');
    process.env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
  } else {
    process.env.XDG_CONFIG_HOME = path.join(home, 'xdg-config');
    process.env.XDG_DATA_HOME = path.join(home, 'xdg-data');
  }
  t.after(() => {
    for (const key of Object.keys(env)) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
  });
  const root = platformModule.pathsFor(home).config;
  fs.mkdirSync(root, {recursive: true});
  fs.writeFileSync(path.join(root, 'installation.json'), JSON.stringify({
    version: '9.9.9', release: '/tmp/bridge-release', installed: '2026-01-01T00:00:00.000Z'
  }));
  fs.writeFileSync(path.join(root, 'status.json'), JSON.stringify({
    version: '9.9.9', state: 'connected', model: 'group/opus', models: 4,
    proxy: 'http://127.0.0.1:58160', backend: 'http://127.0.0.1:53902',
    pid: process.pid, updated: '2026-01-01T00:00:01.000Z'
  }));
  fs.writeFileSync(path.join(root, 'connection.json'), JSON.stringify({
    enabled: true, gateway: 'http://127.0.0.1:3425/v1', key: 'secret-gateway-key',
    model: 'group/opus', models: [{id: 'group/opus'}]
  }));
  return home;
}

function request(port, {method = 'GET', path: pathname = '/', headers = {}, body} = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, path: pathname, method, headers}, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({status: res.statusCode, headers: res.headers, body: data}));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

// Cleanup is a detached worker: the POST only accepts the job, so tests (and
// the console) follow /api/status until the worker publishes its final state.
async function waitCleanup(port, headers, timeout = 20000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const data = JSON.parse((await request(port, {path: '/api/status', headers})).body);
    if (data.cleanup?.finishedAt) return data.cleanup;
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  return null;
}

test('connection lookup skips missing and malformed candidates', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-connection-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const missing = path.join(dir, 'missing.json');
  const broken = path.join(dir, 'broken.json');
  const valid = path.join(dir, 'valid.json');
  fs.writeFileSync(broken, '{');
  fs.writeFileSync(valid, JSON.stringify({enabled: true, model: 'group/opus'}));
  assert.deepEqual(readConnection([missing, broken, valid]), {enabled: true, model: 'group/opus'});
  assert.equal(readConnection([missing, broken]), null);
});

// Magpie opens plugin pages in a sandbox="allow-scripts" frame. Without
// allow-forms the browser skips form submission entirely — the submit event
// never fires — so a type="submit" button silently does nothing inside the
// real console even though the same page works in a normal browser tab.
test('console save button does not depend on form submission', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'control/ui.html'), 'utf8');
  const button = html.match(/<button[^>]*id="saveSettings"[^>]*>/)?.[0] || '';
  assert.match(button, /type="button"/);
  assert.doesNotMatch(html, /type="submit"/);
  const ui = fs.readFileSync(path.join(repoRoot, 'control/ui.js'), 'utf8');
  assert.match(ui, /\$\('saveSettings'\)\.addEventListener\('click', saveSettings\)/);
  assert.match(ui, /\$\('settingsForm'\)\.addEventListener\('submit', saveSettings\)/);
});

// Magpie opens plugin pages in a sandboxed frame whose navigation to
// 127.0.0.1 turns it into a cross-origin OOPIF on Windows; history.back()
// then requests wails.localhost over the network and fails. The port button
// must explain how to change controlPort in Magpie instead of navigating.
test('port settings button explains the port in-page instead of going back', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'control/ui.html'), 'utf8');
  const ui = fs.readFileSync(path.join(repoRoot, 'control/ui.js'), 'utf8');
  assert.match(html, /<dialog id="portDialog" class="store-dialog store-confirm-dialog port-dialog">/);
  for (const id of ['portDialogCurrent', 'portDialogEmbedded', 'portDialogStandalone', 'portDialogClose', 'portDialogOk']) {
    assert.match(html, new RegExp(`id="${id}"`), `port dialog field: ${id}`);
  }
  assert.match(html, /controlPort/);
  assert.doesNotMatch(ui, /history\.back\(\)\s*;/);
  assert.match(ui, /\$\('back'\)\.addEventListener\('click'/);
  assert.match(ui, /\$\('portDialog'\)/);
  assert.match(ui, /\.showModal\(\)/);
});

// magpie web proxies the page's local service under the plugin page token
// (/_magpie/plugin/<token>/_magpie/service/); API calls and the boot page's
// navigation must follow that address when magpie.service is present.
test('console boot and API paths support the proxied magpie.service address', () => {
  const boot = fs.readFileSync(path.join(repoRoot, 'ui/console-page.js'), 'utf8');
  assert.match(boot, /magpie\?\.service/);
  assert.match(boot, /service \|\| `http:\/\/127\.0\.0\.1:\$\{port\}\/`/);
  const ui = fs.readFileSync(path.join(repoRoot, 'control/ui.js'), 'utf8');
  assert.match(ui, /\/_magpie\/service\//);
  assert.match(ui, /fetch\(apiPath\(pathname\)/);
});

test('console overview groups its fields and shows the engine version', () => {
  const ui = fs.readFileSync(path.join(repoRoot, 'control/ui.js'), 'utf8');
  const html = fs.readFileSync(path.join(repoRoot, 'control/ui.html'), 'utf8');
  assert.match(html, /<section class="grid" id="overview"/);
  for (const group of ['运行状态', '连接与模型', '版本与环境']) {
    assert.ok(ui.includes(`overviewSection('${group}'`), `overview group: ${group}`);
  }
  assert.match(ui, /item\('引擎版本', engineVersion/);
  // Long endpoint URLs stay readable: the protocol prefix is hidden and the
  // full URL stays in the hover title.
  assert.match(ui, /function endpointText/);
  assert.match(ui, /item\('代理端口', endpointText\(runtime\?\.proxy\)/);
});

test('protocol selector explains dynamic switching and syncs external changes', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'control/ui.html'), 'utf8');
  const tip = html.match(/请求协议选择<span[^>]*data-tip="([^"]+)"/)?.[1] || '';
  assert.match(tip, /无需手动重启 Grok Build/);
  assert.doesNotMatch(tip, /请完全退出并重启/);
  const ui = fs.readFileSync(path.join(repoRoot, 'control/ui.js'), 'utf8');
  assert.match(ui, /httpProtocolDirty/);
  assert.match(ui, /select\.value !== savedSettings\.httpProtocol/);
  assert.doesNotMatch(ui, /请求协议选择已变更[^\n]*请完全退出并重启 Grok Build/);
});

test('control console serves a tokenised page and guards /api', async (t) => {
  const home = fakeHome(t);
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });
  const logs = [];
  const {server, port} = await createControlServer({repoRoot, port: 0, log: (line) => logs.push(line)});
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const health = await request(port, {path: '/healthz'});
  assert.equal(health.status, 200);
  assert.deepEqual(JSON.parse(health.body), {ok: true, port});

  const page = await request(port, {path: '/', headers: {'user-agent': 'Mozilla/5.0 Edg/159.0.4402.55'}});
  assert.equal(page.status, 200);
  assert.ok(logs.some((line) => /console page requested/.test(line) && line.includes('Edg/159.0.4402.55')), 'console page access is logged with the UA');
  assert.match(page.headers['content-security-policy'], /script-src 'self' http:\/\/127\.0\.0\.1:/);
  assert.match(page.headers['content-security-policy'], /connect-src 'self' http:\/\/127\.0\.0\.1:/);
  assert.doesNotMatch(page.body, /__CONTROL_TOKEN__|__CONTROL_PORT__/);
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)?.[1];
  assert.ok(token, 'token is inlined into the page');
  assert.equal((await request(port, {path: '/ui.js'})).status, 200);
  assert.match(page.body, /id="github"/);
  assert.match(page.body, /window\.__BRIDGE_REPO__="https:\/\/github\.com\//);
  assert.doesNotMatch(page.body, /__REPO_URL__/);

  const missing = await request(port, {path: '/api/status'});
  assert.equal(missing.status, 403);

  const ok = await request(port, {path: '/api/status', headers: {'x-magpiebridge-token': token}});
  assert.equal(ok.status, 200);
  const overview = JSON.parse(ok.body).overview;
  assert.equal(overview.version, '9.9.9');
  assert.equal(overview.runtime.state, 'connected');
  assert.equal(overview.connection.gateway, 'http://127.0.0.1:3425/v1');
  assert.equal(overview.engine.version, JSON.parse(fs.readFileSync(path.join(repoRoot, 'integrity.json'), 'utf8')).engineVersion);
  assert.doesNotMatch(ok.body, /secret-gateway-key/);

  const evilHost = await request(port, {path: '/api/status', headers: {'x-magpiebridge-token': token, host: 'evil.example'}});
  assert.equal(evilHost.status, 421);
  const evilOrigin = await request(port, {path: '/api/status', headers: {'x-magpiebridge-token': token, origin: 'http://evil.example'}});
  assert.equal(evilOrigin.status, 403);

  const preflight = await request(port, {method: 'OPTIONS', path: '/api/status', headers: {origin: 'null'}});
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers['access-control-allow-origin'], 'null');
  assert.match(preflight.headers['access-control-allow-headers'], /x-magpiebridge-token/);
});

test('console lists Magpie models and connects the agent in one click', async (t) => {
  const home = fakeHome(t);
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });
  // Magpie publishes its loopback gateway in gateway.json; the console reads
  // the catalogue from there so the model picker works before connecting.
  const magpieDir = platformModule.magpieConfigDirFor(home);
  fs.mkdirSync(magpieDir, {recursive: true});
  const gateway = http.createServer((req, res) => {
    res.writeHead(200, {'content-type': 'application/json'});
    if (req.url.endsWith('/chat/completions')) {
      res.end(JSON.stringify({choices: [{message: {content: 'BRIDGE_OK'}}]}));
      return;
    }
    res.end(JSON.stringify({data: [
      {id: 'group/opus', magpie_label: 'Opus · Group', display_name: 'Opus'},
      {id: 'group/sonnet', display_name: 'Sonnet'}
    ]}));
  });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => gateway.close(resolve)));
  fs.writeFileSync(path.join(magpieDir, 'gateway.json'), JSON.stringify({addr: `127.0.0.1:${gateway.address().port}`}));

  const p = paths(repoRoot);
  fs.mkdirSync(path.dirname(p.supervisorPid), {recursive: true});
  fs.writeFileSync(p.supervisorPid, String(process.pid));

  const connectAgent = async (model) => {
    // Linux keeps the XDG root for state while Magpie writes connection.json
    // under ~/.config, so the two directories are distinct in this fixture.
    fs.mkdirSync(path.dirname(p.connections[0]), {recursive: true});
    fs.writeFileSync(p.connections[0], JSON.stringify({
      enabled: true, gateway: `http://127.0.0.1:${gateway.address().port}/v1`, key: 'secret',
      model, models: [{id: model}]
    }));
    fs.writeFileSync(p.status, JSON.stringify({
      version: '9.9.9', state: 'connected', mode: 'default', engineMode: 'default',
      model, models: 1, pid: process.pid, updated: new Date().toISOString()
    }));
  };
  const {server, port} = await createControlServer({repoRoot, port: 0, log: () => {}, connectAgent});
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token};

  const catalogue = JSON.parse((await request(port, {path: '/api/agent/models', headers})).body);
  assert.equal(catalogue.ok, true);
  assert.deepEqual(catalogue.models, [
    {id: 'group/opus', name: 'Opus · Group'},
    {id: 'group/sonnet', name: 'Sonnet'}
  ]);

  const connected = JSON.parse((await request(port, {
    method: 'POST', path: '/api/agent/connect', headers: {...headers, 'content-type': 'application/json'},
    body: JSON.stringify({model: 'group/opus'})
  })).body);
  assert.equal(connected.ok, true, JSON.stringify(connected));
  assert.equal(connected.overview.connection.model, 'group/opus');
  assert.equal(connected.overview.engine.alive, true);

  const tested = JSON.parse((await request(port, {
    method: 'POST', path: '/api/agent/test', headers: {...headers, 'content-type': 'application/json'},
    body: JSON.stringify({model: 'group/opus'})
  })).body);
  assert.equal(tested.ok, true, JSON.stringify(tested));
  assert.equal(tested.text, 'BRIDGE_OK');
  assert.ok(tested.latencyMs >= 0);

  const unknown = await request(port, {
    method: 'POST', path: '/api/agent/connect', headers: {...headers, 'content-type': 'application/json'},
    body: JSON.stringify({model: 'group/missing'})
  });
  assert.equal(unknown.status, 400);
});

test('console reveals which catalogue models the agent is connected to', async (t) => {
  const home = fakeHome(t);
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });
  const magpieDir = platformModule.magpieConfigDirFor(home);
  fs.mkdirSync(magpieDir, {recursive: true});
  const gateway = http.createServer((req, res) => {
    // The open call backs the full catalogue editor; the keyed call returns
    // only the models Magpie picked for this agent, exactly like the supervisor.
    const picked = req.headers.authorization === 'Bearer secret';
    res.writeHead(200, {'content-type': 'application/json'});
    res.end(JSON.stringify({data: picked
      ? [{id: 'group/opus', magpie_label: 'Opus · Group'}]
      : [
          {id: 'group/opus', magpie_label: 'Opus · Group'},
          {id: 'group/sonnet', display_name: 'Sonnet'}
        ]}));
  });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => gateway.close(resolve)));
  fs.writeFileSync(path.join(magpieDir, 'gateway.json'), JSON.stringify({addr: `127.0.0.1:${gateway.address().port}`}));

  const p = paths(repoRoot);
  const connection = {
    enabled: true, gateway: `http://127.0.0.1:${gateway.address().port}/v1`, key: 'secret',
    model: 'group/opus', models: [{id: 'group/opus'}]
  };
  fs.mkdirSync(path.dirname(p.connections[0]), {recursive: true});
  fs.writeFileSync(p.connections[0], JSON.stringify(connection));

  const {server, port} = await createControlServer({repoRoot, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token};

  const catalogue = JSON.parse((await request(port, {path: '/api/agent/models', headers})).body);
  assert.equal(catalogue.ok, true);
  assert.deepEqual(catalogue.models.map((model) => model.id), ['group/opus', 'group/sonnet']);
  assert.deepEqual(catalogue.connected, ['group/opus']);

  // No active connection: no connected subset to compare against.
  fs.writeFileSync(p.connections[0], JSON.stringify({...connection, enabled: false}));
  const idle = JSON.parse((await request(port, {path: '/api/agent/models', headers})).body);
  assert.equal(idle.connected, null);
});

test('logs are redacted and diagnostics omit gateway credentials', async (t) => {
  const home = fakeHome(t);
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });
  const root = platformModule.pathsFor(home).config;
  fs.writeFileSync(path.join(root, 'engine.log'), 'Authorization: Bearer supersecret\nready\n');
  fs.writeFileSync(path.join(root, 'supervisor.log'), 'EADDRINUSE: port in use\n');
  fs.writeFileSync(path.join(root, 'retention.json'), JSON.stringify({
    at: '2026-01-01T00:00:00.000Z', calls: 2, traces: 1, sessions: 0
  }));
  const {server, port} = await createControlServer({repoRoot, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token};

  const logs = JSON.parse((await request(port, {path: '/api/logs?name=engine&tail=10', headers})).body);
  assert.equal(logs.ok, true);
  assert.doesNotMatch(logs.text, /supersecret/);
  assert.match(logs.text, /\[redacted\]/);

  const diagnostics = JSON.parse((await request(port, {path: '/api/diagnostics', headers})).body);
  assert.equal(diagnostics.ok, true);
  assert.doesNotMatch(JSON.stringify(diagnostics), /secret-gateway-key/);
  assert.equal(diagnostics.retention.calls, 2);
  assert.match(diagnostics.logs.engine.text, /\[redacted\]/);
  assert.ok(diagnostics.hints.some((hint) => hint.id === 'port'));

  const exported = JSON.parse((await request(port, {method: 'POST', path: '/api/diagnostics', headers})).body);
  assert.equal(exported.ok, true);
  assert.ok(exported.file.startsWith(path.join(root, 'data', 'diagnostics')));
  assert.ok(fs.existsSync(exported.file));
  assert.doesNotMatch(fs.readFileSync(exported.file, 'utf8'), /secret-gateway-key/);
});

test('control settings validate and are written to the bridge root', async (t) => {
  const home = fakeHome(t);
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });
  const {server, port} = await createControlServer({repoRoot, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};

  const bad = await request(port, {method: 'POST', path: '/api/settings', headers, body: JSON.stringify({refreshSeconds: 1})});
  assert.equal(bad.status, 400);
  assert.match(bad.body, /5–300/);

  const badMode = await request(port, {method: 'POST', path: '/api/settings', headers, body: JSON.stringify({runMode: 'turbo'})});
  assert.equal(badMode.status, 400);
  assert.match(badMode.body, /default 或 lite/);

  const badSubagentMode = await request(port, {method: 'POST', path: '/api/settings', headers, body: JSON.stringify({subagentMode: 'parallel'})});
  assert.equal(badSubagentMode.status, 400);
  assert.match(badSubagentMode.body, /async 或 sync/);

  const badOrca = await request(port, {method: 'POST', path: '/api/settings', headers, body: JSON.stringify({orcaTakeover: 'sometimes'})});
  assert.equal(badOrca.status, 400);
  assert.match(badOrca.body, /接管 Orca 需为 on 或 off/);

  const badProtocol = await request(port, {method: 'POST', path: '/api/settings', headers, body: JSON.stringify({httpProtocol: 'http3'})});
  assert.equal(badProtocol.status, 400);
  assert.match(badProtocol.body, /请求协议选择需为/);

  const badName = await request(port, {method: 'POST', path: '/api/settings', headers, body: JSON.stringify({modelNames: {'group/opus': 'x'.repeat(81)}})});
  assert.equal(badName.status, 400);
  assert.match(badName.body, /80 个字符/);

  const badAutoReview = await request(port, {method: 'POST', path: '/api/settings', headers, body: JSON.stringify({autoReview: {mode: 'magpie'}})});
  assert.equal(badAutoReview.status, 400);
  assert.match(badAutoReview.body, /必须指定模型/);

  const expected = {runMode: 'lite', memoryLimitMB: 1024, subagentMode: 'sync', orcaTakeover: 'off', grokTakeover: 'on', showOfficialModels: false, httpProtocol: 'auto', refreshSeconds: 20, gatewayGraceSeconds: 90, logLimitMB: 6, tracesRetentionDays: 14, sessionsRetentionDays: 30, modelNames: {'group/opus': 'Opus 4.5'}, modelOrder: ['group/sonnet', 'group/opus'], modelHidden: ['group/sonnet'], modelEndpoints: {'group/opus': 'chat'}, agentReview: {mode: 'official', model: '', budget: 'standard', instructions: ''}, autoReview: {mode: 'official', model: ''}, remoteSsh: {hosts: [], port: 18672}};
  const good = await request(port, {method: 'POST', path: '/api/settings', headers, body: JSON.stringify(expected)});
  assert.equal(good.status, 200);
  assert.deepEqual(JSON.parse(good.body).settings, expected);
  const file = paths(repoRoot).settings;
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), expected);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  // The model form and the run-parameter form post disjoint fields; a partial
  // save must preserve everything owned by the other form.
  const partial = await request(port, {method: 'POST', path: '/api/settings', headers, body: JSON.stringify({refreshSeconds: 25})});
  assert.equal(partial.status, 200);
  const merged = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(merged.refreshSeconds, 25);
  assert.equal(merged.tracesRetentionDays, expected.tracesRetentionDays);
  assert.deepEqual(merged.modelNames, expected.modelNames);
  assert.deepEqual(merged.modelHidden, expected.modelHidden);
  assert.deepEqual(merged.modelEndpoints, expected.modelEndpoints);

  const protocol = await request(port, {method: 'POST', path: '/api/settings', headers, body: JSON.stringify({httpProtocol: 'http2'})});
  assert.equal(protocol.status, 200);
  assert.equal(JSON.parse(protocol.body).settings.httpProtocol, 'http2');
  const savedProtocol = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(savedProtocol.httpProtocol, 'http2');
  assert.equal(savedProtocol.refreshSeconds, 25, 'unrelated settings survive a protocol-only save');

  const autoReview = await request(port, {method: 'POST', path: '/api/settings', headers, body: JSON.stringify({autoReview: {mode: 'magpie', model: 'group/opus'}})});
  assert.equal(autoReview.status, 200);
  assert.deepEqual(JSON.parse(autoReview.body).settings.autoReview, {mode: 'magpie', model: 'group/opus'});
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).refreshSeconds, 25, 'unrelated settings survive an Auto-Review-only save');
});

test('remote ssh endpoints list hosts, save intent and request resync', async (t) => {
  const home = fakeHome(t);
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });
  fs.mkdirSync(path.join(home, '.ssh'), {recursive: true});
  fs.writeFileSync(path.join(home, '.ssh', 'config'), 'Host gpu-box\n  HostName 10.0.0.9\n');
  const logs = [];
  const {server, port} = await createControlServer({repoRoot, port: 0, log: (line) => logs.push(line)});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};

  const initial = JSON.parse((await request(port, {path: '/api/remote-ssh', headers})).body);
  assert.equal(initial.ok, true);
  assert.deepEqual(initial.settings, {hosts: [], port: 18672});
  assert.equal(initial.proxy, 'http://127.0.0.1:58160');
  const host = initial.hosts.find((entry) => entry.name === 'gpu-box');
  assert.ok(host, 'ssh config host is listed');
  assert.equal(host.enabled, false);
  assert.deepEqual(host.sources, ['ssh-config']);

  const enabled = await request(port, {method: 'POST', path: '/api/remote-ssh', headers, body: JSON.stringify({action: 'enable', host: 'gpu-box'})});
  assert.equal(enabled.status, 200);
  assert.deepEqual(JSON.parse(enabled.body).settings.hosts, ['gpu-box']);
  const afterEnable = JSON.parse((await request(port, {path: '/api/remote-ssh', headers})).body);
  assert.equal(afterEnable.hosts.find((entry) => entry.name === 'gpu-box').enabled, true);

  const badPort = await request(port, {method: 'POST', path: '/api/remote-ssh', headers, body: JSON.stringify({action: 'set-port', port: 80})});
  assert.equal(badPort.status, 400);
  const portSaved = await request(port, {method: 'POST', path: '/api/remote-ssh', headers, body: JSON.stringify({action: 'set-port', port: 18700})});
  assert.equal(portSaved.status, 200);
  assert.equal(JSON.parse(portSaved.body).settings.port, 18700);

  const resync = await request(port, {method: 'POST', path: '/api/remote-ssh', headers, body: JSON.stringify({action: 'resync', host: 'gpu-box'})});
  assert.equal(resync.status, 200);
  const requestFile = path.join(paths(repoRoot).root, 'remote-ssh-request.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(requestFile, 'utf8')).action, 'resync');
  assert.equal(JSON.parse(fs.readFileSync(requestFile, 'utf8')).host, 'gpu-box');

  const badHost = await request(port, {method: 'POST', path: '/api/remote-ssh', headers, body: JSON.stringify({action: 'enable', host: '-bad'})});
  assert.equal(badHost.status, 400);

  const disabled = await request(port, {method: 'POST', path: '/api/remote-ssh', headers, body: JSON.stringify({action: 'disable', host: 'gpu-box'})});
  assert.equal(disabled.status, 200);
  assert.deepEqual(JSON.parse(disabled.body).settings.hosts, []);
  const saved = JSON.parse(fs.readFileSync(paths(repoRoot).settings, 'utf8'));
  assert.deepEqual(saved.remoteSsh, {hosts: [], port: 18700});
  assert.ok(logs.some((line) => line.includes('remote ssh enable: gpu-box')));
});

test('console includes the remote-ssh card and polling hooks', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'control/ui.html'), 'utf8');
  const ui = fs.readFileSync(path.join(repoRoot, 'control/ui.js'), 'utf8');
  for (const id of ['remoteSshCard', 'remoteSshSummary', 'remoteSshHosts', 'remoteSshPort', 'saveRemoteSshPort', 'refreshRemoteSsh']) {
    assert.match(html, new RegExp(`id="${id}"`), `remote ssh element: ${id}`);
  }
  assert.match(ui, /\/api\/remote-ssh/);
  assert.match(ui, /loadRemoteSsh\(\)/);
  assert.match(ui, /changeRemoteSsh\(/);
});

test('update check forces past the cache', async (t) => {
  const home = fakeHome(t);
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });

  const realFetch = global.fetch;
  let tag = 'v0.2.48';
  let calls = 0;
  global.fetch = async () => {
    calls += 1;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        tag_name: tag,
        html_url: `https://github.com/kingchen95272025/magpie-agent-cursor-bridge-enhanced/releases/tag/${tag}`,
        name: tag,
        published_at: '2026-12-02T00:00:00Z'
      })
    };
  };
  t.after(() => { global.fetch = realFetch; });

  const {server, port} = await createControlServer({repoRoot, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token};

  const first = JSON.parse((await request(port, {path: '/api/update', headers})).body);
  assert.equal(first.ok, true);
  assert.equal(first.latest, '0.2.48');
  assert.equal(first.current, '9.9.9');

  // The plain GET keeps its ten-minute answer...
  tag = 'v0.2.49';
  const cached = JSON.parse((await request(port, {path: '/api/update', headers})).body);
  assert.equal(cached.latest, '0.2.48');
  assert.equal(calls, 1);

  // ...while the button's forced check asks GitHub again.
  const forced = JSON.parse((await request(port, {path: '/api/update?force=1', headers})).body);
  assert.equal(forced.latest, '0.2.49');
  assert.equal(calls, 2);

  // A second forced check within seconds reuses that answer, so a held-down
  // button cannot spend GitHub's unauthenticated quota.
  const held = JSON.parse((await request(port, {path: '/api/update?force=1', headers})).body);
  assert.equal(held.latest, '0.2.49');
  assert.equal(calls, 2);
});

test('update check falls back to the release redirect when the API is rate-limited', async (t) => {
  const home = fakeHome(t);
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });

  const realFetch = global.fetch;
  const tagUrl = 'https://github.com/kingchen95272025/magpie-agent-cursor-bridge-enhanced/releases/tag/v0.2.48';
  global.fetch = async (url, options = {}) => {
    if (String(url).startsWith('https://api.github.com/')) {
      return {ok: false, status: 403, json: async () => ({message: 'API rate limit exceeded'})};
    }
    assert.equal(options.method, 'HEAD');
    return {ok: true, status: 200, url: tagUrl};
  };
  t.after(() => { global.fetch = realFetch; });

  const {server, port} = await createControlServer({repoRoot, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const data = JSON.parse((await request(port, {
    path: '/api/update?force=1',
    headers: {'x-magpiebridge-token': token}
  })).body);
  assert.equal(data.ok, true);
  assert.equal(data.latest, '0.2.48');
  assert.equal(data.latestTag, 'v0.2.48');
  assert.equal(data.url, tagUrl);
});

test('ttl cache serves hits until the clock passes the ttl', () => {
  let clock = 1000;
  let calls = 0;
  const cache = createTtlCache({ttl: 8000, now: () => clock});
  const probe = () => { calls += 1; return calls; };
  assert.equal(cache.get('a', probe), 1);
  assert.equal(cache.get('a', probe), 1);
  assert.equal(calls, 1);
  assert.equal(cache.get('b', probe), 2, 'a different key probes independently');
  clock += 7999;
  assert.equal(cache.get('a', probe), 1);
  assert.equal(calls, 2);
  clock += 1;
  assert.equal(cache.get('a', probe), 3, 'the entry expires exactly at the ttl');
  assert.equal(calls, 3);
  cache.clear();
  assert.equal(cache.get('a', probe), 4);
  assert.equal(calls, 4);
});

test('status panels reuse probes within the ttl and invalidate after an action', async (t) => {
  const home = fakeHome(t);
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });

  let clock = 1000;
  const calls = {grok: 0, agent: 0, agentsWindow: 0, orca: 0};
  const statusProbes = {
    grok: () => { calls.grok += 1; return {installed: false, version: null}; },
    agent: () => { calls.agent += 1; return {installed: false, version: null}; },
    agentsWindow: () => { calls.agentsWindow += 1; return {supported: true, health: 'daemon-stopped'}; },
    orca: () => { calls.orca += 1; return {supported: true, installed: false}; }
  };
  const {server, port} = await createControlServer({
    repoRoot, port: 0, log: () => {}, now: () => clock, statusProbes
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token};
  const jsonHeaders = {...headers, 'content-type': 'application/json'};

  const grokFirst = JSON.parse((await request(port, {path: '/api/grok-cli', headers})).body);
  const grokSecond = JSON.parse((await request(port, {path: '/api/grok-cli', headers})).body);
  assert.equal(grokFirst.ok, true);
  assert.equal(grokFirst.grok.takeover, 'on');
  assert.deepEqual(grokSecond, grokFirst);
  assert.equal(calls.grok, 1, 'the second GET must not run the grok probe');

  const agentFirst = JSON.parse((await request(port, {path: '/api/cursor-agent', headers})).body);
  const agentSecond = JSON.parse((await request(port, {path: '/api/cursor-agent', headers})).body);
  assert.equal(agentFirst.ok, true);
  assert.equal(agentFirst.agent.installed, false);
  assert.equal(agentFirst.agentsWindow.health, 'daemon-stopped');
  assert.equal(agentFirst.orca.installed, false);
  assert.deepEqual(agentSecond, agentFirst);
  assert.deepEqual(calls, {grok: 1, agent: 1, agentsWindow: 1, orca: 1},
    'the second panel load must not run any cursor-agent probe');

  // A refused action must not throw away the cached answer.
  const rejectedGrok = await request(port, {
    method: 'POST', path: '/api/grok-cli', headers: jsonHeaders,
    body: JSON.stringify({action: 'unknown'})
  });
  const rejectedAgent = await request(port, {
    method: 'POST', path: '/api/cursor-agent', headers: jsonHeaders,
    body: JSON.stringify({action: 'unknown'})
  });
  assert.equal(rejectedGrok.status, 400);
  assert.equal(rejectedAgent.status, 400);
  await request(port, {path: '/api/grok-cli', headers});
  await request(port, {path: '/api/cursor-agent', headers});
  assert.deepEqual(calls, {grok: 1, agent: 1, agentsWindow: 1, orca: 1},
    'a refused action keeps the cache');

  clock += 60_000;
  await request(port, {path: '/api/grok-cli', headers});
  await request(port, {path: '/api/cursor-agent', headers});
  assert.deepEqual(calls, {grok: 2, agent: 2, agentsWindow: 2, orca: 2}, 'expired entries probe again');

  // A successful action drops only its own group; the other panel keeps its hit.
  const installed = await request(port, {
    method: 'POST', path: '/api/grok-cli', headers: jsonHeaders,
    body: JSON.stringify({action: 'install'})
  });
  assert.equal(installed.status, 200, installed.body);
  await request(port, {path: '/api/grok-cli', headers});
  await request(port, {path: '/api/cursor-agent', headers});
  assert.deepEqual(calls, {grok: 3, agent: 2, agentsWindow: 2, orca: 2},
    'POST /api/grok-cli clears only the grok cache');

  const entry = await request(port, {
    method: 'POST', path: '/api/cursor-agent', headers: jsonHeaders,
    body: JSON.stringify({action: 'entry-install'})
  });
  assert.equal(entry.status, 200, entry.body);
  await request(port, {path: '/api/grok-cli', headers});
  await request(port, {path: '/api/cursor-agent', headers});
  assert.deepEqual(calls, {grok: 3, agent: 3, agentsWindow: 3, orca: 3},
    'POST /api/cursor-agent clears only the cursor-agent cache');
});

test('update check reports every result in a modal, not the notice bar', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'control/ui.html'), 'utf8');
  const ui = fs.readFileSync(path.join(repoRoot, 'control/ui.js'), 'utf8');
  assert.match(html, /id="updateDialog"/);
  assert.match(html, /id="updateTitle"/);
  assert.match(html, /id="updateRun"[^>]*>立即升级并重启/);
  assert.doesNotMatch(html, /id="updateCard"/);
  assert.doesNotMatch(html, /id="updateCopy"/);
  assert.doesNotMatch(html, /id="updateChecked"/);
  assert.doesNotMatch(html, /id="updateMarket"/);
  assert.match(ui, /api\('\/api\/update\?force=1'\)/);
  assert.match(ui, /openUpdateDialog/);
  assert.doesNotMatch(ui, /copyUpdateCommand/);
  assert.doesNotMatch(ui, /updateChecked/);
  assert.doesNotMatch(ui, /market/);
});

test('hook install reports corrupt rc markers instead of claiming success', {skip: process.platform === 'win32'}, async (t) => {
  const home = fakeHome(t);
  const previousShell = process.env.SHELL;
  const previousZdotdir = process.env.ZDOTDIR;
  process.env.SHELL = '/bin/zsh';
  process.env.ZDOTDIR = home;
  t.after(() => {
    if (previousShell === undefined) delete process.env.SHELL;
    else process.env.SHELL = previousShell;
    if (previousZdotdir === undefined) delete process.env.ZDOTDIR;
    else process.env.ZDOTDIR = previousZdotdir;
  });
  const rc = path.join(home, '.zshrc');
  fs.writeFileSync(rc, `# user content\n${HOOK_BEGIN}\nuser notes without an end marker\n`);
  const {server, port} = await createControlServer({repoRoot, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};
  const response = await request(port, {
    method: 'POST',
    path: '/api/cursor-agent',
    headers,
    body: JSON.stringify({action: 'hook-install'})
  });
  assert.equal(response.status, 400);
  const body = JSON.parse(response.body);
  assert.equal(body.ok, false);
  assert.equal(body.reason, 'corrupt');
  assert.match(body.error, /损坏/);
  // The refusal must not append a second block or drop the user's line.
  const text = fs.readFileSync(rc, 'utf8');
  assert.match(text, /user notes without an end marker/);
  assert.equal(text.split(HOOK_BEGIN).length - 1, 1);
});

test('settings accept a full model list and reject oversized or malformed bodies', async (t) => {
  const home = fakeHome(t);
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });
  const {server, port} = await createControlServer({repoRoot, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};

  // 200 entries of 80 characters cross the default 16 KiB cap but stay well
  // inside the 256 KiB allowance the settings route now asks for.
  const modelNames = {};
  for (let index = 0; index < 200; index += 1) {
    modelNames[`group/model-${String(index).padStart(3, '0')}`] = 'x'.repeat(80);
  }
  const large = JSON.stringify({modelNames});
  assert.ok(Buffer.byteLength(large) > 16 * 1024, 'fixture must exceed the default limit');
  const saved = await request(port, {method: 'POST', path: '/api/settings', headers, body: large});
  assert.equal(saved.status, 200, saved.body);
  assert.equal(Object.keys(JSON.parse(saved.body).settings.modelNames).length, 200);

  // A literal `null` body is normalised to an empty merge, not a crash.
  const nullBody = await request(port, {method: 'POST', path: '/api/settings', headers, body: 'null'});
  assert.equal(nullBody.status, 200, nullBody.body);

  const huge = await request(port, {
    method: 'POST', path: '/api/settings', headers,
    body: JSON.stringify({modelNames: {}, padding: 'x'.repeat(300 * 1024)})
  });
  assert.equal(huge.status, 413);
  assert.match(JSON.parse(huge.body).error, /请求体过大/);

  const malformed = await request(port, {method: 'POST', path: '/api/settings', headers, body: '{"refreshSeconds":'});
  assert.equal(malformed.status, 400);
  assert.match(JSON.parse(malformed.body).error, /合法的 JSON/);
});

test('cursor-store write routes keep the readBody 413 and 400 statuses', async (t) => {
  const home = fakeHome(t);
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });
  const {server, port} = await createControlServer({repoRoot, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};

  for (const pathname of ['/api/cursor-store/delete', '/api/cursor-store/vacuum']) {
    const huge = await request(port, {
      method: 'POST', path: pathname, headers,
      body: JSON.stringify({confirm: true, padding: 'x'.repeat(20 * 1024)})
    });
    assert.equal(huge.status, 413, `${pathname}: ${huge.body}`);
    assert.match(JSON.parse(huge.body).error, /请求体过大/);

    const malformed = await request(port, {method: 'POST', path: pathname, headers, body: '{"confirm":'});
    assert.equal(malformed.status, 400, `${pathname}: ${malformed.body}`);
    assert.match(JSON.parse(malformed.body).error, /合法的 JSON/);
  }
});

test('cleanup is refused without an explicit confirmation', async (t) => {
  const home = fakeHome(t);
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });
  const {server, port} = await createControlServer({repoRoot, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};
  const denied = await request(port, {
    method: 'POST', path: '/api/database/cleanup', headers,
    body: JSON.stringify({scope: 'vacuum'})
  });
  assert.equal(denied.status, 400);
  assert.match(JSON.parse(denied.body).error, /显式确认/);
});

test('cleanup with confirmation reaches a temporary database', {skip: SQLITE ? false : '需要 sqlite3 可执行文件'}, async (t) => {
  const home = fakeHome(t);
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });
  const root = platformModule.pathsFor(home).config;
  // A dead pid keeps wasRunning false, so the route never stops a real bridge
  // or asks the user's service manager anything.
  fs.writeFileSync(path.join(root, 'status.json'), JSON.stringify({
    version: '9.9.9', state: 'stopped', pid: 2147483647, updated: new Date().toISOString()
  }));
  const dbPath = paths(repoRoot).database;
  fs.mkdirSync(path.dirname(dbPath), {recursive: true});
  execFileSync(SQLITE, [dbPath], {input: 'CREATE TABLE seed(id INTEGER);\nINSERT INTO seed VALUES (1);\n'});

  const {server, port} = await createControlServer({repoRoot, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};
  const response = await request(port, {
    method: 'POST', path: '/api/database/cleanup', headers,
    body: JSON.stringify({scope: 'vacuum', confirm: true})
  });
  assert.equal(response.status, 202, response.body);
  const accepted = JSON.parse(response.body);
  assert.equal(accepted.ok, true, response.body);
  assert.equal(accepted.accepted, true);
  const cleanup = await waitCleanup(port, headers);
  assert.ok(cleanup, 'the worker reported a final state');
  assert.equal(cleanup.ok, true, JSON.stringify(cleanup));
  assert.equal(cleanup.phase, 'done');
  assert.equal(cleanup.result.cleanup.scope, 'vacuum');
  assert.equal(cleanup.result.cleanup.vacuumed, true);
  assert.ok(fs.existsSync(dbPath));
});

test('cleanup worker refuses to run when a recorded bridge process cannot be terminated', {skip: SQLITE ? false : '需要 sqlite3 可执行文件'}, async (t) => {
  const home = fakeHome(t);
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });
  // An alive process whose command line does not carry the engine marker: the
  // killer refuses to signal it, and alive() is what records the refusal.
  const standIn = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {stdio: 'ignore'});
  t.after(() => { try { standIn.kill('SIGKILL'); } catch { /* already gone */ } });
  const root = platformModule.pathsFor(home).config;
  const statusFile = path.join(root, 'status.json');
  fs.writeFileSync(statusFile, JSON.stringify({
    version: '9.9.9', state: 'connected', model: 'group/opus', pid: standIn.pid, updated: new Date().toISOString()
  }));
  // The cleanup finally block restarts the bridge; a stub setup keeps the test
  // away from the real installer and the developer's own service.
  const fakeRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-control-repo-'));
  t.after(() => fs.rmSync(fakeRepo, {recursive: true, force: true}));
  fs.writeFileSync(path.join(fakeRepo, 'setup.command'), '#!/bin/sh\nexit 0\n', {mode: 0o755});
  fs.writeFileSync(path.join(fakeRepo, 'install.js'), 'process.exit(0);\n');
  // A real SQLite file proves the worker's stop guard skipped cleanDatabase
  // entirely: a plain missing file would also stay missing if it never ran.
  const dbPath = paths(fakeRepo).database;
  fs.mkdirSync(path.dirname(dbPath), {recursive: true});
  execFileSync(SQLITE, [dbPath], {input: 'CREATE TABLE seed(id INTEGER);\nINSERT INTO seed VALUES (1);\n'});
  const beforeBytes = fs.readFileSync(dbPath);
  const beforeInfo = fs.statSync(dbPath);

  const {server, port} = await createControlServer({repoRoot: fakeRepo, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};

  const accepted = await request(port, {
    method: 'POST', path: '/api/database/cleanup', headers,
    body: JSON.stringify({scope: 'vacuum', confirm: true})
  });
  assert.equal(accepted.status, 202, accepted.body);
  const result = await waitCleanup(port, headers);
  assert.ok(result, 'the worker reported a final state');
  assert.equal(result.ok, false);
  assert.match(result.error, /后台未能完全停止/);
  assert.ok(result.result.stopFailures.length > 0);
  assert.match(result.result.stopFailures.join('；'), /引擎进程/);
  assert.deepEqual(fs.readFileSync(dbPath), beforeBytes, 'no cleanup ran without a full stop');
  assert.equal(fs.statSync(dbPath).size, beforeInfo.size);
  assert.equal(fs.statSync(dbPath).mtimeMs, beforeInfo.mtimeMs, 'the database was not even opened for a rewrite');
  assert.equal(result.result.restart.ok, true, 'the worker still restarts the bridge');

  // The manual stop route must report the same failure and keep the previous
  // status instead of writing a reassuring "stopped" state.
  const stopped = await request(port, {
    method: 'POST', path: '/api/action', headers,
    body: JSON.stringify({action: 'stop'})
  });
  const stoppedBody = JSON.parse(stopped.body);
  assert.equal(stoppedBody.ok, false);
  assert.match(stoppedBody.error, /后台未能完全停止/);
  assert.ok(stoppedBody.stop.failures.length > 0);
  assert.equal(JSON.parse(fs.readFileSync(statusFile, 'utf8')).state, 'connected');
});

test('a cleanup worker that died without a result unlocks the console as stale', async (t) => {
  const home = fakeHome(t);
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });
  const dataDir = paths(repoRoot).data;
  fs.mkdirSync(dataDir, {recursive: true});
  // A recorded phase without finishedAt and with a dead pid: the worker was
  // killed (host quit, crash). It must not keep the console locked forever.
  fs.writeFileSync(path.join(dataDir, 'cleanup-status.json'), JSON.stringify({
    pid: 2147483647,
    scope: 'all',
    phase: 'vacuum',
    startedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:01:00.000Z',
    finishedAt: null,
    ok: null,
    error: '',
    result: null
  }));
  const {server, port} = await createControlServer({repoRoot, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};

  const status = JSON.parse((await request(port, {path: '/api/status', headers})).body);
  assert.equal(status.busy, null, 'a dead worker holds no lock');
  assert.equal(status.cleanup.stale, true);
  assert.equal(status.cleanup.ok, false);
  assert.match(status.cleanup.error, /清理进程已退出/);
});

test('busy state is visible on /api/status and later actions get a structured 409', async (t) => {
  const home = fakeHome(t);
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });
  const root = platformModule.pathsFor(home).config;
  // A dead pid makes the restart's stop step a clean no-op: this test is about
  // the observable lock, not process management.
  fs.writeFileSync(path.join(root, 'status.json'), JSON.stringify({
    version: '9.9.9', state: 'stopped', pid: 2147483647, updated: new Date().toISOString()
  }));
  const fakeRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-control-repo-'));
  t.after(() => fs.rmSync(fakeRepo, {recursive: true, force: true}));
  // Hold the action long enough for a second request to observe the lock.
  fs.writeFileSync(path.join(fakeRepo, 'setup.command'), '#!/bin/sh\nsleep 0.8\nexit 0\n', {mode: 0o755});
  fs.writeFileSync(path.join(fakeRepo, 'install.js'), 'setTimeout(() => process.exit(0), 800);\n');

  const {server, port} = await createControlServer({repoRoot: fakeRepo, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};

  const idle = JSON.parse((await request(port, {path: '/api/status', headers})).body);
  assert.equal(idle.busy, null);

  const pending = request(port, {
    method: 'POST', path: '/api/action', headers,
    body: JSON.stringify({action: 'restart'})
  });
  let locked = null;
  const until = Date.now() + 3000;
  while (Date.now() < until) {
    const info = JSON.parse((await request(port, {path: '/api/status', headers})).body);
    if (info.busy) { locked = info.busy; break; }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  assert.ok(locked, 'the lock became visible while the action was still running');
  assert.equal(locked.label, '重启');
  assert.equal(typeof locked.startedAt, 'string');
  assert.ok(locked.elapsedMs >= 0);

  const blocked = await request(port, {
    method: 'POST', path: '/api/action', headers,
    body: JSON.stringify({action: 'status'})
  });
  assert.equal(blocked.status, 409, blocked.body);
  const blockedBody = JSON.parse(blocked.body);
  assert.equal(blockedBody.code, 'busy');
  assert.equal(blockedBody.busy.label, '重启');
  assert.match(blockedBody.error, /正在执行「重启」，请稍候/);

  const done = await pending;
  assert.equal(done.status, 200, done.body);
  const after = JSON.parse((await request(port, {path: '/api/status', headers})).body);
  assert.equal(after.busy, null, 'the lock is released when the action finishes');
});

// The reset sweep must never touch the Magpie host (control/host.js), the
// control server itself or unrelated node processes; only this install's
// releases, the native engine binary and this source tree's supervisor qualify.
test('stray process sweep only matches this install', () => {
  const share = '/Users/test/.local/share/magpie-cursor-bridge';
  const repoRoot = '/Users/test/Code/magpie-agent-cursor-bridge-enhanced';
  const output = [
    '999 /usr/bin/node bridge.js supervise',
    '998 /usr/bin/node /opt/x/cursor-magpie-bridge',
    '111 /Users/test/.local/share/magpie-cursor-bridge/releases/0.2.67-x/bin/runtime bridge.js supervise',
    '222 /Users/test/.local/share/magpie-cursor-bridge/releases/0.2.67-x/bin/cursor-magpie-bridge /tmp/effective.json',
    '333 /Applications/magpie.app/Contents/MacOS/magpie',
    '444 /usr/bin/node /Users/test/.local/share/magpie-cursor-bridge/control/host.js',
    `555 node ${repoRoot}/bridge.js supervise`,
    '556 node /Users/test/Code/another-bridge-copy/bridge.js supervise',
    '666 /usr/bin/node /opt/tools/bridge.js status'
  ].join('\n');
  assert.deepEqual(
    parseBridgeProcesses(output, {share, repoRoot, selfPid: 999, parentPid: 998}).map((entry) => entry.pid),
    [111, 222, 555]
  );
});

function resetHome(t) {
  const home = fakeHome(t);
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });
  return {home, p: paths(repoRoot)};
}

test('force reset backs up runtime state, restores the proxy and starts fresh', async (t) => {
  const {home, p} = resetHome(t);
  const settings = path.join(home, 'cursor-settings.json');
  const applied = '{\n  "http.proxy": "http://127.0.0.1:58160"\n}\n';
  const original = '{}\n';
  fs.writeFileSync(settings, applied);
  fs.writeFileSync(path.join(p.root, 'settings-journal.json'), JSON.stringify({
    settings,
    entries: {'http.proxy': {before: {exists: false}, applied: {exists: true, value: 'http://127.0.0.1:58160'}}},
    originalText: original,
    appliedText: applied
  }));
  fs.writeFileSync(path.join(p.root, 'effective.json'), '{"models":[]}');
  fs.writeFileSync(path.join(p.root, 'agent-env'), 'export HTTPS_PROXY=http://127.0.0.1:58160');
  fs.writeFileSync(path.join(p.root, 'bridge-settings.json'), '{"runMode":"lite"}');
  fs.mkdirSync(path.join(p.root, 'supervisor.lock'), {recursive: true});
  fs.writeFileSync(path.join(p.root, 'supervisor.lock', 'pid'), '12345');

  let stopped = 0;
  let setup = 0;
  const result = await resetBridge(repoRoot, {
    stop: async () => { stopped += 1; return {stopped: true, failures: []}; },
    setup: async () => { setup += 1; return {ok: true, code: 0, stdout: 'installed v9.9.9', stderr: '', error: ''}; },
    exec: async () => ({ok: true, code: 0, stdout: '', stderr: '', error: ''}),
    now: () => new Date(2026, 11, 10, 10, 13, 42)
  });

  assert.equal(result.ok, true);
  assert.equal(stopped, 1);
  assert.equal(setup, 1);
  const backup = path.join(p.root, 'backups', 'reset-20261210-101342');
  assert.equal(result.reset.backup, backup);
  for (const name of ['status.json', 'effective.json', 'agent-env', 'settings-journal.json', 'supervisor.lock']) {
    assert.ok(fs.existsSync(path.join(backup, name)), `${name} was backed up`);
    assert.equal(fs.existsSync(path.join(p.root, name)), false, `${name} is gone`);
  }
  assert.ok(fs.existsSync(path.join(p.root, 'connection.json')), 'the Magpie connection is preserved');
  assert.ok(fs.existsSync(path.join(p.root, 'bridge-settings.json')), 'user parameters are preserved');
  assert.equal(fs.readFileSync(settings, 'utf8'), original, 'the proxy is restored');
  assert.deepEqual(result.reset.warnings, []);
});

test('force reset starts even when the settings file is malformed', async (t) => {
  const {home, p} = resetHome(t);
  const settings = path.join(home, 'cursor-settings.json');
  fs.writeFileSync(settings, '{\n  "http.proxy": "http://127.0.0.1:58160",\n');
  fs.writeFileSync(path.join(p.root, 'settings-journal.json'), JSON.stringify({
    settings,
    entries: {'http.proxy': {before: {exists: false}, applied: {exists: true, value: 'http://127.0.0.1:58160'}}},
    originalText: '{}\n',
    appliedText: 'stale'
  }));

  let setup = 0;
  const result = await resetBridge(repoRoot, {
    stop: async () => ({stopped: true, failures: []}),
    setup: async () => { setup += 1; return {ok: true, code: 0, stdout: '', stderr: '', error: ''}; },
    exec: async () => ({ok: true, code: 0, stdout: '', stderr: '', error: ''})
  });

  assert.equal(result.ok, true);
  assert.equal(setup, 1);
  assert.equal(result.reset.restore.ok, false);
  assert.match(result.reset.warnings.join(' '), /Cursor 代理设置未能还原/);
  assert.equal(fs.existsSync(path.join(p.root, 'settings-journal.json')), false);
});

test('console exposes a confirmed force reset action', () => {
  const html = fs.readFileSync(path.join(repoRoot, 'control/ui.html'), 'utf8');
  assert.match(html, /<button[^>]*id="forceReset"[^>]*>/);
  assert.match(html, /id="resetDialog"/);
  assert.match(html, /<button[^>]*id="resetGo"[^>]*class="danger"[^>]*>/);
  const ui = fs.readFileSync(path.join(repoRoot, 'control/ui.js'), 'utf8');
  assert.match(ui, /\$\('forceReset'\)\.addEventListener\('click'/);
  assert.match(ui, /\$\('resetGo'\)\.addEventListener\('click',[\s\S]{0,120}runAction\('reset'\)/);
  assert.match(ui, /reset: '强制重置'/);
});

test('update state follows the detached installer on disk', t => {
  const {p} = resetHome(t);
  fs.mkdirSync(p.root, {recursive: true});
  assert.equal(readUpdateState(p).state, 'idle');
  const base = {
    from: '0.2.69',
    to: '0.2.70',
    started: new Date().toISOString(),
    workerPid: process.pid,
    log: path.join(p.root, 'update.log'),
    exit: path.join(p.root, 'update.exit')
  };
  fs.writeFileSync(base.log, 'installing\n');
  fs.writeFileSync(path.join(p.root, 'update.json'), JSON.stringify({...base, state: 'running'}));
  assert.equal(readUpdateState(p).state, 'running');

  fs.writeFileSync(base.exit, '0\n');
  const done = readUpdateState(p);
  assert.equal(done.state, 'done');
  assert.equal(done.from, '0.2.69');
  assert.equal(done.to, '0.2.70');
  assert.match(fs.readFileSync(path.join(p.root, 'update.json'), 'utf8'), /"state": "done"/);

  fs.writeFileSync(path.join(p.root, 'update.json'), JSON.stringify({...base, state: 'running'}));
  fs.writeFileSync(base.log, 'setup failed: boom\n');
  fs.writeFileSync(base.exit, '1\n');
  const failed = readUpdateState(p);
  assert.equal(failed.state, 'failed');
  assert.match(failed.error, /退出码 1/);
  assert.match(failed.logTail, /boom/);
});

test('update state treats a dead worker without an exit marker as failed', t => {
  const {p} = resetHome(t);
  fs.mkdirSync(p.root, {recursive: true});
  fs.writeFileSync(path.join(p.root, 'update.json'), JSON.stringify({
    state: 'running',
    from: '0.2.69',
    to: '0.2.70',
    started: new Date().toISOString(),
    workerPid: 99999999,
    log: path.join(p.root, 'update.log'),
    exit: path.join(p.root, 'update.exit')
  }));
  const result = readUpdateState(p);
  assert.equal(result.state, 'failed');
  assert.match(result.error, /未留下完成标记/);
});

test('update worker records the installer exit code', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-update-worker-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const log = path.join(dir, 'update.log');
  const exit = path.join(dir, 'update.exit');
  const worker = path.join(repoRoot, 'control/update-worker.js');
  const code = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [worker, process.execPath, JSON.stringify(['-e', 'process.exit(0)']), log, exit], {stdio: 'ignore'});
    child.once('error', reject);
    child.once('close', resolve);
  });
  assert.equal(code, 0);
  assert.equal(fs.readFileSync(exit, 'utf8').trim(), '0');
  assert.ok(fs.existsSync(log));
});

// The stop guard only signals pids whose command line carries the marker, so a
// fake supervisor has to be launched from a file actually named bridge.js.
function fakeSupervisor(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-stop-supervisor-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const script = path.join(dir, 'bridge.js');
  fs.writeFileSync(script, "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000);\n");
  const child = spawn(process.execPath, [script, 'supervise'], {stdio: 'ignore'});
  t.after(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } });
  return child;
}

test('stopBridge removes the injected env and grok model block after a full stop', async (t) => {
  const {home, p} = resetHome(t);
  const previousGrokHome = process.env.GROK_HOME;
  delete process.env.GROK_HOME;
  t.after(() => {
    if (previousGrokHome === undefined) delete process.env.GROK_HOME;
    else process.env.GROK_HOME = previousGrokHome;
  });
  const supervisor = fakeSupervisor(t);
  fs.mkdirSync(path.join(p.root, 'supervisor.lock'), {recursive: true});
  fs.writeFileSync(path.join(p.root, 'supervisor.lock', 'pid'), String(supervisor.pid));
  fs.writeFileSync(p.status, JSON.stringify({version: '9.9.9', state: 'connected', proxy: 'http://127.0.0.1:58160'}));
  const envFile = envFileFor(p.root);
  fs.writeFileSync(envFile, "export HTTPS_PROXY='http://127.0.0.1:58160'\n");
  const grokConfig = path.join(home, '.grok', 'config.toml');
  fs.mkdirSync(path.dirname(grokConfig), {recursive: true});
  const userConfig = '[cli]\nchannel = "unified"\n';
  fs.writeFileSync(grokConfig, `${userConfig}\n${BLOCK_BEGIN}\n[model."magpie-x"]\nmodel = "x"\n${BLOCK_END}\n`);

  const result = await stopBridge(repoRoot);
  assert.equal(result.stopped, true, JSON.stringify(result));
  assert.equal(fs.existsSync(envFile), false, 'the injected env file is removed');
  assert.equal(fs.readFileSync(grokConfig, 'utf8'), userConfig, 'the grok bridge block is removed and user settings kept');
});

test('stopBridge keeps the injected env when a recorded process survived the stop', async (t) => {
  const {p} = resetHome(t);
  // A process whose command line lacks the bridge.js marker: the stop guard
  // refuses to signal it, so the stop reports a failure and the injected env
  // stays because a live supervisor may still rewrite it.
  const standIn = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {stdio: 'ignore'});
  t.after(() => { try { standIn.kill('SIGKILL'); } catch { /* already gone */ } });
  fs.mkdirSync(path.join(p.root, 'supervisor.lock'), {recursive: true});
  fs.writeFileSync(path.join(p.root, 'supervisor.lock', 'pid'), String(standIn.pid));
  fs.writeFileSync(p.status, JSON.stringify({version: '9.9.9', state: 'connected', proxy: 'http://127.0.0.1:58160'}));
  const envFile = envFileFor(p.root);
  fs.writeFileSync(envFile, "export HTTPS_PROXY='http://127.0.0.1:58160'\n");

  const result = await stopBridge(repoRoot);
  assert.equal(result.stopped, false);
  assert.match(result.failures.join('；'), /监管进程未能终止/);
  assert.ok(fs.existsSync(envFile), 'the injected env is kept while the process survives');
});

test('stop action clears runtime fields from status and hints at reopening Grok Build', async (t) => {
  const home = fakeHome(t);
  const previous = process.env.CURSOR_BRIDGE_HOME;
  process.env.CURSOR_BRIDGE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CURSOR_BRIDGE_HOME;
    else process.env.CURSOR_BRIDGE_HOME = previous;
  });
  const p = paths(repoRoot);
  const supervisor = fakeSupervisor(t);
  fs.mkdirSync(path.join(p.root, 'supervisor.lock'), {recursive: true});
  fs.writeFileSync(path.join(p.root, 'supervisor.lock', 'pid'), String(supervisor.pid));
  fs.writeFileSync(p.status, JSON.stringify({
    version: '9.9.9', state: 'connected', model: 'group/opus', models: 4,
    proxy: 'http://127.0.0.1:58160', backend: 'http://127.0.0.1:53902', pid: 99999999,
    updated: '2026-01-01T00:00:01.000Z'
  }));
  const envFile = envFileFor(p.root);
  fs.writeFileSync(envFile, "export HTTPS_PROXY='http://127.0.0.1:58160'\n");

  const {server, port} = await createControlServer({repoRoot, port: 0, log: () => {}});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const page = await request(port, {path: '/'});
  const token = page.body.match(/__BRIDGE_TOKEN__="([0-9a-f]{64})"/)[1];
  const headers = {'x-magpiebridge-token': token, 'content-type': 'application/json'};
  const response = await request(port, {
    method: 'POST', path: '/api/action', headers,
    body: JSON.stringify({action: 'stop'})
  });
  const body = JSON.parse(response.body);
  assert.equal(body.ok, true, response.body);
  assert.match(body.stdout, /完全退出后重新打开/);
  const status = JSON.parse(fs.readFileSync(p.status, 'utf8'));
  assert.equal(status.state, 'stopped');
  assert.equal(status.proxy, undefined);
  assert.equal(status.pid, undefined);
  assert.equal(status.backend, undefined);
  assert.equal(fs.existsSync(envFile), false);
});

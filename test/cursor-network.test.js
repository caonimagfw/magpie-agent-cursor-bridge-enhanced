import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {cursorLogsDirFor, cursorNetworkLogFor, cursorNetworkFor, parseCursorNetworkLog, latestDaemonCompatibility} from '../lib/cursor-network.js';

const LINE = '2026-11-29 09:27:10.916 [info] [AiConnectTransportHandler] transports rebuilt (init): none -> http1_sse, http1 reason server_force_all';

test('server-forced HTTP/1.1 is labelled as Grok Build policy, not bridge policy', () => {
  const parsed = parseCursorNetworkLog(LINE);
  assert.equal(parsed.protocol, 'http1_sse');
  assert.equal(parsed.reason, 'server_force_all');
  assert.match(parsed.label, /Grok Build 服务端强制/);
  assert.match(parsed.detail, /不是桥接限制/);
});

test('client and session reasons keep their own labels', () => {
  const client = parseCursorNetworkLog('x transports rebuilt (server_config): http1_sse -> http1_sse, http1 reason client_disabled');
  assert.match(client.label, /客户端设置/);
  const fallback = parseCursorNetworkLog('x transports rebuilt (retry): http2 -> http1_sse, http1 reason client_session_fallback');
  assert.equal(fallback.reason, 'client_session_fallback');
  assert.match(fallback.label, /会话内回退/);
});

test('HTTP/2 reports no downgrade', () => {
  const parsed = parseCursorNetworkLog('x transports rebuilt (init): none -> http2, http1 reason none');
  assert.equal(parsed.protocol, 'http2');
  assert.equal(parsed.label, 'HTTP/2');
});

test('the last rebuild wins and unknown formats return null', () => {
  const two = `${LINE}\nx transports rebuilt (init): none -> http2, http1 reason none`;
  assert.equal(parseCursorNetworkLog(two).label, 'HTTP/2');
  assert.equal(parseCursorNetworkLog('nothing here'), null);
  assert.equal(parseCursorNetworkLog(''), null);
});

test('log directories follow each platform layout', () => {
  assert.equal(cursorLogsDirFor('/Users/me', 'darwin'), '/Users/me/Library/Application Support/Cursor/logs');
  assert.equal(cursorLogsDirFor('/home/me', 'linux'), '/home/me/.config/Cursor/logs');
  assert.equal(cursorLogsDirFor('C:\\Users\\me', 'win32', {}), 'C:\\Users\\me\\AppData\\Roaming\\Cursor\\logs');
});

test('discovery reads the newest Agent Host network log', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-network-'));
  const logs = cursorLogsDirFor(home, process.platform, {});
  const older = path.join(logs, '20260101T000000', 'window1', 'exthost', 'any');
  const newer = path.join(logs, '20260102T000000', 'window1', 'exthost', 'any');
  fs.mkdirSync(older, {recursive: true});
  fs.mkdirSync(newer, {recursive: true});
  const olderFile = path.join(older, 'Cursor Agent Host Network (debug).log');
  const newerFile = path.join(newer, 'Cursor Agent Host Network (debug).log');
  fs.writeFileSync(olderFile, 'x transports rebuilt (init): none -> http2, http1 reason none\n');
  fs.writeFileSync(newerFile, `${LINE}\n`);
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(olderFile, past, past);
  try {
    assert.equal(cursorNetworkLogFor(home, process.platform, {}), newerFile);
    const state = cursorNetworkFor(home, process.platform, {});
    assert.equal(state.reason, 'server_force_all');
    assert.ok(state.updated);
    assert.equal(cursorNetworkFor(fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-network-empty-')), process.platform, {}), null);
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

import {parseStructuredNetworkLog, parseDaemonNetworkLog} from '../lib/cursor-network.js';

const STRUCTURED_LINE = (mode, reason, trigger = 'init') => `2026-12-14 22:53:04.303 [info] ${JSON.stringify({
  level: 'info', key: 'transport', message: 'Transports rebuilt',
  metadata: {service: 'transport_factory', subkey: 'transport_rebuilt', trigger, mode, previousMode: 'none', modeChanged: 'true', http1Reason: reason}
})}`;

test('structured transport logs map all three protocols and reasons', () => {
  const poll = parseStructuredNetworkLog(`${STRUCTURED_LINE('http1_poll', 'client_disabled')}`);
  assert.equal(poll.protocol, 'http1_poll');
  assert.match(poll.label, /轮询/);
  assert.match(poll.label, /客户端设置/);
  assert.equal(poll.source, 'cursor-structured-log');

  const forced = parseStructuredNetworkLog(`${STRUCTURED_LINE('http1_sse', 'server_force_all')}`);
  assert.equal(forced.reason, 'server_force_all');
  assert.equal(forced.source, 'cursor-structured-log');

  const h2 = parseStructuredNetworkLog(`${STRUCTURED_LINE('http2', 'none', 'protocol_settings')}`);
  assert.equal(h2.label, 'HTTP/2');
  assert.equal(h2.trigger, 'protocol_settings');

  const two = `${STRUCTURED_LINE('http1_sse', 'client_disabled')}\n${STRUCTURED_LINE('http2', 'none')}`;
  assert.equal(parseStructuredNetworkLog(two).label, 'HTTP/2', 'the last rebuild wins');
  assert.equal(parseStructuredNetworkLog('{"message":"something else"}'), null);
});

test('daemon log maps --http-compatibility and keeps observed transport mode', () => {
  const h2 = parseDaemonNetworkLog('agent-host-daemon: process title "grok-agents", started with ["--detached","--metrics"]');
  assert.equal(h2.protocol, 'http2');
  assert.equal(h2.compatibility, 'http2');

  const sse = parseDaemonNetworkLog('started with ["--http-compatibility","http1.1","--metrics"]');
  assert.equal(sse.protocol, 'http1_sse');
  assert.equal(sse.reason, 'client_disabled');
  assert.equal(sse.compatibility, 'http1.1');

  const poll = parseDaemonNetworkLog('started with ["--http-compatibility","http1.0"]');
  assert.equal(poll.protocol, 'http1_poll');
  assert.match(poll.label, /轮询/);

  const observed = parseDaemonNetworkLog('started with ["--http-compatibility","http1.1"]\ntransportMode: "http2"');
  assert.equal(observed.protocol, 'http1_sse');
  assert.equal(observed.observed, 'http2');
  assert.match(observed.detail, /transportMode 为 http2/);

  assert.equal(parseDaemonNetworkLog('nothing to see'), null);
});

test('discovery reconciles daemon and structured logs, then falls back to the legacy log', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-network-sources-'));
  try {
    const logs = cursorLogsDirFor(home, process.platform, {});
    const structuredDir = path.join(logs, '20261214T225132', 'window1', 'exthost', 'anysphere.cursor-always-local');
    fs.mkdirSync(structuredDir, { recursive: true});
    const structured = path.join(structuredDir, 'Cursor Structured Logs.log');
    fs.writeFileSync(structured, `${STRUCTURED_LINE('http2', 'none')}\n`);

    const legacyDir = path.join(logs, '20261214T225132', 'window1', 'exthost', 'agent-host');
    fs.mkdirSync(legacyDir, { recursive: true});
    fs.writeFileSync(path.join(legacyDir, 'Cursor Agent Host Network (debug).log'), `${LINE}\n`);

    const daemonDir = path.join(home, '.grok', 'agent-host-daemon');
    fs.mkdirSync(daemonDir, { recursive: true});
    const daemon = path.join(daemonDir, 'daemon.log');
    fs.writeFileSync(daemon, 'started with ["--http-compatibility","http1.0"]\ntransportMode: "http2"\n');

    // When the two logs disagree the daemon launch args win: the extension
    // host may still be carrying a cached server config.
    const disagreement = cursorNetworkFor(home, process.platform, {});
    assert.equal(disagreement.source, 'daemon-log');
    assert.match(disagreement.label, /轮询/);
    assert.match(disagreement.detail, /扩展宿主日志显示 HTTP\/2/);

    fs.writeFileSync(daemon, 'started with ["--http-compatibility","http1.1"]\n');
    fs.writeFileSync(structured, `${STRUCTURED_LINE('http1_sse', 'server_force_all')}\n`);
    const agreed = cursorNetworkFor(home, process.platform, {});
    assert.equal(agreed.source, 'cursor-structured-log');
    assert.equal(agreed.reason, 'server_force_all');

    // auto follows the client default: an absent --http-compatibility flag is HTTP/2.
    fs.writeFileSync(daemon, 'started with ["--detached"]\n');
    const clientDefault = cursorNetworkFor(home, process.platform, {});
    assert.equal(clientDefault.protocol, 'http2');
    assert.equal(clientDefault.label, 'HTTP/2');

    fs.rmSync(structured);
    const daemonOnly = cursorNetworkFor(home, process.platform, {});
    assert.equal(daemonOnly.source, 'daemon-log');
    assert.equal(daemonOnly.label, 'HTTP/2');

    fs.rmSync(daemon);
    const legacyState = cursorNetworkFor(home, process.platform, {});
    assert.equal(legacyState.source, 'legacy-network-log');
    assert.equal(legacyState.reason, 'server_force_all');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

const PADDING_LINE = '2026-12-15T00:00:00.000Z INFO keep-alive padding line\n';
const padding = (lines) => PADDING_LINE.repeat(lines);

test('structured log discovery reads transport records beyond the tail window', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-network-head-'));
  try {
    const logs = cursorLogsDirFor(home, process.platform, {});
    const dir = path.join(logs, '20261214T000000', 'window1', 'exthost', 'anysphere.cursor-always-local');
    fs.mkdirSync(dir, {recursive: true});
    const file = path.join(dir, 'Cursor Structured Logs.log');
    fs.writeFileSync(file, `${STRUCTURED_LINE('http1_sse', 'client_disabled')}\n${'x'.repeat(400 * 1024)}\n`);
    const state = cursorNetworkFor(home, process.platform, {});
    assert.equal(state.protocol, 'http1_sse');
    assert.equal(state.reason, 'client_disabled');
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('daemon log lookup stitches a launch line split across the scan chunk boundary', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-network-daemon-boundary-'));
  try {
    const daemonDir = path.join(home, '.grok', 'agent-host-daemon');
    fs.mkdirSync(daemonDir, { recursive: true });
    const daemon = path.join(daemonDir, 'daemon.log');
    const oldLaunch = `agent-host-daemon: process title "grok-agents", started with ${JSON.stringify(['--detached', '--http-compatibility', 'http1.1'])}`;
    const newLaunch = `agent-host-daemon: process title "grok-agents", started with ${JSON.stringify(['--detached', '--listen', 'unix:///tmp/daemon.sock'])}`;
    // The last 256KB chunk starts 10 bytes before the end of `newLaunch`, so
    // the startup line is split across the first chunk boundary.
    const suffixLength = 256 * 1024 - 1 - 10;
    fs.writeFileSync(daemon, [
      oldLaunch,
      padding(2000),
      newLaunch,
      'y'.repeat(suffixLength)
    ].join('\n'));
    const state = cursorNetworkFor(home, process.platform, {});
    assert.equal(state.source, 'daemon-log');
    assert.equal(state.protocol, 'http2');
    assert.equal(state.label, 'HTTP/2');
    assert.equal(latestDaemonCompatibility(daemon), 'http2');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('structured log discovery returns the newest record even when it slid past the tail window', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-network-stale-head-'));
  try {
    const logs = cursorLogsDirFor(home, process.platform, {});
    const dir = path.join(logs, '20261215T000000', 'window1', 'exthost', 'anysphere.cursor-always-local');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'Cursor Structured Logs.log');
    // The old HTTP/1.1 record sits in the head, the current HTTP/2 record is
    // pushed past the 64KB head by padding and past the 256KB tail by more
    // padding after it. The head must never be mistaken for the current one.
    fs.writeFileSync(file, [
      STRUCTURED_LINE('http1_sse', 'client_disabled'),
      padding(2000),
      STRUCTURED_LINE('http2', 'none', 'protocol_settings'),
      padding(8000)
    ].join('\n'));
    const state = cursorNetworkFor(home, process.platform, {});
    assert.equal(state.source, 'cursor-structured-log');
    assert.equal(state.protocol, 'http2');
    assert.equal(state.label, 'HTTP/2');
    assert.equal(state.trigger, 'protocol_settings');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('daemon log lookup uses the newest launch after it slides out of the tail window', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-network-daemon-stale-head-'));
  try {
    const daemonDir = path.join(home, '.grok', 'agent-host-daemon');
    fs.mkdirSync(daemonDir, { recursive: true });
    const daemon = path.join(daemonDir, 'daemon.log');
    const oldLaunch = `agent-host-daemon: process title "grok-agents", started with ${JSON.stringify(['--detached', '--http-compatibility', 'http1.1'])}`;
    const newLaunch = `agent-host-daemon: process title "grok-agents", started with ${JSON.stringify(['--detached', '--listen', 'unix:///tmp/daemon.sock'])}`;
    fs.writeFileSync(daemon, [
      oldLaunch,
      padding(2000),
      newLaunch,
      padding(8000)
    ].join('\n'));
    const state = cursorNetworkFor(home, process.platform, {});
    assert.equal(state.source, 'daemon-log');
    assert.equal(state.protocol, 'http2');
    assert.equal(state.label, 'HTTP/2');
    assert.equal(state.compatibility, 'http2');
    assert.equal(latestDaemonCompatibility(daemon), 'http2');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

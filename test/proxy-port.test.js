import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {PROXY_PORT_FILE, readLastProxyPort, rememberProxyPort} from '../lib/proxy-port.js';

const root = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-bridge-port-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
};

test('rememberProxyPort survives a stopped status.json that dropped the proxy', (t) => {
  const dir = root(t);
  rememberProxyPort(dir, 'http://127.0.0.1:54816');
  fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify({state: 'stopped'}));
  assert.equal(readLastProxyPort(dir), '54816');
  assert.equal(fs.readFileSync(path.join(dir, PROXY_PORT_FILE), 'utf8'), '54816\n');
});

test('readLastProxyPort falls back to a running status.json when no port was remembered', (t) => {
  const dir = root(t);
  fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify({state: 'connected', proxy: 'http://127.0.0.1:63689'}));
  assert.equal(readLastProxyPort(dir), '63689');
});

test('readLastProxyPort returns empty without any record and rememberProxyPort ignores garbage', (t) => {
  const dir = root(t);
  assert.equal(readLastProxyPort(dir), '');
  rememberProxyPort(dir, 'not a url');
  assert.equal(fs.existsSync(path.join(dir, PROXY_PORT_FILE)), false);
  assert.equal(readLastProxyPort(dir), '');
});

test('rememberProxyPort keeps the newest port', (t) => {
  const dir = root(t);
  rememberProxyPort(dir, 'http://127.0.0.1:54816');
  rememberProxyPort(dir, 'http://127.0.0.1:63689');
  assert.equal(readLastProxyPort(dir), '63689');
});

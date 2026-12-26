import fs from 'node:fs';
import path from 'node:path';
import {atomic} from './settings.js';

export const PROXY_PORT_FILE = 'proxy-port';

// Cursor hands the resolved login-shell env to its main process once at launch,
// so a bridge restart on a different port leaves the running Cursor (and the
// shells it spawns) on a dead proxy. status.json cannot carry that memory
// because stop deletes its proxy field; this file is never cleared by stop.
export function readLastProxyPort(root) {
  try {
    const port = fs.readFileSync(path.join(root, PROXY_PORT_FILE), 'utf8').trim();
    if (/^\d+$/.test(port)) return port;
  } catch { /* no remembered port yet */ }
  try {
    const url = new URL(JSON.parse(fs.readFileSync(path.join(root, 'status.json'), 'utf8')).proxy);
    if (/^\d+$/.test(url.port)) return url.port;
  } catch { /* status.json missing or without a proxy */ }
  return '';
}

export function rememberProxyPort(root, proxy) {
  let port = '';
  try { port = new URL(String(proxy)).port; } catch { return; }
  if (!/^\d+$/.test(port)) return;
  const file = path.join(root, PROXY_PORT_FILE);
  try {
    if (fs.readFileSync(file, 'utf8').trim() === port) return;
  } catch { /* missing file: write it below */ }
  fs.mkdirSync(root, {recursive: true, mode: 0o700});
  atomic(file, `${port}\n`, {mode: 0o600});
}

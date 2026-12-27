import fs from 'node:fs';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {execFile} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import platform from '../lib/platform.js';
import {redact} from './diagnostics.js';

// bridge.db belongs to the native engine. The control console only reads it
// through the system sqlite3 binary: no npm dependency, no long-lived handle in
// the Magpie process, and the same tool a user would reach for by hand.
//
// Reads prefer SQLITE_OPEN_READONLY (`-readonly`). A WAL database that lost its
// -shm file cannot be opened that way: only a read-write connection may create
// the shared-memory file, so the first statement fails with SQLITE_CANTOPEN.
// Cursor deletes state.vscdb-wal/-shm when it exits cleanly, which made every
// read fail exactly when deletion was allowed. sqlite() therefore falls back to
// a read-write connection carrying `PRAGMA query_only = ON`: it creates the
// sidecars but rejects every write, so read callers keep the read-only
// guarantee without asking the user to start Cursor first.
//
// Sizes are content bytes (UTF-8 bytes: length(CAST(... AS BLOB))), not file pages.
// A full dbstat walk costs ~45s on a multi-GB database and would freeze the
// panel; "file size minus content bytes" is reported separately as index and
// free-page overhead.
//
// A normal pass reads messages once and skips the heavy blob-body sums; the
// explicit "deep" pass adds those at the cost of scanning every blob.
const QUERY_TIMEOUT = 60000;
const CLEANUP_TIMEOUT = 300000;
const VACUUM_TIMEOUT = 900000;
const BACKUP_KEEP = 3;
// Manual cleanup drains tables in bounded transactions. A full reset used to
// delete every row in one transaction, which grows the WAL and holds the write
// lock for as long as the largest table takes to scan.
const CLEANUP_BATCH = 500;
const CLEANUP_MAX_BATCHES = 10000;

// The schema is owned by the engine and may grow between releases. Known
// tables are grouped for humans; anything new lands in "其他表" so it still
// shows up instead of vanishing from the panel.
const TABLES = {
  conversations: {
    category: 'sessions',
    label: '会话',
    size: "SUM(length(CAST(conversation_id AS BLOB)) + length(CAST(COALESCE(active_run_id, '') AS BLOB)))",
    requires: ['conversation_id', 'active_run_id']
  },
  messages: {
    category: 'sessions',
    label: '消息',
    size: 'SUM(length(CAST(payload_json AS BLOB)))',
    requires: ['payload_json']
  },
  input_anchors: {
    category: 'sessions',
    label: '输入锚点',
    size: 'SUM(length(CAST(conversation_id AS BLOB)) + length(CAST(input_id AS BLOB)))',
    requires: ['conversation_id', 'input_id']
  },
  conversation_checkpoints: {
    category: 'checkpoints',
    label: '检查点',
    size: 'SUM(length(state_digest))',
    requires: ['state_digest']
  },
  checkpoint_messages: {
    category: 'checkpoints',
    label: '检查点消息映射',
    size: 'SUM(length(CAST(conversation_id AS BLOB)) + length(CAST(message_id AS BLOB)))',
    requires: ['conversation_id', 'message_id']
  },
  runs: {
    category: 'runs',
    label: '代理运行',
    size: "SUM(length(CAST(turn_usage_json AS BLOB)) + length(CAST(COALESCE(failure_summary, '') AS BLOB)) + length(CAST(COALESCE(failure_category, '') AS BLOB)) + length(CAST(COALESCE(subagent_kind, '') AS BLOB)) + length(CAST(COALESCE(parent_run_id, '') AS BLOB)) + length(CAST(COALESCE(cursor_request_id, '') AS BLOB)))",
    requires: ['turn_usage_json', 'failure_summary', 'failure_category', 'subagent_kind', 'parent_run_id', 'cursor_request_id']
  },
  tool_rounds: {
    category: 'runs',
    label: '工具轮次',
    size: 'SUM(length(CAST(assistant_json AS BLOB)))',
    requires: ['assistant_json']
  },
  tool_round_calls: {
    category: 'runs',
    label: '工具调用',
    size: "SUM(length(CAST(arguments_json AS BLOB)) + length(CAST(COALESCE(result_content, '') AS BLOB)) + length(CAST(COALESCE(argument_error, '') AS BLOB)) + length(CAST(call_id AS BLOB)) + length(CAST(model_call_id AS BLOB)))",
    requires: ['arguments_json', 'result_content', 'argument_error', 'call_id', 'model_call_id']
  },
  llm_calls: {
    category: 'telemetry',
    label: '模型调用',
    size: "SUM(length(CAST(COALESCE(usage_json, '') AS BLOB)) + length(CAST(COALESCE(error_message, '') AS BLOB)) + length(CAST(COALESCE(finish_reason, '') AS BLOB)))",
    requires: ['usage_json', 'error_message', 'finish_reason']
  },
  llm_call_requests: {
    category: 'telemetry',
    label: '调用请求体',
    size: 'SUM(byte_count)',
    requires: ['byte_count']
  },
  llm_call_response_chunks: {
    category: 'telemetry',
    label: '响应分片',
    size: 'SUM(byte_count)',
    requires: ['byte_count']
  },
  cursor_run_traces: {
    category: 'telemetry',
    label: 'Grok Build 请求追踪',
    size: "SUM(length(CAST(COALESCE(error_message, '') AS BLOB)))",
    requires: ['error_message']
  },
  cursor_run_trace_artifacts: {
    category: 'telemetry',
    label: '追踪附件',
    size: 'SUM(length(CAST(metadata_json AS BLOB)))',
    requires: ['metadata_json']
  },
  blobs: {
    category: 'content',
    label: '内容块',
    size: 'SUM(length(data))',
    requires: ['data'],
    // Reading every blob body is the most expensive part of a statistics run
    // (>1 GB on mature installs); only the "deep" pass measures it.
    heavy: true
  },
  blob_edges: {
    category: 'content',
    label: '内容块引用',
    size: 'SUM(length(parent_blob_id) + length(child_blob_id) + length(CAST(field_name AS BLOB)))',
    requires: ['parent_blob_id', 'child_blob_id', 'field_name'],
    heavy: true
  },
  model_configs: {
    category: 'config',
    label: '模型配置',
    size: null
  },
  service_settings: {
    category: 'config',
    label: '服务设置',
    size: null
  },
  _sqlx_migrations: {
    category: 'config',
    label: '数据库迁移',
    size: null
  }
};

const CATEGORIES = [
  {id: 'sessions', label: '会话与消息', hint: '对话元数据与消息正文，清理后可释放主要空间'},
  {id: 'checkpoints', label: '检查点与快照', hint: '每轮对话的检查点及消息映射'},
  {id: 'runs', label: '运行与工具调用', hint: 'Agent 运行、工具轮次与工具调用记录'},
  {id: 'telemetry', label: '请求调用日志', hint: '模型调用与 Grok Build 请求追踪，属于日常诊断数据'},
  {id: 'content', label: '内容存储（blob）', hint: '检查点引用的内容块与引用关系，引擎只增不删'},
  {id: 'config', label: '配置与系统', hint: '模型目录、服务设置与迁移记录，不参与清理'},
  {id: 'other', label: '其他表', hint: '未识别的新表，仅展示与统计'}
];

const CATEGORY_BY_ID = new Map(CATEGORIES.map((entry) => [entry.id, entry]));
const KNOWN_TABLES = new Set(Object.keys(TABLES));

export function quoteIdent(name) {
  return `"${String(name).replaceAll('"', '""')}"`;
}

export function quoteText(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

// Windows usually has no sqlite3 on PATH. Magpie runs this module inside its
// own Bun, which carries SQLite in-process, so the panel keeps working without
// asking the user to install anything. bun:sqlite is synchronous, though: a
// large statistics query blocks the event loop that also serves the panel and
// drains the engine's log pipe. Spawn a single-use copy of the same runtime
// instead (control/sqlite-worker.js) and leave the host responsive.
const SQLITE_WORKER = fileURLToPath(new URL('./sqlite-worker.js', import.meta.url));

function runBunWorker(dbPath, sql, {readonly = false, json = false, timeout = QUERY_TIMEOUT, busyTimeout = 0, maxBuffer = 16 * 1024 * 1024, queryOnly = false} = {}) {
  const request = JSON.stringify({dbPath, sql, readonly, json, busyTimeout, queryOnly});
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [SQLITE_WORKER], {encoding: 'utf8', timeout, maxBuffer, windowsHide: true}, (error, stdout, stderr) => {
      if (error) {
        // Match the sqlite3 branch: stderr carries the real refusal, while
        // `killed` and `code` still tell a timeout apart from a SQL error.
        const detail = String(stderr || '').trim();
        if (detail) error.message = detail;
        reject(error);
        return;
      }
      resolve(String(stdout || ''));
    });
    // The child can exit before reading stdin (missing runtime, invalid file);
    // an unhandled EPIPE here would take the panel down instead of surfacing
    // the worker's stderr through execFile's callback.
    child.stdin?.on('error', () => {});
    child.stdin?.end(request);
  });
}

// `maxBuffer` is exposed for callers that legitimately read large rows (the
// Cursor state store returns whole message bodies); the bridge statistics
// queries never come close to the default.
function runSqlite(dbPath, sql, {readonly = false, json = false, timeout = QUERY_TIMEOUT, busyTimeout = 0, maxBuffer = 16 * 1024 * 1024, queryOnly = false} = {}) {
  const binary = platform.current.sqlite3();
  if (!binary) {
    if (process.versions.bun) return runBunWorker(dbPath, sql, {readonly, json, timeout, busyTimeout, maxBuffer, queryOnly});
    return Promise.reject(new Error('未找到 sqlite3 可执行文件；请安装 sqlite3 后重试（Magpie 内置运行时下会自动使用内置 SQLite）'));
  }
  const args = [];
  if (readonly) args.push('-readonly');
  if (json) args.push('-json');
  // A .timeout dot-command emits no rows; PRAGMA busy_timeout would add a
  // JSON array of its own and break the single-result convention below.
  if (busyTimeout) args.push('-cmd', `.timeout ${busyTimeout}`);
  if (queryOnly) args.push('-cmd', 'PRAGMA query_only = ON');
  args.push('-batch', dbPath, sql);
  return new Promise((resolve, reject) => {
    execFile(binary, args, {encoding: 'utf8', timeout, maxBuffer, windowsHide: true}, (error, stdout, stderr) => {
      if (error) {
        // Keep the execFile error object: `killed` and `code` tell a timeout
        // apart from a SQLite refusal, and stderr carries the real message.
        const detail = String(stderr || '').trim();
        if (detail) error.message = detail;
        reject(error);
        return;
      }
      resolve(String(stdout || ''));
    });
  });
}

function cantOpen(error) {
  return /unable to open database file|SQLITE_CANTOPEN/i.test(String(error?.message || error));
}

function shmPresent(dbPath) {
  try {
    return fs.statSync(`${dbPath}-shm`).isFile();
  } catch {
    return false;
  }
}

// Databases already known to need the query_only fallback. A panel load issues
// several queries; without this every one would fail once before retrying. The
// next call returns to plain -readonly as soon as Cursor runs again and its
// -shm file reappears.
const queryOnlyPaths = new Set();

// A read-only connection can return SQLITE_BUSY while the -wal/-shm pair is
// being created (the first read after Cursor exits) or checkpointed. The lock
// is transient, but the CLI fails on the first attempt unless a timeout is set;
// the Cursor panel issues several queries at once, so without a default the
// cold start was flaky (about one failure in eight runs of readDatabase()).
const READ_ONLY_BUSY_TIMEOUT = 5000;

function dbFilePresent(dbPath) {
  try {
    return fs.statSync(dbPath).isFile();
  } catch {
    return false;
  }
}

// A read-write retry is only safe when the first attempt failed for the WAL
// sidecar reason. A killed child is a timeout, not a refusal: retrying would
// double the wait. A missing path must never reach the read-write opener
// because the CLI and bun:sqlite would create an empty database exactly where
// Cursor keeps its state.
function mayRetryReadWrite(dbPath, error) {
  if (error?.killed || error?.code === 'ETIMEDOUT') return false;
  return dbFilePresent(dbPath);
}

export function sqlite(dbPath, sql, options = {}) {
  const readonly = options.readonly === true;
  const settings = readonly && options.busyTimeout === undefined
    ? {...options, busyTimeout: READ_ONLY_BUSY_TIMEOUT}
    : options;
  const fallback = {readonly: false, queryOnly: true};
  if (readonly && queryOnlyPaths.has(dbPath)) {
    // Cursor is running again (-shm reappeared) or the database was removed:
    // forget the shortcut and let the plain read-only attempt decide.
    if (shmPresent(dbPath) || !dbFilePresent(dbPath)) {
      queryOnlyPaths.delete(dbPath);
    } else {
      return runSqlite(dbPath, sql, {...settings, ...fallback});
    }
  }
  return runSqlite(dbPath, sql, settings).catch((error) => {
    if (!readonly || !cantOpen(error) || !mayRetryReadWrite(dbPath, error)) throw error;
    return runSqlite(dbPath, sql, {...settings, ...fallback})
      .then((output) => {
        queryOnlyPaths.add(dbPath);
        return output;
      });
  });
}

function parseJson(text) {
  try {
    const value = JSON.parse(text || '[]');
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

// Cleanup scripts end in a `SELECT ... ORDER BY t` report, so `json: true`
// output must be a JSON array. Treating an empty or malformed answer as "zero
// rows deleted" would turn a broken worker/protocol into a successful no-op
// cleanup, so the destructive path refuses to guess.
function parseJsonRows(text) {
  const value = JSON.parse(String(text || '').trim() || '[]');
  if (!Array.isArray(value)) throw new Error('清理程序返回了非数组 JSON，已中止');
  return value;
}

function fileInfo(file) {
  try {
    const info = fs.statSync(file);
    return {size: info.size, updated: info.mtime.toISOString()};
  } catch {
    return {size: 0, updated: null};
  }
}

function sizes(dbPath) {
  const db = fileInfo(dbPath);
  const wal = fileInfo(`${dbPath}-wal`);
  const shm = fileInfo(`${dbPath}-shm`);
  return {db, wal, shm, total: db.size + wal.size + shm.size};
}

// VACUUM INTO writes a consistent, compact snapshot including committed WAL
// content; copying the file directly could miss rows still in the WAL. The
// caller stops the engine first, so there is no concurrent writer.
async function backupDatabase(dbPath, directory, scope, keepBackups) {
  fs.mkdirSync(directory, {recursive: true, mode: 0o700});
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = path.join(directory, `bridge-${stamp}-${scope}-${randomBytes(4).toString('hex')}.db`);
  await sqlite(dbPath, `VACUUM INTO ${quoteText(file)};`, {timeout: VACUUM_TIMEOUT, busyTimeout: 15000});
  const size = fs.statSync(file).size;
  const keep = Math.max(1, Number(keepBackups) || BACKUP_KEEP);
  const backups = fs.readdirSync(directory)
    .filter((name) => name.startsWith('bridge-') && name.endsWith('.db'))
    .map((name) => ({name, at: fs.statSync(path.join(directory, name)).mtimeMs}))
    .sort((a, b) => b.at - a.at || b.name.localeCompare(a.name));
  const pruned = [];
  for (const entry of backups.slice(keep)) {
    try { fs.unlinkSync(path.join(directory, entry.name)); pruned.push(entry.name); } catch { /* in use */ }
  }
  return {file, size, pruned};
}

async function quickCheck(dbPath) {
  try {
    const rows = parseJson(await sqlite(dbPath, 'PRAGMA quick_check;', {readonly: true, json: true, timeout: CLEANUP_TIMEOUT}));
    const values = rows.map((row) => String(row.quick_check || 'unknown'));
    if (!values.length) return 'unknown';
    return values.every((value) => value === 'ok') ? 'ok' : values.join('; ');
  } catch (error) {
    return `unavailable: ${error.message}`;
  }
}

async function listTables(dbPath) {
  const rows = parseJson(await sqlite(dbPath,
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name;",
    {readonly: true, json: true}));
  return rows.map((row) => String(row.name || '')).filter(Boolean);
}

async function tableColumns(dbPath) {
  try {
    const rows = parseJson(await sqlite(dbPath,
      "SELECT m.name AS t, p.name AS c FROM sqlite_master m JOIN pragma_table_info(m.name) p WHERE m.type = 'table';",
      {readonly: true, json: true}));
    const columns = new Map();
    for (const row of rows) {
      const name = String(row.t || '');
      if (!name) continue;
      if (!columns.has(name)) columns.set(name, new Set());
      columns.get(name).add(String(row.c || ''));
    }
    return columns;
  } catch {
    // Introspection is best-effort; without it the panel falls back to counts.
    return null;
  }
}

function canMeasure(name, columns, deep = true) {
  const meta = TABLES[name];
  if (!meta?.size) return false;
  if (meta.heavy && !deep) return false;
  if (!columns) return true;
  const available = columns.get(name);
  return !!available && meta.requires.every((column) => available.has(column));
}

async function tableStats(dbPath, tables, columns, {deep = false} = {}) {
  if (!tables.length) return [];
  const parts = tables.map((name) => {
    const bytes = canMeasure(name, columns, deep) ? `COALESCE(${TABLES[name].size}, 0)` : '0';
    return `SELECT ${quoteText(name)} AS t, COUNT(*) AS rows, ${bytes} AS bytes FROM ${quoteIdent(name)}`;
  });
  const rows = parseJson(await sqlite(dbPath, `${parts.join('\nUNION ALL\n')};`, {readonly: true, json: true}));
  return rows.map((row) => ({
    name: String(row.t || ''),
    rows: Number(row.rows) || 0,
    bytes: Number(row.bytes) || 0,
    measured: canMeasure(String(row.t || ''), columns, deep)
  }));
}

// One pass over messages feeds the table totals, the per-day chart and the
// per-conversation list. Three separate GROUP BY scans used to read the same
// payload column three times on multi-GB databases.
function canGroupMessages(tables, columns) {
  if (!tables.includes('messages')) return false;
  const available = columns?.get('messages');
  if (!available) return true;
  return available.has('created_at_ms') && available.has('payload_json');
}

async function messageGroups(dbPath, tables, columns) {
  if (!canGroupMessages(tables, columns)) return {totals: null, days: [], conversations: []};
  const rows = parseJson(await sqlite(dbPath, `
SELECT conversation_id AS id,
       date(created_at_ms / 1000, 'unixepoch', 'localtime') AS day,
       COUNT(*) AS count,
       COALESCE(SUM(length(CAST(payload_json AS BLOB))), 0) AS bytes
FROM messages
GROUP BY id, day;`, {readonly: true, json: true}));
  const dayTotals = new Map();
  const conversationTotals = new Map();
  let totalRows = 0;
  let totalBytes = 0;
  for (const row of rows) {
    const count = Number(row.count) || 0;
    const bytes = Number(row.bytes) || 0;
    totalRows += count;
    totalBytes += bytes;
    const day = String(row.day || '');
    if (day) {
      const entry = dayTotals.get(day) || {day, count: 0, bytes: 0};
      entry.count += count;
      entry.bytes += bytes;
      dayTotals.set(day, entry);
    }
    const id = String(row.id || '');
    if (id) {
      const entry = conversationTotals.get(id) || {id, count: 0, bytes: 0};
      entry.count += count;
      entry.bytes += bytes;
      conversationTotals.set(id, entry);
    }
  }
  let updated = new Map();
  if (tables.includes('conversations')) {
    try {
      const rows = parseJson(await sqlite(dbPath,
        'SELECT conversation_id AS id, updated_at_ms AS updated FROM conversations;',
        {readonly: true, json: true}));
      updated = new Map(rows.map((row) => [String(row.id || ''), Number(row.updated) || 0]));
    } catch { /* the conversation list is best-effort */ }
  }
  return {
    totals: {rows: totalRows, bytes: totalBytes},
    days: [...dayTotals.values()].sort((a, b) => (a.day < b.day ? 1 : -1)).slice(0, 7),
    conversations: [...conversationTotals.values()]
      .map((entry) => ({id: entry.id, updated: updated.get(entry.id) || 0, messages: entry.count, bytes: entry.bytes}))
      .sort((a, b) => b.updated - a.updated)
      .slice(0, 12)
  };
}

async function pageInfo(dbPath) {
  const rows = parseJson(await sqlite(dbPath, `
SELECT (SELECT page_size FROM pragma_page_size) AS pageSize,
       (SELECT page_count FROM pragma_page_count) AS pageCount,
       (SELECT freelist_count FROM pragma_freelist_count) AS freelistCount,
       (SELECT journal_mode FROM pragma_journal_mode) AS journalMode;`, {readonly: true, json: true}));
  const row = rows[0] || {};
  return {
    pageSize: Number(row.pageSize) || null,
    pageCount: Number(row.pageCount) || null,
    freelistCount: Number(row.freelistCount) || 0,
    journalMode: typeof row.journalMode === 'string' ? row.journalMode : null
  };
}

function groupCategories(stats) {
  const byName = new Map(stats.map((entry) => [entry.name, entry]));
  const used = new Set();
  const categories = [];
  for (const category of CATEGORIES) {
    const names = category.id === 'other'
      ? stats.filter((entry) => !KNOWN_TABLES.has(entry.name)).map((entry) => entry.name)
      : Object.keys(TABLES).filter((name) => TABLES[name].category === category.id);
    const tables = names.filter((name) => byName.has(name)).map((name) => {
      used.add(name);
      const entry = byName.get(name);
      return {
        name,
        label: TABLES[name]?.label || name,
        rows: entry.rows,
        bytes: entry.bytes,
        measured: entry.measured
      };
    });
    if (!tables.length) continue;
    categories.push({
      id: category.id,
      label: category.label,
      hint: category.hint,
      measured: tables.some((table) => table.measured),
      rows: tables.reduce((sum, table) => sum + table.rows, 0),
      bytes: tables.reduce((sum, table) => sum + table.bytes, 0),
      tables
    });
  }
  // Defensive: a table missing from both the known map and sqlite_master
  // should never disappear from the report.
  const leftovers = stats.filter((entry) => !used.has(entry.name));
  if (leftovers.length) {
    const other = categories.find((entry) => entry.id === 'other');
    const tables = leftovers.map((entry) => ({
      name: entry.name,
      label: entry.name,
      rows: entry.rows,
      bytes: entry.bytes,
      measured: entry.measured
    }));
    if (other) {
      other.tables.push(...tables);
      other.measured = other.measured || tables.some((table) => table.measured);
      other.rows += tables.reduce((sum, table) => sum + table.rows, 0);
      other.bytes += tables.reduce((sum, table) => sum + table.bytes, 0);
    } else {
      categories.push({
        id: 'other',
        ...CATEGORY_BY_ID.get('other'),
        measured: tables.some((table) => table.measured),
        rows: tables.reduce((sum, table) => sum + table.rows, 0),
        bytes: tables.reduce((sum, table) => sum + table.bytes, 0),
        tables
      });
    }
  }
  return categories;
}

function fileSummary(dbPath) {
  const value = sizes(dbPath);
  return {
    db: value.db.size,
    wal: value.wal.size,
    shm: value.shm.size,
    total: value.total,
    updated: value.db.updated
  };
}

// Recent calls are a bounded, indexed read (llm_calls_created): the console
// needs the model, latency, tokens and failure reason, not the request bodies.
export async function readRecentCalls(dbPath, {limit = 25, errorsOnly = false} = {}) {
  if (!fs.existsSync(dbPath)) return {exists: false, calls: [], truncated: false};
  const cap = Math.max(1, Math.min(200, Number(limit) || 25));
  const tables = new Set(await listTables(dbPath));
  if (!tables.has('llm_calls')) return {exists: true, calls: [], truncated: false};
  const where = errorsOnly ? "WHERE status != 'completed' OR COALESCE(error_message, '') != ''" : '';
  // sanitized_usage marks rows whose counts sanitize_usage replaced locally;
  // older schemas lack it and simply report false.
  const hasSanitizedFlag = (await tableColumns(dbPath)).get('llm_calls')?.has('sanitized_usage') === true;
  const sanitizedColumn = hasSanitizedFlag ? 'sanitized_usage' : '0 AS sanitized_usage';
  const hasTrust = (await tableColumns(dbPath)).get('llm_calls')?.has('usage_trust') === true;
  const trustColumn = hasTrust ? 'usage_trust' : 'NULL AS usage_trust';
  const full = `SELECT call_id, run_id, conversation_id, model_id, display_name, model_hash, provider_type,
                       request_type, status, finish_reason, created_at_ms, duration_ms, ttft_ms,
                       input_tokens, output_tokens, total_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens,
                       ${sanitizedColumn}, ${trustColumn},
                       http_status, error_kind, error_message
                FROM llm_calls ${where} ORDER BY created_at_ms DESC LIMIT ${cap};`;
  const minimal = `SELECT call_id, run_id, conversation_id, status, finish_reason, created_at_ms, error_message
                   FROM llm_calls ${where} ORDER BY created_at_ms DESC LIMIT ${cap};`;
  let rows;
  try {
    rows = parseJson(await sqlite(dbPath, full, {readonly: true, json: true, timeout: QUERY_TIMEOUT}));
  } catch {
    // Older engine schemas lack the newer telemetry columns; the basic
    // identity/status/error columns have been present since the first release.
    rows = parseJson(await sqlite(dbPath, minimal, {readonly: true, json: true, timeout: QUERY_TIMEOUT}));
  }
  return {
    exists: true,
    truncated: rows.length >= cap,
    calls: rows.map((row) => {
      const error = [row.error_kind, row.error_message].filter(Boolean).join(': ');
      return {
        id: String(row.call_id || ''),
        run: String(row.run_id || ''),
        conversation: String(row.conversation_id || ''),
        model: String(row.display_name || row.model_id || row.model_hash || '—'),
        provider: String(row.provider_type || ''),
        requestType: String(row.request_type || ''),
        status: String(row.status || ''),
        finish: String(row.finish_reason || ''),
        created: Number(row.created_at_ms) || 0,
        durationMs: Number(row.duration_ms) || 0,
        ttftMs: Number(row.ttft_ms) || null,
        inputTokens: Number(row.input_tokens) || 0,
        outputTokens: Number(row.output_tokens) || 0,
        totalTokens: Number(row.total_tokens) || 0,
        cacheReadTokens: Number(row.cache_read_tokens) || 0,
        cacheWriteTokens: Number(row.cache_write_tokens) || 0,
        reasoningTokens: Number(row.reasoning_tokens) || 0,
        sanitizedUsage: Number(row.sanitized_usage) === 1,
        usageTrust: row.usage_trust ? String(row.usage_trust) : null,
        cacheAttribution: cacheAttribution(row),
        httpStatus: Number(row.http_status) || null,
        error: redact(error).slice(0, 500)
      };
    })
  };
}

// Explains a zero cache reading when the provider reported prompt tokens but
// neither cache column: a sanitized row, an Anthropic call with no hit, or an
// OpenAI-style gateway that omitted prompt_tokens_details.
function cacheAttribution(row) {
  if (Number(row.sanitized_usage) === 1) return 'sanitized';
  if (Number(row.input_tokens) > 0 && row.cache_read_tokens == null && row.cache_write_tokens == null) {
    return String(row.request_type || '') === 'anthropic' ? 'no_cache_hit' : 'gateway_omitted_cache_details';
  }
  return '';
}

// Cache totals over a rolling window. A call that reads nothing but writes a
// large prompt is the signature of a broken provider prefix; fresh input is
// counted separately because it is always billed uncached.
const CACHE_BREAK_MIN_WRITE_TOKENS = 20000;

export async function readCacheSummary(dbPath, {hours = 24} = {}) {
  if (!fs.existsSync(dbPath)) return {exists: false};
  const tables = new Set(await listTables(dbPath));
  if (!tables.has('llm_calls')) return {exists: true, calls: 0};
  const window = Math.max(1, Math.min(720, Number(hours) || 24));
  const sinceMs = Date.now() - window * 3600000;
  // Untrusted usage (sanitized_usage = 1) keeps the provider's raw numbers,
  // which can exceed the prompt; leave those rows out of the hit rate and
  // report how many were excluded instead.
  const hasSanitizedFlag = (await tableColumns(dbPath)).get('llm_calls')?.has('sanitized_usage') === true;
  const trustedOnly = hasSanitizedFlag ? ' AND sanitized_usage = 0' : '';
  const full = `SELECT COUNT(*) AS calls,
                       COALESCE(SUM(CASE WHEN request_type = 'anthropic'
                                         THEN MAX(0, COALESCE(input_tokens, 0))
                                         ELSE MAX(0, COALESCE(input_tokens, 0)
                                           - COALESCE(cache_read_tokens, 0)
                                           - COALESCE(cache_write_tokens, 0)) END), 0) AS input_tokens,
                       COALESCE(SUM(COALESCE(cache_read_tokens, 0)), 0) AS cache_read_tokens,
                       COALESCE(SUM(COALESCE(cache_write_tokens, 0)), 0) AS cache_write_tokens,
                       COALESCE(SUM(CASE WHEN COALESCE(cache_read_tokens, 0) = 0
                                           AND COALESCE(cache_write_tokens, 0) > ${CACHE_BREAK_MIN_WRITE_TOKENS}
                                         THEN 1 ELSE 0 END), 0) AS prefix_breaks
                FROM llm_calls WHERE created_at_ms >= ${sinceMs}${trustedOnly};`;
  let rows;
  let untrusted = 0;
  try {
    rows = parseJson(await sqlite(dbPath, full, {readonly: true, json: true, timeout: QUERY_TIMEOUT}));
    if (hasSanitizedFlag) {
      const counted = parseJson(await sqlite(dbPath,
        `SELECT COUNT(*) AS untrusted FROM llm_calls WHERE created_at_ms >= ${sinceMs} AND sanitized_usage = 1;`,
        {readonly: true, json: true, timeout: QUERY_TIMEOUT}));
      untrusted = Number(counted?.[0]?.untrusted) || 0;
    }
  } catch {
    // Older engine schemas lack cache_write_tokens; report what the read column carries.
    const minimal = `SELECT COUNT(*) AS calls,
                            COALESCE(SUM(COALESCE(input_tokens, 0)), 0) AS input_tokens,
                            COALESCE(SUM(COALESCE(cache_read_tokens, 0)), 0) AS cache_read_tokens
                     FROM llm_calls WHERE created_at_ms >= ${sinceMs};`;
    rows = parseJson(await sqlite(dbPath, minimal, {readonly: true, json: true, timeout: QUERY_TIMEOUT}));
  }
  const row = rows?.[0] || {};
  const inputTokens = Number(row.input_tokens) || 0;
  const cacheReadTokens = Number(row.cache_read_tokens) || 0;
  const cacheWriteTokens = Number(row.cache_write_tokens) || 0;
  // Anthropic reports fresh input only; OpenAI-style prompt_tokens already
  // includes cached tokens, so its fresh share is prompt minus both caches.
  const promptTokens = inputTokens + cacheReadTokens + cacheWriteTokens;
  return {
    exists: true,
    sinceMs,
    calls: Number(row.calls) || 0,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    promptTokens,
    hitRate: promptTokens > 0 ? cacheReadTokens / promptTokens : 0,
    prefixBreaks: Number(row.prefix_breaks) || 0,
    untrustedCalls: untrusted,
    // More than 30% untrusted rows means the gateway's usage is unreliable.
    usageUnreliable: untrusted > 0 && untrusted / ((Number(row.calls) || 0) + untrusted) > 0.3
  };
}

export async function readDatabase(dbPath, {deep = false} = {}) {
  if (!fs.existsSync(dbPath)) {
    return {exists: false, path: dbPath, file: fileSummary(dbPath), totals: {rows: 0, bytes: 0}, deep};
  }
  const tables = await listTables(dbPath);
  // Column introspection is fast and tells us whether one grouped scan over
  // messages can replace both the table totals and the two report queries.
  const columns = await tableColumns(dbPath);
  const grouped = canGroupMessages(tables, columns);
  const [page, messages, stats] = await Promise.all([
    pageInfo(dbPath),
    messageGroups(dbPath, tables, columns),
    tableStats(dbPath, grouped ? tables.filter((name) => name !== 'messages') : tables, columns, {deep})
  ]);
  const entries = stats.slice();
  if (grouped && messages.totals) {
    entries.push({name: 'messages', rows: messages.totals.rows, bytes: messages.totals.bytes, measured: true});
  }
  const categories = groupCategories(entries);
  const totals = entries.reduce((sum, entry) => ({
    rows: sum.rows + entry.rows,
    bytes: sum.bytes + entry.bytes
  }), {rows: 0, bytes: 0});
  return {
    exists: true,
    path: dbPath,
    file: fileSummary(dbPath),
    page,
    deep,
    totals,
    categories,
    conversations: messages.conversations,
    days: messages.days
  };
}

function countRows(statements, table, where = '', available) {
  if (available && !available.has(table)) return;
  statements.push(`INSERT OR REPLACE INTO _counts SELECT ${quoteText(table)}, COUNT(*) FROM ${quoteIdent(table)}${where ? ` WHERE ${where}` : ''};`);
}

function deleteRows(statements, table, where = '', available) {
  if (available && !available.has(table)) return;
  statements.push(`DELETE FROM ${quoteIdent(table)}${where ? ` WHERE ${where}` : ''};`);
}

export const DEFAULT_CACHE_DISK_LIMIT_BYTES = 1024 * 1024 * 1024;

function activeConversationGuard(tables) {
  const parts = ['active_run_id IS NULL'];
  if (tables.has('runs')) {
    parts.push("NOT EXISTS (SELECT 1 FROM runs r WHERE r.conversation_id = conversations.conversation_id AND r.status = 'running')");
  }
  return parts.join(' AND ');
}

function buildSessionsScript(days, tables, limit = 0, {excludeActive = false, orderOldest = false, ids = null, ignoreAge = false} = {}) {
  const cutoff = Date.now() - days * 86400000;
  // Retention runs while the engine keeps writing, so each pass removes a
  // bounded number of conversations and commits; the next pass continues.
  const cap = Number.isInteger(limit) && limit > 0 ? ` LIMIT ${limit}` : '';
  const where = [];
  if (Array.isArray(ids)) {
    const clean = ids.map((id) => String(id || '').trim()).filter(Boolean);
    if (!clean.length) return '';
    where.push(`conversation_id IN (${clean.map(quoteText).join(', ')})`);
  } else if (!ignoreAge) {
    where.push(`updated_at_ms < ${cutoff}`);
  }
  if (excludeActive) where.push(activeConversationGuard(tables));
  const whereClause = where.length ? ` WHERE ${where.join(' AND ')}` : '';
  const orderClause = orderOldest ? ' ORDER BY updated_at_ms ASC' : '';
  const doomed = '(SELECT conversation_id FROM _doomed)';
  const runScope = `(SELECT run_id FROM runs WHERE conversation_id IN ${doomed})`;
  const roundScope = `(SELECT round_id FROM tool_rounds WHERE run_id IN ${runScope})`;
  const statements = [
    'PRAGMA foreign_keys=ON;',
    'PRAGMA defer_foreign_keys=ON;',
    'BEGIN IMMEDIATE;',
    'CREATE TEMP TABLE _counts(t TEXT PRIMARY KEY, n INTEGER NOT NULL);',
    `CREATE TEMP TABLE _doomed AS SELECT conversation_id FROM conversations${whereClause}${orderClause}${cap};`,
    "INSERT OR REPLACE INTO _counts SELECT 'conversations', COUNT(*) FROM _doomed;"
  ];
  countRows(statements, 'messages', `conversation_id IN ${doomed}`, tables);
  countRows(statements, 'conversation_checkpoints', `conversation_id IN ${doomed}`, tables);
  countRows(statements, 'checkpoint_messages', `conversation_id IN ${doomed}`, tables);
  countRows(statements, 'input_anchors', `conversation_id IN ${doomed}`, tables);
  countRows(statements, 'runs', `conversation_id IN ${doomed}`, tables);
  countRows(statements, 'tool_rounds', `run_id IN ${runScope}`, tables);
  countRows(statements, 'tool_round_calls', `round_id IN ${roundScope}`, tables);

  // Children first: the engine enables foreign_keys, and checkpoint_messages
  // also points at messages, so the delete order carries the integrity.
  deleteRows(statements, 'tool_round_calls', `round_id IN ${roundScope}`, tables);
  deleteRows(statements, 'tool_rounds', `run_id IN ${runScope}`, tables);
  deleteRows(statements, 'runs', `conversation_id IN ${doomed}`, tables);
  deleteRows(statements, 'checkpoint_messages', `conversation_id IN ${doomed}`, tables);
  deleteRows(statements, 'input_anchors', `conversation_id IN ${doomed}`, tables);
  deleteRows(statements, 'conversation_checkpoints', `conversation_id IN ${doomed}`, tables);
  deleteRows(statements, 'messages', `conversation_id IN ${doomed}`, tables);
  deleteRows(statements, 'conversations', `conversation_id IN ${doomed}`, tables);
  statements.push('COMMIT;', 'SELECT t, n FROM _counts ORDER BY t;', 'DROP TABLE _counts;', 'DROP TABLE _doomed;');
  return statements.join('\n');
}

// Trace cleanup and online retention share one bounded batch: select at most
// `limit` calls and traces, then remove their children before the parents.
// Every call runs in its own transaction, so an interrupted cleanup leaves the
// earlier batches committed instead of one unbounded write holding the lock.
// `cutoff === null` means "all rows", not "rows older than the epoch".
function buildTracesBatchScript(tables, cutoff, limit) {
  const cap = Number.isInteger(limit) && limit > 0 ? ` LIMIT ${limit}` : '';
  const callsWhere = cutoff === null ? '' : ` WHERE created_at_ms < ${cutoff}`;
  const tracesWhere = cutoff === null ? '' : ` WHERE received_at_ms < ${cutoff}`;
  const calls = tables.has('llm_calls')
    ? `CREATE TEMP TABLE _calls AS SELECT call_id FROM llm_calls${callsWhere}${cap};`
    : 'CREATE TEMP TABLE _calls(call_id TEXT);';
  const traces = tables.has('cursor_run_traces')
    ? `CREATE TEMP TABLE _traces AS SELECT request_id FROM cursor_run_traces${tracesWhere}${cap};`
    : 'CREATE TEMP TABLE _traces(request_id TEXT);';
  const statements = [
    'PRAGMA foreign_keys=ON;',
    'PRAGMA defer_foreign_keys=ON;',
    'BEGIN IMMEDIATE;',
    'CREATE TEMP TABLE _counts(t TEXT PRIMARY KEY, n INTEGER NOT NULL);',
    calls,
    traces,
    "INSERT OR REPLACE INTO _counts SELECT 'llm_calls', COUNT(*) FROM _calls;",
    "INSERT OR REPLACE INTO _counts SELECT 'cursor_run_traces', COUNT(*) FROM _traces;"
  ];
  // Manual cleanup reports every table it touched; retention only needs the
  // two roots, so it skips the child counts (an indexed count per batch).
  if (cutoff === null) {
    countRows(statements, 'llm_call_requests', 'call_id IN (SELECT call_id FROM _calls)', tables);
    countRows(statements, 'llm_call_response_chunks', 'call_id IN (SELECT call_id FROM _calls)', tables);
    countRows(statements, 'cursor_run_trace_artifacts', 'request_id IN (SELECT request_id FROM _traces)', tables);
  }
  deleteRows(statements, 'llm_call_requests', 'call_id IN (SELECT call_id FROM _calls)', tables);
  deleteRows(statements, 'llm_call_response_chunks', 'call_id IN (SELECT call_id FROM _calls)', tables);
  deleteRows(statements, 'llm_calls', 'call_id IN (SELECT call_id FROM _calls)', tables);
  deleteRows(statements, 'cursor_run_trace_artifacts', 'request_id IN (SELECT request_id FROM _traces)', tables);
  deleteRows(statements, 'cursor_run_traces', 'request_id IN (SELECT request_id FROM _traces)', tables);
  statements.push('COMMIT;', 'SELECT t, n FROM _counts ORDER BY t;', 'DROP TABLE _counts;', 'DROP TABLE _calls;', 'DROP TABLE _traces;');
  return statements.join('\n');
}

function buildTracesScript(tables, limit) {
  return buildTracesBatchScript(tables, null, limit);
}

// Online retention: old call logs and traces are diagnostics, so they can be
// deleted in bounded transactions while the engine keeps running. The temp
// tables select one batch first; children are removed before their parents so
// foreign keys stay valid without relying on ON DELETE CASCADE.
function buildRetentionTracesScript(tables, cutoff, limit) {
  return buildTracesBatchScript(tables, cutoff, limit);
}

// A batched delete only removes children of the calls/traces it selected. Rows
// whose parent was already gone before the cleanup (foreign keys are not always
// enforced by the engine or by older data) would survive forever, and the old
// whole-table DELETE removed them. Once the parent tables have drained, the
// child tables are drained the same bounded way, which reports those rows too.
const TRACE_CHILD_TABLES = ['llm_call_requests', 'llm_call_response_chunks', 'cursor_run_trace_artifacts'];

// Dependency order for a full reset. Config tables (model_configs,
// service_settings, _sqlx_migrations) are deliberately absent. cleanDatabase
// drains one table at a time so a later table can never reference rows that an
// earlier batch left behind.
const CLEANUP_ALL_ORDER = [
  'tool_round_calls',
  'tool_rounds',
  'runs',
  'checkpoint_messages',
  'input_anchors',
  'conversation_checkpoints',
  'messages',
  'conversations',
  'llm_call_requests',
  'llm_call_response_chunks',
  'llm_calls',
  'cursor_run_trace_artifacts',
  'cursor_run_traces',
  'blob_edges',
  'blobs'
];

// Self-referencing tables must lose children before parents or an immediate
// foreign-key check would refuse a mid-table batch. The engine inserts the
// parent (and AUTOINCREMENT assigns it a lower checkpoint_id) before any child,
// so draining by descending id is O(n) instead of a correlated NOT EXISTS scan
// per batch. `runs.parent_run_id` is a soft reference with no foreign key in
// the engine schema, so runs needs no ordering at all.
const CLEANUP_SELF_REFERENCES = new Map([
  ['conversation_checkpoints', {key: 'checkpoint_id'}]
]);

// One bounded batch for a single table. The temp-table selection is what makes
// DELETE ... LIMIT unnecessary: stock SQLite lacks SQLITE_ENABLE_UPDATE_DELETE_LIMIT.
function buildTableBatchScript(table, limit) {
  const cap = Number.isInteger(limit) && limit > 0 ? ` LIMIT ${limit}` : '';
  const self = CLEANUP_SELF_REFERENCES.get(table);
  const source = self
    ? `SELECT rowid AS rid FROM ${quoteIdent(table)} ORDER BY ${quoteIdent(self.key)} DESC`
    : `SELECT rowid AS rid FROM ${quoteIdent(table)}`;
  const statements = [
    'PRAGMA foreign_keys=ON;',
    // A self-referencing cycle cannot be deleted row-by-row, but deleting all
    // of its rows inside one batch is valid; deferring the check to COMMIT lets
    // SQLite see the completed statement set (the old single-transaction reset
    // used the same pragma).
    'PRAGMA defer_foreign_keys=ON;',
    'BEGIN IMMEDIATE;',
    'CREATE TEMP TABLE _counts(t TEXT PRIMARY KEY, n INTEGER NOT NULL);',
    `CREATE TEMP TABLE _batch AS ${source}${cap};`,
    `INSERT OR REPLACE INTO _counts SELECT ${quoteText(table)}, COUNT(*) FROM _batch;`,
    `DELETE FROM ${quoteIdent(table)} WHERE rowid IN (SELECT rid FROM _batch);`,
    'COMMIT;',
    'SELECT t, n FROM _counts ORDER BY t;',
    'DROP TABLE _counts;',
    'DROP TABLE _batch;'
  ];
  return statements.join('\n');
}

function buildAllScript(table, limit) {
  return buildTableBatchScript(table, limit);
}

export function buildCleanupScript(scope, days, tables, limit = CLEANUP_BATCH, table = null) {
  if (scope === 'sessions') return buildSessionsScript(days, tables, limit);
  if (scope === 'traces') return buildTracesScript(tables, limit);
  if (!table) throw new Error('全量清理需要指定表名');
  return buildAllScript(table, limit);
}

export async function cleanDatabase(dbPath, {scope = 'traces', olderThanDays = 3, vacuum = true, backup = false, backupDir = path.join(path.dirname(dbPath), 'backups'), keepBackups = BACKUP_KEEP, batchSize = CLEANUP_BATCH, onPhase = null} = {}) {
  if (!['traces', 'sessions', 'all', 'vacuum'].includes(scope)) {
    throw new Error(`未知的清理范围：${scope || '空'}`);
  }
  if (!fs.existsSync(dbPath)) throw new Error('数据库尚未创建，暂无可清理的数据');
  if (scope === 'sessions' && (!Number.isInteger(olderThanDays) || olderThanDays < 1 || olderThanDays > 3650)) {
    throw new Error('保留天数需为 1–3650 的整数');
  }
  // Progress reporting is advisory: a failing callback must never abort the
  // cleanup that is already deleting data.
  const notePhase = (value) => {
    try { onPhase?.(value); } catch { /* ignore */ }
  };
  const started = Date.now();
  const before = sizes(dbPath);
  // A destructive scope may be irreversible; the backup is written before any
  // DELETE runs so a failed cleanup still leaves the original data recoverable.
  if (backup && scope !== 'vacuum') notePhase('backup');
  const backupResult = backup && scope !== 'vacuum'
    ? await backupDatabase(dbPath, backupDir, scope, keepBackups)
    : null;
  const counts = {};
  let batches = 0;
  if (scope !== 'vacuum') {
    notePhase('deleting');
    const tables = new Set(await listTables(dbPath));
    if (!tables.has('conversations') && scope === 'sessions') {
      throw new Error('数据库缺少会话表，无法按天清理');
    }
    const limit = Math.max(1, Math.min(100000, Number(batchSize) || CLEANUP_BATCH));
    const runBatch = async (script) => {
      const output = await sqlite(dbPath, script, {
        json: true,
        timeout: CLEANUP_TIMEOUT,
        busyTimeout: 15000
      });
      let deleted = 0;
      for (const row of parseJsonRows(output)) {
        const name = String(row.t || '');
        if (!name) continue;
        const count = Number(row.n) || 0;
        counts[name] = (counts[name] || 0) + count;
        deleted += count;
      }
      if (deleted > 0) batches += 1;
      return deleted;
    };
    // Drain a scope (or one table of a full reset) batch by batch. A batch
    // that deletes nothing means its selection is empty; every earlier batch
    // has already been committed, so only the final VACUUM needs to wait.
    const drain = async (scriptFor) => {
      for (let pass = 0; pass < CLEANUP_MAX_BATCHES; pass += 1) {
        if (!(await runBatch(scriptFor()))) return;
      }
      throw new Error(`清理批次超过 ${CLEANUP_MAX_BATCHES}，已中止`);
    };
    if (scope === 'all') {
      for (const table of CLEANUP_ALL_ORDER) {
        if (!tables.has(table)) continue;
        await drain(() => buildCleanupScript(scope, olderThanDays, tables, limit, table));
      }
    } else {
      await drain(() => buildCleanupScript(scope, olderThanDays, tables, limit));
      // The full reset drains every child table unconditionally, but trace
      // cleanup only touched children of the calls it selected. With the
      // parents empty, drain the child tables the same bounded way so
      // pre-existing orphans are removed and counted too.
      if (scope === 'traces') {
        for (const table of TRACE_CHILD_TABLES) {
          if (tables.has(table)) await drain(() => buildTableBatchScript(table, limit));
        }
      }
    }
  }
  let vacuumed = false;
  if (vacuum || scope === 'vacuum') {
    notePhase('vacuum');
    // VACUUM rewrites the whole file and needs an exclusive lock. The caller
    // stops the bridge first, so the only connection is this CLI process.
    // It runs once, after the batches above have fully drained their tables.
    await sqlite(dbPath,
      'PRAGMA wal_checkpoint(TRUNCATE);\nVACUUM;\nPRAGMA wal_checkpoint(TRUNCATE);',
      {timeout: VACUUM_TIMEOUT, busyTimeout: 15000});
    vacuumed = true;
  }
  notePhase('check');
  const check = await quickCheck(dbPath);
  const after = sizes(dbPath);
  return {
    scope,
    vacuumed,
    batches,
    backup: backupResult,
    check,
    counts,
    before,
    after,
    reclaimed: Math.max(0, before.total - after.total),
    durationMs: Date.now() - started
  };
}

export async function listIdleConversationIds(dbPath, {limit = 500, busyTimeout = 5000} = {}) {
  if (!dbPath || !fs.existsSync(dbPath)) return [];
  try {
    const tables = new Set(await listTables(dbPath));
    if (!tables.has('conversations')) return [];
    const cap = Math.max(1, Math.min(2000, Number(limit) || 500));
    const rows = parseJsonRows(await sqlite(
      dbPath,
      `SELECT conversation_id FROM conversations WHERE ${activeConversationGuard(tables)} ORDER BY updated_at_ms ASC LIMIT ${cap};`,
      {readonly: true, json: true, timeout: QUERY_TIMEOUT, busyTimeout}
    ));
    return rows.map((row) => String(row.conversation_id || '')).filter(Boolean);
  } catch {
    return [];
  }
}

async function liveDatabaseBytes(dbPath) {
  try {
    const page = await pageInfo(dbPath);
    if (!page.pageSize || !page.pageCount) return sizes(dbPath).db;
    const livePages = Math.max(0, page.pageCount - (page.freelistCount || 0));
    return livePages * page.pageSize;
  } catch {
    return sizes(dbPath).db;
  }
}

// Automatic retention used by the supervisor. It never stops the engine and
// never vacuums: bounded deletes in short transactions keep WAL writers
// moving, and the freed pages are reused by later writes. Manual cleanup
// remains the way to reclaim disk space.
export async function pruneDatabase(dbPath, {
  tracesDays = 0,
  sessionsDays = 0,
  diskLimitBytes = DEFAULT_CACHE_DISK_LIMIT_BYTES,
  deletedConversationIds = [],
  batchSize = 200,
  busyTimeout = 15000,
  maxBatches = 50,
  check = true,
  gcBlobs = null
} = {}) {
  const result = {
    exists: fs.existsSync(dbPath),
    at: new Date().toISOString(),
    calls: 0,
    traces: 0,
    sessions: 0,
    deletedCursorSessions: 0,
    blobsDeleted: 0,
    diskLimitBytes: Number(diskLimitBytes) > 0 ? Number(diskLimitBytes) : 0,
    liveBytes: null,
    batches: 0,
    durationMs: 0,
    check: null,
    error: null
  };
  if (!result.exists) return result;
  const cursorDeleted = Array.isArray(deletedConversationIds)
    ? [...new Set(deletedConversationIds.map((id) => String(id || '').trim()).filter(Boolean))]
    : [];
  const canPruneSessions = Number(sessionsDays) > 0;
  if (!(Number(tracesDays) > 0) && !canPruneSessions && !cursorDeleted.length) return result;
  const started = Date.now();
  const tables = new Set(await listTables(dbPath));
  const batch = Math.max(1, Math.min(2000, Number(batchSize) || 200));
  const passes = Math.max(1, Math.min(200, Number(maxBatches) || 50));
  const run = async (script) => {
    if (!script) return {};
    const output = await sqlite(dbPath, script, {json: true, timeout: CLEANUP_TIMEOUT, busyTimeout});
    const counts = {};
    for (const row of parseJsonRows(output)) {
      const name = String(row.t || '');
      if (name) counts[name] = Number(row.n) || 0;
    }
    result.batches += 1;
    return counts;
  };
  try {
    if (Number(tracesDays) > 0) {
      const cutoff = Date.now() - Number(tracesDays) * 86400000;
      for (let pass = 0; pass < passes; pass += 1) {
        const counts = await run(buildRetentionTracesScript(tables, cutoff, batch));
        const calls = counts.llm_calls || 0;
        const traces = counts.cursor_run_traces || 0;
        result.calls += calls;
        result.traces += traces;
        if (!calls && !traces) break;
      }
    }
    if (cursorDeleted.length && tables.has('conversations')) {
      for (let offset = 0; offset < cursorDeleted.length; offset += batch) {
        const chunk = cursorDeleted.slice(offset, offset + batch);
        const counts = await run(buildSessionsScript(0, tables, batch, {excludeActive: true, ids: chunk}));
        const deleted = counts.conversations || 0;
        result.deletedCursorSessions += deleted;
        result.sessions += deleted;
      }
    }
    if (canPruneSessions && tables.has('conversations')) {
      for (let pass = 0; pass < passes; pass += 1) {
        const counts = await run(buildSessionsScript(Number(sessionsDays), tables, batch, {excludeActive: true, orderOldest: true}));
        const deleted = counts.conversations || 0;
        result.sessions += deleted;
        if (!deleted) break;
      }
      // Enforce the disk cache cap using live pages (excluding freelist), because
      // online retention never runs VACUUM and file size alone stays flat.
      if (result.diskLimitBytes > 0) {
        const capBatch = Math.min(batch, 50);
        for (let pass = 0; pass < passes; pass += 1) {
          const live = await liveDatabaseBytes(dbPath);
          result.liveBytes = live;
          if (live <= result.diskLimitBytes) break;
          const counts = await run(buildSessionsScript(0, tables, capBatch, {excludeActive: true, orderOldest: true, ignoreAge: true}));
          const deleted = counts.conversations || 0;
          result.sessions += deleted;
          if (!deleted) break;
        }
      }
    }
    if (gcBlobs && (result.sessions > 0 || result.calls > 0 || result.traces > 0 || (canPruneSessions && result.diskLimitBytes > 0))) {
      try {
        const gc = await gcBlobs();
        if (gc && Number.isFinite(Number(gc.deleted))) result.blobsDeleted = Number(gc.deleted);
      } catch {
        // Older pinned engine binaries lack --gc-blobs; keep retention non-fatal.
      }
    }
    if (result.liveBytes === null) result.liveBytes = await liveDatabaseBytes(dbPath);
  } catch (error) {
    result.error = String(error?.message || error);
  }
  try { await sqlite(dbPath, 'PRAGMA optimize;', {busyTimeout, timeout: QUERY_TIMEOUT}); } catch { /* best effort */ }
  // quick_check scans the whole database; the background worker skips it
  // because it would keep the database busy far longer than the deletes
  // themselves. Manual cleanup keeps verifying the result.
  if (check) result.check = await quickCheck(dbPath);
  result.durationMs = Date.now() - started;
  return result;
}

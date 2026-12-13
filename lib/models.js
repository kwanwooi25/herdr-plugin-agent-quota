// Which model each agent pane is running, for the sidebar `$umodel` token.
//
// Every source is a local file the agent itself writes, so the reporter can
// watch it and refresh the token as soon as the model changes:
//
//   claude  <CLAUDE_CONFIG_DIR>/projects/*/<session id>.jsonl
//           last main-thread assistant message → message.model
//   codex   <CODEX_HOME>/sessions/YYYY/MM/DD/rollout-*-<session id>.jsonl
//           last turn_context event → payload.model
//   agy     ~/.gemini/antigravity-cli/settings.json → model (the CLI's
//           current /model choice, shared by every agy pane)
//   omp     the session log path Herdr reports → last "model" field
//   opencode  <XDG_DATA_HOME>/opencode/opencode.db (SQLite), row <session id>
//           of session_v2 → model.id, plus model.providerID for quota routing
//
// Values are the raw model IDs the agents record (claude-opus-4-1,
// gpt-5-codex, "Orchestrator (Neon)", glm-5.4), except omp, whose vendor
// prefix is dropped.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { execFileSync } = require("node:child_process");

const CHUNK = 256 * 1024;
const MAX_SCAN = 4 * 1024 * 1024;
const MISS_RETRY_MS = 4_000;
const QUERY_MIN_MS = 1_000; // a database is queried at most this often per session
const CACHE_MAX = 256;
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

function home(env, fallback) {
  const v = process.env[env];
  return v && v.trim() ? v : path.join(os.homedir(), fallback);
}

// Metadata values are shown in the terminal; drop control characters.
function clean(s) {
  return String(s).replace(/[\x00-\x1f\x7f-\x9f]/g, "").trim();
}

function exists(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

// Insert into a Map kept to the CACHE_MAX most recently set entries.
function remember(map, key, value) {
  map.delete(key);
  map.set(key, value);
  if (map.size > CACHE_MAX) map.delete(map.keys().next().value);
}

function readdir(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

// ------------------------------------------------------------- file reads
//
// Readers return the model, null when the file names none, or undefined when
// the file could not be read (so the caller retries instead of caching it).

// Scan a JSONL file from the end and return the first non-empty pick(obj)
// among lines containing `needle`. Reads backwards in CHUNK-sized steps, up
// to MAX_SCAN bytes and not below byte `floor`, so long transcripts cost
// only their tail.
function tailFind(file, needle, pick, floor = 0) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    let end = fs.fstatSync(fd).size;
    let carry = Buffer.alloc(0); // start of the chunk after this one: a line cut at its start
    let scanned = 0;
    while (end > floor && scanned < MAX_SCAN) {
      const start = Math.max(floor, end - CHUNK);
      const buf = Buffer.alloc(end - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      scanned += buf.length;
      end = start;
      const data = carry.length ? Buffer.concat([buf, carry]) : buf;
      let body = data;
      if (start > 0) {
        // Bytes before the first newline belong to a line that starts in an
        // earlier chunk: keep them for the next read.
        const cut = data.indexOf(0x0a);
        if (cut === -1) {
          carry = data;
          continue;
        }
        carry = data.subarray(0, cut);
        body = data.subarray(cut + 1);
      }
      const lines = body.toString("utf8").split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].includes(needle)) continue;
        let obj;
        try {
          obj = JSON.parse(lines[i]);
        } catch {
          continue; // a line still being written, or not JSON
        }
        const value = pick(obj);
        if (value) return value;
      }
    }
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
  return null;
}

function claudeModel(file, floor) {
  return tailFind(file, '"assistant"', (o) => {
    if (o.type !== "assistant" || o.isSidechain) return null;
    const model = o.message && o.message.model;
    return typeof model === "string" && model && model !== "<synthetic>" ? model : null;
  }, floor);
}

function codexModel(file, floor) {
  return tailFind(file, '"turn_context"', (o) => {
    const model = o.type === "turn_context" && o.payload && o.payload.model;
    return typeof model === "string" && model ? model : null;
  }, floor);
}

function agyModel(file) {
  try {
    const model = JSON.parse(fs.readFileSync(file, "utf8")).model;
    return typeof model === "string" && model ? model : null;
  } catch {
    return undefined; // unreadable, or caught mid-rewrite
  }
}

// omp records model_change events (and per-message model fields) in its
// session jsonl; the last occurrence in the tail is the active model.
function ompModel(sessionPath) {
  try {
    const fd = fs.openSync(sessionPath, "r");
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, 65536);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    fs.closeSync(fd);
    const matches = buf.toString("utf8").match(/"model":"([^"]+)"/g);
    if (matches) {
      const model = matches[matches.length - 1].slice(9, -1);
      return model.replace(/^[^/]*\//, ""); // drop vendor prefix
    }
    return null;
  } catch {
    return undefined;
  }
}

// OpenCode keeps its sessions in SQLite. session_v2.model holds the session's
// current model as JSON, e.g. {"id":"glm-5.4","providerID":"ollama-cloud"}.
let sqlite; // the node:sqlite module, or false on a Node without it

function sessionModelJson(db, id) {
  if (!SAFE_ID.test(id)) return null;
  if (sqlite === undefined) {
    try {
      sqlite = require("node:sqlite");
    } catch {
      sqlite = false;
    }
  }
  if (sqlite) {
    let conn;
    try {
      // Read-only, so it never creates the file or takes a write lock; the
      // timeout rides out a checkpoint in progress.
      conn = new sqlite.DatabaseSync(db, { readOnly: true, timeout: 250 });
      const row = conn.prepare("SELECT model FROM session_v2 WHERE id = ?").get(id);
      return row ? row.model : null;
    } finally {
      if (conn) {
        try {
          conn.close();
        } catch {}
      }
    }
  }
  // Older Node: the sqlite3 CLI. `id` matched SAFE_ID, so it is safe inline;
  // the short timeout bounds how long this blocks the reporter.
  const out = execFileSync("sqlite3", ["-readonly", db, `SELECT model FROM session_v2 WHERE id = '${id}'`], {
    encoding: "utf8",
    timeout: 1_000,
    stdio: ["ignore", "pipe", "ignore"],
  });
  return out.trim() || null;
}

// { model, provider } for an OpenCode session, null when it has no model yet,
// undefined when the database could not be read.
function opencodeModel(db, id) {
  let raw;
  try {
    raw = sessionModelJson(db, id);
  } catch {
    return undefined;
  }
  if (!raw) return null;
  try {
    const m = JSON.parse(raw);
    if (!m || typeof m.id !== "string" || !m.id) return null;
    return { model: m.id, provider: typeof m.providerID === "string" ? m.providerID : null };
  } catch {
    return null;
  }
}

// --------------------------------------------------------- path resolving

// session id → resolved file, and session id → time of the last failed
// lookup (a new session's file appears only after its first turn).
const resolved = new Map();
const misses = new Map();

function resolveOnce(key, find) {
  const hit = resolved.get(key);
  if (hit && exists(hit)) return hit;
  resolved.delete(key);
  const missedAt = misses.get(key);
  if (missedAt && Date.now() - missedAt < MISS_RETRY_MS) return null;
  const found = find();
  if (found) {
    remember(resolved, key, found);
    misses.delete(key);
  } else {
    remember(misses, key, Date.now());
  }
  return found;
}

function claudeTranscript(id, cwd) {
  return resolveOnce(`claude:${id}`, () => {
    const root = path.join(home("CLAUDE_CONFIG_DIR", ".claude"), "projects");
    const file = `${id}.jsonl`;
    // Claude Code names a project dir after its cwd with every
    // non-alphanumeric character turned into "-"; try the pane's cwd first.
    if (cwd) {
      const guess = path.join(root, String(cwd).replace(/[^A-Za-z0-9]/g, "-"), file);
      if (exists(guess)) return guess;
    }
    for (const dir of readdir(root)) {
      const p = path.join(root, dir, file);
      if (exists(p)) return p;
    }
    return null;
  });
}

function codexRollout(id) {
  return resolveOnce(`codex:${id}`, () => {
    const root = path.join(home("CODEX_HOME", ".codex"), "sessions");
    const suffix = `-${id}.jsonl`;
    const desc = (dir) => readdir(dir).sort().reverse();
    for (const y of desc(root)) {
      for (const m of desc(path.join(root, y))) {
        for (const d of desc(path.join(root, y, m))) {
          const dir = path.join(root, y, m, d);
          const name = readdir(dir).find((f) => f.startsWith("rollout-") && f.endsWith(suffix));
          if (name) return path.join(dir, name);
        }
      }
    }
    return null;
  });
}

// Identifies a file's current contents well enough to skip re-reading it.
function fileStamp(file) {
  try {
    const st = fs.statSync(file);
    return `${st.ino}:${st.size}:${st.mtimeMs}`;
  } catch {
    return "-";
  }
}

function agySettings() {
  return path.join(os.homedir(), ".gemini", "antigravity-cli", "settings.json");
}

function opencodeDb() {
  return path.join(home("XDG_DATA_HOME", path.join(".local", "share")), "opencode", "opencode.db");
}

// ------------------------------------------------------------------- api

// The file holding an agent pane's model, how to read it, and whether it is
// an append-only log; null when the kind is unsupported or its file is not
// there (yet). A database source has `query` and `stamp` instead of `read`:
// `path` is then only the file to watch for changes.
function modelSource(agent) {
  const session = agent && agent.agent_session;
  const id =
    session && session.kind === "id" && SAFE_ID.test(String(session.value)) ? String(session.value) : null;
  switch (agent && agent.agent) {
    case "claude": {
      const p = id && claudeTranscript(id, agent.foreground_cwd || agent.cwd);
      return p ? { path: p, read: claudeModel, append: true } : null;
    }
    case "codex": {
      const p = id && codexRollout(id);
      return p ? { path: p, read: codexModel, append: true } : null;
    }
    case "agy":
      return { path: agySettings(), read: agyModel, append: false };
    case "omp":
      return session && session.kind === "path" && session.value
        ? { path: String(session.value), read: ompModel, append: true }
        : null;
    case "opencode": {
      const db = opencodeDb();
      if (!id || !exists(db)) return null;
      // A write lands in the write-ahead log first, so that file changes as
      // soon as the session's model does.
      const wal = `${db}-wal`;
      return {
        path: wal,
        key: `opencode:${id}`,
        stamp: () => `${fileStamp(db)}|${fileStamp(wal)}`,
        query: () => opencodeModel(db, id),
      };
    }
    default:
      return null;
  }
}

// file → { ino, size, mtimeMs, value }: re-read a file only after it changes.
const reads = new Map();

function cachedRead({ path: file, read, append }) {
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    return null;
  }
  const hit = reads.get(file);
  const same = hit && hit.ino === st.ino;
  if (same && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.value;
  // An append-only log that grew: scan only what is new (plus one chunk, for
  // a line that was still being written), and keep the last known model when
  // the new part names none. Anything else is scanned from the end.
  const grew = append && same && st.size >= hit.size;
  let value = read(file, grew ? Math.max(0, hit.size - CHUNK) : 0);
  if (value === undefined) return same ? hit.value : null; // read failed: retry next time
  if (!value && grew) value = hit.value;
  remember(reads, file, { ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, value });
  return value;
}

// source key → { at, stamp, info }: the last query of a database source. Its
// files change with every write the agent makes (each streamed part, for
// OpenCode), so a query is skipped while they are unchanged and runs at most
// every QUERY_MIN_MS; a failed query keeps the last info and is retried.
const queried = new Map();

function queryModel(source) {
  const stamp = source.stamp();
  const last = queried.get(source.key);
  if (last && (last.stamp === stamp || Date.now() - last.at < QUERY_MIN_MS)) return last.info;
  const info = source.query();
  if (info === undefined) {
    remember(queried, source.key, { at: Date.now(), stamp: null, info: last ? last.info : null });
    return last ? last.info : null;
  }
  remember(queried, source.key, { at: Date.now(), stamp, info });
  return info;
}

// { model, provider } for an agent pane, or null when the model is unknown.
// `provider` is set only where the agent records it (OpenCode).
function paneModelInfo(agent) {
  const source = modelSource(agent);
  if (!source) return null;
  let info;
  if (source.query) {
    info = queryModel(source);
  } else {
    const model = cachedRead(source);
    info = model ? { model, provider: null } : null;
  }
  const model = info ? clean(info.model) : "";
  if (!model) return null;
  return { model, provider: info.provider ? clean(info.provider) || null : null };
}

// The model an agent pane is running, or null when unknown.
function paneModel(agent) {
  const info = paneModelInfo(agent);
  return info ? info.model : null;
}

module.exports = {
  modelSource,
  paneModel,
  paneModelInfo,
  tailFind,
  claudeModel,
  codexModel,
  agyModel,
  ompModel,
  opencodeModel,
};

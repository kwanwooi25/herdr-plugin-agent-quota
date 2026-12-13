// Sidebar usage tokens: report a `$usage` pane-metadata token to every live
// agent pane so the Herdr sidebar renders a per-agent text gauge row, e.g.
//
//   CC 5h ▰▰▱▱▱ 44% · wk ▰▰▰▰▱ 73%
//
// Requires a `$usage` token row in [ui.sidebar.agents] rows (see README).
//
// Modes:
//   --toggle   action entrypoint: start the reporter, or stop it if running
//   --resume   startup hook: restart the reporter when it was left enabled
//   --run      the reporter loop itself (spawned detached by the other two)
//
// Which vendor quota an agent kind shows, and whether percentages are used or
// remaining, comes from <HERDR_PLUGIN_CONFIG_DIR>/sidebar.toml (seeded with
// commented defaults on first run; see lib/config.js).
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

const herdr = process.env.HERDR_BIN_PATH ?? "herdr";
const stateDir = process.env.HERDR_PLUGIN_STATE_DIR || path.join(__dirname, "..", ".state");
const configDir = process.env.HERDR_PLUGIN_CONFIG_DIR || null;

const SOURCE = "herdr-plugin-agent-quota";
const INTERVAL_MS = 60_000;
const MODEL_POLL_MS = 250;
const DISCOVER_MS = 5_000;
const TTL_MS = 5 * 60_000; // tokens vanish shortly after the reporter dies
const GAUGE_W = 5;

const pidPath = path.join(stateDir, "sidebar-reporter.pid");
const flagPath = path.join(stateDir, "sidebar-reporter.enabled");
const logPath = path.join(stateDir, "sidebar-reporter.log");

const { loadSidebarConfig } = require("../lib/config");
const SHORT = { claude: "CC", codex: "CDX", grok: "GRX", agy: "AGY", ollama: "OLL" };

function run(args) {
  const r = spawnSync(herdr, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (r.error) throw new Error(`${herdr}: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`herdr ${args.join(" ")}: ${(r.stderr || r.stdout || "").trim()}`);
  return r.stdout.trim() ? JSON.parse(r.stdout) : null;
}

function loadConfig() {
  return loadSidebarConfig(configDir);
}

function alivePid() {
  try {
    const pid = parseInt(fs.readFileSync(pidPath, "utf8"), 10);
    if (pid > 0) {
      process.kill(pid, 0);
      return pid;
    }
  } catch {}
  return null;
}

// ------------------------------------------------------------------ text

// A token has one color, so filled and empty cells differ by shape. It gets
// the percentage as displayed (rounded), so the bar always agrees with the
// number: any nonzero shown value fills at least one cell (one eighth for
// "blocks"). A nonfinite value draws as 0.
const GAUGE_CELLS = {
  boxes: ["\u25b0", "\u25b1"], // ▰ ▱
  lines: ["\u2501", "\u2500"], // ━ ─
  dots: ["\u25cf", "\u25cb"], // ● ○
};
const EIGHTHS = ["", "\u258f", "\u258e", "\u258d", "\u258c", "\u258b", "\u258a", "\u2589"]; // ▏…▉

function gaugeText(pct, style = "boxes") {
  const p = Number.isFinite(pct) ? Math.max(0, Math.min(100, pct)) : 0;
  if (style === "none") return "";
  if (style === "blocks") {
    const eighths = Math.max(p > 0 ? 1 : 0, Math.round((p / 100) * GAUGE_W * 8));
    const full = Math.floor(eighths / 8);
    const part = EIGHTHS[eighths % 8];
    return "\u2588".repeat(full) + part + "\u2591".repeat(GAUGE_W - full - (part ? 1 : 0)); // █ … ░
  }
  const [on, off] = GAUGE_CELLS[style] || GAUGE_CELLS.boxes;
  const filled = Math.max(p > 0 ? 1 : 0, Math.round((p / 100) * GAUGE_W));
  return on.repeat(filled) + off.repeat(GAUGE_W - filled);
}

// Sidebar tokens per pane. Dynamic color via severity-variant tokens: each
// window slot (u1, u2, u3) has _ok/_warn/_bad variants, statically colored in
// [ui.sidebar.agents] rows; exactly one variant per slot carries the value,
// the rest are cleared, and Herdr hides valueless tokens. `_na` carries an
// elapsed window (reset passed, no fresh sample) as a dim honest `-%`, so a
// stale fallback still shows every window instead of dropping the session
// one. `umodel` names the model the pane's agent is currently running
// (lib/models.js).
const SLOTS = 3;
const VARIANTS = ["ok", "warn", "bad", "na"];
const ALL_TOKENS = ["upfx"]
  .concat(Array.from({ length: SLOTS }, (_, i) => VARIANTS.map((s) => `u${i + 1}_${s}`)).flat())
  .concat(["umodel"]);

function severity(usedPct) {
  return usedPct >= 80 ? "bad" : usedPct >= 50 ? "warn" : "ok";
}

const STALE_MS = 30 * 60_000;

function fmtAge(ms) {
  const m = Math.round((Date.now() - ms) / 60_000);
  if (m < 60) return `${m}m`;
  if (m < 1440) return `${Math.round(m / 60)}h`;
  return `${Math.round(m / 1440)}d`;
}

// clock "12h": 11:19pm, Nov 29 6pm; "24h": 23:19, Nov 29 18:00.
function fmtReset(ms, clock = "12h") {
  const reset = new Date(ms);
  if (!Number.isFinite(reset.getTime())) return null;
  const now = new Date();
  const sameDay =
    reset.getFullYear() === now.getFullYear() &&
    reset.getMonth() === now.getMonth() &&
    reset.getDate() === now.getDate();
  const minute = String(reset.getMinutes()).padStart(2, "0");
  const month = reset.toLocaleString("en-US", { month: "short" });
  if (clock === "24h") {
    const time = `${String(reset.getHours()).padStart(2, "0")}:${minute}`;
    return sameDay ? time : `${month} ${reset.getDate()} ${time}`;
  }
  const hour = reset.getHours() % 12 || 12;
  const period = reset.getHours() < 12 ? "am" : "pm";
  if (sameDay) return `${hour}:${minute}${period}`;
  const time = minute === "00" ? `${hour}${period}` : `${hour}:${minute}${period}`;
  return `${month} ${reset.getDate()} ${time}`;
}

function usageTokens(vendor, snap, display, gauge, clock) {
  const { summaryWindows } = require("../lib/limits");
  const windows = summaryWindows(snap);
  if (windows.length === 0) return null;
  // A stale fallback sample (no live data for a while) must not wear a
  // confident severity color: render dim with its age instead.
  const stale = !snap.live && Date.now() - snap.asOfMs > STALE_MS;
  const tokens = { upfx: SHORT[vendor] };
  windows.slice(0, SLOTS).forEach((w, i) => {
    if (w.resetsAt && w.resetsAt < Date.now()) {
      tokens[`u${i + 1}_na`] = `${w.label} -%`;
      return;
    }
    const used = Math.max(0, Math.min(100, w.pct));
    const shown = Math.round(display === "remaining" ? 100 - used : used);
    const reset = w.resetsAt ? fmtReset(w.resetsAt, clock) : null;
    const resetSuffix = reset ? ` ↻${reset}` : "";
    if (stale) {
      tokens[`u${i + 1}_na`] = `${w.label} ${shown}% ·${fmtAge(snap.asOfMs)}${resetSuffix}`;
      return;
    }
    const bar = gaugeText(shown, gauge);
    tokens[`u${i + 1}_${severity(used)}`] =
      `${w.label} ${bar ? `${bar} ` : ""}${shown}%${resetSuffix}`;
  });
  return tokens;
}

// ------------------------------------------------------ model detection

const { modelSource, paneModelInfo } = require("../lib/models");

// An omp pane can run any vendor's model; its quota follows the model.
function vendorForModel(model) {
  const m = model.toLowerCase();
  if (m.includes("claude")) return "claude";
  if (m.includes("gpt") || m.includes("codex")) return "codex";
  if (m.includes("grok")) return "grok";
  return null;
}
let lastSeq = 0;

function nextSeq() {
  lastSeq = Math.max(Date.now(), lastSeq + 1);
  return String(lastSeq);
}

// OpenCode records which provider serves its model; these share a quota the
// reporter already tracks.
const PROVIDER_VENDOR = { anthropic: "claude", openai: "codex", xai: "grok", "ollama-cloud": "ollama" };

function providerVendor(provider, model) {
  // A cloud model reached through the local Ollama server (glm-5.4:cloud,
  // gpt-oss:120b-cloud) counts against Ollama Cloud; a local model does not.
  if (provider === "ollama") return /[:-]cloud$/i.test(model) ? "ollama" : null;
  return PROVIDER_VENDOR[provider] || null;
}

function agentTokens(agent, limits, cfg) {
  let vendor = cfg.kindMap[agent.agent];
  const info = cfg.showModel ? paneModelInfo(agent) : null;
  const model = info ? info.model : null;
  if (model && agent.agent === "omp") vendor = vendorForModel(model) || vendor;
  if (info && info.provider) vendor = providerVendor(info.provider, info.model) || vendor;
  const tokens = (vendor && usageTokens(vendor, limits[vendor], cfg.display, cfg.gauge, cfg.clock)) || {};
  if (model) tokens.umodel = model;
  // What a model change can alter: the token, and which quota row shows.
  return { model, key: `${vendor || ""}\n${model || ""}`, tokens };
}

// Send a pane its tokens and clear the rest. A pane with no tokens gets an
// all-clear only when it carried some before, so a model or quota row that
// went away does not linger until the TTL. Returns whether the pane now
// carries tokens.
function reportAgent(agent, snapshot, hadTokens) {
  const empty = Object.keys(snapshot.tokens).length === 0;
  if (empty && !hadTokens) return false;
  const args = [
    "pane",
    "report-metadata",
    agent.pane_id,
    "--source",
    SOURCE,
    "--seq",
    nextSeq(),
    "--ttl-ms",
    String(TTL_MS),
  ];
  for (const name of ALL_TOKENS) {
    if (snapshot.tokens[name] !== undefined) args.push("--token", `${name}=${snapshot.tokens[name]}`);
    else args.push("--clear-token", name);
  }
  run(args);
  return !empty;
}

function refreshModel(runtime, paneId, cfg = loadConfig()) {
  const agent = runtime.agents.get(paneId);
  if (!agent) return;
  const snapshot = agentTokens(agent, runtime.limits, cfg);
  if (snapshot.key === runtime.models.get(paneId)) return;
  try {
    if (reportAgent(agent, snapshot, runtime.reported.has(paneId))) runtime.reported.add(paneId);
    else runtime.reported.delete(paneId);
    runtime.models.set(paneId, snapshot.key);
  } catch (e) {
    process.stderr.write(`[${new Date().toISOString()}] model report ${paneId}: ${e.message}\n`);
  }
}

function syncModelWatchers(runtime, cfg) {
  const desired = new Map();
  if (cfg.showModel) {
    for (const agent of runtime.agents.values()) {
      const source = modelSource(agent);
      if (source) desired.set(agent.pane_id, source.path);
    }
  }

  for (const [paneId, watched] of runtime.watchers) {
    if (desired.get(paneId) === watched.path) continue;
    fs.unwatchFile(watched.path, watched.listener);
    runtime.watchers.delete(paneId);
    runtime.models.delete(paneId);
  }
  for (const [paneId, sessionPath] of desired) {
    if (runtime.watchers.has(paneId)) continue;
    const listener = () => refreshModel(runtime, paneId);
    fs.watchFile(sessionPath, { persistent: false, interval: MODEL_POLL_MS }, listener);
    runtime.watchers.set(paneId, { path: sessionPath, listener });
  }
}

function closeModelWatchers(runtime) {
  for (const watched of runtime.watchers.values()) {
    fs.unwatchFile(watched.path, watched.listener);
  }
  runtime.watchers.clear();
}

function setAgents(runtime) {
  const agents = run(["agent", "list"]).result.agents || [];
  runtime.agents = new Map(agents.filter((a) => a.pane_id).map((a) => [a.pane_id, a]));
}

// Between quota ticks: pick up new panes, new sessions (/clear, resume) and
// session files that did not exist yet, so a model shows within seconds
// instead of at the next tick.
function discover(runtime) {
  const cfg = loadConfig();
  if (!cfg.showModel) return;
  setAgents(runtime);
  syncModelWatchers(runtime, cfg);
  for (const paneId of runtime.agents.keys()) refreshModel(runtime, paneId, cfg);
}

// ------------------------------------------------------------------ loop

async function tick(runtime) {
  const { collectLimits } = require("../lib/limits");
  const limits = await collectLimits();
  process.stderr.write(
    `[${new Date().toISOString()}] limits ` +
      ["claude", "codex", "grok", "agy", "ollama"]
        .map((v) => `${v}=${limits[v] ? (limits[v].live ? "live" : "file") : "none"}`)
        .join(" ") +
      "\n",
  );
  const cfg = loadConfig();
  runtime.limits = limits;
  setAgents(runtime);
  syncModelWatchers(runtime, cfg);

  const reported = new Set();
  for (const agent of runtime.agents.values()) {
    const paneId = agent.pane_id;
    const hadTokens = runtime.reported.has(paneId);
    try {
      const snapshot = agentTokens(agent, limits, cfg);
      if (reportAgent(agent, snapshot, hadTokens)) reported.add(paneId);
      runtime.models.set(paneId, snapshot.key);
    } catch (e) {
      if (hadTokens) reported.add(paneId); // still to be cleared on exit
      process.stderr.write(`[${new Date().toISOString()}] report ${paneId}: ${e.message}\n`);
    }
  }
  runtime.reported = reported;
}

function clearAll(reported) {
  const seq = nextSeq();
  for (const paneId of reported) {
    const args = ["pane", "report-metadata", paneId, "--source", SOURCE, "--seq", seq];
    for (const name of ALL_TOKENS) args.push("--clear-token", name);
    try {
      run(args);
    } catch {}
  }
}

async function runMode() {
  fs.mkdirSync(stateDir, { recursive: true });
  const other = alivePid();
  if (other && other !== process.pid) process.exit(0); // already running
  fs.writeFileSync(pidPath, String(process.pid));

  const runtime = {
    agents: new Map(),
    limits: {},
    models: new Map(),
    reported: new Set(),
    watchers: new Map(),
  };
  const quit = () => {
    closeModelWatchers(runtime);
    clearAll(runtime.reported);
    try {
      if (parseInt(fs.readFileSync(pidPath, "utf8"), 10) === process.pid) fs.rmSync(pidPath);
    } catch {}
    process.exit(0);
  };
  process.on("SIGINT", quit);
  process.on("SIGTERM", quit);

  let busy = false;
  const safeTick = async () => {
    if (busy) return;
    busy = true;
    try {
      await tick(runtime);
    } catch (e) {
      process.stderr.write(`[${new Date().toISOString()}] tick: ${e.stack || e}\n`);
    } finally {
      busy = false;
    }
  };
  const safeDiscover = () => {
    try {
      discover(runtime);
    } catch (e) {
      process.stderr.write(`[${new Date().toISOString()}] discover: ${e.message}\n`);
    }
  };
  await safeTick(); // discovery reports quota too, so it starts once limits are known
  setInterval(safeTick, INTERVAL_MS);
  setInterval(safeDiscover, DISCOVER_MS);
}

// ------------------------------------------------------------------ control

function spawnDetached() {
  fs.mkdirSync(stateDir, { recursive: true });
  const fd = fs.openSync(logPath, "w");
  const child = spawn(process.execPath, [__filename, "--run"], {
    detached: true,
    stdio: ["ignore", fd, fd],
    env: process.env,
  });
  child.unref();
  fs.closeSync(fd);
  return child.pid;
}

function toggleMode() {
  const pid = alivePid();
  if (pid) {
    process.kill(pid, "SIGTERM");
    try { fs.rmSync(flagPath); } catch {}
    process.stdout.write(`sidebar usage reporter stopped (pid ${pid})\n`);
    return;
  }
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(flagPath, "");
  const child = spawnDetached();
  process.stdout.write(`sidebar usage reporter started (pid ${child})\n`);
}

function resumeMode() {
  if (!fs.existsSync(flagPath)) return;
  if (alivePid()) return;
  spawnDetached();
}

// ------------------------------------------------------------------ entry

const mode = process.argv[2];
if (mode === "--run") {
  runMode().catch((e) => {
    process.stderr.write(String(e.stack || e) + "\n");
    process.exit(1);
  });
} else if (mode === "--resume") {
  resumeMode();
} else if (mode === "--toggle" || mode === undefined) {
  toggleMode();
} else {
  process.stderr.write("usage: sidebar-reporter.js [--toggle|--resume|--run]\n");
  process.exit(2);
}

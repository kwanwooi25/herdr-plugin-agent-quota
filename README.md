# Agent Quota — Herdr plugin

Token and cost usage dashboard for **Claude Code**, **Codex**, and **Grok**,
rendered in a Herdr popup pane, plus rate-limit gauges for those three,
**Antigravity** (`agy`) and **Ollama Cloud**. Zero dependencies, no build step (Node ≥ 18).

## What it reads

| Agent | Source | Cost |
|---|---|---|
| Claude Code | `~/.claude/projects/*/*.jsonl` (assistant `message.usage`) | estimated from `pricing.toml` |
| Codex | `~/.codex/sessions/**/rollout-*.jsonl` (`token_count` events) | estimated from `pricing.toml` |
| Grok | `~/.grok/sessions/**/updates.jsonl` (`turn_completed` usage) | **actual** (`costUsdTicks`) |

Everything is read locally; nothing leaves your machine. `CLAUDE_CONFIG_DIR`,
`CODEX_HOME`, and `GROK_HOME` are honored. Per-file aggregates are cached in
the plugin state dir (keyed by mtime+size), so refreshes only re-parse
changed files. Duplicated Claude messages from forked/resumed sessions are
deduplicated by `message.id` + `requestId`.

## Install

```bash
herdr plugin install kwanwooi25/herdr-plugin-agent-quota
```

Or link a local checkout while developing:

```bash
herdr plugin link /path/to/herdr-plugin-agent-quota
```

Every command runs Node through `scripts/node.sh`. A Herdr server started
over SSH, as on a machine you reach with `herdr machine`, has a bare `PATH`
that misses Homebrew or nvm. When `node` isn't on that `PATH`, the script
takes `PATH` from your login shell, so `node` and the agent CLIs the plugin
runs (`herdr`, `agy`, `grok`) are still found. A login shell reads your login
profile (`~/.zprofile`, `~/.bash_profile`, fish's config), not `~/.zshrc`. If
only `~/.zshrc` puts Node on your `PATH`, as nvm's installer does, add that
`PATH` setup to `~/.zprofile` too.

## Use

Open the dashboard popup:

```bash
herdr plugin pane open --plugin herdr-plugin-agent-quota --entrypoint dashboard
```

Or bind the action to a key in `~/.config/herdr/config.toml`:

```toml
[[keys.command]]
key = "prefix+u"
type = "plugin_action"
command = "herdr-plugin-agent-quota.open"
description = "agent usage dashboard"
```

Keys inside the dashboard: `1`/`2`/`3` switch 7/14/30-day periods,
`m` toggles the per-model breakdown, `r` rescans, `q`/`Esc` quits.

### Statusbar

A compact always-on rate-limit bar docked at the bottom of the leftmost pane
column (under a sidebar pane such as herdr-sidebar when one is docked left).
It has one global header and one compact line per collected quota window, so a
narrow bar never combines or drops provider windows. The header names the
configured display mode and the machine's local timezone. Each live window
ends in `↻<local time>`: same-day resets look like `↻10:40pm`; later resets
look like `↻Sep 4 4pm`. Gauge fill and percentage follow the `sidebar.toml`
`display` setting; severity colors always track consumption (green under 50%,
yellow under 80%, red from 80%):

```
 Quota · used · Asia/Seoul
 CC  5h     ━━──  55% ↻10:40pm
 CC  wk     ━───  36% ↻Sep 4 4pm
 CC  Fable  ━━━─  71% ↻Sep 4 4pm
 CDX wk     ━───  28% ↻Sep 6 9pm
```

Live sources are preferred — the same account endpoints the CLIs themselves
use — with local files as offline fallback (a dim `·2h old` marker appears on
each affected row when falling back to data older than 6 hours):

- **Claude Code** — `api.anthropic.com/api/oauth/usage` with the Claude Code
  OAuth token (macOS Keychain `Claude Code-credentials`, or
  `~/.claude/.credentials.json`). Current `limits` arrays are authoritative:
  every numeric session, all-model weekly, and model-scoped weekly limit is
  collected (`5h`, `wk`, and the scope model name, such as `Fable`). Legacy
  named fields remain supported when the array is absent. Offline fallback:
  statusline payloads cached by the HUD under
  `~/.claude/hud/cache/stdin.*.json`.
- **Codex** — `chatgpt.com/backend-api/wham/usage` with the tokens in
  `~/.codex/auth.json`. Fallback: `rate_limits` on `token_count` events in
  recent rollout files.
- **Grok** — the `_x.ai/billing` ACP extension over a short-lived
  `grok agent stdio` process. The grok CLI authenticates with its own stored
  OAuth session (and refreshes tokens itself), so login state is untouched.
  No file fallback exists: the CLI records no quota data locally.
- **Antigravity** — `agy -p /usage --output-format json`, run in the temp
  directory. The CLI answers from its own login without calling a model, so
  it spends no tokens and records no conversation. Quotas come in model
  groups, each with a 5-hour and/or weekly window. The Gemini group (Neon,
  Hydrogen, Flash, Orchestrator) is shown as `5h`/`wk`; the others get a
  prefix (`C/G 5h`, `C/G wk` for Claude/GPT models, `Argon wk`). The status
  bar lists every window; the sidebar row and `--oneline` show the Gemini
  windows plus the busiest other window once any of it is used. No file
  fallback exists.
- **Ollama Cloud** — `GET /api/balance` ([docs](https://docs.ollama.com/api/balance))
  on the local Ollama server (`OLLAMA_HOST`, default `127.0.0.1:11434`),
  which answers for the account `ollama signin` signed in with, so no key is
  needed. If that fails and `OLLAMA_API_KEY` is set, `ollama.com/api/balance`
  is asked with the key. Plans from before September 2026 show a `5h` session
  and a `wk` window; newer plans show their monthly allowance as `mo`.
  Purchased credits have no limit, so they are not shown. No file fallback
  exists.

Privacy: tokens are read locally and sent only to their own vendor's API over
HTTPS; nothing is logged or written to disk. Live results are cached in
memory for 5 minutes.

An expired window (reset time already passed with no fresh sample) shows a
dim `-%` instead of a stale percentage. Toggle the bar per tab:

```bash
herdr plugin action invoke herdr-plugin-agent-quota.statusbar
```

```toml
[[keys.command]]
key = "prefix+shift+u"
type = "plugin_action"
command = "herdr-plugin-agent-quota.statusbar"
description = "toggle usage statusbar"
```

Inside the bar: `r` rescans, `q`/`Esc` closes.
`node index.js --limits` prints the same snapshot as JSON.

### Sidebar usage tokens

Renders each agent's quota as three colored text-gauge rows directly inside
the Herdr sidebar, under the agent's own entry:

```
● tamche
  omp · claude-fable-5
  CC 5h ▰▰▰▱▱ 55% ↻10:40pm
     wk ▰▰▱▱▱ 36% ↻Sep 4 4pm
     Fable ▰▰▰▰▱ 71% ↻Sep 4 4pm
```

A background reporter pushes pane-metadata tokens
(`herdr pane report-metadata`) to every live agent pane. Quota snapshots refresh
once a minute; each agent's model source is watched separately so model
changes reach the sidebar within about 250 ms, and new panes or sessions
are picked up within about 5 seconds. Tokens have a 5-minute TTL so
rows disappear if the reporter stops. Toggle it (a `[[startup]]` hook resumes
it across server restarts while enabled):

```bash
herdr plugin action invoke herdr-plugin-agent-quota.sidebar
```

Metadata values are plain text (ANSI is stripped), so severity color uses
variant tokens instead: each window slot (`u1`, `u2`, `u3`) has
`_ok`/`_warn`/`_bad` variants and the reporter fills exactly one per slot
(used < 50% → ok, < 80% → warn, ≥ 80% → bad); Herdr hides the valueless rest.
`_na` carries an elapsed window (reset passed, no fresh sample) as an honest
`5h -%`, while a stale current window includes its sample age. Live windows
carry the same compact local `↻` reset notation as the statusbar. `$umodel`
names the model the pane's agent is running, as the agent records it (see
[Model token](#model-token)). Add the three separate rows to
`~/.config/herdr/config.toml` and run `herdr server reload-config`:

```toml
[ui.sidebar.agents]
rows = [
  ["state_icon", "workspace", "tab"],
  ["agent", { token = "$umodel", dim = true }],
  [
    { token = "$upfx", dim = true },
    { token = "$u1_ok", fg = "#84b084" },
    { token = "$u1_warn", fg = "#cdaa65" },
    { token = "$u1_bad", fg = "#ca6470" },
    { token = "$u1_na", dim = true },
  ],
  [
    { token = "$u2_ok", fg = "#84b084" },
    { token = "$u2_warn", fg = "#cdaa65" },
    { token = "$u2_bad", fg = "#ca6470" },
    { token = "$u2_na", dim = true },
  ],
  [
    { token = "$u3_ok", fg = "#84b084" },
    { token = "$u3_warn", fg = "#cdaa65" },
    { token = "$u3_bad", fg = "#ca6470" },
    { token = "$u3_na", dim = true },
  ],
]
```

Behavior is configured with `sidebar.toml` in the plugin config dir
(`herdr plugin config-dir herdr-plugin-agent-quota`), seeded with commented
defaults on first run (a legacy `sidebar.json` is migrated automatically):

```toml
display = "used"
gauge = "boxes"
clock = "12h"
showModel = true

[kindMap]
omp = "claude"
```

- `display` — `"used"` (default) shows consumed percentage; `"remaining"`
  shows what is left (gauges follow, severity still tracks consumption).
  The sidebar, status bar, and `--oneline` output honor the same setting.
- `gauge` — how the sidebar row draws each window: `"boxes"` (default,
  `▰▰▱▱▱`), `"lines"` (`━━───`), `"blocks"` (`██▎░░`, eighth-cell steps),
  `"dots"` (`●●○○○`), or `"none"` (percentage only). A token has a single
  color, so filled and empty cells differ by shape.
- `clock` — how reset times are written in the sidebar and status bar:
  `"12h"` (default; `↻11:19pm`, `↻Nov 29 6pm`) or `"24h"` (`↻23:19`,
  `↻Nov 29 18:00`).
- `kindMap` — which vendor's quota an agent kind shows; defaults to
  `claude→CC, codex→CDX, grok→GRX, agy→AGY, omp→CC`.
- `showModel` — `true` (default) watches each agent's model source, fills
  `$umodel` within about 250 ms of a model change, and routes an omp pane's
  quota to its model's vendor and an OpenCode pane's to its model's provider;
  `false` keeps the static `kindMap` routing and hides the token.

#### Model token

`$umodel` shows the raw model ID each agent writes to its own local files.
Nothing is fetched and no agent is asked:

| Agent | Source | Value |
|---|---|---|
| Claude Code | `~/.claude/projects/*/<session>.jsonl` | `message.model` of the last main-thread assistant message, e.g. `claude-opus-4-1` |
| Codex | `~/.codex/sessions/**/rollout-*-<session>.jsonl` | `payload.model` of the last `turn_context` event, e.g. `gpt-5-codex` |
| Antigravity | `~/.gemini/antigravity-cli/settings.json` | `model`, e.g. `Orchestrator (Neon)` |
| omp | the session log Herdr reports | the last `model` field, vendor prefix dropped |
| OpenCode | `~/.local/share/opencode/opencode.db` (SQLite) | `model.id` of the session's `session_v2` row, e.g. `glm-5.4` |

The session comes from Herdr's own agent integration (`agent_session` in
`herdr agent list`). `CLAUDE_CONFIG_DIR`, `CODEX_HOME` and `XDG_DATA_HOME`
are honored. OpenCode's database is read with Node's built-in `node:sqlite`
(Node 22.13+); older Node needs the `sqlite3` CLI instead.

An OpenCode pane's quota row follows its model's provider: `anthropic` shows
CC, `openai` CDX, `xai` GRX and `ollama-cloud` OLL, as does `ollama` for a
cloud model (`glm-5.4:cloud`). Any other provider falls back to `kindMap`,
which has no `opencode` entry by default, so the pane shows only its model. The
row shows the subscription's quota even when OpenCode reaches that provider
with an API key instead.

Limits:

- Claude Code records the model only with each reply, so after `/model` the
  token changes with the next reply, and a new session shows no model until
  its first one.
- Antigravity keeps one `/model` choice for the whole CLI, so every agy pane
  on a machine shows the current choice.
- OpenCode records a model switch when the next message is sent, so the
  token changes then.
- The reporter reads local files, so it covers only agents on its own
  machine. Agents on an SSH machine get the token from a reporter running
  there.

Live snapshots are also cached on disk in the plugin state dir, both as an
offline fallback that beats older file sources and as a cross-process fetch
guard so reporter restarts never hammer vendor endpoints.

### Tab bar entry

`--oneline` prints a single plain-text summary (`CC 5h 59% wk 76% · CDX wk 4% ·
GRX wk 90%`) for a native `ui.tab_bar_right` command entry:

```toml
[ui]
tab_bar_right = [
  { type = "command", command = "node /path/to/herdr-plugin-agent-quota/index.js --oneline", interval_seconds = 60, timeout_seconds = 15 },
]
```

Herdr 0.8.2 tab-bar entries do not expose per-entry foreground/style fields,
and command output has terminal control sequences stripped. Colored `--oneline`
segments therefore require upstream Herdr support; ANSI output cannot add them.

Non-interactive report (same data, plain text):

```bash
node index.js --report --days 30
```

## Pricing

Grok costs are actuals recorded by the Grok CLI. Claude Code and Codex costs
are **estimates** computed from `pricing.toml` in the plugin config dir
(`herdr plugin config-dir herdr-plugin-agent-quota`). The file is seeded with
commented defaults on first run (a legacy `pricing.json` is migrated
automatically) — edit it to match your models; rules match by
case-insensitive substring on the model name, first match wins:

```toml
[[rule]]
match = "opus"
input = 15
output = 75
cacheRead = 1.5
cacheWrite = 18.75
```

Values are USD per million tokens. Models matching no rule are counted in
token totals but excluded from cost.

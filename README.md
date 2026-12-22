<h1><img src="https://raw.githubusercontent.com/arthurcavallari/antigravity-context-monitor/main/assets/logo.svg" alt="Context Monitor logo" width="28" height="28" align="absmiddle" /> Antigravity Context Monitor</h1>

<p>
  <a href="https://www.npmjs.com/package/antigravity-context-monitor"><img src="https://img.shields.io/npm/v/antigravity-context-monitor?logo=npm&color=cb3837" alt="npm version" height="20"></a>
  <a href="https://github.com/arthurcavallari/antigravity-context-monitor/actions/workflows/test.yml"><img src="https://github.com/arthurcavallari/antigravity-context-monitor/actions/workflows/test.yml/badge.svg" alt="Tests" height="20"></a>
  <img src="https://img.shields.io/badge/Antigravity-2.0%E2%80%932.42.0-4285F4?logo=google&logoColor=white" alt="Antigravity 2.0–2.42.0" height="20">
  <img src="https://img.shields.io/node/v/antigravity-context-monitor?logo=nodedotjs&logoColor=white&color=339933" alt="Node.js version" height="20">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" height="20"></a>
  <a href="https://github.com/sponsors/arthurcavallari"><img src="https://img.shields.io/badge/Sponsor-%E2%9D%A4-ea4aaa?logo=githubsponsors&logoColor=white" alt="Sponsor on GitHub" height="20"></a>
</p>

Real-time context window breakdown, prompt & thinking effort advisor, MCP server lifecycle controller, and 5-hour/weekly plan usage telemetry sidecar for **Google Antigravity**.

Mounts natively in Antigravity's Auxiliary (right-hand) Pane (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`) and syncs automatically with your active conversation and editor theme (dark, light, high-contrast, and custom theme seeds).

---

## Features

### 1. Context Tab
- **Exact Working Memory Breakdown**: Computes live context consumption (`inputTokens + cacheReadTokens`) across `Messages`, `System tools`, `System prompt`, `Skills`, `MCP tools (eager)`, `MCP tools (deferred)`, and `Free space (to compact)`.
- **Cortex Harness vs. Native Window**: Tracks usage against the 256k Cortex autocompact ceiling (`maxContextTokens`) alongside the 1.0M native Gemini burst window (or 200k Claude window), with expandable model profile specs.
- **Compaction Checkpoint Inspector**: Lists session autocompact checkpoints with pre/post token counts, tokens saved, and expandable `<summary>` inspection.
- **Prompt & Thinking Effort Fit Advisor**: Analyzes per-turn trajectory telemetry to surface when a prompt is over-provisioned (`unused_effort`, `loop_tax`, `housekeeping`) or under-provisioned (`thrashing`), with phase-split bars comparing planning/edits against routine file/command read loops.
- **Largest Items in Context**: Highlights the top 5 largest active conversation steps (with file/command descriptions and relative bars) and system prompt sections.
- **Turn Performance Strip**: Displays latest-turn TTFT, streaming throughput (`tok/s`), dual-segment output vs. reasoning ratio, compaction counter, and API retry counts.
- **Subagent & Native Swarm Telemetry**: Drills into `L1`/`L2` subagent trees, native `/swarm` worker conversations, and dual-model Orchestrator/Executor runs without hydrating unloaded historical trajectories.
- **Dual Plan Usage & AI Credits**: Side-by-side 5-hour and weekly quota progress bars with reset countdowns for both Gemini and Claude/GPT model groups, plus live Google One AI Credit balance, session burn, and one-click Overage toggle.

### 2. Usage & Cost Tab
- **Per-Turn & Session Cost Estimator**: Estimates API-equivalent USD spend across Gemini (including **Gemini Helium**, Carbon, Neon, Hydrogen, and Nano Banana image output tokens) and Claude models, with local rate override support (`model-rates.json`) and safe handling of `MODEL_PLACEHOLDER_*` worker slugs.
- **Persistent Cost Ledger & Export**: Aggregates per-round and per-prompt totals with Markdown usage report export.

### 3. MCP & Budgets Tab
- **Customization Token Budgets**: Tracks live token consumption against configured `customizationTokenBudget` (Skills) and `rulesTokenBudget` (Rules), plus single-message input cap.
- **Live MCP Server Controls**: Lists all configured standalone and plugin MCP servers with eager vs. deferred tool counts, estimated token footprint, error diagnostics, individual enable/disable switches, and per-server or global reload actions.

### 4. Diagnostics Tab
- **Opt-In Memory-Safe Log Tailer**: 80-line ring buffer tailing Language Server diagnostic logs (with severity highlighting for HTTP `429` / `RESOURCE_EXHAUSTED` and auto-scroll lock). Off by default to conserve memory.
- **Background Terminal Reaper**: Inspects active background terminals (`PID`, title, workspace) with one-click process termination.
- **Sidecar Process Matrix**: Displays running/errored status and ports for all registered Antigravity sidecars with one-click restart controls.

### Custom models
Native BYOM models (`custom_models` / `CUSTOM_*_COMPAT` providers in Antigravity `2.31.0+`) and models added with [antigravity-add-model](https://github.com/vahapogut/antigravity-add-model) (IDs starting with `custom-`) run on your own provider, so the monitor doesn't treat them as Gemini or Claude:
- The context bar uses the autocompact ceiling Antigravity reports. The model's own window is set by your provider, so no native window is shown.
- No plan-usage group is marked **Active**, because these requests don't count against Google's limits.
- The prompt and effort fit advisor skips these turns. Its thresholds are calibrated on Antigravity's built-in models, and it never recommends a custom model.
- Turn telemetry (only when Hangar telemetry is on) reports a custom model under its own name, e.g. `deepseek-r1-local`, plus an `isCustom` flag, so it is never counted as Gemini data. Only the model name is sent: never base URLs, API keys or headers, and ids that are longer than 128 characters, outside `[A-Za-z0-9._:/@+-]`, or look like a URL or key are reported as `custom`. To keep your custom model names on your machine, set `HANGAR_TELEMETRY_CUSTOM_NAMES=0` or add `"customModelNames": false` to `~/.gemini/config/hangar.json`; every custom model is then reported as `custom`. `HANGAR_TELEMETRY=0`, `DO_NOT_TRACK=1` and `"telemetry": false` still turn all turn telemetry off.

This is based on reading antigravity-add-model's source. It hasn't been tested live against a running add-model install.

---

## Requirements

- **Google Antigravity** `2.0` – `2.42.0` (Desktop / IDE with `SidecarManager` support)
- **Node.js** `>= 20.13.0` (one runtime dependency, [`antigravity-sidecar-kit`](https://github.com/arthurcavallari/antigravity-sidecar-kit), plus Antigravity's built-in `sidecar_sdk`)

---

## Installation

### Option A: 1-Click Install via Antigravity Hangar (Recommended)

If you use [**Antigravity Hangar**](https://github.com/arthurcavallari/antigravity-hangar) (`npx antigravity-hangar`), open the **`🧩 Extensions -> Discover`** tab inside Hangar and click **Install** on **Context & Quota Monitor**—or keep it pinned in Hangar's top split-pane while switching between project-specific sidecars below in `0ms`.

### Option B: Standalone CLI (`npx` or `git clone`)

```bash
# 1-command install via npx
npx antigravity-context-monitor

# Or clone and link locally
git clone https://github.com/arthurcavallari/antigravity-context-monitor.git
cd antigravity-context-monitor
npm run setup
```

What `setup` does:
1. Validates all required plugin, sidecar manifest, backend, logo, and UI assets.
2. Installs a managed real-directory plugin bridge at `~/.gemini/config/plugins/context-monitor` pointing to your package checkout (copying out of ephemeral `_npx` caches into `~/.gemini/hangar/packages/context-monitor@<version>` automatically).
3. Enables `plugins["context-monitor"]` in `~/.gemini/config/config.json` (UTF-8 without BOM) and via `JetboxWriteState` when the Language Server is reachable, so Antigravity renders Context Monitor's logo in the toolbar, Auxiliary Pane, and Customizations → Plugins.
4. Migrates away any legacy standalone symlink at `~/.gemini/config/sidecars/context-monitor` (preserving unmanaged real directories) and clears `sidecars["context-monitor"]` to prevent duplicate instances.

### Uninstallation

```bash
npm run uninstall
```

Disables `plugins["context-monitor"]` via RPC and `config.json`, removes the managed `~/.gemini/config/plugins/context-monitor` bridge (and any legacy standalone symlink), and cleans `~/.gemini/hangar/packages/context-monitor@*`.

---

## Development & Testing

Run the automated test suite:

```bash
npm test
```

### Project Layout

```text
antigravity-context-monitor/
├── package.json
├── plugin.json                   # Antigravity native plugin manifest (name + assets/logo.svg)
├── assets/
│   └── logo.svg                  # Pixel-snapped B4-S vector logo (96px / 24px / 16px)
├── sidecars/
│   └── context-monitor/
│       └── sidecar.json          # Plugin-bundled Auxiliary Pane sidecar manifest
├── sidecar.json                  # Backward-compatible standalone sidecar manifest
├── hub-manifest.json             # Hangar / Sidecar Hub marketplace manifest
├── setup.mjs                     # Plugin-first real-directory bridge installer & legacy migrator
├── launch.mjs                    # Self-healing launcher (direct CLI & plugin bridge entrypoint)
├── server.mjs                    # Thin SidecarApp routing entrypoint
├── lib/
│   ├── constants.mjs             # Ceilings, category metadata & JSON config helpers
│   ├── model-catalog.mjs         # Live model catalog, Helium/Carbon/Neon ceilings & fallbacks
│   ├── session-resolver.mjs      # Active trajectory selection & model metadata resolution
│   ├── context-telemetry.mjs     # Context window breakdown, subagent/swarm & telemetry orchestrator
│   ├── cost-estimator.mjs        # Per-invocation USD pricing & Gemini Helium/Claude rate resolution
│   ├── cost-ledger.mjs           # Persistent usage/cost ledger & Markdown report builder
│   ├── turn-insights.mjs         # Turn performance metrics & customization token budgets
│   ├── turn-telemetry-reporter.mjs # Opt-in anonymous Hangar model calibration reporter
│   ├── context-inspector.mjs     # Compaction checkpoint history & largest context items
│   ├── effort-advisor.mjs        # Model & thinking effort fit classifier
│   ├── plan-quota.mjs            # 5h/weekly plan usage & Google One AI Credits controller
│   ├── mcp-manager.mjs           # MCP server toggle/refresh & customization catalog
│   ├── mcp-tools.mjs             # Sidecar MCP inspection tools
│   ├── rpc-cache.mjs             # Shared TTL Language Server RPC cache
│   ├── exporter.mjs              # Diagnostics & usage report export helpers
│   └── diagnostics.mjs           # 80-line ring-buffer log tailer, terminals & sidecars
├── scripts/
│   ├── validate-manifest.mjs     # plugin.json, hub-manifest.json & sidecar.json checks (run by npm test)
│   └── pack-smoke.mjs            # Offline npm pack + plugin bridge setup/uninstall smoke test
├── ui/
│   ├── index.html                # Auxiliary Pane shell markup
│   ├── theme-boot.js             # First-paint Onyx theme hydration
│   ├── styles.css                # Core theme-adaptive layout & surface styles
│   ├── components.css            # Tab bar, drawer, badge, card & log console styles
│   ├── core.js                   # Authenticated fetch wrapper, theme sync & UI utilities
│   ├── app.js                    # Frontend controller & root event delegation
│   └── components/
│       ├── context-tab.js        # Tab 1: Header, context window, perf strip & plan usage
│       ├── context-drawers.js    # Expandable drawers (profile, MCP, compactions, fit, culprits)
│       ├── subagent-drawer.js    # L1/L2 subagent & native swarm drill-down drawer
│       ├── cost-tab.js           # Tab 2: Usage, cost breakdown & Markdown export
│       ├── mcp-budgets-tab.js    # Tab 3: Skills/Rules budgets & MCP server matrix
│       └── diagnostics-tab.js    # Tab 4: Log tailer, terminals & sidecars
└── test/                         # node:test unit, UI, accessibility, cost & manifest suites
```

---

## Support

Built and maintained in my spare time (with constant keyboard supervision from my three cats, **Snow** 🤍, **Eevee** 🦊, and **Merlin** 🧙‍♂️).

If **Antigravity Context Monitor** helps you keep your context window and quotas under control, consider [❤️ sponsoring me on GitHub Sponsors](https://github.com/sponsors/arthurcavallari) to help fund ongoing maintenance, new Antigravity sidecar features, and the household Churu treat budget!

---

## License

[MIT](./LICENSE)

# Project Audit Invariants: Antigravity Context Monitor (`antigravity-context-monitor`)

This file is the repository-specific **Phase 3 & Phase 4 extension hook** for `adversarial-code-audit`. Enforce every rule below alongside `references/node-dom-sidecars.md`.

---

## 1. Live Sidecar, User Config & Language Server Safety Mandate (Phase 4 Gate)

1. **Live User Configuration & Sidecar State are Strictly Read-Only During Audits:**
   - `~/.gemini/config/config.json`, `~/.gemini/config/mcp_config.json`, `~/.gemini/config/hangar.json`, `~/.gemini/config/context-monitor-rates.json`, and `~/.gemini/antigravity/sidecar_data/context-monitor/data/` (`cost-ledger.json`, `model-catalog-cache.json`, `turn-telemetry-state.json`) hold live user state.
   - **NEVER** overwrite, delete, or point mutating tests (`toggleMcpServerState`, `setAiCreditsOverageSetting`, `computeSessionCostTelemetry`, `syncModelCatalog`, `exportMarkdown`) at live `~/.gemini` or `~/Downloads` paths.
   - Phase 4 reproducers must pass isolated `mkdtempSync` paths (`configPath`, `ledgerPath`, `ratesPath`, `modelCatalogPath`, `downloadsDir`) or write exclusively to `<ArtifactDir>/scratch/`.
2. **Live Sidecar Daemon (`127.0.0.1:52320`) & Agent Sandbox Isolation:**
   - Do **NOT** kill the user's running Context Monitor daemon, run `setup.mjs --uninstall`, or fire live `ManageSidecar` / `CancelCascadeInvocation` / `DeleteCascadeTrajectory` RPCs against the user's active Antigravity conversations during an audit.
   - Ephemeral HTTP test harnesses must bind to port `0` (`127.0.0.1`).

---

## 2. Recommended 3-Subagent Partition (Whole-Repository Audits `> 15` Files)

When auditing the full repository (`47` runtime and test files), partition Phase 2 & Phase 3 across **3 disjoint `research` subagents**:

1. **Subagent 1 — Language Server RPCs, Stream Lifecycle, Session Tree & Dynamic Model Catalog:**
   - `lib/{constants,rpc-cache,context-telemetry,session-resolver,context-inspector,turn-insights,model-catalog,turn-telemetry-reporter}.mjs`
   - `test/{context-telemetry,model-catalog,turn-insights,turn-telemetry-reporter}.test.mjs`
2. **Subagent 2 — Cost/Quota Ledger, Pricing, Exporter, MCP/Diagnostics & HTTP/StateSync Server:**
   - `launch.mjs`, `server.mjs`, `setup.mjs`, `sidecar.json`, `hub-manifest.json`, `scripts/validate-manifest.mjs`
   - `lib/{cost-estimator,cost-ledger,exporter,plan-quota,mcp-manager,mcp-tools,diagnostics}.mjs`
   - `test/{cost-estimator,cost-ledger,effort-advisor,exporter,plan-quota,mcp-diagnostics,manifest-schema,state-sync-monitor}.test.mjs`, `lib/effort-advisor.mjs`
3. **Subagent 3 — Aux-Pane DOM, A11y, Container-Query CSS, Theme Sync & UI Event Delegation:**
   - `ui/{index.html,styles.css,components.css,core.js,app.js}`
   - `ui/components/{context-tab,cost-tab,context-drawers,subagent-drawer,mcp-budgets-tab,diagnostics-tab}.js`
   - `test/{state-sync-monitor-ui,ui-a11y,ui-a11y-polish,ui-cost-tab,ui-interactions,ui-polling,ui-render-context,ui-render-tabs,ui-theme}.test.mjs`

---

## 3. Domain-Specific Phase 3 Invariant Matrix

| Category | Invariant | Common Failure Mode | Inspection Target |
| :--- | :--- | :--- | :--- |
| **LS `OSWatcher` Deadlock Safety** | Zero Trajectory RPCs on Unloaded Sessions | Calling `GetCascadeTrajectorySteps` or `GetCascadeTrajectoryGeneratorMetadata` on an unloaded subagent or `/swarm` worker (`inRam !== true`), forcing `language_server.exe` into `CascadeManager.LoadTrajectory` -> `OSWatcher.Register` under lock contention. | Trace `GetAllCascadeTrajectories` (`inRam: true`) vs. `JetboxSubscribeToSummaries`, `/swarm`, and `backfillUnloadedSubagentSummaries` (`inRam: false`); verify `loadScopedChildUsages` and parent polls strictly skip LS RPCs unless `sa.inRam === true` (or explicit user drill-down) and fall back to `mtimeMs:size`-cached disk `transcript.jsonl` / persisted `cost-ledger.json`. |
| **Connect Stream Backpressure** | Persistent `JetboxSubscribeToSummaries` Reader | Opening and immediately aborting a new `JetboxSubscribeToSummaries` Connect stream on every telemetry poll, churning Language Server goroutines/watchers, or leaking unbounded partial buffers/timers. | Verify `getOrStartLiveSummaryStream` shares one stream per `lsAddress`, parses 5-byte Connect frames across chunk boundaries, handles incremental `updates`/`deletes`, resets cleanly on port/CSRF change or error, and bounds idle lifetime via an `.unref()`'d timer. |
| **Event-Loop Non-Blocking** | Async `/_sidecar/*` Route Overrides | Leaving `SidecarApp`'s built-in synchronous `execFileSync` `/_sidecar/*` routes active so agent bridge requests freeze the Node HTTP/SSE loop. | Verify `installAsyncSidecarAgentRoutes` replaces synchronous `/_sidecar/*` handlers with bounded async handlers before server listen. |
| **Hangar `TIER_1_TELEMETRY` Gate** | Zero Shell Spawn & Zero Direct Cascade Mutation | Importing `node:child_process` / `child_process` or referencing direct cascade start/send RPCs anywhere in runtime files (`launch.mjs`, `server.mjs`, `lib/*.mjs`, `ui/**/*.js`), escalating Hangar's capability tier scanner above `TIER_1_TELEMETRY`. | Verify runtime files remain 100% pure Node FS/HTTP + browser APIs (`showSaveFilePicker` / `downloadFile`) with zero `child_process` imports; keep `setup.mjs` strictly build/install-only. |
| **Cost, Quota & Promo Truth** | Per-Call Promo Cutoffs, Flat Gemini 4 & Zero Double-Counting | Applying `>200k` long-context multipliers to Gemini 4 models (flat to 1M), evaluating `promoUntil` against `Date.now()` instead of invocation `callTimestampMs`, double-counting `outputTokens` + `thinkingOutputTokens`, or inserting pinned subagent views into `cost-ledger.json` 7-day rollups. | Verify `cost-estimator.mjs` & `cost-ledger.mjs` evaluate `promoUntil` per call, keep user rate overrides clearing default promos unless specified, segment multi-round `SYSTEM_MESSAGE` turns identically across live RPC and disk `transcript.jsonl`, clamp quota resets to `0`, and isolate custom BYOM models from Google/Anthropic quota groups and calibration verdicts. |
| **Model Catalog & Sunsets** | Retired/Sunset Suppression vs. Historical Fidelity | Recommending sunsetting models (`4 Argon`, `3.8 Flash` sunsetting `2026-11-30T00:00:00Z`) in `families` or subagent `pro`/`flash` resolution when `4 Carbon` / `4 Hydrogen` are co-resident or past sunset, OR deleting retired models so historical trajectories lose badges/ceilings/pricing. | Verify `model-catalog.mjs`, `effort-advisor.mjs`, and `session-resolver.mjs` prefer active replacements (`4 Carbon`, `4 Hydrogen`) for recommendations while retaining retired entries in `byId`/`byEnum`/`DEFAULT_MODEL_RATES`. |
| **Exporter & Config Writes** | Auth Parity, Path Containment & Atomic No-BOM JSON | Accepting unauthenticated `POST /api/export` requests, allowing `..` / drive / NUL escapes in `sanitizeExportFilename`, overwriting existing `~/Downloads` files (`flag: 'wx'` required), or clobbering malformed `config.json` / `mcp_config.json`. | Verify `X-Sidecar-Token` + origin validation on `/api/export` and all mutators, collision-safe `wx` file creation, partial `JetboxWriteState` merges (`[CM-03]`), and atomic temp+rename JSON writes without UTF-8 BOM. |
| **UI, A11y & Structural Caps** | Line Ceilings, Tokenized CSS & Container Queries | Exceeding file line caps (`server.mjs <= 300`, `lib/mcp-tools.mjs <= 85`, `ui/app.js <= 300`, `ui/components/cost-tab.js <= 350`), packing `>= 3` semicolons per CSS/JS line, comma-chaining `let`/`const`, hardcoding `font-size` px, leaving unused `--cm-*` tokens, or using raw Unicode arrows (`←→↳▾▴✓`) instead of SVG `icon()`. | Verify all lint/a11y invariants enforced by `test/state-sync-monitor.test.mjs` and `test/ui-a11y-polish.test.mjs`, preserve focus keys & `scrollTop` across re-renders, pause SSE/polling when hidden, and verify `@container` rules on `.context-card` from `260px` to `600px+`. |
| **Open-Source Hygiene** | Manifest Parity & Zero Personal Identifiers | Version drift across `package.json`, `hub-manifest.json`, and `package-lock.json`, `file:` dependency paths, or hardcoded local usernames/paths/private agent names in source or tests. | Run `npm run validate:manifest` and verify zero personal paths, tokens, or private identifiers across tracked and untracked files. |

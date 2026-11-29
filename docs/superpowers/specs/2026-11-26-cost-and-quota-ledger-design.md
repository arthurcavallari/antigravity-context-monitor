# `antigravity-context-monitor` Usage, Allowance & Credits Ledger Design

## 1. Intent & Why

`antigravity-context-monitor` answers **"How full is my working memory right now?"** (`inputTokens + cacheReadTokens` on the latest invocation against the harness ceiling) and **"How much plan quota remains?"** (`RetrieveUserQuotaSummary` rounded to whole integers).

When tracking conversation-level and per-prompt consumption across dozens of cached tool-loop calls and multi-round child subagents, surfacing **theoretical public `$/1M` API list prices** as if they were real charges (`Est. $48.68`, `Today $287.38 · 7d $324.44`) misleads subscription users whose turns came out of their included **5-hour / weekly plan allowance** (`$0` marginal spend). Conversely, once plan allowance hits `0%` with **Google One AI Credits** overage enabled (`consumedCredits`), the user *is* spending discrete prepaid credits that map directly to top-up pack dollars (`2,500 credits ≈ $25`, i.e. `$0.01/credit`). Meanwhile, raw token counts (`24.9M` without units) clash with the header's working-memory snapshot (`234.6k / 512k`) unless explicitly labeled as cumulative tokens, and multi-day conversations inflate wall-clock duration (`228h 13m`) if idle calendar gaps between prompts are not excluded.

This design turns the 4th-column ledger tab (**`Usage`**) into a billing-accurate product:
1. **Separates the three real billing regimes:** Included **Plan Allowance (`%`)**, **Google One AI Credits (`cr` + `~$` at `$0.01/cr`)**, and **Raw API Equivalent / Custom BYOM (`~$` at `$/1M` list rates)**.
2. **Makes both lenses available (`Plan | API $`):** Defaults to **`Plan`** (zero fake dollar charges on included subscription usage; `$` shown in `Plan` mode **only** when paid AI Credits are spent) while keeping **`API $`** one click away as an explicit *"Raw API equivalent · Not billed on plan"* benchmark.
3. **Eliminates ambiguous numbers:** Spells out `tokens`, `calls`, and `subagent`/`subagents` everywhere, removes cryptic `· —` placeholders, and measures active per-turn runtime instead of multi-day idle calendar span.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- **Billing-Truth Default (`Plan` Lens) + Optional `API $` Benchmark Lens:**
  - In **`Plan`** lens (default for built-in models): lead with observed **5h / weekly allowance `%`** burn and live remaining allowance context (`5h XX% · Wk XX% left`); surface **`$` only on Google One AI Credits** (`-420 cr (~$4.20)` at `$0.01/cr` default, overridable via `creditUsdRate` in `context-monitor-rates.json`); show compute-weighted session/turn `share %` and cumulative `tokens` on pre-tracking historical turns where live `%` was not observed.
  - In **`API $`** lens (1-click toggle, or automatic default on **Custom BYOM** models): display `~$X.XX` list-price API equivalents across session, model/subagent breakdown, 7-day rollup, prompts, and rounds/calls, clearly labeled `Raw API equivalent · Not billed on plan` (or `Custom API estimate` on BYOM).
- **Self-Explanatory Units & Active Runtime:**
  - Always spell out `1 call` / `N calls`, `24.9M tokens` / `1.7M tok`, and `1 subagent` / `N subagents`. Never render bare `24.9M`, `6c`, `1 sub`, or trailing `· —`.
  - Compute session runtime by summing per-turn active spans (excluding idle calendar time between user turns and capping >30m intra-turn pauses when intermediate timestamps exist) so multi-day chats report active turn duration (`54m`), not multi-day calendar age (`228h 13m`).
- **Child Subagent & Multi-Round Rollup:** Roll up child subagent and swarm worker usage into parent sessions and originating prompts, segmenting multi-round `invoke_subagent` + `send_message` turns into flat rounds (`0. Pre-dispatch setup`, `Round 1..K · <Role>`, `Final wrap-up`).
- **Passive 7-Day Persistence & Markdown / MCP Reporting:** Persist live `remainingFraction` quota deltas, `totalCredits`, and per-model token buckets in `ANTIGRAVITY_EXECUTABLE_DATA_DIR/cost-ledger.json` (`0` sibling scan RPCs on poll, flushed synchronously on `exit`), and expose `Copy MD` + `get_usage_report` MCP tool with explicit separation of `Plan burn`, `AI Credits`, and `Raw API equiv`.

### Non-Goals & Anti-Goals
- No inline Markdown preview drawer, no 3-way `Model | Agent | Tokens` pivot switcher, no sidebar rate-override `<input>` form, no retroactive quota `%` regression guesswork, no background 7-day backfill RPC scanner, and no nested 2nd-level accordions.
- Preserve `TIER_1_TELEMETRY` (zero `child_process`), zero new npm dependencies, zero retained `systemPrompt`/`tools` in `childUsageCache`, and strict `<= 300`-line UI/entrypoint modularity.

---

## 3. Detailed UX & Architecture

### 3.1 4-Tab Bar & `Context` Tab Integration (`ui/components/context-tab.js`, `ui/components/subagent-drawer.js`)
1. **Tab Bar (`#tab-nav`):** `[['context', 'Context'], ['usage', 'Usage'], ['mcp', 'MCP'], ['diagnostics', 'Diagnostics']]` (`#tab-usage`).
2. **`Context` Jump Row (`#cost-jump-row`, `data-action="jump-to-usage"`):**
   - Left: `Usage & prompt ledger (${turns.length})`
   - Right (never shows theoretical API `$` on subscription plans):
     - **BYOM (`billing.isCustom`):** `API ~${cost.formattedTotalCost}`
     - **AI Credits spent (`cost.totalCredits > 0`):** `-${q.formatted5hDelta} 5h · -${cost.totalCredits} cr (${cost.formattedCreditsCost})` when live `5h` burn > 0, else `-${cost.totalCredits} cr (${cost.formattedCreditsCost})`
     - **Observed Plan Allowance (`q.observed && q.delta5hPct > 0`):** `-${q.formatted5hDelta} 5h · ${cost.formattedCalls}`
     - **Pre-tracking Plan History:** `${cost.formattedCalls} · ${cost.formattedTotalTokens} tokens`
3. **`Subagents (N)` Drawer on `Context` Tab:** Only appends `-${subagentCredits} cr (${formattedSubagentCreditsCost})` when subagents consumed AI Credits, or `API ~${formattedSubagentCost}` on BYOM—keeping `Context` free of theoretical API `$` on subscription plans.

### 3.2 `Usage` Tab 4-Block Layout (`ui/components/cost-tab.js`)
1. **Block 1 — Session Header + `[Plan | API $]` Lens + Billing Status Strip:**
   - **Header Row:**
     - Left: `Session · ${cost.formattedCalls}${cost.durationFormatted ? ` · ${cost.durationFormatted}` : ''}`
     - Right: `[Plan | API $]` compact 2-pill toggle (`uiState.usageLens = 'plan' | 'api'`, hidden when `billing.isCustom` where `'api'` is forced) + `Copy MD` button (`Copied!` for 1.4s; falls back from `navigator.clipboard.writeText` to fixed invisible `<textarea>` + `document.execCommand('copy')`).
   - **Billing Status Strip (`.cost-billing-strip`):**
     - **`Plan` lens:**
       - Row 1 (`Plan allowance`): left shows `Plan allowance` + muted `5h ${fiveHourLeftPct}% · Wk ${weeklyLeftPct}% left` (when `billing.hasQuotaGroup`); right shows `-${formatted5hDelta} 5h · -${formattedWeeklyDelta} wk` when observed > 0 (`<0.01% 5h` if settled turn rounded below `0.005%` with `0` credits; `Quota at 0%` if `totalCredits > 0` and deltas are `0`; `Sampling live…` while executing unobserved; else `Included in plan`).
       - Row 2 (`AI Credits overage`, shown when `cost.totalCredits > 0` or `(fiveHourLeftPct === 0 && useAiCredits)`): left shows `AI Credits overage` + muted `${formattedCreditsAvailable} cr left`; right shows **`-${totalCredits.toLocaleString('en-US')} cr (${formattedCreditsCost})`** (`~$X.XX` at `$0.01/cr`).
     - **`API $` lens (or BYOM):**
       - Single row: `Custom API estimate · $/1M list rates` (BYOM) or `Raw API equivalent · Not billed on plan` (subscription) on left; **`~${cost.formattedTotalCost}`** on right.
2. **Block 2 — Segmented Bar + Breakdown Rows + Cumulative Token Line:**
   - `8px` `.segmented-bar` proportional to compute weight (`barPct`).
   - `.breakdown-row`s (`Model` when solo; `Agent · Model` when subagents ran):
     - `Plan` lens middle column: `-${r.credits.toLocaleString('en-US')} cr (${r.formattedCreditsCost})` when `r.credits > 0`, else `${r.formattedTokens} tok`; right column: `${r.sharePct}`.
     - `API $` lens middle column: `~${r.formattedCost}`; right column: `${r.sharePct}`.
   - Muted cumulative token line:
     `${cost.formattedTotalTokens} total tokens · ${cost.formattedInputTokens} in · ${cost.formattedCacheReadTokens} cached (${cost.cacheHitPct}%) · ${cost.formattedOutputTokens} out`.
3. **Block 3 — Passive `Today & 7-day (N)` Drawer (`max-height: 190px`):**
   - `Plan` lens summary: observed weekly `%` burn (`Today -X.XX% wk · 7d -X.XX% wk`) and/or AI Credits (`-XX cr (~$X.XX)`), falling back to `Today X.XM · 7d X.XM tok` when only pre-tracking history exists.
   - `API $` lens summary: `Today ~${formattedTodayCost} · 7d ~${formattedSevenDayCost}`.
4. **Block 4 — Bounded `Prompts (N)` Scroll Box (`max-height: 260px`, `Latest | Heaviest`):**
   - **Line 1 right metric:**
     - `API $` lens: `~${turn.formattedTotalCost}`.
     - `Plan` lens: `-${turn.credits.toLocaleString('en-US')} cr (${turn.formattedCreditsCost})` if `turn.credits > 0`; else `-${turn.delta5hPct.toFixed(2)}% 5h` (or `wk` / `sampling…` / `<0.01% 5h`) if `turn.observed`; else muted `${turn.shareOfSessionPct} share`.
   - **Line 2 left meta:** `${callPart} · ${turn.formattedTotalTokens} tokens` (where `callPart` spells out `1 call` / `N calls`, `(K rounds)`, `+ 1 subagent` / `+ N subagents`), plus optional secondary quota detail (`· -X.XX% wk` when observed in `Plan` mode, or `· -X.XX% 5h` when observed in `API $` mode)—never `· —`.
   - **1-Level Drill-Down (`max-height: 185px`):** Rounds and individual calls/subagents display `~${formattedCost}` in `API $` lens, and `-${credits} cr (${formattedCreditsCost})` / apportioned `~-${apportioned5hPct}% 5h` / `${shareOfTurnPct}` in `Plan` lens, with `tok` / `tokens` units spelled out.

### 3.3 Pricing, AI Credits Rate & Active Duration (`lib/cost-estimator.mjs`, `lib/cost-ledger.mjs`)
- **AI Credits Dollar Rate (`DEFAULT_CREDIT_USD_RATE = 0.01`):** `loadModelRates` also returns `_meta.creditUsdRate` (default `0.01` USD/credit from `2,500 credits = $25`, overridable via positive finite `"creditUsdRate"` in `~/.gemini/config/context-monitor-rates.json`). `formatApproxUsd(amount)` formats `~$0.00`, `~$0.007` (`0 < x < 0.01`), or `~$X.XX`.
- **Active Turn Duration (`formatDurationSpan(steps, rawTurns)`):** Sums `(turnLastMs - turnFirstMs)` across user turns (capping single intra-turn gaps `> 30m` between consecutive timestamped steps) so multi-day pauses between user turns never inflate session duration. `timeWindow` emits `HH:MM:SS – HH:MM:SS` within a single UTC date or `Mon DD – Mon DD` across multiple dates.
- **Markdown Usage Report (`buildMarkdownUsageReport`):** Clearly labels billing components in the headline parenthetical: e.g. `Plan burn: -4.80% 5h · -0.85% wk · Raw API equiv: ~$48.68`, `AI Credits: -420 cr (~$4.20) · Raw API equiv: ~$4.18`, or `Included in plan · Raw API equiv: ~$48.68`.

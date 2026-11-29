# Usage, Allowance & Credits Ledger Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Upgrade the sidecar ledger into a billing-accurate **`Usage`** tab (`Plan | API $` dual lens) that separates **5h / weekly Plan Allowance `%`**, **Google One AI Credits (`cr` + `~$` at `$0.01/cr`)**, and **Raw API Equivalent / BYOM (`~$`)**, spells out `tokens` and `subagents` everywhere, eliminates trailing `· —`, and measures active per-turn runtime instead of multi-day calendar span.

**Spec:** `docs/superpowers/specs/2026-11-26-cost-and-quota-ledger-design.md`

## Global Constraints
- `capabilityTier: "TIER_1_TELEMETRY"`: zero `child_process` imports and zero `StartCascade` / `SendUserCascadeMessage` references.
- Zero new runtime npm dependencies.
- Entrypoint & UI line budgets: `server.mjs <= 300`, `lib/mcp-tools.mjs <= 85`, `ui/app.js <= 300`, `ui/components/cost-tab.js <= 280`.
- Single property per CSS line, `var(--text-...)` / `var(--cm-text-...)` font-size tokens only, SVG icons (`icon(...)`) instead of raw `[←→↳▾▴✓]` glyphs, and zero comma-chained variable declarations or packed multi-statement JS lines.

## Tasks

- [x] **Task 1: Update Design Spec & Build Standalone Live Interactive Mockup (`context-monitor-usage-mock.html`)**
  - Cover all 4 real scenarios interactively (`Included Plan Allowance`, `AI Credits Overage`, `Multi-Round Subagent Loop`, `Custom BYOM`), live `Plan | API $` lens switching, `Context | Usage` tab switching, `Today & 7-day`, `Latest | Heaviest` prompt sorting, 1-level drilldown, and `Copy MD`.
- [x] **Task 2: Backend Credits `$`, Active Turn Runtime, Share `%`, & Billing Context (`lib/cost-estimator.mjs`, `lib/cost-ledger.mjs`)**
  - Add `DEFAULT_CREDIT_USD_RATE = 0.01`, `formatApproxUsd`, `creditUsdRate` override support in `loadModelRates`, and clearer `buildMarkdownUsageReport` billing labels.
  - Fix `formatDurationSpan` to sum active per-turn spans (excluding multi-day inter-turn idle gaps) and emit date ranges on multi-day `timeWindow`.
  - Enrich `cost.billing`, `breakdownRows` (`credits`, `formattedCreditsCost`, `formattedTokens`), `rollup` (today/7d credits, `$`, weekly `%`, tokens), `turns` (`formattedCreditsCost`, `shareOfSessionPct`, `isPendingQuota`), and `rounds`/`calls`/`subagents` (`credits`, `formattedCreditsCost`, `apportioned5hPct`, `shareOfTurnPct`).
- [x] **Task 3: `Usage` Tab `Plan | API $` Lens, Jump Row & Unit Clarity (`ui/components/cost-tab.js`, `ui/components/context-tab.js`, `ui/components/subagent-drawer.js`, `ui/app.js`, `ui/components.css`)**
  - Switch 2nd tab to `['usage', 'Usage']` (`#tab-usage`), update `#cost-jump-row` (`Usage & prompt ledger (N)`) and `Subagents (N)` drawer to avoid showing theoretical API `$` on subscription plans, render `.cost-billing-strip` and `[Plan | API $]` lens toggle, rename sort to `Latest | Heaviest`, spell out `tokens` / `subagent(s)`, and remove `· —`.
- [x] **Task 4: Whole-Branch Adversarial Review & Full Verification**
  - Dispatch fresh `research` code-reviewer subagent across all modified/created files, resolve all Critical/Important/Minor findings via RED->GREEN tests, and verify `npm test` + `npm run validate:manifest`.

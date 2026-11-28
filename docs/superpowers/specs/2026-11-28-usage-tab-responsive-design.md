# Usage Tab Responsiveness & Slim Plan Burn — Design Spec

**Date:** 2026-11-28
**Status:** Approved

## 1. Intent & Why

Make the Context Monitor `Usage` tab legible, aligned, and proportional across all Aux Pane widths (`300px` narrow docked panes up to `1400px+` split/maximized panes) while replacing the cramped `11px`/`13px` nested `Plan burn` pool mini-cards with a clean slim disclosure and real tabular breakdowns.

## 2. Goals, Non-Goals, & Anti-Goals

### Goals
1. **Fix layout defects visible across `320px–1400px`:**
   - Prevent `.segmented-bar` (`8px`) and `.section-divider` (`1px`) from shrinking to `0px` inside `.tab-slot` (`flex-shrink: 0`).
   - Raise `extractPromptSnippet` in `lib/effort-advisor.mjs` from `34` chars to `160` chars so CSS `text-overflow: ellipsis` scales naturally with container width.
   - Remove leading `· ` middots from `.cost-token-line` items so wrapped lines never start with an orphan middot.
2. **Slim `Plan burn` + expandable full-size pool cards (Option A):**
   - Keep `.cost-billing-strip` in `Plan` lens to two clean lines by default: `Plan burn` (`-X% 5-hour · -Y% weekly`) on line 1, and a clickable `#cost-plan-toggle` (`▸ <ActivePool> remaining` · `91% 5h (4h 0m) · 56% wk`) on line 2.
   - Expanding `#cost-plan-toggle` reveals full-size `.quota-group-card` pool cards honoring `uiState.planUsageStyle` (`Bars` default, `Rings` when `cm-plan-style === 'rings'`) plus idle Google One AI Credits status; active AI Credits overages remain visible on the strip even when collapsed.
3. **Separate current-session summary from 7-day history (`Prompts (N) | Sessions (M)`):**
   - Remove the 7-day drawer/shortcut from under the session breakdown so the summary column stays 100% current-session.
   - Add a `Prompts (N) | Sessions (M)` pill switcher (retaining parentheses around counts at all widths) in the detail header alongside `Latest` (`Recent` on Sessions) | `Heaviest` sorting, with zero nested `190px` scroll box.
4. **Aligned breakdown table with dedicated `Model` column:**
   - Multi-agent `Agents` mode uses a 5-column grid (`AGENT | MODEL | CALLS | TOKENS/EST. | SHARE`); `Models` mode and single-agent sessions use a 4-column grid (`MODEL | CALLS | TOKENS/EST. | SHARE`).
   - Top-5 cap (`> 6` rows) aligns `#cost-actors-more-btn` (`Show N more agents`) on the exact same column grid and collapses back via `Show top 5`.
5. **Scoped `@container` responsive layout & narrow-safe expanded prompt drilldowns:**
   - At `@container (min-width: 720px)` on `.context-card`, switch `.cost-usage-layout` to a 2-column split (`minmax(340px, 44%)` summary column on left, `minmax(0, 1fr)` detail column on right, `max-width: 1140px`).
   - Give `.cost-summary-col` and `.cost-detail-col` their own `container-type: inline-size` contexts so prompt drilldowns adapt to their actual column width.
   - Render direct-call prompt drilldowns flush (no extra left indent) with header `# | Model | In | Cache | Out | 5h` (`Est.`), `white-space: nowrap` cells (printing `~-0.01%` without repeating `5h`), `> 8` calls capped at `6` + `Show N more calls`, 2-line uncrushed `↳ Subagent` dispatch rows, and narrow-stacking multi-round rows.

### Non-Goals
- Modifying cost/quota ledger persistence math, Gemini 4 pricing, or the `Context` tab's `Plan usage` widget.

### Anti-Goals
- Never abbreviate `calls` to `c`.
- Never nest `overflow-y: auto` scroll boxes inside `.tab-slot` on the Usage tab.
- Never allow `5h` burn values in prompt call tables to wrap onto two lines.
- Never stretch single-column rows across `1000px+` of empty horizontal space.

## 3. Constraints

- `ui/components/cost-tab.js <= 350` lines and `ui/app.js <= 300` lines (`test/state-sync-monitor.test.mjs`).
- CSS lines must contain `< 3` semicolons; all `font-size` declarations must reference `--text-*` or `--cm-text-*`; every `--cm-*` token defined in `ui/styles.css` must be referenced (`test/ui-a11y-polish.test.mjs`).
- Zero raw Unicode arrows/glyphs (`[←→↳▾▴✓]`) in rendered HTML — use `icon()` SVGs exclusively.
- Preserve `H3 Prompts (N)` heading landmark (via `.cm-sr-only` when rendered beside the pill switcher) for screen-reader navigation and `test/ui-a11y-polish.test.mjs`.
- Maintain `TIER_1_TELEMETRY` (`0` `child_process` imports and `0` direct cascade mutation RPCs).

## 4. Approaches Considered & Decisions

1. **`Plan burn` representation:**
   - *Option A (Chosen):* Slim 2-line burn + clickable active-pool remaining row expanding full-size `Bars | Rings` pool cards.
   - *Option B:* Active-pool full bars permanently expanded inline.
   - *Option C:* Dual full-size pool cards permanently expanded inline.
2. **7-day history placement & naming:**
   - *List Switcher `Prompts (N) | Sessions (M)` (Chosen):* Parallel plural unit nouns keeping parentheses at all widths, sharing full list height and `Recent | Heaviest` sorting.
   - *Inline Drawer:* Collapsible drawer below session breakdown.
3. **Wide container layout (`>= 720px`):**
   - *2-Column Split (Chosen):* Summary column (`minmax(340px, 44%)`) beside detail column (`minmax(0, 1fr)`), capped at `1140px`.
   - *Bounded Single Column:* Single vertical stack capped at `660px`.

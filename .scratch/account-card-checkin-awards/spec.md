# Account Management Card Today Check-In Awards

Status: ready-for-human

## Problem & Goal

Users currently have to switch to the Auto Check-in results page to see how much reward today's check-in granted. Account Management cards should directly display today's confirmed check-in award amount alongside each account's financial summary, while preserving full structured award details inside the card's expandable ledger and staying accurate across reset timezones, non-midnight periods, currency display modes, and live background updates.

Separately (read-only explanation, out of scope for code modification): AgentRouter's `agentrouter:login-checkin` sets `skipPostCheckInRefresh: true` (`src/services/checkin/autoCheckin/providers/agentrouter.ts:89`), updates only `balance` and `syncedProfile` via `updateAccountFromCheckInSync` (`src/services/accounts/accountStorage/accountMutations.ts:345-395`), does not run `/api/log/self` (`fetchTodayIncome` / `fetchTodayUsage`), and returns no check-in `awards` field.

## In-Scope Behavior & Contracts

### 1. Current-Period Check-In Award Selection (`src/services/checkin/autoCheckin/awards.ts` + `registry.ts`)
- Add `safeReadCheckinAwards(result)` wrapping `readCheckinAwards(result)` in `try/catch`, returning `[]` for malformed records so UI projection never throws.
- Add `resolveValidCheckInResetTimeZone(methodId, siteUrl, observedTimeZone)` gating `observedTimeZone` via `reportsCheckInResetTimeZone(methodId, siteUrl)` and validating any candidate IANA timezone with `createUnixDayKeyFormatter` (`try/catch`), falling back to static `getCheckInResetTimeZone(methodId)` or `undefined`.
- Fix `preserveCheckinAwards(previous, incoming, options)` to compare `getCheckInMethodStatusPeriodKey(methodId, previous.timestamp) === getCheckInMethodStatusPeriodKey(methodId, incoming.timestamp)` first when the method declares a `statusPeriodKey` (e.g., `chatflows:daily-checkin` 04:00 UTC reset), preventing cross-period merging on the same local calendar day.
- Add `getCheckInMethodNextPeriodResetAt(methodId, now)` in `src/services/checkin/autoCheckin/providers/registry.ts` (returning `getChatflowsCheckInPeriodBounds(now).nextResetAt` for `chatflows:daily-checkin`, `undefined` otherwise) so `useBalanceAsOf` stays decoupled from individual provider protocols.
- Add `selectCurrentCheckinAwardsResult(result, account, now)` returning `result` if and only if:
  1. `result` is present, `Number.isFinite(result.timestamp)`, and `safeReadCheckinAwards(result).length > 0`. (Do NOT filter out `SKIPPED` or `FAILED` results: disabled accounts via `markAccountsDisabledInStatus` and same-day later failures preserve confirmed awards via `preserveCheckinAwards`.)
  2. Method ownership check when `isCheckInMethodId(result.methodId)`:
     - If `selectedMethodId = resolveSelectedCheckInMethod(...)` is non-null and `selectedMethodId !== result.methodId`, return `undefined`.
     - If `account.siteType` is present and `!getAutoCheckinCandidateMethodIds(account.siteType, account.baseUrl).includes(result.methodId)`, return `undefined`.
     - If `account.checkIn.methodKnowledge.methods[result.methodId]?.detection?.outcome === CHECK_IN_METHOD_DETECTION_OUTCOMES.Unsupported`, return `undefined`.
  3. Period freshness check (evaluated in strict order):
     - **(a) `statusPeriodKey` method** (e.g. `chatflows:daily-checkin`): `getCheckInMethodStatusPeriodKey(methodId, result.timestamp) === getCheckInMethodStatusPeriodKey(methodId, now)` AND for any award with a known/stale `observedAt`, its period also matches `now` (or `result.timestamp` matches when `observedAt` is absent).
     - **(b) `reportsCheckInServerDay(methodId)`** (e.g. `gogogo:daily-checkin`):
       - Inspect `status = account.checkIn.methodKnowledge.methods[methodId]?.status` and `knownOrLastKnown = status?.outcome === Unknown ? status.lastKnown : status`.
       - If `status?.outcome === Known` and `status.today === NotChecked` and `isCheckInMethodStatusCurrent(methodId, status, now)`: return `undefined`.
       - Let `reportedDay = getReportedCheckInDay(methodId, knownOrLastKnown)` and `localDay = formatLocalDayKey(new Date(now))`.
       - If `parseDayKey(result.siteDay)` is valid:
         - When `reportedDay` exists: require `result.siteDay === reportedDay` AND (`isCheckInMethodStatusCurrent(methodId, knownOrLastKnown, now)` OR `result.siteDay === localDay`).
         - When `reportedDay` is absent: require `result.siteDay === localDay` OR `isCheckInObservationCurrent(result.timestamp, undefined, now)`.
       - If `result.siteDay` is missing/invalid: require `status?.outcome === Known && status.today === Checked && isCheckInMethodStatusCurrent(methodId, status, now) && isCheckInObservationCurrent(result.timestamp, undefined, now)`.
     - **(c) Valid reset timezone** (`timeZone = resolveValidCheckInResetTimeZone(methodId, account.baseUrl, result.resetTimeZone ?? knownOrLastKnown?.resetTimeZone)`):
       - Compare `safeGetAwardSiteDay(result, methodId, timeZone)` === `getDayKeyFromUnixSeconds(Math.floor(now / 1000), timeZone)`.
     - **(d) Local calendar fallback** (device-calendar methods or legacy results without `methodId`):
       - If `parseDayKey(result.siteDay)` is valid: `result.siteDay === formatLocalDayKey(new Date(now))`.
       - Otherwise: `isCheckInObservationCurrent(result.timestamp, undefined, now)`.
- Add `getCheckinAwardResetDeadline(result, account, now)` returning the next reset epoch ms (`getCheckInMethodNextPeriodResetAt` for period-key methods, or `getCheckInDayDispatchDeadline` wrapped in safe timezone validation for reset-timezone methods) for `useBalanceAsOf`.

### 2. Shared Formatting & De-Coupled Presentation Components
- Add `src/utils/core/checkinAwardPresentation.ts`:
  - `selectPrimaryCheckinAward(awards)`: picks primary award by tier `Known/Stale && value > 0` > `Known/Stale && value === 0` > `Unknown/Unavailable`; tie-breaks `Currency` ahead of non-currency assets; preserves input order within the same tier.
  - `formatCheckinAwardValue({ award, result, locale, currencyType, exchangeRate, compact, unknownAssetLabel, unknownAmountLabel })`: returns `{ text, isKnown, isPositive }`.
    - Uses `compareDecimal(amount.value, "0") > 0` for `isPositive`.
    - When `compact: true` (account card summary): formats `Currency`/`Quota`/`Crypto` via `formatBalanceAmount(displayAmount, locale, currencyType, exchangeRate, COMPACT_FINANCIAL_AMOUNT)` (consistent narrow symbol `$`/`¥` & 4-integer compaction with card balance & net inflow).
    - When `compact: false` (default for detail list): preserves existing `CheckinAwards` exact formatting (`formatBalanceAmount` when `currencyType !== undefined && rateAvailable`, `formatAssetAmount` otherwise) so existing AutoCheckin table assertions remain unchanged.
    - Legacy `LEGACY_CHECKIN_AWARD_ID` converts `result.reward?.quota` to USD only when `currencyType !== undefined && rateAvailable`.
- Move `FinancialObservationDetails` to `src/components/FinancialObservationDetails.tsx` and `CheckinAwards` to `src/components/CheckinAwards.tsx`, replacing `formatTimestamp` with `formatLocaleDateTime(timestamp, "-")` from `~/utils/core/formatters`, updating all callers directly (zero unused wrapper exports for Knip), and adding `inLedger?: boolean` to `CheckinAwards` so nested developer technical details are omitted inside `FinancialLedger`.

### 3. Data Loading & Reactivity (`useAccountSnapshot.ts` + `useBalanceAsOf.ts` + `types/index.ts`)
- Add optional `latestCheckInAwardResult?: CheckinAccountResult` to `DisplaySiteData`.
- In `useAccountSnapshot.ts`:
  - Read `autoCheckinStorage.getStatus({ throwOnError: false })` inside a `try/catch` helper `readAutoCheckinStatusForAccounts()` in `loadAccountData`'s `Promise.all` (single state commit, never blocks account loading, isolates unsupported future schema errors).
  - Subscribe to `onStorageChanged` for `areaName === "local"` and `Object.hasOwn(changes, AUTO_CHECKIN_STORAGE_KEYS.AUTO_CHECKIN_STATUS)`, protected by a monotonic sequence ref, re-reading via `readAutoCheckinStatusForAccounts()` (never parsing raw serialized `changes.newValue`).
  - When `!hasStorageChangedListener()`, also refresh `autoCheckinStatus` in `reloadAccountsById` and on `AutoCheckinRunCompleted`.
  - Merge `latestCheckInAwardResult` (raw non-empty-award `CheckinAccountResult`, NOT time-filtered here!) onto `displayData` in a `useMemo` that preserves per-item object references for unchanged accounts so `React.memo` and `useBalanceAsOf` do not churn.
- In `useBalanceAsOf.ts`: accept optional `latestCheckInAwardResult`, `checkIn`, `siteType`, `baseUrl` and include `getCheckinAwardResetDeadline(site.latestCheckInAwardResult, site, now)` in `deadlines` so timezone and Chatflows resets expire awards live without page reload.

### 4. Account Card UI & i18n (`BalanceDisplay.tsx` + 9 Locales)
- In `BalanceDisplay.tsx`:
  - Compute `currentCheckInAwardResult = selectCurrentCheckinAwardsResult(site.latestCheckInAwardResult, site, asOf)`.
  - Compute `hasSummary = showActivity || Boolean(checkinAwardSummary)`; pass `summary={hasSummary ? (...) : undefined}` (never an empty Fragment).
  - Render today's check-in award as a `FinancialSummaryItem` inside `summary`, ALWAYS visible when `currentCheckInAwardResult` exists (independent of `showTodayCashflow`):
    - Desktop label: `t("financial.todayCheckInAward")` (`今日签到` / `Check-in`), narrow `@max-sm/account-row` label: `t("financial.shortCheckInAward")` (`签到` / `Check-in`) — NEVER hidden on narrow screens so it cannot be confused with `+todayIncome`.
    - Primary formatted value via `formatCheckinAwardValue({ ..., compact: true })`, styled `text-cashflow-income` when `isPositive`, `text-muted-foreground` otherwise; append `+{awards.length - 1}` when multiple awards exist.
    - Clicking opens `FinancialLedger` naturally via the existing disclosure button (no nested button).
  - In `usageDetails`: gate on `showActivity || hasUsage || counters || Boolean(currentCheckInAwardResult)`.
    - Render a dedicated check-in awards block with heading `t("financial.todayCheckInAward")` and `<CheckinAwards result={currentCheckInAwardResult} currencyType={displayCurrency} exchangeRate={site.exchangeRate} inLedger />`.
    - When `!showActivity && !hasUsage && !counters && activityNote`, still render `activityNote` so it is not swallowed when `usageDetails` becomes truthy.
    - When `showTodayCashflow === false` and both check-in awards and `hasUsage` exist, separate `<AccountConsumptionDetails>` with `border-t border-border pt-2`.
- Add the new keys (`financial.todayCheckInAward`, `financial.shortCheckInAward`) consistently across all 9 locales (`de`, `en`, `es-419`, `ja`, `pt-BR`, `ru`, `vi`, `zh-CN`, `zh-TW`).

## Red-Team Ruling Summary (Claude Code `0782ef73-1f98-452e-9c24-7c1f6d102784`)
- Accepted P0-1 (`gogogo` UTC-8 midnight flicker & `NotChecked` guard) with formula `result.siteDay === reportedDay && (isCheckInMethodStatusCurrent(...) || result.siteDay === localDay)` — verified no UTC+8 morning staleness and no UTC-8 midnight flicker.
- Accepted P1-1 (`Chatflows` 04:00 UTC deadline in `useBalanceAsOf` + `statusPeriodKey` check in `preserveCheckinAwards`).
- Accepted P1-2 (`reportsCheckInResetTimeZone` gating, IANA validation, `Unknown.lastKnown.resetTimeZone`, `safeReadCheckinAwards`).
- Accepted P1-3 (no empty Fragment in `summary`, preserve `activityNote`, narrow-screen non-hidden short label, `COMPACT_FINANCIAL_AMOUNT`, primary award selection priority).
- Accepted P1-4 (load in `Promise.all`, monotonic `onStorageChanged` re-read, per-item reference stability, evaluate `asOf` in `BalanceDisplay`).
- Accepted P2-1/P2-2 (candidate & unsupported checks, move shared components cleanly without orphan wrappers for Knip, `inLedger` prop).

## Out of Scope
- Changing AgentRouter check-in or `/api/log/self` refresh behavior.
- Adding check-in awards into aggregate `AccountStats` / `FilteredTodayMetric` / `today_income` (would double-count New API reported income).
- Overwriting `~/Downloads/chrome-mv3` without explicit user confirmation.

## Verification & Acceptance Gates
- Affected Vitest unit/component suites + full Vitest suite (`TMPDIR=/private/tmp TZ=UTC pnpm test --reporter=dot`).
- `pnpm compile`, `pnpm lint`, `pnpm knip`, `pnpm run i18n:extract:ci`, `pnpm run i18n:status`, `pnpm run i18n:integrity`, `git diff --check`.
- `fast-guard.mjs`, `quality-gate.mjs --diff-only` (CRAP < 10 on all new/refactored functions, `dryer`, `mutator` with cwd vitest config).
- `pnpm build` + Playwright Chromium visual & DOM verification of `.output/chrome-mv3` across desktop and 390px narrow viewports.

# AgentRouter Check-In Today Income Sync

Status: ready-for-human

## Problem & Goal

AgentRouter's `agentrouter:login-checkin` (`src/services/checkin/autoCheckin/providers/agentrouter.ts`) sets `skipPostCheckInRefresh: true` and currently syncs only `/api/user/self` and `/api/user/models` inside the authenticated browser session. As a result, `reportedIncome` is never refreshed after check-in, leaving the Account Management card and top-bar Today's Income summary at `0` (or stale from an earlier manual refresh) even though AgentRouter credits `+$25.00` upon login check-in.

Goal: Extend AgentRouter's post-check-in authenticated session sync to also fetch today's income logs (`/api/log/self`, `type=1` Topup & `type=4` System) within the same verified browser session, aggregate them through a single shared New API income parsing & observation contract, and persist them atomically in `updateAccountFromCheckInSync` so the Account Management card and Today's Income summary display `+$25.00` immediately after check-in.

Primary upstream evidence (verified from local Chrome extension storage on `2026-12-18` for `https://agentrouter.org`):
- Regular New API `fetchTodayIncome` querying `/api/log/self` (`type=1` and `type=4`) produced `reportedIncome` with `asset: { kind: "currency", code: "USD" }`, `amount.value: "25"`, `source: { adapter: "new-api", contractVersion: "standard-usd/v1", operation: "/api/log/self:credited-quota", kind: "derived", inputs: ["type=1", "type=4", "content"] }`, `coverage: "complete"`, `cumulative: true`, `classification: "unclassified"`, and `today_income: 12500000`.

## In-Scope Behavior & Contracts

### 1. Shared Lightweight Income Log Parsing & Pagination (`src/services/apiService/newApiFamily/default/incomeLogParsing.ts`)
- Pure module with minimal runtime dependencies (`~/services/amounts/decimal`, `~/constants/money`, `~/services/history/usageHistory/usageLogModel`, `~/utils/core/object`, `matchIncomeLogAmount` from `accountDataUtils.ts`) — safe to import from both content scripts and background without pulling storage, transport, or variant modules.
- **Single row parser (`parseIncomeLogRow`)**:
  - Non-record item -> `{ kind: "invalid" }`.
  - Distinguish 4 explicit `quota` states:
    1. `absent`: `!Object.hasOwn(item, "quota")`
    2. `zero`: `typeof item.quota === "number" && item.quota === 0`
    3. `nonzero`: `typeof item.quota === "number" && Number.isFinite(item.quota) && item.quota !== 0` -> `{ kind: "quota", quotaDecimal }` (non-zero quota always takes precedence; never double-counts `content`).
    4. `invalid`: `Object.hasOwn(item, "quota")` and not a finite number (`null`, `undefined`, string, `NaN`, `Infinity`, object) -> `{ kind: "invalid" }` (NEVER falls back to `content`, aligning `reportedIncome` with `aggregateIncomeData` in `tests/services/apiService/newApiFamily/accountDataUtils.test.ts:303-314`).
  - When `quota` is `zero` or `absent`:
    - If `typeof item.content === "string"`, run `matchIncomeLogAmount(item.content)`:
      - Normalized currency symbol `$` -> `USD`, `¥` -> `CNY`; if valid canonical decimal `rawAmount`, return `{ kind: "text", currency, value: rawAmount }`.
      - Matched unsupported currency symbol or non-decimal amount -> `{ kind: "invalid" }`.
      - No amount match: when `quota` was `zero` -> `{ kind: "quota", quotaDecimal: "0" }`; when `quota` was `absent` -> `{ kind: "invalid" }`.
    - If `content` is not a string: when `quota` was `zero` -> `{ kind: "quota", quotaDecimal: "0" }`; when `quota` was `absent` -> `{ kind: "invalid" }`.
- **Per-row attribution guard for AgentRouter content-script reads**:
  - If `item.user_id !== undefined && item.user_id !== null`: normalize with `normalizeAccountIdentity(item.user_id)`; mismatch against `expectedUserId` aborts the entire income snapshot with `IdentityMismatch`.
  - If `item.type !== undefined && item.type !== null`: must be a safe integer; if valid integer `!== requestedLogType`, skip row (prevents double-counting across `type=1`/`type=4` or counting `Consume` logs if backend ignores `type` filter); if non-integer/malformed, count as invalid row.
  - If `item.created_at !== undefined && item.created_at !== null`: must be a finite number; if valid number outside `[startTimestamp, endTimestamp]`, skip row (prevents out-of-day leakage if backend ignores timestamp bounds); if non-finite/malformed, count as invalid row.
  - If `item.id` is a safe integer: deduplicate row IDs per `logType` across pages to prevent double-counting under concurrent pagination shifts.
- **Strict pagination contract for AgentRouter `/api/log/self`**:
  - Require plain object `{ items: unknown[], total: number }` with `Number.isSafeInteger(total) && total >= 0` (reject bare arrays or non-integer/negative `total` as invalid source).
  - If payload declares `page`, verify it is a safe integer equal to `currentPage` (else invalid source).
  - If payload declares positive safe integer `page_size < requestedPageSize`, compute `effectivePageSize = Math.min(requestedPageSize, payload.page_size)` so server page-size clamping does not truncate pagination early.
  - Track `receivedItemsCount` per `logType`: if `total > 0 && items.length === 0` or pagination terminates with `receivedItemsCount < total`, the source MUST be marked `partial` (or `invalid` when 0 pages contributed) — NEVER `complete`! (Prevents `{ total: 1, items: [] }` or `total: 2, page_size: 1` with 1 row from producing `$0 / complete` or `$25 / complete`.)

### 2. Minimal-Privilege Content-Script Income Snapshot (`agentRouterContent.ts` + `agentRouterSnapshot.ts`)
- Extend `handleReadAgentRouterAccountSnapshot` to accept `part: "self" | "models" | "income"`.
- Fixed endpoint `/api/log/self` (`mutationRisk: false`), fixed log types `[LogType.Topup, LogType.System]`, fixed query params matching `DEFAULT_TODAY_LOG_QUERY_CONFIG` (`p`, `page_size=100`, `type`, `token_name=""`, `model_name=""`, `start_timestamp`, `end_timestamp`, `group=""`), sent with `New-Api-User: <userId>`, `credentials: "include"`, `redirect: "error"`.
- Validate `startTimestamp` and `endTimestamp` strictly as safe non-negative integers with `startTimestamp <= endTimestamp` and `endTimestamp - startTimestamp <= 172_800` (48h cap, covering 23h/24h/25h DST days without allowing historical scraping). Reject invalid bounds fail-closed before any fetch.
- Bounded pagination & wall-clock budget:
  - Cap at `AGENT_ROUTER_INCOME_MAX_PAGES = 5` per `logType`.
  - Enforce a shared pagination deadline (`9_000ms`), leaving `3_000ms` reserved for the trailing `/api/user/self` identity recheck. Before each page fetch, pass `Math.min(4_000, remainingMs)` as `timeoutMs`; if remaining budget `< 500ms`, stop paginating and mark that source `partial` (`pageLimitReached: true`).
  - On WAF challenge / HTTP 401 / 403 / row `user_id` mismatch: stop paginating immediately.
- Minimal privacy-preserving IPC payload:
  - Content script aggregates each source (`type=1`, `type=4`) locally using `parseIncomeLogRow` and returns ONLY `{ sources: [topupSummary, systemSummary] }` where each summary carries `{ logType, status, quotaSum, quotaCount, usdTextSum, usdTextCount, cnyTextSum, cnyTextCount, invalidRowCount, contributedPageCount, pageLimitReached }`.
  - Zero raw log strings (`content`, `username`, `token_name`, `email`) ever cross the content-to-background IPC boundary.
  - If neither source has usable coverage (`sources.every(s => s.status === "failed" || s.status === "invalid")`), return `{ success: false, reason: "request_failed" }` without calling `/api/user/self`.
  - Otherwise re-check `location.origin === origin` and `/api/user/self` (`normalizeAccountIdentity(self.id) === userId`, `timeoutMs: 3_000`) before returning `{ success: true, origin, userId, income }`.

### 3. Shared New API Income Observation Builder (`src/services/apiService/newApiFamily/default/accountData.ts`)
- Refactor `fetchTodayIncome` and add exported `buildNewApiIncomeObservation` sharing ONE core aggregation & `FinancialIncomeFact` builder:
  - Normalize AgentRouter `siteType` identically to `buildNewApiBalanceObservation` (`isAgentRouterLoginUrl(baseUrl) && (!siteType || siteType === SITE_TYPES.UNKNOWN)` -> `SITE_TYPES.NEW_API`), without modifying global non-AgentRouter `UNKNOWN` behavior.
  - Accept explicit `{ windowStartMs, windowEndMs, timeZone, observedAt }` (no re-computation of local day or timezone inside the storage lock!).
  - Compute `reportedIncome`, `today_income` (using valid `exchangeRate > 0 ? exchangeRate : DEFAULT_USD_TO_CNY_RATE`), and `todayStatsAvailability.income` with identical `scope`, `source`, `window`, `classification`, `cumulative`, and `coverage` semantics between regular refresh and check-in sync.
  - Note on `DailyBalanceHistory` (`activity.ts:69-75`): regular refresh and check-in sync share the same `acceptPeriodAmounts` + `DailyBalanceHistory` contract (`Complete` overrides `Partial` in history while card shows the latest accepted `Partial` reading).

### 4. AgentRouter Check-In Provider Orchestration (`src/services/checkin/autoCheckin/providers/agentrouter.ts`)
- Add injectable `shouldSyncTodayIncome(): Promise<boolean>` to `Dependencies`, defaulting to:
  ```ts
  async () => {
    try {
      const prefs = await userPreferences.getPreferencesStrict()
      return prefs.showTodayCashflow ?? true
    } catch {
      return false
    }
  }
  ```
  (Fail-closed: storage failure skips optional income read instead of overriding a disabled preference.)
- Freeze the check-in day window (`{ startTimestamp, endTimestamp, windowStartMs, windowEndMs, timeZone }`) from `confirmedAt` (using local calendar day bounds `[localMidnight, nextLocalMidnight)`, handling 23h/24h/25h DST days accurately) and pass it into `readAccountSnapshot`.
- In `readAccountSnapshot`:
  1. Read `self` (required gate).
  2. Read `models` (optional).
  3. If `await deps.shouldSyncTodayIncome()`: inside an independent `try / catch`, call `readSnapshotPart(session, "income", target, { startTimestamp, endTimestamp })` (`timeoutMs: 13_000`), validate the IPC reply via `readAgentRouterIncomeSnapshot` (strict canonical decimal / non-negative integer / exact `[1, 4]` schema check), and record an independent `incomeObservedAt = Date.now()` right after the income read finishes.
  4. Any failure or exception in the `income` branch leaves `self`, `models`, and check-in success completely unaffected.
  5. Return `CheckInAccountSync` if any of `fields`, `availableModels`, or `todayIncome` is present.

### 5. Atomic Storage Commit & Remote Identity Isolation (`syncedProfile.ts`, `accountMutations.ts`, `accountDefaults.ts`, `accountPresentation.ts`)
- Extend `CheckInAccountSync` with optional `todayIncome` (validated source summaries + frozen day window `{ windowStartMs, windowEndMs, timeZone }` + `observedAt`).
- In `accountMutations.updateAccountFromCheckInSync(read)`:
  - Inside `accountConfigStore.runExclusive`:
    - Verify `canSyncProfile(account, read)` and `account.balanceRefreshGeneration === read.expectedGeneration` (unchanged).
    - Compute `balanceCommitted` (unchanged).
    - If `read.todayIncome` is present, call `buildNewApiIncomeObservation` with `account`'s live `id`, `site_url`, `site_type`, `exchange_rate`, and verified `read.userId`.
    - `incomeCommitted = Boolean(incomeObservation?.reportedIncome?.length)`.
    - If `incomeCommitted`:
      - `account.account_info.reportedIncome = acceptPeriodAmounts(account.account_info.reportedIncome, incomeObservation.reportedIncome)`
      - `account.account_info.today_income = incomeObservation.today_income`
      - `account.account_info.todayStatsAvailability = { ...resolveAccountTodayStatsAvailability(account), income: incomeObservation.todayStatsAvailability.income }`
    - If `read.todayIncome` is absent or produces no `reportedIncome`, leave existing `reportedIncome`, `today_income`, and `todayStatsAvailability.income` untouched.
    - `hasProfileRead`: update `account.account_info.syncedProfile` ONLY when at least one of `lifetimeUsedUsd`, `lifetimeRequestCount`, `userGroup`, `availableModels` is defined (prevents income-only or balance-only sync from mutating `syncedProfile.observedAt` / marking existing profile fields `lastKnown`).
    - `financialCommitted = balanceCommitted || incomeCommitted`.
    - If `!financialCommitted && !hasProfileRead`: exit without writing or bumping `updated_at` (`{ committed: false, balanceCommitted: false, incomeCommitted: false }`).
    - If `financialCommitted`: reserve ONE new `balanceRefreshGeneration`.
  - Outside the lock: if `committed.financialCommitted`, call `await captureAcceptedBalance(committed.account)`.
  - Return `{ committed: true, balanceCommitted: committed.balanceCommitted, incomeCommitted: committed.incomeCommitted }`.
- **Remote Identity Isolation (P0-3)**:
  - In `accountDefaults.ts` (`applySiteAccountUpdates`): when `!hasSameAccountRequestIdentity(result, normalized)`, stale any `result.account_info.reportedIncome` fact when `updates.account_info?.reportedIncome === undefined` OR when the fact's `scope.authority` mismatches `tryParseOrigin(result.site_url)` OR its `scope.walletId` (`user:<id>`) mismatches `user:${normalizeAccountIdentity(result.account_info.id)}`. (Covers full-object edits like `{ account_info: { ...old, id: "other" } }`.)
  - In `accountPresentation.ts` (and `accountMutations.ts` history capture): filter out / exclude any `reportedIncome` fact whose `scope.walletId` is `"user:<other>"` mismatching the account's normalized `account_info.id`, or whose `scope.authority` mismatches the account's valid `site_url` origin on AgentRouter/New API accounts (verify against existing tests so synthetic non-matching test fixtures without explicit `walletId` are not broken).

## Red-Team Ruling Summary (Codex `d02f900a-4e88-47b7-aa87-3477fc97038e`)
- Accepted P0-1: Added row-level `user_id` (hard reject `IdentityMismatch`), `type` (skip non-matching integer / invalidate malformed), `created_at` (skip out-of-window / invalidate malformed), and per-type `id` deduplication before aggregation.
- Accepted P0-2: Enforced strict `{ items, total }` pagination contract (`Number.isSafeInteger(total) >= 0`, `page` match, `page_size` clamp handling, `receivedItemsCount < total` / `total > 0 && items.length === 0` degrades to `partial`/`invalid`, never `$0 / complete`).
- Accepted P0-3: Hardened remote identity isolation on `reportedIncome` in `applySiteAccountUpdates` (full-edit carry-over) and display/history projection (`scope.walletId` & `scope.authority` checks).
- Accepted P1-1: Unified single row parser (`incomeLogParsing.ts`) with explicit 4-state `quota` handling so `null`/`undefined`/string/`NaN` never fall back to `content`, aligning `today_income` and `reportedIncome`.
- Accepted P1-2: Explicit 4-state behavior (not-collected = untouched; failed = untouched without wiping prior confirmed income; partial = `Partial` via `acceptPeriodAmounts` matching regular `fetchTodayIncome`; complete empty = `$0 / complete`).
- Accepted P1-3: Freeze check-in day window (`[localMidnight, nextLocalMidnight)` + `timeZone`, DST-safe) at `confirmedAt` and capture independent `incomeObservedAt = Date.now()` after income read completes.
- Accepted P1-4: Normalize AgentRouter `UNKNOWN -> NEW_API` consistently across regular refresh and check-in sync; mirror (`ps.air-outer.com`) remains distinct per actual origin without cross-origin wallet merging.
- Accepted P1-5: Fail-closed `getPreferencesStrict()` gating, isolated `try / catch` around income read, and wall-clock deadline + per-fetch timeout budget inside content script.
- Accepted P1-6 & P2-1/P2-2/P2-3: Minimal per-source aggregated IPC payload (zero raw log text over IPC), lightweight pure shared module, updated existing tests + real end-to-end Playwright Chromium verification of `.output/chrome-mv3`.

## Out of Scope
- Changing AgentRouter's `skipPostCheckInRefresh: true` or fetching today's consumption logs (`/api/log/self/stat` / `type=2`).
- Cross-origin financial deduplication between `agentrouter.org` and mirror `ps.air-outer.com`.
- Changing check-in `awards` or adding new UI badges (existing `BalanceDisplay` + `AccountStats` already render `reportedIncome` natively).

## Verification & Acceptance Gates
- Targeted & affected Vitest suites (including new tests for `incomeLogParsing`, `agentRouterOAuth`, `agentrouter`, `agentRouterSync`, `agentRouterCheckInSyncStorage`, `accountData`, `BalanceDisplay`) + full Vitest suite.
- `pnpm compile`, `pnpm lint`, `pnpm knip`, `pnpm run i18n:extract:ci`, `pnpm run i18n:status`, `pnpm run i18n:integrity`, `git diff --check`, `node ~/.agents/bin/fast-guard.mjs`.
- Code quality gates (CRAP < 10 on all new/refactored functions, `dryer` clean, targeted `mutator` clean on new domain/parsing logic).
- Local `pnpm build`, automatic mirror to `~/Downloads/chrome-mv3/` (`rsync -a --delete` + `diff -qr`), and Playwright Chromium end-to-end verification of `.output/chrome-mv3` proving AgentRouter check-in fetches `/api/log/self` (`type=1` & `type=4`), persists `reportedIncome` (`$25`), and renders `+$25.00` on both the Account Management card and top-bar Today's Income summary (including after page reload).

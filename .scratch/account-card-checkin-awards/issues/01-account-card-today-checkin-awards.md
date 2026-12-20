# 01: Display today's confirmed check-in awards on Account Management cards

Status: ready-for-human
Spec: [spec.md](../spec.md)
Dependencies: none

## Goal

Implement end-to-end display of today's confirmed check-in award amount on Account Management account cards (compact summary + expandable ledger details), with accurate period/timezone freshness, live storage reactivity, shared formatting, and full test coverage per `spec.md`.

## Scope & Deliverable Behavior

1. **Domain period filtering & reset deadlines** (`src/services/checkin/autoCheckin/awards.ts`, `src/services/checkin/autoCheckin/providers/registry.ts`):
   - `safeReadCheckinAwards`, `resolveValidCheckInResetTimeZone`, `selectCurrentCheckinAwardsResult`, `getCheckinAwardResetDeadline`, `getCheckInMethodNextPeriodResetAt`, and `statusPeriodKey` period guard in `preserveCheckinAwards`.
2. **Shared formatting & presentation components** (`src/utils/core/checkinAwardPresentation.ts`, `src/components/FinancialObservationDetails.tsx`, `src/components/CheckinAwards.tsx`, update callers):
   - `selectPrimaryCheckinAward` & `formatCheckinAwardValue` shared by AutoCheckin `ResultsTable` and Account Management `BalanceDisplay` / `FinancialLedger`.
   - Zero circular or reverse feature imports; Knip clean.
3. **Snapshot loading, live updates & clock deadlines** (`src/types/index.ts`, `src/features/AccountManagement/data/useAccountSnapshot.ts`, `src/features/AccountManagement/data/useBalanceAsOf.ts`):
   - `DisplaySiteData.latestCheckInAwardResult`, fault-tolerant initial read in `Promise.all`, monotonic `onStorageChanged` subscription, reference-preserving memo merge, and reset-timezone / Chatflows `useBalanceAsOf` deadlines.
4. **Card UI & 9-locale i18n** (`src/features/AccountManagement/components/AccountList/rows/BalanceDisplay.tsx`, `src/locales/*/account.json`):
   - Compact summary item (`今日签到 +$10.50` desktop / `签到 +$10.50` narrow, `+N` for multi-award, visible even when `showTodayCashflow` is false, never renders empty Fragment).
   - Expandable ledger award details via `<CheckinAwards inLedger />`, preserving `activityNote` and visual separation when `showTodayCashflow` is false.
   - Synced across all 9 locales.
5. **TDD Behavior Tests**:
   - `tests/services/autoCheckin/awards.test.ts` (and/or dedicated unit tests) covering all period/timezone/gogogo/Chatflows/Qulink/invalid-tz/malformed-awards/disabled-account/method-mismatch/primary-selection cases.
   - `tests/features/AccountManagement/data/useBalanceAsOf.test.tsx` covering timezone reset & Chatflows 04:00 UTC reset & invalid timezone safety.
   - `tests/features/AccountManagement/data/AccountDataContext.test.tsx` covering initial load, storage read failure isolation, `onStorageChanged` live refresh, and reference stability without `act()` regressions.
   - `tests/features/AccountManagement/components/AccountList/rows/BalanceDisplay.test.tsx` covering card summary in USD/CNY/original currency, `showTodayCashflow: false` (with & without `activityNote`/`hasUsage`), expired/yesterday hidden, multi-award `+N` & primary selection, narrow label presence, and ledger expansion without duplicate technical details.

## Acceptance Criteria

- All new/modified tests pass; full Vitest suite passes with 0 failures.
- `pnpm compile`, `pnpm lint`, `pnpm knip`, `pnpm run i18n:extract:ci`, `pnpm run i18n:status`, `pnpm run i18n:integrity`, `git diff --check` exit 0.
- All new/modified functions have CRAP < 10; `dryer` clean; `mutator` clean on new domain/presentation logic.
- Built `.output/chrome-mv3` verified visually and functionally in Playwright Chromium (desktop + 390px narrow).

## Comments

- 2026-12-20: Created after Claude Code cross-Agent red-team review (`0782ef73-1f98-452e-9c24-7c1f6d102784`) converged all P0/P1/P2 findings into `spec.md`.

### 2026-12-20 账号卡片实现与本地验证

基线为 `dev` 的 `2e0a0f39ce836c1c79dee08ca45efeb413074dd2`。已完成本票五项实现和行为测试，改动保留在当前工作区，未提交或推送。[本地验证日志](../artifacts/local/) 中以 `close-` 开头的文件对应收尾复验。

- 依据方法归属、服务器日期、有效重置时区和协议周期筛选已确认奖励。Chatflows 在 04:00 UTC 到期，并阻止跨周期合并。保留同周期失败或停用账号的已确认奖励，损坏记录不阻塞其他账号。
- 共享奖励排序、金额格式和明细组件已迁移，更新所有引用，保留结果页默认 `+USD 0.00`。账号与签到状态并行读取，监听本地存储并抑制乱序旧值，无监听时按事件重读。未变化行复用引用，余额时钟按站点期限刷新。
- 卡片宽窄布局分别显示“今日签到”和“签到”，多笔以 `+N` 提示。关闭今日收支仍可展开逐笔明细，保留净流入说明和消费分隔。九语言同步，未将奖励计入收入或统计，未改 AgentRouter 签到或刷新。
- TDD 先复现跨周期合并、时钟未到期更新、快照缺失、监听未生效和卡片无奖励摘要，再实现并回归。补充过期自动移除已展开明细、原币与汇率、未知金额、凭据重放及乱序读取用例。

#### 复验记录

命令均先执行 `export PATH="$HOME/.nvm/versions/node/v24.22.2/bin:$PATH"`。以下最终检查均退出 0。

- 聚焦集运行 `TMPDIR=/private/tmp TZ=UTC pnpm exec vitest run --reporter=dot`，覆盖 awards、storage、checkinAwardPresentation、ResultsTable、useBalanceAsOf、AccountDataContext 和 BalanceDisplay。7 文件 373 条通过，0 失败，无 `act()` 警告，见 `close-focused.log`。
- 受影响集运行下列命令，269 文件 5,845 条通过，0 失败。指定 8 文件覆盖率为语句 98.6%、分支 97.62%、函数 99.45%、行 99.15%，见 `close-affected.log`。首次与静态检查并发运行时 `automaticDiscovery.test.ts:772` 超时，退出 1，见 `close-coverage.log`。单独复跑该文件 34 条通过，见 `close-timeout-isolated.log`。随后以 4 个 worker 复跑整个受影响集，未改原超时或断言。扩大集仍有 AccountDialog、AccountAllowanceDetails 等其他测试的 `act()` 警告。

```sh
export PATH="$HOME/.nvm/versions/node/v24.22.2/bin:$PATH"
TMPDIR=/private/tmp TZ=UTC pnpm exec vitest run --reporter=dot --maxWorkers=4 \
  --coverage --coverage.reporter=lcov --coverage.reporter=text --coverage.reportOnFailure \
  --coverage.include=src/services/checkin/autoCheckin/awards.ts \
  --coverage.include=src/utils/core/checkinAwardPresentation.ts \
  --coverage.include=src/features/AccountManagement/data/useBalanceAsOf.ts \
  --coverage.include=src/features/AccountManagement/components/AccountList/rows/BalanceDisplay.tsx \
  --coverage.include=src/features/AccountManagement/data/useAccountSnapshot.ts \
  --coverage.include=src/components/CheckinAwards.tsx \
  --coverage.include=src/components/FinancialObservationDetails.tsx \
  --coverage.include=src/services/checkin/autoCheckin/providers/registry.ts \
  tests/services/autoCheckin/ \
  tests/features/AutoCheckin/ \
  tests/features/AccountManagement/ \
  tests/features/BalanceHistory/reporting/ \
  tests/utils/balancePresentation.test.ts \
  tests/utils/core/checkinAwardPresentation.test.ts \
  tests/services/configMigration/account/checkInV7Migration.test.ts \
  tests/services/configMigration/account/accountDataMigration.test.ts
```

- `pnpm compile`、`pnpm lint`、`pnpm knip` 均通过，见 `close-compile.log`、`close-lint.log`、`close-knip.log`。lint 0 错误，30 条警告均在本轮范围外，定向 ESLint 无警告，定价检查 58 条通过。Knip 仅提示忽略目录配置。
- `pnpm run i18n:extract:ci && pnpm run i18n:status && pnpm run i18n:integrity` 通过，提取无变更，zh-CN 基准和其余 8 语言完整，完整性测试 4 条通过，见 `close-i18n.log`。
- `crapper --use-existing-coverage` 针对上述 8 个覆盖文件执行，本轮新增或重构的可评分函数最高 9.0，`useAccountSnapshot` 为 8.0。超阈值的 `accountAward` 和 `createAutoCheckinMethodMetadata` 均未改动，见 `close-crapper.log`。
- `dryer --changed --threshold 0.8` 以及指定 8 文件复验均只报告一对历史重复。基线 `registry.ts:1252-1259,1262-1269` 和当前 `registry.ts:1263-1270,1273-1280` 逐行一致，基线单独扫描同为 1.00。已撤回兼容方法重构，注册表仅增加协议导入与重置查询，无新增重复。见 `close-dryer.log`、`close-dryer-files.log`、`close-dryer-base.log`。
- 核心变异测试用 `mutator --no-coverage --mutate-all --max-workers 2 --test-command 'TMPDIR=/private/tmp TZ=UTC ./node_modules/.bin/vitest run --config /Users/dbuser/.gemini/antigravity-cli/brain/59032dd8-0a29-4b67-a2b1-545a54c97f1e/scratch/vitest.mutator.config.mjs --reporter=dot tests/services/autoCheckin/awards.test.ts tests/utils/core/checkinAwardPresentation.test.ts tests/services/autoCheckin/storage.test.ts'`，选取 `awards.ts` 第 166–381、395–514 行、`checkinAwardPresentation.ts` 全文件和 `registry.ts` 第 1070–1072 行。其中 94、34、1 个变异全部检出，共 129 个，0 存活、0 未覆盖。收尾重测注册表，未改动的领域与格式化函数用 `--since-last-run` 复核。见 `mutation-domain-final.log`、`mutation-presentation.log`、`close-mutation-registry.log`、`close-mutation-incremental.log`。
- `git diff --check`、`node ~/.agents/bin/fast-guard.mjs` 通过。本轮生成的 `.metrics/`、`target/` 和 `coverage/` 已清理，见 `close-clean.log`。

#### 验证边界

Kettu 源码预览使用模拟账号，1280px 显示“今日签到 +$10.50 +1”，390px 显示“签到 +$10.50 +1”，无横向溢出或嵌套按钮，展开可查看两笔奖励、原值和日期。预览只加载所需语言资源，未验证真实账号。按本次分工，全量 `pnpm test`、`pnpm build`、构建产物 Playwright Chromium 验收均为 `NOT_RUN`。整套 `quality-gate.mjs --diff-only` 会触发未限定测试集的运行，标为 `NOT_RUN`，以上为分项定向验证。未修改 `~/Downloads/chrome-mv3`。

### 2026-12-20 第 2 轮评审修复与复验

本轮完成 2 项 P1、3 项 P2 和 2 项 P3。以本条记录为准，保留第一轮验证历史。[本地证据](../artifacts/local/) 使用 `r2-` 前缀。

- 汇率缺失、为 0、负数、NaN 或 Infinity 时，紧凑摘要与明细都保留原币。五个新样本在修复前均将 `+$10.50` 错换为 `+¥75.60`。
- 将设备日期和站点日期显式错开，同一记录对普通 New API 放行、对 Qulink 拒绝，同时覆盖上海次日。独立用该用例检出 `registry.ts:1133` 的 `&&` 改为 `||` 的变异，验证测试可以识别错误开放门控。
- 恢复基线账号投影、定向重载和通知路径。重载方法体与基线逐行一致，外层并行处理无监听环境的签到刷新。账号或标签读取失败时仍提交已发起的最新签到读取，迟到的旧通知不能覆盖结果。
- Chatflows 在方法定义中声明 `nextPeriodResetAt`，查询函数按定义读取。卡片用 `useMemo` 缓存一次解析结果，周期判断、摘要和账本共用。独立结果页仍支持缺省解析。英文宽屏为 `Today's check-in`，窄屏为 `Check-in`。

命令均先执行 `export PATH="$HOME/.nvm/versions/node/v24.22.2/bin:$PATH"`。除红测外，以下检查均退出 0。

- `TMPDIR=/private/tmp TZ=UTC pnpm exec vitest run --reporter=dot tests/services/autoCheckin/awards.test.ts tests/utils/core/checkinAwardPresentation.test.ts tests/features/AccountManagement/data/AccountDataContext.test.tsx` 在修复前 6 条失败、129 条通过，退出 1。修复后 135 条全部通过，见 `r2-red.log`、`r2-green.log`。门控用例在 UTC、America/New_York、Asia/Shanghai 和 Pacific/Kiritimati 均通过，见 `r2-zones.log`。
- 复跑上条记录的 7 文件聚焦命令，379 条通过，无 `act()` 警告。按上条完整受影响命令使用 4 个 worker，269 文件 5,851 条通过，0 失败。8 文件覆盖率为语句 98.62%、分支 97.50%、函数 99.43%、行 99.17%。扩大集仍有其他组件测试的 `act()` 警告，见 `r2-focused.log`、`r2-affected.log`。
- `pnpm compile`、`pnpm lint`、`pnpm knip`、`pnpm run i18n:extract:ci && pnpm run i18n:status && pnpm run i18n:integrity` 均通过。lint 0 错误，30 条警告均在本轮范围外。Knip 仅有配置提示，九语言完整，完整性检查 4 条通过。见 `r2-compile.log`、`r2-lint.log`、`r2-knip.log`、`r2-i18n.log`。
- `crapper --use-existing-coverage` 对同一组 8 文件复核。新增可评分函数最高 9.0，`formatKnownAward` 为 7.0，`selectCurrentCheckinAwardsResult` 为 6.0。按本轮评审要求保留存量 `useAccountSnapshot` 的历史复杂度，实测 49.2，计入 `LEGACY_DEBT`。另两处存量超阈值函数不变。`dryer --changed --threshold 0.8` 仅报告注册表原有重复，当前第 1267–1274、1277–1284 行与基线对应代码一致。见 `r2-crapper.log`、`r2-dryer.log`、`r2-scope-clean.log`。
- 使用上条的 `mutator --no-coverage --mutate-all --max-workers 2` 和同一 `vitest.mutator.config.mjs` 重新执行领域第 166–381、395–514 行，格式化全文件，注册表第 970、971、1074–1076 行，分别检出 94、34、1 个变异。另对门控行单独执行 `--lines 1133` 和 `-t "仅允许 Qulink"` 检出 1 个。共 130 个变异全部检出，0 存活、0 未覆盖，见 `r2-mutation-{awards,presentation,registry,timezone}.log`。
- Kettu 模拟账号选择 CNY、汇率 0、关闭今日收支，1280px 与 390px 摘要均显示 `+$10.50`，展开显示 `+USD 10.50` 和原始 `10.5 USD`，宽窄标签切换正确，无嵌套按钮或水平溢出。已关闭预览并清理本轮 `.metrics/`、`target/`、`coverage/`。`git diff --check` 与 `node ~/.agents/bin/fast-guard.mjs` 通过，见 `r2-timezone-clean.log` 和 `r2-guard.log`。

未提交、未推送，禁止修改的代码与下载目录均未改动。全量测试、构建、构建产物 Chromium 验收及会触发全量测试的整套质量门仍为 `NOT_RUN`。

### 2026-12-20 主会话第 2 轮独立复签、全量单测与界面预览收口

- **独立双轴第 2 轮定向复签（Claude Code）**：
  - Standards 轴（`52620929-728d-43a0-957f-2dd5d8b40251`）：第 1 轮唯一 P1（`checkinAwardPresentation.ts` 无效汇率回退 7.2 换算）及 3 项 P2、2 项 P3 全部闭合，无新增回归，剩余 P0/P1 为 0。
  - Spec 轴（`3a4775e1-b3c0-469d-ab6e-81aa8b32748c`）：第 1 轮唯一 P1（`awards.test.ts` 非 Qulink 本地日历门控假绿）已通过跨时区错日断言闭合，全部修复符合 `spec.md`，剩余 P0/P1 为 0。
  - 3 个已完成子会话均已归档。
- **主会话复核静态与国际化门禁**：`pnpm compile`、`pnpm lint`（0 错误，色彩/排版/58 条定价检查通过）、`pnpm knip`、`pnpm run i18n:extract:ci`、`pnpm run i18n:status`（9 语言 100%）、`pnpm run i18n:integrity`（4/4 通过）、`node ~/.agents/bin/fast-guard.mjs`、`git diff --check` 全部退出 0。
- **全量 Vitest 套件（`TMPDIR=/private/tmp TZ=UTC pnpm test --reporter=dot --maxWorkers=4`）**：2,345 个测试文件全部通过，40,124 通过 / 14 跳过 / 0 失败；并发收尾期间出现 2 条与本轮改动无关的 jsdom `@radix-ui/react-focus-scope` 定时器卸载未捕获异常（分别在 `tests/entrypoints/options/WebAiApiCheckRules.test.tsx` 与 `tests/features/ManagedSiteChannels/editor/ChannelDialog/DuplicateChannelWarningDialog.test.tsx`），单独复跑该 2 文件均 100% 通过（2 文件 23/23 通过，0 错误）。
- **Kettu 内置浏览器真实组件预览**：以 Vite 加载项目 `src/styles/style.css` 与 `BalanceDisplay`、`CheckinAwards`、`zh-CN`/`en` 语言包，分别在 1280px 桌面端与 390px 窄屏核验：
  - 单笔 USD 奖励正常显示 `今日签到 +$10.50` / `签到 +$10.50`（英文 `Today's check-in +$10.50` / `Check-in +$10.50`）；
  - 多笔奖励 + 关闭今日收支 + CNY + 无效汇率 0：摘要保持 `+$10.50 +1`，展开账本显示 `+USD 10.50` 与 `+200 Points`（赠金），未误换算为 CNY；
  - 过期昨日奖励完整隐藏摘要与账本奖励块；
  - 1280px 与 390px 均无横向溢出（`scrollWidth === clientWidth`），无嵌套按钮（`nestedButtons === 0`）。
  - 临时预览目录、终端与浏览器标签已清理关闭。
- **远端构建与扩展产物验收**：遵循全局规则「构建走远端既定 CI」，提交推送至 `origin/dev` 后触发 GitHub Actions 非发布工作流（`Quality`、`E2E`、`Permission warnings`）完成真实扩展构建与 Playwright Chromium/Firefox 端到端核验。

### 2026-12-20 本地生产构建与 Playwright Chromium 实测验收

- 用户明确指示本项目后续无需走远端 CI 构建，直接本地构建加载验收即可（已记入项目记忆 `ci`）。
- **本地生产构建**：`pnpm build`（`wxt build`，WXT 0.21.5 + Vite 8.3.6）退出 0，耗时 5.504s，生成 `.output/chrome-mv3`。
- **Playwright Chromium 真实扩展端到端验收（加载 `.output/chrome-mv3` 打开 `options.html#account`）**：
  - 1280×900 桌面端（CNY 显示模式、关闭今日收支）：有效汇率 7.2 单笔奖励正常换算显示 `+¥75.60`；无效汇率 0 多笔奖励摘要保持原币 `+$10.50 +1`，点击展开账本显示 `今日签到` 与 `已确认奖励`（`+USD 10.50 已入账`、`+200 Points 已入账 赠金`）；昨日过期奖励完整隐藏；无嵌套按钮（`nestedButtons: 0`）、无横向溢出（`1280/1280`）。
  - 实时存储联动：在页面保持打开时通过 `chrome.storage.local.set` 写入 `acc-3` 当日新奖励（`5 USD`），未刷新页面即实时渲染 `+¥36.00`。
  - 390×844 窄屏：无嵌套按钮（`nestedButtons: 0`）、无横向溢出（`390/390`），全程 `pageerror: 0`。
  - 截图证据留存于本地忽略目录 `.scratch/account-card-checkin-awards/artifacts/local/ext-desktop.png` 与 `ext-mobile.png`。

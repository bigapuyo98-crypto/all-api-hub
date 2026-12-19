# AgentRouter 签到后同步账号详情

Status: ready-for-human

## 目标与范围

AgentRouter 主站和已支持镜像完成登录签到后，为同一账号显示当前余额、历史累计消耗、累计请求次数、用户分组和可复制的模型列表。覆盖密码、GitHub 和 Linux DO。保留今日用量、常规刷新和其他站点行为。无需发布。

## 验收

- 仅同步已确认签到、身份与站点匹配的结果，不导出登录凭据。保存期间切换账号、停用或删除时拒绝错误写入。
- 首次缺失、零值、空模型、部分请求失败、旧数据和重复签到有明确行为。资料失败不改变签到结果。
- 对照已保存令牌失效的样本，重开账号详情核对五项内容，点击模型名核对复制值，检查窄屏。美元按站点 500000 单位换算。
- 覆盖数据来源、存储、展示、复制和异常路径，执行相关测试、全量测试、类型与质量检查和远端非发布构建。记录实际验证范围。

## Comments

- 2026-12-18 基线 a1886e61f 与 origin/main 一致。项目要求的 Node 24.22.2、pnpm 12.6.0 和锁定依赖准备完毕。四个现有 AgentRouter 测试文件共 177 例通过。
- 在 Chromium 开发扩展内使用模拟站点响应，点击立即执行，GitHub 登录签到成功。个人信息返回新余额，后台刷新返回 401，重新打开账号列表仍为旧余额，未请求模型。基线图片位于本地 artifacts/ui/before-login.png。标准 Playwright 套件需要远端 E2E 产物，开发服务没有所需的构建元数据。

### 2026-12-18 施工与测试

- 按通过驳论的方案 v4 完成密码、GitHub、Linux DO 三条链路，未申请导出凭据。仅在登录、目标身份、站点和签到证据吻合时读取资料。模型阶段复查身份，部分失败保留已确认字段，慢请求不改变签到归属日。余额按每美元 500000 额度计，保留常规刷新、今日统计和其他站点行为。
- 复核旧规格 agentrouter-email-checkin/spec.md 第 67–68、145 行。无管理令牌的刷新返回 401，有效令牌样本能正常刷新。两者均不作为本次签到后的资料通道。P3 已处理。P2 已通过 agentRouterSync.test.ts 第 189 行验证手动和自动重叠只登录一次，两阶段读取各一次，跨午夜后签到记录和账号状态均为确认日。
- 自查红测运行 pnpm exec vitest run tests/services/autoCheckin/providers/agentrouter.test.ts tests/services/accounts/agentRouterCheckInSyncStorage.test.ts，退出 1，69 通过、2 失败。整份编辑改绑仍保存旧分组，十进制字符串 1.00000000000000001 被转换成请求次数 1。移除编辑例外并在浮点转换前校验整数字符串，同命令退出 0，71 通过、0 失败。见 artifacts/implementation/{red,green}-review.log。
- 受影响测试运行 `pnpm exec vitest run --reporter=dot tests/services/autoCheckin/providers/agentrouter.test.ts tests/services/autoCheckin/execution/postRunRefresh.test.ts tests/services/autoCheckin/execution/dailyBatch.test.ts tests/entrypoints/content/agentRouterOAuth.test.ts tests/services/accountLogin/agentrouterNativeLogin.test.ts tests/services/browserOAuth/browserOAuth.test.ts tests/services/accounts/financialStorageCompatibility.test.ts tests/features/AccountManagement/components/AccountList/rows/BalanceDisplay.test.tsx tests/services/accounts/agentRouterCheckInSyncStorage.test.ts tests/services/apiService/newApiFamily/authenticatedSession.test.ts tests/services/autoCheckin/execution/agentRouterSync.test.ts tests/services/autoCheckin/execution/retryBatch.test.ts`，退出 0，12 文件、578 通过、0 失败、0 跳过，见 artifacts/implementation/focus-end.log。资料区由 BalanceDisplay.test.tsx 从存储重读到展开详情、点击和键盘复制、剪贴板拒绝做集成验证。
- Node 24.22.2、pnpm 12.6.0。初次全量中 bridgeAccountCli 受 Unix socket 路径长度限制，14 例失败。改为 TMPDIR=/private/tmp TZ=UTC pnpm test --reporter=dot，退出 0，2342 文件、39964 通过、0 失败、14 跳过，见 artifacts/implementation/full-short-tmp.log。随后增加 5 条边界用例并简化模型分支。
- pnpm compile、pnpm knip、pnpm run i18n:extract:ci、pnpm run i18n:status 均退出 0。九种语言均为 100%，knip 有一条既有忽略范围配置提示。见 artifacts/implementation/static-end.log。
- 界面证据为开发扩展与模拟接口，主会话核对三种登录、重开、复制、390 像素窄屏、503 和空列表。核对 artifacts/ui/readback-final-*.json、final-*.png、narrow-*.png、detail-{empty,error}.png。施工会话通过 Kettu 浏览器在 3000 端口再次展开详情，显示余额 1876.04 美元、累计消耗 2606.44 美元、10682 次请求、default 分组与两种模型，点击 demo-chat。未使用线上账号，未实测其他浏览器。截图、日志与回读在工作树本地保留至评审结束，不随代码提交。

### 2026-12-18 最终回归与独立评审交接

- 复核发现 UNKNOWN 改绑到不支持的类型时仍能保存、展示旧资料，资料区也没有独立标明成功时间。执行 `pnpm exec vitest run tests/services/accounts/agentRouterCheckInSyncStorage.test.ts tests/features/AccountManagement/components/AccountList/rows/BalanceDisplay.test.tsx tests/services/autoCheckin/providers/agentrouter.test.ts tests/services/autoCheckin/execution/agentRouterSync.test.ts`，红测退出 1，221 通过、5 失败。登录、存储和展示共用注册类型清单，保留 UNKNOWN 识别为 NEW_API 或 ONE_API。资料标题显示整份资料的观测时间，旧字段仍保留各自的时间。self 失败时不写入、不补刷。相同四文件退出 0，226 通过、0 失败，见 artifacts/implementation/{red,green}-boundaries.log。Kettu 浏览器复查资料标题时间和 demo-coder 按钮。
- 重跑上述 12 文件命令，退出 0，583 通过、0 失败、0 跳过。TMPDIR=/private/tmp TZ=UTC pnpm test --reporter=dot --coverage --coverage.reporter=lcov --coverage.reportsDirectory=target/coverage/typescript，对 34 个变更源码文件分别传入 --coverage.include，退出 0，2342 文件、39974 通过、0 失败、14 跳过。见 artifacts/implementation/{focus,full}-boundaries.log。
- pnpm compile、pnpm knip、pnpm run i18n:extract:ci、pnpm run i18n:status、pnpm lint、pnpm exec prettier --check（本次源码与测试）、git diff --check 均退出 0。九种语言完整，knip 有 1 条配置提示，lint 0 错误、32 条警告，定价测试 58 通过、0 失败。见 artifacts/implementation/{static,lint}-boundaries.log。
- node ~/.agents/bin/quality-gate.mjs --base a1886e61f 退出 1。初次覆盖率与变异基线失败，日志 quality.log。最终对 34 个 TypeScript 与 TSX 源码文件单独执行 crapper --threshold 10 --use-existing-coverage，退出 2，178 个函数有分数，其中 34 个达到或超过 10，报告中包括既有共享调用方 runCheckins 104.8；本次新增独立函数最高 9.0。dryer --threshold 0.8 退出 0，报告两组既有相似代码，accountData.ts 第 181–193 行和 registry.ts 第 1249–1266 行分别区分今日指标状态和方法筛选规则，本次未改这四个函数。未为消除既有告警重写全局调度和无关协议。见 artifacts/implementation/{crap,dry}-boundaries.log。
- mutator --use-existing-coverage --max-workers 1 选中 agentRouterSnapshot.ts，使用提供方和内容脚本两份测试。pnpm exec vitest run 在隔离目录的 wxt prepare 失败，改用 node node_modules/vitest/vitest.mjs run 后其中一套无法解析 /@fs 路径下的 tests/setup.node.ts，两次均退出 2。变异验证未执行，扫描 12 处，实际执行 0 处。见 artifacts/implementation/mutator-{boundaries,direct}.log。质量门未通过，待独立评审核验。
- 远端非发布构建受阻。公开 fork 的 Actions API 列出 0 条工作流，主会话复核 Actions 已启用，e2e-smoke 与 permission-warnings 均返回 404，CircleCI 未找到项目。当前没有远端运行号和产物。待远端可用且有推送授权后，对候选提交执行既定非发布流程。用户批准仅由本次提交钩子生成临时测试包，执行 Chromium 权限检查。未推送、未发布。

### 2026-12-18 独立评审退回整改与复验

基于 25b79c8e3。仅改 6 个源码、7 个测试文件和本票。下列 r2 日志均在本地 artifacts/implementation。与主会话核对的 src/tests 二进制差异 SHA256 为 a00ed15d8562ed83df841001ceed319d97a0c5df2f0dc563aad970f78b7b804d。

| 评审项 | 处理与验收 |
| --- | --- |
| P1 钱包迁移 | default/accountData.ts 第 278、296 行在有效美元观测时退役另一适配器的同源美元仓位。UNKNOWN 识别为 ONE_API 后分别刷新、再次签到均只留一条有效仓位，coverage 为 complete。反向、无读数和其他站点有对照。 |
| P1 空白模型 | agentRouterOAuth.test.ts 第 145 行按对象参数传入完整数组，预置成功的第二次身份查询，要求 request_failed 且只请求一次。隔离复验命中原存活变异。 |
| P2 换算范围 | 收窄 v4 共享函数改动。保留 newApiFinancialAmount 对未知类型的原生单位，避免影响密钥编辑和今日统计。主站和镜像在钱包及累计消耗处显式使用已验证的美元协议，500000 对应 1 美元。quotaAsset 与 provider 均有对照。 |
| P2 通知和登录 | dailyBatch 覆盖每日和自动重试跳过补刷仍发送完成消息与对应账号 ID。browserOAuth 从 loginAccount 经真实适配器执行，模拟浏览器边界，覆盖 GitHub、Linux DO、密码原生和 API 回退。普通 New API OAuth、Sub2API OAuth 和密码均透传可选回调失败隔离设置，默认语义不变。 |
| P2 身份与时间 | providers/agentrouter.ts 第 126 行绑定读取基线的站点类型。仅身份或全无效字段且模型失败时不写资料、不推进时间。零值与单独成功的空模型列表仍有效。 |
| P2 存储结果 | 保留 committed、balanceCommitted、conflict 以区分拒写、代际冲突、仅资料提交和余额提交。存储契约测试验证，调度跳过补刷仍只依据签到确认。 |
| P3 请求次数 | 保留 toLocaleString，准确显示 10,682 等完整计数，避免缩写损失精度。 |

- 红测用 pnpm exec vitest run。钱包与单位 124 通过、4 失败，资料及基线 142 通过、3 失败，收窄换算后 152 通过、3 失败，均退出 1。修复后六文件 209 通过，补反向和模型单独成功样例后 212 通过，均退出 0。见 r2-red-wallet、r2-red-profile、r2-balance-stage、r2-green-wallet-profile、r2-before-refactor。登录定向测试从 4 通过、3 失败、132 未选中，退出 1，到 7 通过、0 失败、132 未选中，退出 0，见 r2-{red,green}-login。
- 相关回归 `pnpm exec vitest run --reporter=dot tests/entrypoints/content/agentRouterOAuth.test.ts tests/services/accounts/agentRouterCheckInSyncStorage.test.ts tests/services/apiService/newApiFamily/quotaAsset.test.ts tests/services/autoCheckin/providers/agentrouter.test.ts tests/services/autoCheckin/execution/{dailyBatch,agentRouterSync}.test.ts tests/services/autoCheckin/execution/{postRunRefresh,retryBatch}.test.ts tests/services/accountLogin/agentrouterNativeLogin.test.ts tests/services/browserOAuth/browserOAuth.test.ts tests/services/accounts/financialStorageCompatibility.test.ts tests/features/AccountManagement/components/AccountList/rows/BalanceDisplay.test.tsx tests/services/apiService/newApiFamily/authenticatedSession.test.ts tests/services/apiAdapters/newApi/account/{accountLogin,agentRouterAccountLogin}.test.ts tests/services/apiAdapters/sub2api/auth/accountLogin.test.ts` 退出 0，16 文件、702 通过、0 失败、0 跳过，见 r2-focused.log。Node 24.22.2、pnpm 12.6.0。pnpm compile、pnpm knip、pnpm run i18n:extract:ci、pnpm run i18n:status、pnpm run i18n:integrity、pnpm lint、pnpm exec prettier --check 和 git diff --check 均退出 0。knip 1 条配置提示，9 种语言完整，完整性 4 例、定价 58 例通过，lint 0 错误、32 警告，见 r2-static 和 r2-lint。
- TMPDIR=/private/tmp TZ=UTC node ~/.agents/bin/quality-gate.mjs --base a1886e61f 退出 1。两次内置 vitest run --coverage 全量各 2342 文件、39995 通过、0 失败、14 跳过。crapper 退出 2，47 项中 31 有评分，184 个函数中 37 个既有函数达到或超过 10。新增两函数 3.0 和 5.0，钱包与同步主函数 8.0 和 7.0。较首轮多出的三个既有函数来自本轮三处回调转发文件，未新增条件。dryer 退出 0，扫描 37 项，仍有上述两组既有重复候选。未重写无关函数。见 r2-quality.log 和其指向的 summary.json。
- 全范围 mutator 退出 2，执行 0 项变异。其 npm test 基线 39994 通过、1 失败、14 跳过，reactDevToolsAuto.test.ts 第 80、363 行在 server.listen(0) 失败。单独 pnpm exec vitest run tests/plugins/reactDevToolsAuto.test.ts 退出 0，27 通过。相同 npm test 复跑退出 0，2342 文件、39995 通过、0 失败、14 跳过，见 r2-plugin-retry、r2-baseline-retry。原失败保留。
- 主会话隔离运行 mutator --verbose --mutate-all --no-coverage --max-workers 1 复验 agentRouterSnapshot.ts，退出 0，两文件基线 135 通过。10 个有效变异全部检出，原第 34 行变异触发 4 项失败。第 32 行两处生成语法无效，另加括号分别检出。核对主仓库 .scratch/local-retained/agentrouter-account-stats/implementation 下 mutator-r2-candidate*.log 和 guard-r2-final-*.log。
- 主会话使用 Chromium 开发扩展和模拟接口复查密码、GitHub、Linux DO、空列表、模型失败及钱包迁移。密码首次等待提示超时，复测签到记录和提示通过。核对 artifacts/ui/readback-checked-final2-*.json 和 readback-migration-final2-verified.json，均为单钱包、完整覆盖。Kettu 浏览器展开本地详情核对五项并点击 demo-coder。复制精确值和拒绝访问由 BalanceDisplay 测试断言。未使用线上账号或其他浏览器。
- 主会话已通过 GitHub API 复核可见 20 条工作流，4 条计划任务为 disabled_fork，取代上一轮零工作流结论。候选提交的远端非发布 CI 由主会话继续核验。本步无远端运行号或产物，不推送、不发 PR、不发布。

### 2026-12-18 合并 dev、远端非发布 CI 验收与交付留痕

- 工作流「Grill 审议到验收（自动版）」通过后，已清理临时工作树与任务分支，将 `25b79c8e3` 与 `962e93083` 并入 `dev` 并推送至 `origin/dev`（`git branch -a` 仅保留 `dev` 与 `main`，`main` 保持 `a1886e61f`，未触发发布）。
- 首轮远端非发布 CI（`bigapuyo98-crypto/all-api-hub`，`ref: dev`，提交 `962e93083c3d5c68b460df394cf7a40553f79a53`）：
  - `Quality`（run `50274602316`）：`completed / success`。
  - `Permission warnings`（run `50274614064`）：`completed / success`。
  - `Test`（run `50274609083`）：6/6 `unit-tests` 分片、`Check shard report completeness`、`Merge test and coverage reports`、`Upload test report`（产物 `test-report`）与 `Upload coverage reports`（产物 `coverage-report`）全部 `success`；仅 `Upload coverage to Codecov` 因公开 fork 未配置 `CODECOV_TOKEN`（`Token required - not valid tokenless upload`）导致 `unit-tests-merge` 终态 `failure`。
  - `E2E`（run `50274595400`）：`E2E build / build`、`Firefox extension smoke` 与 11/12 E2E 任务 `success`；仅 `E2E (default-shard-8)` 中 `e2e/passwordLoginUi.spec.ts:437`（`uncaptured-native-login`）失败（期望 `signedInSessionReads === 1`，实得 `3`）。
- E2E 断言同步（提交 `5ac20fb76375ba63d58cf29d1325091fbaf9e5e1`，`test: 更新 AgentRouter 签到资料同步后的 passwordLoginUi E2E 断言`）：对照 `src/services/apiService/newApiFamily/oauth/agentRouterContent.ts:136-171` 与 `src/services/checkin/autoCheckin/providers/agentrouter.ts:126-159` 核实，无捕获原生登录后的 3 次 Cookie/会话 `/api/user/self` 读取分别为 1 次登录收尾校验 + 2 次签到资料同步（读取 `self` 与读取 `models` 后身份复核）。仅更新 `e2e/passwordLoginUi.spec.ts` 注释与断言（`src/`、`tests/` 相对 `962e93083` 零改动），通过 `eslint`、`prettier --check`、`pnpm compile`、`git diff --check` 与 `commitlint`（`a1886e61f..5ac20fb76` 3 个提交 0 警告 0 错误）后推送至 `origin/dev`。
- 二轮远端非发布 CI（`bigapuyo98-crypto/all-api-hub`，`ref: dev`，提交 `5ac20fb76375ba63d58cf29d1325091fbaf9e5e1`）：
  - `Quality`（run `50277355668`）：`completed / success`（`type check`、`lint`、`knip`、`i18n extract`、`i18n status` 全部通过）。
  - `Permission warnings`（run `50277361705`）：`completed / success`（`build / build` 与 `Native permission warnings` 通过；产物 `permission-warning-evidence`、`e2e-extension-default`）。
  - `E2E`（run `50277349409`）：`completed / success`（`E2E build / build`、`Firefox extension smoke` 28 passed、`default-shard-1..10`、`dnr-required`、`bookmarks-required`、`Publish E2E spec durations` 全部通过；目标用例 `e2e/passwordLoginUi.spec.ts` 在 `default-shard-5` 115 passed、`e2e/agentRouterLoginCheckIn.spec.ts` 在 `default-shard-9` 144 passed；产物含 `e2e-extension-default`、`e2e-extension-dnr-required`、`e2e-extension-bookmarks-required`、`firefox-extension-smoke-1` 等）。
  - `Test`（`test.yml`）：`5ac20fb76` 仅改 `e2e/passwordLoginUi.spec.ts`（不在 `test.yml` 路径范围内，`src/` 与 `tests/` 与 `962e93083` 一致），复用 `50274609083` 全部 6 个单测分片通过结果与本地全量 2342 文件 / 39995 通过证据。
- 留存与清理处置（按 `docs/agents/issue-tracker.md#retention-and-cleanup`）：Git 保留入口为本票 `.scratch/agentrouter-account-stats/issues/01-sync-account-stats.md`；本地对比图、截图与质量/变异日志保留在已忽略目录 `.scratch/local-retained/agentrouter-account-stats/{ui,comparison,implementation}`（`.git/info/exclude` 已忽略）供审阅，暂不删除。仍未在真实线上 AgentRouter 账号与 Safari 实测（Firefox 已通过远端 `Firefox extension smoke` 28 例扩展冒烟，未覆盖 AgentRouter 专属弹窗交互）。

### 2026-12-19 真实线上账号首轮自然签到实测验收

- 已按用户指示清理本地截图与日志目录 `.scratch/local-retained/agentrouter-account-stats`；基于 `dev`（`5ac20fb76`）执行 `wxt build` 生成生产包 `.output/chrome-mv3`，由用户在 `xfehome` Chrome（`Default`）加载未打包扩展 `dlclmcehobjflidagleonlekiolbdohc`（与 `.output/chrome-mv3` 经 `diff -qr` 校验字节一致）并停用商店版 `lapnciffpekdengooeolaienkeoilfeo`（v4.14.0）。
- `2026-12-18` 线上协议基线核验（`agentrouter.org` 真实账号，用户 ID `73492`）：确认 `/api/user/self` 与 `/api/user/models` 不带 `New-Api-User` 返回 401，携带 `New-Api-User` 返回 200 且字段与 `agentRouterSnapshot.ts` 解析口径一致（签到前余额 `quota: 511781659` = `$1,023.56`，历史消耗 `used_quota: 2878053341` = `$5,756.11`，请求次数 `24544`，分组 `default`，模型 `["deepseek-v4.1-flash"]`）。
- `2026-12-19 08:57:24 +08:00` 首轮自然自动签到实测（`linuxdo` 登录方式，只读解析扩展 LevelDB WAL `000015.log` 最新 `site_accounts` 与 `autoCheckin_status` 记录）：
  - 签到结果：`status: "success"`，`methodId: "agentrouter:login-checkin"`，`today: "checked"`，`observedAt: 2026-12-19 08:57:24.025 +08:00`，`accountStateDurability: "persisted"`。
  - 五项同步落盘（`syncedProfile.observedAt: 2026-12-19 08:57:24.206 +08:00`，签到确认后 181ms 完成）：
    1. 当前余额：单钱包 `positions.length = 1`、`coverage: "complete"`、`status: "known"`、`amountInputs.quota = "524281659"` → `$1,048.563318`（较昨日 `$1,023.563318` 精确增加 `$25.00` 今日签到奖励，无重复钱包）；
    2. 历史累计消耗：`lifetimeUsedUsd.value = "5756.106682"`（`$5,756.11`）；
    3. 累计请求次数：`lifetimeRequestCount.value = 24544`；
    4. 用户分组：`userGroup.value = "default"`；
    5. 可用模型：`availableModels.value = ["deepseek-v4.1-flash"]`。
  - 既有今日统计与常规刷新状态未受破坏（`last_sync_time`、`reportedIncome`、`settledConsumption` 均保持原值，`balanceRefreshGeneration` 正常递增至 `4`）。本轮自动签到中唯一失败项为无关站点 `CCLL.xyz`（`new-api:daily-checkin`，`network_error`）。

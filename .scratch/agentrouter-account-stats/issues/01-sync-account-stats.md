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

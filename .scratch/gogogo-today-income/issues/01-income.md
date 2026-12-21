# 01 轻享AI 签到回执与今日收入

Status: resolved

规格见 [spec.md](../spec.md)。无前置依赖。一个纵向切片完成已保存回执到账号卡片和收入合计的展示。

允许变更范围为 src/features/AccountManagement/data/、src/features/AccountManagement/components/AccountList/rows/useAccountCashflow.tsx、src/services/accounts/metrics/ 与必要的已存在签到奖励展示逻辑、对应 tests/、相关 e2e/ 和本票。保留持久化、真实账号和其他站点行为。

验收要求为两份各 10.75 USD 的独立回执合计贡献 21.50 USD，重载与重复事件不叠加，跨日失效，排除和原生收入优先。执行针对性 Vitest、类型检查、全量测试、护栏、增量质量门、独立复核、用户指定的本地构建与 Chromium 验证，逐项据实记录。

## Comments

- 2026-12-21 只读核查已复现已入账奖励存在而日收入为空。账号展示与筛选汇总共用收入投影。采用展示时按当前回执直接计算的方式，避免同步两份可写账本。
- 独立驳论经源码复核，确认原始收支的用途范围约束、窗口分组、跨日与归属风险。签到账户收入只通过显示投影纳入，按本机同一天与原生 USD 汇总。保留用途范围和部分覆盖。两来源无共享身份的证据，沿用 origin 范围。收支卡片单独检查已有不可用标记。多币种展示沿用现有规则。
- 2026-12-21 已按原始回执计算，签到账户的收入识别集中在 `src/services/checkin/autoCheckin/awardIncome.ts`。为避免签到方法注册与收支投影循环依赖，将可用性纯函数移至 `todayStatsAvailability.ts`，仍有调用方的原有导出保留。`createLegacyTodayStatsAvailability` 只由纯函数模块和站点配置使用，移除无调用的转导出。混合来源按原精度得到 49.879946 USD，筛选单账号显示 10.75 USD。独立复核已覆盖重复副本、有效状态改变与当日原生流水。详见[本地验收记录](../artifacts/acceptance.md)。

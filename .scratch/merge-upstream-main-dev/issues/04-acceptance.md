# 合入验收

Status: ready-for-agent

按[合入规格](../spec.md)施工。合入的上游行为与验收证据。核对 NofxOne 手动入口、迁移、权限、定向与完整测试和质量门，交独立复核。

集成依赖 02 和 03，交付依赖独立评审。

## Comments

2026-12-21，定向测试 263 文件 6,343 例通过。首轮护栏将跨行可选调用识别为无效表达式，已提前判断无会话并保留异步响应，复测通过。规则契约 71 例、类型、Knip 与 lint 通过。完整回归、非发布构建、双亲提交和评审以同一候选的验收记录为准。待独立复核，证据见[验收表](../artifacts/merge/acceptance.md)。

2026-12-21，第二轮保留原双亲合并 33a56d87c，另以 3475eb08e 合入上游 c220b1a35。新增 69 条路径变更均与该上游版本相同，含九语 keyManagement.json。奖励归属返工的独立增量以 3475eb08e 为起点。按退回要求，验证后仅普通推送 origin/dev，按同一提交核查 Quality、Test、E2E 和 Permission warnings。最终提交、推送结果、每次运行编号及产物核对以[验收表](../artifacts/merge/acceptance.md)与[返工记录](../artifacts/merge/round2/exits.log)为准，待第二轮独立复核。

奖励修复 d20149f6d 的定向 3,128 例通过。串行覆盖率 41,179 例通过、16 例条件跳过。5 个生产文件的复杂度与重复门通过，变异工具的未变异基线失败，详见[独立增量记录](../artifacts/merge/round2/gate-serial/summary.json)。交付前再次同步上游 0bc9ced38，10 个变更文件中 2 个自动合并，保留 AgentRouter 资料读取与 Sub2API 异步响应。以最后一次合并后的完整复测和远端运行记录为准。

补充提交 05d45d587 统一空方法与缺失方法的归属校验。2,383 文件 41,188 例通过，16 例条件用例已另验，Chromium 84 例通过。该提交的[增量门](../artifacts/merge/round2/gate-z/summary.json)仍因基线未捕获异常退出 1，[独立副本](../artifacts/merge/round2/mutation-final.log)检出 21 个变异，0 存活。首次推送前复查发现上游前进到 626e71089，尚未写远端。新增网页协助与通知场景在合并前 2 过 5 败，合并后 54 个文件 1,929 例通过。最终推送与构建按[第二轮验收记录](../artifacts/merge/acceptance.md)所列提交及各运行链接核对，待独立复签。

2026-12-22，46c13351e 合入 626e71089，dabb63fd3 仅为原生签到的双账号用例计入同站等待，并断言连续请求间隔至少 55 秒。已普通推送 origin/dev 从 8ab127195 到 dabb63fd3。全量 41,250 过、0 败、16 条件用例已补验，Chromium 114 过、Firefox 8 过。[完整差分质量门](../artifacts/merge/round2/gate-x-dev/summary.json)未通过，69 组重复均与上游相同，变异检查超时。用仓库所属账号向 dev 派发 Quality、Test、E2E 和 Permission warnings 均返回 HTTP 422，未创建运行。仓库 API 同时显示 enabled 为 true，CircleCI 项目未找到。远端构建 BLOCKED，未发布。推送后上游新增 797112c70 的中英日说明，此次追加三份原文与本票。最终 SHA、工作流状态及可用的运行链接见[验收记录](../artifacts/merge/acceptance.md)。

随后合入上游 ac038beed 的模型来源、报价和缓存更新。82ff5ea85 保留九语资源、模型名复制和金额口径，定向 5,499 过，整仓 41,290 过、16 例条件跳过后另验通过，Firefox 8 过。Chromium 119 过 1 败，MidCode 用量卡片展示两位人民币金额，已将两个过时断言改成与页面一致的精确文本校验，保留原始金额数据和删除保护。另合入 c94a80c29 的英日签到提醒文档。最终提交、完整复测、推送与远端构建阻塞证据以[验收表最新记录](../artifacts/merge/acceptance.md)为准。

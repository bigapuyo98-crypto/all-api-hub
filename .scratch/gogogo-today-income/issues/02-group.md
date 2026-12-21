# 02 Agent Router 站点类型右侧的用户分组

Status: resolved

规格见 [spec.md](../spec.md)。无前置依赖。改动限于同步资料、账号行与相应单元和浏览器测试。检查已有快照、变更与失效、重载、跨身份、非目标站点和宽窄屏下实际排布。

## Comments

- 2026-12-21 核查 src/services/checkin/autoCheckin/providers/agentrouter.ts:199、src/services/accounts/syncedProfile.ts:78、accountStorage/accountMutations.ts:419 与 SiteInfo.tsx:218。已保存的站点类型可为 new-api，仅凭类型无法区分站点。沿用 profileForAccount 的身份与来源校验，复用已有分组文案。
- 用户确认所有宽度都只显示一个大写首字母。分组变化显示 D → V，同首字母也保留箭头。鼠标悬停、键盘聚焦时可查完整组名。
- 2026-12-21 账号行复用远端身份判断。已有分组显示 D，后续不同分组显示 D → V，最近一次变更保留到更新的有效同组观测。旧版没有记录的变化不补造。Chromium 已逐一验证 320、390、740 和 1280 像素窗口，包含同首字母变化、长组名和键盘提示。详见[本地验收记录](../artifacts/acceptance.md)。

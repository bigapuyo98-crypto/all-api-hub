import { beforeEach, expect, it, vi } from "vitest"

import { SITE_TYPES } from "~/constants/siteType"
import { accountDataTransfer } from "~/services/accounts/accountStorage/accountDataTransfer"
import { accountMutations } from "~/services/accounts/accountStorage/accountMutations"
import { accountPresentation } from "~/services/accounts/accountStorage/accountPresentation"
import { accountQueries } from "~/services/accounts/accountStorage/accountQueries"
import { AccountUpdateUserTimestampMode } from "~/services/accounts/editing/accountDefaults"
import { resolveAccountTodayStatsAvailability } from "~/services/accounts/metrics/accountTodayStatsResolver"
import {
  mergeSyncedProfile,
  normalizeSyncedProfile,
} from "~/services/accounts/syncedProfile"
import { buildNewApiBalanceObservation } from "~/services/apiService/newApiFamily/default/accountData"
import { incomeSource } from "~/services/apiService/newApiFamily/default/incomeLogParsing"
import * as history from "~/services/history/dailyBalanceHistory/capture"
import { buildSiteAccount } from "~~/tests/test-utils/factories"
import { buildPeriodIncome } from "~~/tests/test-utils/financialPeriod"

const origin = "https://agentrouter.org"
const observedAt = Date.now()
const target = {
  origin,
  userId: "1",
  site_type: SITE_TYPES.UNKNOWN,
  observedAt,
}
async function setup() {
  const id = await accountMutations.addAccount(
    buildSiteAccount({ site_url: origin, site_type: target.site_type }),
  )
  const read = async () => (await accountQueries.getAccountById(id))!
  const account = await read()
  const input = {
    ...target,
    accountId: id,
    expectedGeneration: account.balanceRefreshGeneration,
  }
  return { id, account, input, read }
}
beforeEach(async () => {
  await accountDataTransfer.clearAllData()
})
it("refreshes an unclassified AgentRouter wallet in USD while preserving the regular refresh clock", async () => {
  const { id, account, input, read } = await setup()
  const capture = vi.spyOn(history, "maybeCaptureDailyBalanceSnapshot")
  await accountMutations.updateAccountFromCheckInSync({
    ...input,
    quota: "1250000",
    lifetimeUsedUsd: "0",
    lifetimeRequestCount: 0,
    userGroup: "team",
    availableModels: ["a"],
  })
  const saved = await read()
  expect(saved.account_info.quota).toBeUndefined()
  expect(saved).toMatchObject({
    last_sync_time: account.last_sync_time,
    health: account.health,
    user_updated_at: account.user_updated_at,
    account_info: {
      today_requests_count: account.account_info.today_requests_count,
    },
  })
  const view = accountPresentation.convertToDisplayData(saved)
  expect(view.balanceSnapshot?.positions).toMatchObject([
    {
      asset: { code: "USD" },
      amount: { value: "2.5", source: { adapter: SITE_TYPES.NEW_API } },
    },
  ])
  expect(view.syncedProfile).toMatchObject({
    lifetimeUsedUsd: { value: "0" },
    lifetimeRequestCount: { value: 0 },
    userGroup: { value: "team" },
    availableModels: { value: ["a"] },
  })
  expect(capture).toHaveBeenCalledWith(
    expect.objectContaining({
      accountId: id,
      generation: saved.balanceRefreshGeneration,
      balance: saved.account_info.balance,
    }),
  )
  expect(
    await accountMutations.updateAccount(
      id,
      { site_type: SITE_TYPES.NEW_API },
      { userTimestampMode: AccountUpdateUserTimestampMode.Touch },
    ),
  ).toBe(true)
  const recognized = await read()
  expect(recognized.account_info.syncedProfile).toEqual(view.syncedProfile)
  const generation = await accountMutations.beginBalanceRefresh(id, recognized)
  const fresh = buildNewApiBalanceObservation(
    { accountId: id, baseUrl: origin, siteType: SITE_TYPES.NEW_API },
    500000,
    Date.now(),
  )
  await accountMutations.updateAccountFromRefresh(
    id,
    { account_info: { balance: fresh.balance } },
    undefined,
    recognized,
    fresh,
    generation!,
  )
  const current = await read()
  expect(current.account_info.balance?.positions).toMatchObject([
    { amount: { value: "1" } },
  ])
  expect(current.account_info.syncedProfile).toEqual(view.syncedProfile)
  expect(
    await accountMutations.updateAccount(
      id,
      { site_url: "https://ps.air-outer.com" },
      { userTimestampMode: AccountUpdateUserTimestampMode.Touch },
    ),
  ).toBe(true)
  expect((await read()).account_info.syncedProfile).toBeUndefined()
})
it("只在更新的有效分组变化时保存前次观测，重载和重复观测保留提示", async () => {
  const { input, read } = await setup()
  const observe = async (userGroup: string, offset: number) => {
    await accountMutations.updateAccountFromCheckInSync({
      ...input,
      observedAt: observedAt + offset,
      userGroup,
    })
    return accountPresentation.convertToDisplayData(await read()).syncedProfile
  }
  const initial = await observe("default", 0)
  expect(initial?.userGroup).toEqual({ value: "default", observedAt })
  expect(initial?.previousUserGroup).toBeUndefined()
  const changed = await observe("vip", 1)
  expect(changed).toMatchObject({
    previousUserGroup: { value: "default", observedAt },
    userGroup: { value: "vip", observedAt: observedAt + 1 },
  })
  expect(await observe("vip", 1)).toEqual(changed)
  expect(await observe("other", 1)).toEqual(changed)
  expect(await observe("default", 0)).toEqual(changed)
  const confirmed = await observe("vip", 2)
  expect(confirmed?.previousUserGroup).toBeUndefined()
  expect(confirmed?.userGroup).toEqual({
    value: "vip",
    observedAt: observedAt + 2,
  })
})

it.each([undefined, "", "  "])(
  "分组读取失败或为空 %s 时只标记上次有效值，下一次变化仍以它为准",
  async (userGroup) => {
    const { input, read } = await setup()
    await accountMutations.updateAccountFromCheckInSync({
      ...input,
      userGroup: "default",
    })
    await accountMutations.updateAccountFromCheckInSync({
      ...input,
      userGroup,
      observedAt: observedAt + 1,
      lifetimeRequestCount: 3,
    })
    const retained = (await read()).account_info.syncedProfile
    expect(retained).toMatchObject({
      userGroup: { value: "default", observedAt, lastKnown: true },
      lifetimeRequestCount: { value: 3 },
    })
    expect(retained?.previousUserGroup).toBeUndefined()
    await accountMutations.updateAccountFromCheckInSync({
      ...input,
      userGroup: " vip ",
      observedAt: observedAt + 2,
    })
    const changed = (await read()).account_info.syncedProfile
    expect(changed?.previousUserGroup).toEqual({ value: "default", observedAt })
    expect(changed?.userGroup?.value).toBe("vip")
  },
)

it.each([
  undefined,
  { value: 3, observedAt: 1 },
  { value: " ", observedAt: 1 },
  { value: "vip", observedAt: -1 },
  { value: "vip", observedAt: 2 },
  { value: "vip", observedAt: 3 },
  { value: " default ", observedAt: 1 },
])("导入忽略无效或缺少的旧分组 %j，保留当前资料", (previousUserGroup) => {
  const profile = {
    origin,
    userId: "1",
    observedAt: 4,
    userGroup: { value: "default", observedAt: 2 },
    lifetimeRequestCount: { value: 0, observedAt: 4 },
  }
  expect(normalizeSyncedProfile({ ...profile, previousUserGroup })).toEqual(
    profile,
  )
})

it.each([{ userId: "2" }, { origin: "https://ps.air-outer.com" }])(
  "不沿用其他用户或镜像 %j 的旧分组",
  (other) => {
    const previous = {
      ...target,
      ...other,
      userGroup: { value: "default", observedAt },
    }
    const result = mergeSyncedProfile(previous, {
      ...target,
      accountId: "current",
      observedAt: observedAt + 1,
      userGroup: "vip",
    })
    expect(result.userGroup?.value).toBe("vip")
    expect(result.previousUserGroup).toBeUndefined()
  },
)

it("clears a copied profile when a full account edit rebinds the remote user", async () => {
  const { id, input, read } = await setup()
  await accountMutations.updateAccountFromCheckInSync({
    ...input,
    userGroup: "old",
  })
  const { account_info } = await read()
  expect(account_info.syncedProfile?.userGroup?.value).toBe("old")
  await accountMutations.updateAccount(
    id,
    { account_info: { ...account_info, id: "other" } },
    { userTimestampMode: AccountUpdateUserTimestampMode.Touch },
  )
  const edited = await read()
  expect(edited.account_info.id).toBe("other")
  expect(edited.account_info.syncedProfile).toBeUndefined()
})
it("does not reserve a generation for profile-only reads and retains missing metrics independently", async () => {
  const { id, account, input, read } = await setup()
  const generation = await accountMutations.beginBalanceRefresh(id, account)
  const next = { ...input, expectedGeneration: generation! }
  await accountMutations.updateAccountFromCheckInSync({
    ...next,
    userGroup: "team",
    availableModels: ["a"],
  })
  await accountMutations.updateAccountFromCheckInSync({
    ...next,
    observedAt: observedAt + 1,
    quota: "invalid",
    lifetimeRequestCount: 0,
    availableModels: [],
  })
  const saved = await read()
  expect(saved.balanceRefreshGeneration).toBe(generation)
  expect(saved.account_info.syncedProfile).toMatchObject({
    userGroup: { value: "team", observedAt, lastKnown: true },
    lifetimeRequestCount: { value: 0 },
    availableModels: { value: [] },
  })
  await expect(
    accountMutations.updateAccountFromRefresh(
      id,
      { last_sync_time: 123 },
      undefined,
      account,
      undefined,
      generation!,
    ),
  ).resolves.not.toBeNull()
  expect((await read()).account_info.syncedProfile).toEqual(
    saved.account_info.syncedProfile,
  )
})
it.each(["refresh", "check-in"])(
  "replaces the unclassified USD wallet after One API detection on %s",
  async (source) => {
    const { id, input, read } = await setup()
    await accountMutations.updateAccountFromCheckInSync({
      ...input,
      quota: "1250000",
    })
    expect((await read()).account_info.balance?.positions).toMatchObject([
      { amount: { value: "2.5", source: { adapter: SITE_TYPES.NEW_API } } },
    ])
    await accountMutations.updateAccount(
      id,
      { site_type: SITE_TYPES.ONE_API },
      {
        userTimestampMode: AccountUpdateUserTimestampMode.Touch,
      },
    )
    const current = await read()
    if (source === "refresh") {
      const generation = await accountMutations.beginBalanceRefresh(id, current)
      const fresh = buildNewApiBalanceObservation(
        { accountId: id, baseUrl: origin, siteType: current.site_type },
        500000,
        Date.now(),
      )
      await accountMutations.updateAccountFromRefresh(
        id,
        { account_info: { balance: fresh.balance } },
        undefined,
        current,
        fresh,
        generation!,
      )
    } else {
      await accountMutations.updateAccountFromCheckInSync({
        ...input,
        site_type: current.site_type,
        expectedGeneration: current.balanceRefreshGeneration,
        quota: "500000",
      })
    }
    const wallet = (await read()).account_info.balance
    expect(wallet?.positions).toHaveLength(1)
    expect(wallet).toMatchObject({
      coverage: "complete",
      positions: [
        {
          asset: { code: "USD" },
          amount: {
            status: "known",
            value: "1",
            source: { adapter: SITE_TYPES.ONE_API },
          },
        },
      ],
    })
  },
)
it.each([SITE_TYPES.ONE_API, SITE_TYPES.SUB2API])(
  "keeps saved and imported profile data only on supported deployments after detection of %s",
  async (site_type) => {
    const { id, input, read } = await setup()
    await accountMutations.updateAccountFromCheckInSync({
      ...input,
      userGroup: "saved",
    })
    const saved = await read()
    const expected = site_type === SITE_TYPES.ONE_API ? "saved" : undefined
    expect(
      accountPresentation.convertToDisplayData({ ...saved, site_type })
        .syncedProfile?.userGroup?.value,
    ).toBe(expected)
    await accountMutations.updateAccount(
      id,
      { site_type },
      { userTimestampMode: AccountUpdateUserTimestampMode.Touch },
    )
    expect((await read()).account_info.syncedProfile?.userGroup?.value).toBe(
      expected,
    )
  },
)
it.each([
  "import",
  "new-refresh",
  "disable",
  "delete",
  "user",
  "origin",
  "unsupported-type",
])(
  "rejects changes after %s without reserving another generation",
  async (change) => {
    const { id, account, input, read } = await setup()
    if (change === "import")
      await accountDataTransfer.importData(
        await accountDataTransfer.exportData(),
      )
    if (change === "new-refresh")
      await accountMutations.beginBalanceRefresh(id, account)
    if (change === "disable")
      expect(
        await accountMutations.updateAccount(
          id,
          { disabled: true },
          { userTimestampMode: AccountUpdateUserTimestampMode.Touch },
        ),
      ).toBe(true)
    if (change === "delete") await accountMutations.deleteAccount(id)
    if (change === "unsupported-type")
      await accountMutations.updateAccount(
        id,
        { site_type: SITE_TYPES.SUB2API },
        { userTimestampMode: AccountUpdateUserTimestampMode.Touch },
      )
    if (change === "user")
      expect(
        await accountMutations.updateAccount(
          id,
          { account_info: { id: "2" } },
          { userTimestampMode: AccountUpdateUserTimestampMode.Touch },
        ),
      ).toBe(true)
    if (change === "origin")
      expect(
        await accountMutations.updateAccount(
          id,
          { site_url: "https://ps.air-outer.com" },
          { userTimestampMode: AccountUpdateUserTimestampMode.Touch },
        ),
      ).toBe(true)
    const before = await read()
    await expect(
      accountMutations.updateAccountFromCheckInSync({
        ...input,
        quota: "1000000",
        userGroup: "new",
      }),
    ).resolves.toMatchObject({ committed: false })
    expect(await read()).toEqual(before)
  },
)
it("prevents the previous refresh from overwriting an accepted zero balance", async () => {
  const { id, account, input, read } = await setup()
  const generation = await accountMutations.beginBalanceRefresh(id, account)
  await accountMutations.updateAccountFromCheckInSync({
    ...input,
    expectedGeneration: generation!,
    quota: "0",
  })
  await expect(
    accountMutations.updateAccountFromRefresh(
      id,
      { last_sync_time: 123 },
      undefined,
      account,
      undefined,
      generation!,
    ),
  ).resolves.toBeNull()
  expect(
    (await read()).account_info.balance?.positions[0]?.amount,
  ).toMatchObject({ value: "0" })
})

function reading() {
  const day = new Date(observedAt)
  return {
    sources: [
      {
        ...incomeSource(1),
        status: "complete" as const,
        contributedPageCount: 1,
      },
      {
        ...incomeSource(4),
        status: "complete" as const,
        contributedPageCount: 1,
        usdTextSum: "25",
        usdTextCount: 1,
      },
    ],
    windowStartMs: day.setHours(0, 0, 0, 0),
    windowEndMs: day.setHours(24, 0, 0, 0),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    observedAt,
  }
}

it.each([undefined, "500000"])(
  "收入与余额 %s 共用一次代数和历史写入，不刷新未观测的资料",
  async (quota) => {
    const { id, account, input, read } = await setup()
    const generation = await accountMutations.beginBalanceRefresh(id, account)
    const baseline = { ...input, expectedGeneration: generation! }
    await accountMutations.updateAccountFromCheckInSync({
      ...baseline,
      observedAt: observedAt - 3000,
      userGroup: "first",
    })
    const previous = await read()
    const capture = vi
      .spyOn(history, "maybeCaptureDailyBalanceSnapshot")
      .mockResolvedValue(true)
    capture.mockClear()
    await expect(
      accountMutations.updateAccountFromCheckInSync({
        ...baseline,
        quota,
        todayIncome: reading(),
      }),
    ).resolves.toEqual({
      committed: true,
      balanceCommitted: quota !== undefined,
      incomeCommitted: true,
    })
    const saved = await read()
    expect(saved.balanceRefreshGeneration).toBe(generation! + 1)
    expect(saved.account_info.syncedProfile).toEqual(
      previous.account_info.syncedProfile,
    )
    expect(saved.account_info.today_income).toBe(12_500_000)
    expect(saved.account_info.todayStatsAvailability).toEqual({
      ...resolveAccountTodayStatsAvailability(previous),
      income: { status: "unavailable", reason: "legacy_unclassified" },
    })
    expect(saved.account_info.reportedIncome).toMatchObject([
      {
        amount: {
          value: "25",
          observedAt,
          source: {
            adapter: "new-api",
            operation: "/api/log/self:credited-quota",
          },
        },
        scope: {
          authority: origin,
          walletId: "user:1",
          subject: { accountId: id },
        },
        coverage: "complete",
        cumulative: true,
      },
    ])
    expect(capture).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        generation: generation! + 1,
        accountId: id,
        reportedIncome: saved.account_info.reportedIncome,
      }),
    )
    expect(
      accountPresentation.convertToDisplayData(saved).todayIncome.USD,
    ).toBe(25)
    expect(
      await accountMutations.updateAccountFromRefresh(
        id,
        { last_sync_time: 1 },
        undefined,
        account,
        undefined,
        generation!,
      ),
    ).toBeNull()
    capture.mockRestore()
  },
)

it("无有效观测不更新账号时间，余额单独同步不改资料和收入", async () => {
  const { input, read } = await setup()
  await accountMutations.updateAccountFromCheckInSync({
    ...input,
    userGroup: "team",
    todayIncome: reading(),
  })
  const saved = await read()
  const next = {
    ...input,
    expectedGeneration: saved.balanceRefreshGeneration,
    observedAt: observedAt + 5000,
  }
  const failed = { ...reading(), sources: [incomeSource(1), incomeSource(4)] }
  for (const todayIncome of [failed, undefined]) {
    await expect(
      accountMutations.updateAccountFromCheckInSync({ ...next, todayIncome }),
    ).resolves.toEqual({
      committed: false,
      balanceCommitted: false,
      incomeCommitted: false,
    })
    expect(await read()).toEqual(saved)
  }
  await accountMutations.updateAccountFromCheckInSync({
    ...next,
    todayIncome: failed,
    quota: "0",
  })
  const after = await read()
  expect(after.account_info.syncedProfile).toEqual(
    saved.account_info.syncedProfile,
  )
  expect(after.account_info.reportedIncome).toEqual(
    saved.account_info.reportedIncome,
  )
  expect(after.account_info.today_income).toBe(12_500_000)
  expect(after.account_info.todayStatsAvailability).toEqual(
    saved.account_info.todayStatsAvailability,
  )
})

it.each(["user", "mirror"])(
  "完整编辑切换 %s 时旧收入标旧，列表、汇总和历史均隔离",
  async (change) => {
    const { id, input, read } = await setup()
    await accountMutations.updateAccountFromCheckInSync({
      ...input,
      todayIncome: reading(),
    })
    const old = await read()
    const userId = change === "user" ? "other" : "1"
    const site_url = change === "mirror" ? "https://ps.air-outer.com" : origin
    const update = {
      site_url,
      account_info: { ...old.account_info, id: userId },
    }
    expect(
      await accountMutations.updateAccount(id, update, {
        userTimestampMode: AccountUpdateUserTimestampMode.Touch,
      }),
    ).toBe(true)
    const rebound = await read()
    expect(rebound.account_info.reportedIncome).toMatchObject([
      { amount: { status: "stale", value: "25" } },
    ])
    for (const account of [rebound, { ...old, ...update }]) {
      const view = accountPresentation.convertToDisplayData(account)
      expect(view.reportedIncome).toEqual([])
      expect(view.incomeProjection?.groups).toEqual([])
      expect(view.todayIncome.USD).toBe(0)
      expect(view.referenceIncome).toBeUndefined()
    }
    const capture = vi
      .spyOn(history, "maybeCaptureDailyBalanceSnapshot")
      .mockResolvedValue(true)
    capture.mockClear()
    await accountMutations.updateAccountFromCheckInSync({
      ...input,
      origin: site_url,
      userId,
      quota: "500000",
      expectedGeneration: rebound.balanceRefreshGeneration,
    })
    expect(capture).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ reportedIncome: [] }),
    )
    capture.mockRestore()
  },
)

it("部分值覆盖卡片上次完整值，确认空日才清零", async () => {
  const { input, read } = await setup()
  await accountMutations.updateAccountFromCheckInSync({
    ...input,
    todayIncome: reading(),
  })
  const before = await read()
  const partial = reading()
  partial.sources[0] = {
    ...partial.sources[0]!,
    usdTextSum: "5",
    usdTextCount: 1,
  }
  const sources = [partial.sources[0]!, incomeSource(4)]
  await accountMutations.updateAccountFromCheckInSync({
    ...input,
    expectedGeneration: before.balanceRefreshGeneration,
    todayIncome: { ...partial, sources },
  })
  const middle = await read()
  expect(middle.account_info.reportedIncome).toMatchObject([
    { amount: { value: "5" }, coverage: "partial" },
  ])
  expect(
    accountPresentation.convertToDisplayData(middle).todayStatsAvailability
      .income.status,
  ).toBe("partial")
  const empty = reading()
  empty.sources[1] = { ...empty.sources[1]!, usdTextSum: "0", usdTextCount: 0 }
  await accountMutations.updateAccountFromCheckInSync({
    ...input,
    expectedGeneration: middle.balanceRefreshGeneration,
    todayIncome: empty,
  })
  const after = await read()
  expect(after.account_info.reportedIncome).toMatchObject([
    { amount: { value: "0" }, coverage: "complete" },
  ])
  expect(after.account_info.today_income).toBe(0)
})

it.each([
  SITE_TYPES.NEW_API,
  SITE_TYPES.ONE_API,
  SITE_TYPES.SHELL_API,
  "new-api-family",
])("按实际来源 %s 拒绝跨站点收入，并保留当前身份的有效参考收入", (adapter) => {
  const account = buildSiteAccount({
    site_type: SITE_TYPES.UNKNOWN,
    site_url: "https://current.example",
  })
  const other = buildPeriodIncome(account.id, "25")
  other.amount.source.adapter = adapter
  delete other.scope.walletId
  account.account_info.reportedIncome = [other]
  account.account_info.legacyFinancial = {
    schemaVersion: 1,
    capturedAt: Date.now(),
    cashflow: { income: 500000 },
  }
  const view = accountPresentation.convertToDisplayData(account)
  expect(view.reportedIncome).toEqual([])
  expect(view.referenceIncome?.amount.USD).toBe(1)
  expect(view.todayIncome.USD).toBe(1)
})

it("账号缺少用户号时不接受字面量 user:null 的远端钱包", () => {
  const account = buildSiteAccount({ site_url: origin })
  account.account_info.id = " "
  const fact = buildPeriodIncome(account.id, "25")
  fact.scope.authority = origin
  fact.scope.walletId = "user:null"
  account.account_info.reportedIncome = [fact]
  expect(
    accountPresentation.convertToDisplayData(account).reportedIncome,
  ).toEqual([])
})

it.each([
  { adapter: "fixture", authority: origin },
  {
    adapter: "fixture",
    authority: "https://other.example",
    walletId: "user:1",
  },
  { adapter: SITE_TYPES.NEW_API, authority: "https://other.example" },
  { adapter: SITE_TYPES.SHELL_API, authority: "https://other.example" },
])(
  "无效站点地址不能匹配 $adapter 的远端收入 $authority",
  ({ adapter, authority, walletId }) => {
    const account = buildSiteAccount({ site_url: "invalid" })
    account.account_info.id = "1"
    const fact = buildPeriodIncome(account.id, "25")
    fact.amount.source.adapter = adapter
    fact.scope.authority = authority
    fact.scope.walletId = walletId
    account.account_info.reportedIncome = [fact]
    expect(
      accountPresentation.convertToDisplayData(account).reportedIncome,
    ).toEqual([])
  },
)

it.each([
  { adapter: "fixture", authority: "https://period.example" },
  { adapter: SITE_TYPES.NEW_API, authority: "legacy:unknown-authority" },
])(
  "缺少站点地址时保留 $adapter 的独立账务域或历史未知来源",
  ({ adapter, authority }) => {
    const account = buildSiteAccount({ site_url: "" })
    const fact = buildPeriodIncome(account.id, "9")
    fact.amount.source.adapter = adapter
    fact.scope.authority = authority
    delete fact.scope.walletId
    account.account_info.reportedIncome = [fact]
    expect(
      accountPresentation.convertToDisplayData(account).todayIncome.USD,
    ).toBe(9)
  },
)

it("非同源协议保留独立账务域，显式远端钱包仍需匹配", () => {
  const account = buildSiteAccount({ site_type: SITE_TYPES.NEW_API })
  const fact = buildPeriodIncome(account.id, "9")
  delete fact.scope.walletId
  account.account_info.reportedIncome = [fact]
  expect(
    accountPresentation.convertToDisplayData(account).todayIncome.USD,
  ).toBe(9)
  fact.scope.walletId = `user:${account.account_info.id}`
  expect(
    accountPresentation.convertToDisplayData(account).reportedIncome,
  ).toEqual([])
  fact.scope.authority = new URL(account.site_url).origin
  fact.scope.walletId = "user:other"
  expect(
    accountPresentation.convertToDisplayData(account).reportedIncome,
  ).toEqual([])
})

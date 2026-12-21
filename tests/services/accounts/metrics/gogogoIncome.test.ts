import { expect, it } from "vitest"

import { AUTO_CHECKIN_METHOD_IDS } from "~/constants/checkIn"
import { SITE_TYPES } from "~/constants/siteType"
import { createUnsupportedTodayStatsAvailability } from "~/services/accounts/metrics/accountTodayStats"
import {
  getDisplayIncomeProjection,
  getProjectedConsumptionFacts,
} from "~/services/accounts/metrics/consumptionProjection"
import { accountAward } from "~/services/checkin/autoCheckin/awards"
import { AuthTypeEnum } from "~/types/auth"
import { CHECKIN_RESULT_STATUS } from "~/types/autoCheckin"
import { calculateTotalIncomeForSites } from "~/utils/core/formatters"
import {
  buildCheckInConfig,
  buildDisplaySiteData,
  buildSiteAccount,
  buildSub2ApiAccount,
} from "~~/tests/test-utils/factories"
import { buildPeriodIncome } from "~~/tests/test-utils/financialPeriod"

const now = new Date(2026, 11, 21, 12).getTime()
const methodId = AUTO_CHECKIN_METHOD_IDS.GogogoDailyCheckIn

/** 复用实际钱包回执结构，账号范围未知。 */
function site(id: string, userId: string, baseUrl = `https://${id}.example`) {
  const account = buildSiteAccount({
    id,
    site_url: baseUrl,
    site_type: SITE_TYPES.SUB2API,
  })
  const award = accountAward(account, {
    id: "reward_amount",
    operation: "/api/v1/check-in",
    field: "reward_amount",
    asset: { kind: "currency", code: "USD" },
    value: "10.75",
    observedAt: now,
    target: "wallet",
    fulfillment: "credited",
  })
  const result = {
    accountId: id,
    accountName: id,
    status: CHECKIN_RESULT_STATUS.SUCCESS,
    timestamp: now,
    methodId,
    siteDay: "2026-12-21",
    awards: [award],
  }
  return {
    ...buildSub2ApiAccount({
      id,
      userId,
      baseUrl,
      exchangeRate: 7,
      todayStatsAvailability: createUnsupportedTodayStatsAvailability(),
    }),
    latestCheckInAwardResult: result,
  }
}

it("Luna 改用 Cookie 后，行和汇总都排除旧的轻享回执，本站奖励也不作轻享收入", () => {
  const account = site("luna", "11", "https://luna-ai.shop")
  const token = { ...account, authType: AuthTypeEnum.AccessToken }
  expect(getDisplayIncomeProjection([token], now).amount.USD).toBe(10.75)
  const browser = { ...token, authType: AuthTypeEnum.Cookie }
  const luna = {
    ...browser,
    latestCheckInAwardResult: {
      ...browser.latestCheckInAwardResult,
      methodId: AUTO_CHECKIN_METHOD_IDS.LunaAiDailyCheckIn,
    },
  }
  for (const current of [browser, luna]) {
    expect(getDisplayIncomeProjection([current], now).groups).toEqual([])
    expect(calculateTotalIncomeForSites([current], now).groups).toEqual([])
  }
})

it("两份已保存的轻享AI 钱包回执各贡献一次部分收入，保留来源、观测与原始用途范围", () => {
  const sites = [
    site("one", "11", "https://gogogo.aiqingxiang.xyz"),
    site("two", "22", "https://gogo.aiqingxiang.xyz"),
  ]
  const saved = structuredClone(sites)
  for (const account of sites) {
    expect(getDisplayIncomeProjection([account], now).amount.USD).toBe(10.75)
  }
  for (const snapshot of [sites, structuredClone(sites)]) {
    const income = calculateTotalIncomeForSites(snapshot, now)
    expect(income.amount.USD).toBe(21.5)
    expect(income.groups).toMatchObject([
      {
        amount: { value: "21.5" },
        cnyValue: "150.5",
        coverage: { status: "partial", completeCount: 0, partialCount: 2 },
      },
    ])
    expect(getProjectedConsumptionFacts(income)).toMatchObject(
      sites.map(({ latestCheckInAwardResult: result }) => ({
        amount: result.awards[0]!.amount,
        scope: result.awards[0]!.scope,
        classification: "grant",
      })),
    )
  }
  expect(sites).toEqual(saved)
})

it("其他站点的原生收入与两笔轻享AI 奖励按原始精度合计", () => {
  const native = buildPeriodIncome("other", "28.379946")
  native.window.start = new Date(2026, 11, 21).getTime()
  native.window.end = new Date(2026, 11, 22).getTime()
  native.amount = {
    status: "known",
    observedAt: now,
    value: "28.379946",
    source: { ...native.amount.source, adapter: SITE_TYPES.NEW_API },
  }
  const other = buildDisplaySiteData({
    id: "other",
    siteType: SITE_TYPES.NEW_API,
    baseUrl: native.scope.authority,
    reportedIncome: [native],
  })
  const income = calculateTotalIncomeForSites(
    [other, site("one", "11"), site("two", "22")],
    now,
  )
  expect(income.groups).toMatchObject([
    { amount: { value: "49.879946" }, coverage: { partialCount: 2 } },
  ])
  expect(income.amount.USD.toFixed(2)).toBe("49.88")
})

it("站点当前状态明确为未签到或账号改用其他签到方法时不再统计原回执", () => {
  const account = site("one", "11")
  const other = AUTO_CHECKIN_METHOD_IDS.ChatflowsDailyCheckIn
  const evidence = { source: "probe", observedAt: now } as const
  for (const selected of [methodId, other]) {
    account.checkIn = buildCheckInConfig({
      selection: { mode: "manual", methodId: selected },
      methodKnowledge: {
        methods: {
          [selected]: {
            detection: { outcome: "matched", evidence },
            status: { outcome: "known", today: "not_checked", evidence },
          },
        },
      },
    })
    expect(getDisplayIncomeProjection([account], now).groups).toEqual([])
  }
})

it("同站不同用户分别计入，同一用户的重复账号和回执只计一次", () => {
  const origin = "https://same.example"
  const a = site("one", "11", origin)
  const copy = site("copy", "11", origin)
  const b = site("two", "22", origin)
  a.latestCheckInAwardResult.awards.push(
    structuredClone(a.latestCheckInAwardResult.awards[0]!),
  )
  expect(getDisplayIncomeProjection([a, copy, b], now).amount.USD).toBe(21.5)
  expect(
    getDisplayIncomeProjection([a, { ...b, disabled: true }], now).amount.USD,
  ).toBe(10.75)
  expect(
    getDisplayIncomeProjection([{ ...a, excludeFromTodayIncome: true }], now)
      .groups,
  ).toEqual([])
})

it("已入账奖励优先于旧参考，过期后恢复参考且不增加收入", () => {
  const account = site("one", "11")
  account.referenceIncome = { amount: { USD: 0, CNY: 0 }, lastKnown: true }
  const current = getDisplayIncomeProjection([account], now)
  expect(current.references).toBeUndefined()
  expect(current.amount.USD).toBe(10.75)
  const tomorrow = getDisplayIncomeProjection(
    [account],
    new Date(2026, 11, 22).getTime(),
  )
  expect(tomorrow.groups).toEqual([])
  expect(tomorrow.references).toHaveLength(1)
  expect(getDisplayIncomeProjection([account], now - 1).groups).toEqual([])
})

it("同日原生流水优先，包括明确为零的流水，过期流水不遮挡当前回执", () => {
  const a = site("one", "11")
  const original = buildPeriodIncome(a.id, "13")
  const start = new Date(2026, 11, 21).getTime()
  original.window = {
    ...original.window,
    start,
    end: new Date(2026, 11, 22).getTime(),
  }
  original.amount = {
    status: "known",
    value: "13",
    observedAt: now,
    source: original.amount.source,
  }
  a.reportedIncome = [original]
  expect(getDisplayIncomeProjection([a], now).amount.USD).toBe(13)
  original.amount.value = "0"
  expect(getDisplayIncomeProjection([a], now).amount.USD).toBe(0)
  original.window = { ...original.window, start: start - 86400000, end: start }
  expect(getDisplayIncomeProjection([a], now).amount.USD).toBe(10.75)
})

it("不接收其他站点、账号、方法、非钱包与未确认奖励", () => {
  const a = site("one", "11")
  const result = a.latestCheckInAwardResult
  const original = result.awards[0]!
  const previousDay = new Date(2026, 11, 20).getTime()
  for (const replacement of [
    { id: "other" },
    { baseUrl: "https://other.example" },
    { siteType: SITE_TYPES.NEW_API },
    { latestCheckInAwardResult: { ...result, accountId: "other" } },
    {
      latestCheckInAwardResult: {
        ...result,
        methodId: AUTO_CHECKIN_METHOD_IDS.LinxiDailyCheckIn,
      },
    },
  ])
    expect(
      getDisplayIncomeProjection([{ ...a, ...replacement }], now).groups,
    ).toEqual([])
  for (const invalid of [
    { target: "entitlement" },
    { fulfillment: "pending-redemption" },
    { asset: { kind: "currency", code: "CNY" } },
    { id: "another" },
    { amount: { ...original.amount, status: "unknown", reason: "absent" } },
    { amount: { ...original.amount, value: "-1" } },
    { amount: { ...original.amount, observedAt: previousDay } },
    { amount: { ...original.amount, observedAt: now + 1 } },
    {
      scope: {
        ...original.scope,
        subject: { kind: "account", accountId: "other" },
      },
    },
    ...[
      { operation: "another" },
      { adapter: "new-api" },
      { kind: "manual" },
      { inputs: ["other"] },
    ].map((diff) => ({
      amount: {
        ...original.amount,
        source: { ...original.amount.source, ...diff },
      },
    })),
  ]) {
    const changed = structuredClone(a)
    Object.assign(changed.latestCheckInAwardResult.awards[0]!, invalid)
    expect(getDisplayIncomeProjection([changed], now).groups).toEqual([])
  }
})

it("同一远端账号已有原生收入时其他副本不叠加签到奖励", () => {
  const origin = "https://same.example"
  const a = site("one", "11", origin)
  const copy = site("copy", "11", origin)
  const other = site("other", "22", origin)
  const native = buildPeriodIncome(a.id, "13")
  native.window = {
    ...native.window,
    start: new Date(2026, 11, 21).getTime(),
    end: new Date(2026, 11, 22).getTime(),
  }
  native.amount = {
    status: "known",
    value: "13",
    observedAt: now,
    source: native.amount.source,
  }
  native.scope.authority = origin
  a.reportedIncome = [native]
  expect(getDisplayIncomeProjection([a, copy, other], now).amount.USD).toBe(
    23.75,
  )
})

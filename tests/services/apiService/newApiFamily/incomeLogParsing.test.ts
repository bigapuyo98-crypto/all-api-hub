import { describe, expect, it, vi } from "vitest"

import { SITE_TYPES } from "~/constants/siteType"
import {
  buildNewApiIncomeObservation,
  fetchTodayIncome,
} from "~/services/apiService/newApiFamily/default/accountData"
import {
  addIncomeRow,
  IncomeLogPages,
  incomeSource,
  parseIncomeLogRow,
} from "~/services/apiService/newApiFamily/default/incomeLogParsing"
import {
  readAgentRouterFields,
  readAgentRouterIncomeSnapshot,
  readAgentRouterModels,
} from "~/services/apiService/newApiFamily/oauth/agentRouterSnapshot"
import { newApiFamilyRequests } from "~/services/apiService/newApiFamily/request"
import { API_DIRECT_REQUEST_REASONS } from "~/services/apiTransport/type"
import { AuthTypeEnum } from "~/types/auth"
import { buildCheckInConfig } from "~~/tests/test-utils/checkIn"

const request = {
  checkIn: buildCheckInConfig(),
  directRequestReason: API_DIRECT_REQUEST_REASONS.Passive,
  baseUrl: "https://agentrouter.org",
  accountId: "local",
  auth: { authType: AuthTypeEnum.None, userId: "42" },
}

describe("收入日志", () => {
  it("未知类型的镜像与主站使用相同换算、不同归属", async () => {
    const baseUrl = "https://ps.air-outer.com"
    const api = vi
      .spyOn(newApiFamilyRequests, "data")
      .mockResolvedValueOnce({
        items: [{ quota: 500000 }, { content: "￥7" }],
        total: 2,
      })
      .mockResolvedValueOnce({ items: [{ content: "$24" }], total: 1 })
    try {
      const result = await fetchTodayIncome(
        { ...request, baseUrl, exchangeRate: 7 },
        undefined,
        { start: 10, end: 99 },
      )
      expect(result.today_income).toBe(13_000_000)
      expect(result.reportedIncome).toMatchObject([
        {
          scope: { authority: baseUrl, walletId: "user:42" },
          asset: { kind: "currency", code: "USD" },
          amount: {
            value: "25",
            source: {
              adapter: "new-api",
              inputs: ["type=1", "type=4", "quota", "content"],
            },
          },
          window: { start: 10000, end: 100000 },
          coverage: "complete",
        },
        { asset: { code: "CNY" }, amount: { value: "7" } },
      ])
    } finally {
      api.mockRestore()
    }
  })
  it.each([request.baseUrl, "https://ps.air-outer.com", "https://example.org"])(
    "未知站点 %s 只允许普通原生额度保留十进制文本，禁止回退正文",
    async (baseUrl) => {
      const quota = "17.000000000000017"
      const api = vi
        .spyOn(newApiFamilyRequests, "data")
        .mockResolvedValueOnce({
          items: [{ quota, content: "$99" }, { quota: 2 }],
          total: 2,
        })
        .mockResolvedValueOnce({ items: [], total: 0 })
      try {
        const result = await fetchTodayIncome({
          ...request,
          baseUrl,
          siteType: SITE_TYPES.UNKNOWN,
        })
        expect(result.today_income).toBe(2)
        expect(result.reportedIncome).toMatchObject([
          baseUrl === "https://example.org"
            ? {
                asset: { kind: "quota" },
                amount: { value: "19.000000000000017" },
                coverage: "complete",
              }
            : {
                asset: { code: "USD" },
                amount: { value: "0.000004" },
                coverage: "partial",
              },
        ])
      } finally {
        api.mockRestore()
      }
    },
  )
  it("常规刷新同样拒绝伪空页，跟随缩小的页长并过滤其他日期的行", async () => {
    const api = vi
      .spyOn(newApiFamilyRequests, "data")
      .mockResolvedValueOnce({ items: [], total: 1 })
      .mockResolvedValueOnce({
        items: [{ id: 1, type: 4, created_at: 9, content: "$80" }],
        total: 2,
        page_size: 1,
      })
      .mockResolvedValueOnce({
        items: [
          { id: 2, user_id: 42, type: 4, created_at: 10, content: "$25" },
        ],
        total: 2,
        page_size: 1,
        page: 2,
      })
    try {
      const result = await fetchTodayIncome(request, undefined, {
        start: 10,
        end: 11,
      })
      expect(result.today_income).toBe(12_500_000)
      expect(result.reportedIncome).toMatchObject([
        { amount: { value: "25" }, coverage: "partial" },
      ])
      expect(api).toHaveBeenCalledTimes(3)
    } finally {
      api.mockRestore()
    }
  })
  it("常规刷新出现冲突用户时丢弃全部来源", async () => {
    const api = vi
      .spyOn(newApiFamilyRequests, "data")
      .mockResolvedValueOnce({
        items: [{ user_id: 42, content: "$25" }],
        total: 1,
      })
      .mockResolvedValueOnce({
        items: [{ user_id: 43, content: "$80" }],
        total: 1,
      })
    try {
      const result = await fetchTodayIncome(request)
      expect(result.today_income).toBe(0)
      expect(result.reportedIncome).toBeUndefined()
      expect(result.todayStatsAvailability.income).toEqual({
        status: "unavailable",
        reason: "invalid_payload",
      })
    } finally {
      api.mockRestore()
    }
  })
  it("显式非法额度不能通过正文进入常规刷新收入", async () => {
    const api = vi
      .spyOn(newApiFamilyRequests, "data")
      .mockResolvedValueOnce({
        items: [{ quota: null, content: "$99" }, { content: "$25" }],
        total: 2,
      })
      .mockResolvedValueOnce({ items: [], total: 0 })
    try {
      const result = await fetchTodayIncome(request)
      expect(result.today_income).toBe(12_500_000)
      expect(result.reportedIncome).toMatchObject([
        { amount: { value: "25" }, coverage: "partial" },
      ])
    } finally {
      api.mockRestore()
    }
  })
})

describe("冻结窗口的收入观测", () => {
  const reading = {
    windowStartMs: Date.parse("2026-03-08T05:00:00Z"),
    windowEndMs: Date.parse("2026-03-09T04:00:00Z"),
    timeZone: "America/New_York",
    observedAt: Date.parse("2026-03-09T04:00:03Z"),
  }
  const target = { ...request, userId: "42", siteType: SITE_TYPES.UNKNOWN }
  const topup = {
    ...incomeSource(1),
    status: "complete" as const,
    contributedPageCount: 1,
    quotaSum: "500000",
    quotaCount: 1,
  }
  const system = {
    ...incomeSource(4),
    status: "complete" as const,
    contributedPageCount: 1,
  }

  it("仅对已知部署按美元换算，同一读数保留确认日与独立观测时间", () => {
    const data = { ...reading, sources: [topup, system] }
    const main = buildNewApiIncomeObservation(target, data)
    expect(main.today_income).toBe(500000)
    expect(main.reportedIncome).toMatchObject([
      {
        scope: { authority: request.baseUrl, walletId: "user:42" },
        asset: { kind: "currency", code: "USD" },
        amount: {
          value: "1",
          observedAt: reading.observedAt,
          source: {
            adapter: "new-api",
            contractVersion: "standard-usd/v1",
            operation: "/api/log/self:credited-quota",
            inputs: ["type=1", "type=4", "quota"],
          },
        },
        window: {
          start: reading.windowStartMs,
          end: reading.windowEndMs,
          timeZone: reading.timeZone,
        },
        coverage: "complete",
        classification: "unclassified",
        cumulative: true,
      },
    ])
    const other = buildNewApiIncomeObservation(
      { ...target, baseUrl: "https://example.org" },
      data,
    )
    expect(other.reportedIncome).toMatchObject([
      {
        asset: { kind: "quota", id: "https://example.org:new-api-quota" },
        amount: {
          value: "500000",
          source: {
            adapter: SITE_TYPES.UNKNOWN,
            contractVersion: "native-quota/v1",
          },
        },
      },
    ])
  })

  it.each(["跨来源", "额度折算后"])(
    "%s美元合计溢出时保留独立人民币读数",
    (step) => {
      const usd = { usdTextCount: 1, usdTextSum: "9".repeat(256) }
      const result = buildNewApiIncomeObservation(target, {
        ...reading,
        sources: [
          step === "跨来源"
            ? { ...topup, quotaCount: 0, quotaSum: "0", ...usd }
            : topup,
          { ...system, ...usd, cnyTextCount: 1, cnyTextSum: "7" },
        ],
      })
      expect(result.reportedIncome).toMatchObject([
        {
          asset: { kind: "currency", code: "CNY" },
          amount: { value: "7" },
          coverage: "partial",
        },
      ])
    },
  )
})

describe("日志归属与完整性", () => {
  const pages = () =>
    new IncomeLogPages(1, {
      startTimestamp: 10,
      endTimestamp: 20,
      matchesUser: (value) => value === 42,
    })
  it.each([null, undefined, "1", NaN, Infinity, -Infinity, {}, true])(
    "非法额度 %s 不回退正文",
    (quota) => {
      expect(parseIncomeLogRow({ quota, content: "$99" })).toEqual({
        kind: "invalid",
      })
    },
  )
  it.each([
    null,
    [],
    {},
    { content: "" },
    { quota: 0, content: "€7" },
    { quota: 0, content: "$," },
    { content: "$" + "1".repeat(257) },
  ])("无法识别 %j", (item) => {
    expect(parseIncomeLogRow(item)).toEqual({ kind: "invalid" })
  })
  it("非零额度优先，零值可回退，文本币种独立且精确求和", () => {
    const source = incomeSource(1)
    for (const item of [
      { quota: 2, content: "$12" },
      { quota: -0.1 },
      { quota: 0 },
      { quota: 0, content: "no amount" },
      { quota: 0, content: "＄1,000.10" },
      { content: "$0.2" },
      { content: "￥7.00" },
      null,
    ])
      addIncomeRow(source, parseIncomeLogRow(item))
    expect(source).toEqual({
      logType: 1,
      status: "failed",
      quotaSum: "1.9",
      quotaCount: 4,
      usdTextSum: "1000.3",
      usdTextCount: 2,
      cnyTextSum: "7",
      cnyTextCount: 1,
      invalidRowCount: 1,
      contributedPageCount: 0,
      pageLimitReached: false,
    })
  })
  it.each([
    [],
    null,
    { items: {}, total: 0 },
    { items: [] },
    { items: [], total: "0" },
    { items: [], total: -1 },
    { items: [], total: 0.5 },
    { items: [], total: 2 ** 53 },
    { items: [], total: 0, page: 2 },
    { items: [], total: 0, page: null },
    { items: [], total: 1 },
  ])("无效首屏 %j 不产生完整零值", (data) => {
    const source = pages()
    expect(source.accept(data, 1, 100)).toBe("stop")
    expect(source.summary).toMatchObject({
      status: "invalid",
      contributedPageCount: 0,
    })
  })
  it("跨页去重时优先检查身份，截断页永不完整", () => {
    const source = pages()
    const row = { id: 4, quota: 7, user_id: 42 }
    expect(
      source.accept({ items: [row], total: 2, page_size: 1 }, 1, 100),
    ).toBe("more")
    expect(
      source.accept({ items: [{ ...row, user_id: 1 }], total: 2 }, 2, 100),
    ).toBe("identity_mismatch")
    expect(source.summary.quotaSum).toBe("7")
    expect(source.accept({ items: [], total: 2 }, 2, 100)).toBe("stop")
    expect(source.summary.status).toBe("partial")
  })
  it.each([undefined, 0, -1, 0.5, "1", 100, 200])(
    "未收齐时不能用页长 %s 推断完整",
    (page_size) => {
      const source = pages()
      expect(
        source.accept({ items: [{ quota: 1 }], total: 2, page_size }, 1, 100),
      ).toBe("stop")
      expect(source.summary.status).toBe("partial")
    },
  )
  it("按类型和闭区间过滤，非法字段降级，有效整数才参与去重", () => {
    const source = pages()
    const items = [
      { id: 0, created_at: 10, type: 1, quota: 1 },
      { id: 0, quota: 2 },
      { id: 3.5, created_at: 20, quota: 4 },
      { id: 3.5, type: null, user_id: null, created_at: null, quota: 8 },
      { type: 4, quota: 16 },
      { created_at: 9, quota: 32 },
      { created_at: 21, quota: 64 },
      { type: "1" },
      { type: 1.5 },
      { created_at: Infinity },
      { created_at: "10" },
      null,
    ]
    expect(source.accept({ items, total: items.length }, 1, 100)).toBe("stop")
    expect(source.summary).toMatchObject({
      quotaSum: "13",
      quotaCount: 3,
      invalidRowCount: 5,
      status: "partial",
    })
  })
  it("恰到预期最后一页但条数不足时仍为部分结果", () => {
    const source = pages()
    expect(source.accept({ items: [{ quota: 2 }], total: 4 }, 1, 2)).toBe(
      "more",
    )
    expect(source.accept({ items: [{ quota: 3 }], total: 4 }, 2, 2)).toBe(
      "stop",
    )
    expect(source.summary.status).toBe("partial")
  })
  it("小计溢出降级且不抹去已有值", () => {
    const source = pages()
    const row = { content: "$" + "9".repeat(256) }
    source.accept({ items: [row, row], total: 2 }, 1, 2)
    expect(source.summary).toMatchObject({
      status: "partial",
      usdTextCount: 1,
      invalidRowCount: 1,
    })
  })
  it("总数为零的空页可以完整，最后一页正好收齐时结束", () => {
    const source = pages()
    expect(source.accept({ items: [], total: 0, page: 1 }, 1, 100)).toBe("stop")
    expect(source.summary.status).toBe("complete")
    const other = pages()
    expect(
      other.accept({ items: [{ quota: 1 }], total: 2, page_size: 2 }, 1, 1),
    ).toBe("more")
    expect(
      other.accept({ items: [{ quota: 2 }], total: 2, page: 2 }, 2, 1),
    ).toBe("stop")
    expect(other.summary).toMatchObject({
      status: "complete",
      quotaSum: "3",
      contributedPageCount: 2,
    })
  })
})

describe("后台快照验证", () => {
  const topup = {
    ...incomeSource(1),
    status: "complete",
    contributedPageCount: 1,
  }
  const system = { ...topup, logType: 4, usdTextCount: 1, usdTextSum: "25" }
  const valid = { sources: [topup, system] }
  it("接受规范金额和有贡献的部分结果", () => {
    expect(readAgentRouterIncomeSnapshot(valid)).toEqual(valid)
    for (const source of [
      incomeSource(1),
      { ...topup, status: "partial", invalidRowCount: 1 },
      { ...incomeSource(1), status: "invalid" },
      { ...incomeSource(1), status: "partial", pageLimitReached: true },
      {
        ...topup,
        status: "partial",
        invalidRowCount: 1,
        contributedPageCount: 5,
      },
      {
        ...topup,
        quotaCount: 1,
        quotaSum: "-0.25",
        cnyTextCount: 1,
        cnyTextSum: "7",
      },
    ]) {
      const data = { sources: [source, system] }
      expect(readAgentRouterIncomeSnapshot(data)).toEqual(data)
    }
  })
  it.each([
    null,
    {},
    { sources: {} },
    { ...valid, content: "private" },
    { sources: [system, topup] },
    { sources: [topup, topup] },
    {
      sources: [
        {
          ...topup,
          contributedPageCount: 0,
          status: "partial",
          pageLimitReached: true,
        },
        incomeSource(4),
      ],
    },
    { sources: [topup] },
    { sources: [topup, system, system] },
    { sources: [incomeSource(1), incomeSource(4)] },
    { sources: [null, system] },
  ])("拒绝异常来源 %j", (raw) => {
    expect(readAgentRouterIncomeSnapshot(raw)).toBeUndefined()
  })
  it.each([
    { status: "failed", contributedPageCount: 0, invalidRowCount: 2 },
    { status: "incomplete", contributedPageCount: 0 },
    { content: "private" },
    { logType: "1" },
    { quotaCount: 2 ** 53 },
    { cnyTextCount: -1 },
    { usdTextCount: 0.2 },
    { quotaSum: 0 },
    { quotaSum: undefined, quotaCount: 1 },
    {
      status: "partial",
      contributedPageCount: 0,
      pageLimitReached: true,
      invalidRowCount: 1,
    },
    { status: "invalid", contributedPageCount: 0, pageLimitReached: true },
    { status: "failed", contributedPageCount: 1 },
    { status: "unrecognized", contributedPageCount: 0 },
    { quotaSum: "1" },
    { usdTextSum: "1.0", usdTextCount: 1 },
    { cnyTextSum: "NaN", cnyTextCount: 1 },
    { invalidRowCount: 1 },
    { invalidRowCount: -1, status: "partial" },
    { status: "other" },
    { pageLimitReached: 0 },
    { pageLimitReached: true },
    { contributedPageCount: 6 },
    { contributedPageCount: 0 },
    { contributedPageCount: 0, status: "partial" },
    { contributedPageCount: 0.5 },
    { contributedPageCount: 0, status: "failed", quotaCount: 1 },
    { status: "invalid" },
  ])("不接收无效汇总 %j", (change) => {
    expect(
      readAgentRouterIncomeSnapshot({
        sources: [{ ...topup, ...change }, system],
      }),
    ).toBeUndefined()
  })
  it("白名单字段保留零和负余额，丢弃空白、负用量及非整数次数", () => {
    expect(
      readAgentRouterFields({
        quota: -1,
        group: " team ",
        request_count: 0,
        used_quota: 0,
      }),
    ).toEqual({ quota: "-1", group: "team", request_count: 0, used_quota: "0" })
    expect(
      readAgentRouterFields({
        group: "  ",
        request_count: 1.1,
        used_quota: -1,
      }),
    ).toStrictEqual({
      quota: undefined,
      group: undefined,
      request_count: undefined,
      used_quota: undefined,
    })
    expect(
      readAgentRouterFields({ request_count: "9007199254740992", group: 3 })
        .request_count,
    ).toBeUndefined()
    expect(readAgentRouterFields({}).request_count).toBeUndefined()
    expect(
      readAgentRouterFields({ request_count: -1 }).request_count,
    ).toBeUndefined()
    expect(
      readAgentRouterFields({ request_count: "1.00000000000000001" })
        .request_count,
    ).toBeUndefined()
    expect(
      readAgentRouterModels([
        { model_name: " A " },
        { name: "B" },
        { id: "C" },
        "A",
      ]),
    ).toEqual(["A", "B", "C"])
    expect(
      readAgentRouterModels([{ model_name: "", name: "B" }]),
    ).toBeUndefined()
    expect(readAgentRouterModels([{ name: "", id: "C" }])).toBeUndefined()
    expect(readAgentRouterModels([" "])).toBeUndefined()
    expect(readAgentRouterModels([null])).toBeUndefined()
    expect(readAgentRouterModels({})).toBeUndefined()
  })
})

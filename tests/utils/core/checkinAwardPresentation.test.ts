import { expect, it } from "vitest"

import { accountBalanceScope } from "~/services/accounts/balanceSnapshot"
import { confirmedAward, type ConfirmedAward } from "~/services/amounts/awards"
import { readCheckinAwards } from "~/services/checkin/autoCheckin/awards"
import { CHECKIN_RESULT_STATUS } from "~/types/autoCheckin"
import {
  formatCheckinAwardValue,
  selectPrimaryCheckinAward,
} from "~/utils/core/checkinAwardPresentation"

const result = {
  accountId: "a",
  accountName: "test",
  timestamp: 1234,
  status: CHECKIN_RESULT_STATUS.SUCCESS,
  reward: { quota: 500000 },
}
const options = {
  result,
  locale: "en-US",
  unknownAssetLabel: "asset",
  unknownAmountLabel: (asset: string) => "unknown " + asset,
}
const grant = (
  value: unknown,
  asset: ConfirmedAward["asset"] = { kind: "currency", code: "USD" },
) =>
  confirmedAward({
    id: "grant",
    value,
    asset,
    observedAt: 1234,
    source: {
      kind: "reported",
      adapter: "test",
      operation: "claim",
      contractVersion: "1",
    },
    scope: accountBalanceScope({
      baseUrl: "https://test.example",
      accountId: "a",
    }),
  })
const crypto = { kind: "crypto", id: "XNO" } as const

it("主奖励先选正数再选零，同档货币优先且保留原顺序", () => {
  const first = grant(1)
  const later = grant(2)
  const native = grant(1, crypto)
  const zero = grant(0)
  const unknown = grant(undefined)
  expect(selectPrimaryCheckinAward([])).toBeUndefined()
  expect(selectPrimaryCheckinAward([unknown, zero, native])).toBe(native)
  expect(selectPrimaryCheckinAward([native, first, later])).toBe(first)
  expect(selectPrimaryCheckinAward([unknown, grant(0, crypto), zero])).toBe(
    zero,
  )
  expect(selectPrimaryCheckinAward([grant(-1, crypto), unknown])).toBe(unknown)
  const stale = {
    ...first,
    amount: {
      ...first.amount,
      status: "stale" as const,
      value: "1",
      observedAt: 1234,
      reason: "offline",
    },
  }
  expect(selectPrimaryCheckinAward([zero, stale])).toBe(stale)
})

it("卡片使用窄符号和四位整数上限，明细保留原币和原生单位", () => {
  const format = (award: ConfirmedAward, compact = false) =>
    formatCheckinAwardValue({ ...options, award, compact })
  expect(format(grant(0))).toEqual({
    text: expect.stringMatching(/^\+USD\s0\.00$/),
    isKnown: true,
    isPositive: false,
  })
  expect(format(grant("0.0001"), true)).toEqual({
    text: "+<$0.01",
    isKnown: true,
    isPositive: true,
  })
  expect(format(grant(12345), true).text).toBe("+$12.3K")
  expect(format(grant(9999), true).text).toBe("+$9,999.00")
  expect(format(grant("1.234", crypto)).text).toBe("+1.234 XNO")
  expect(format(grant(12345, crypto), true).text).toBe("+12.3K XNO")
  expect(format(grant(1, { kind: "unknown" })).text).toBe("1 asset")
  expect(format(grant(undefined))).toEqual({
    text: "unknown USD",
    isKnown: false,
    isPositive: false,
  })
})

it.each([undefined, 0, NaN, -1, Infinity])(
  "紧凑摘要在汇率为 %s 时保留美元，避免使用默认汇率",
  (exchangeRate) => {
    const input = {
      ...options,
      award: grant("10.50"),
      currencyType: "CNY" as const,
      exchangeRate,
    }
    expect(formatCheckinAwardValue({ ...input, compact: true }).text).toBe(
      "+$10.50",
    )
    expect(formatCheckinAwardValue(input).text).toMatch(/^\+USD\s10\.50$/)
  },
)

it("仅在选择币种且汇率有效时换算旧奖励", () => {
  const award = readCheckinAwards(result)[0]!
  const format = (exchangeRate?: number, currencyType?: "CNY") =>
    formatCheckinAwardValue({ ...options, award, exchangeRate, currencyType })
      .text
  expect(format(7, "CNY")).toBe("+¥7.00")
  expect(format(1, "CNY")).toBe("+¥1.00")
  expect(
    formatCheckinAwardValue({
      ...options,
      award,
      result: { ...result, reward: undefined },
      exchangeRate: 7,
      currencyType: "CNY",
    }).text,
  ).toBe("+500,000 quota")
  expect(
    formatCheckinAwardValue({
      ...options,
      award: grant(2),
      exchangeRate: 7,
      currencyType: "CNY",
    }).text,
  ).toBe("+¥14.00")
  expect(format(7)).toBe("+500,000 quota")
  for (const rate of [undefined, 0, -1, Infinity, NaN])
    expect(format(rate, "CNY")).toBe("+500,000 quota")
})

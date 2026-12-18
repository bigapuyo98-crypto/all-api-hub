import { expect, it } from "vitest"

import { SITE_TYPES } from "~/constants/siteType"
import { buildNewApiBalanceObservation } from "~/services/apiService/newApiFamily/default/accountData"
import { newApiFinancialAmount } from "~/services/apiService/newApiFamily/quotaAsset"

it.each([
  ["https://agentrouter.org", "1", "standard-usd/v1"],
  ["https://ps.air-outer.com", "1", "standard-usd/v1"],
  ["https://custom.example", "500000", "native-quota/v1"],
] as const)(
  "scopes the AgentRouter USD conversion to wallet readings at %s",
  (baseUrl, value, contractVersion) => {
    const raw = newApiFinancialAmount("500000", baseUrl, SITE_TYPES.UNKNOWN)
    expect(raw).toMatchObject({
      value: "500000",
      nativeUnitsPerAsset: undefined,
      contractVersion: "native-quota/v1",
    })
    const wallet = buildNewApiBalanceObservation(
      { baseUrl, siteType: SITE_TYPES.UNKNOWN, accountId: "owner" },
      "500000",
      100,
    )
    expect(wallet.balance.positions[0]!.amount).toMatchObject({
      value,
      source: { contractVersion },
    })
  },
)

it("retires a previous One API dollar wallet only on a valid AgentRouter reading", () => {
  const request = {
    baseUrl: "https://agentrouter.org",
    siteType: SITE_TYPES.NEW_API,
    accountId: "owner",
  }
  const previous = expect.objectContaining({
    positions: [],
    enumeration: "complete",
    source: expect.objectContaining({
      adapter: SITE_TYPES.ONE_API,
      contractVersion: "standard-usd/v1",
    }),
  })
  expect(
    buildNewApiBalanceObservation(request, 0, 100).balanceRefreshParts,
  ).toContainEqual(previous)
  expect(
    buildNewApiBalanceObservation(request, null, 100).balanceRefreshParts,
  ).not.toContainEqual(previous)
  expect(
    buildNewApiBalanceObservation(
      { ...request, baseUrl: "https://custom.example" },
      0,
      100,
    ).balanceRefreshParts,
  ).not.toContainEqual(previous)
})

it.each([undefined, null, SITE_TYPES.UNKNOWN])(
  "retains raw quota when the deployment type is %s",
  (siteType) => {
    expect(
      newApiFinancialAmount("500000", "https://custom.example", siteType),
    ).toMatchObject({
      asset: { kind: "quota", id: "https://custom.example:new-api-quota" },
      value: "500000",
      nativeUnitsPerAsset: undefined,
    })
  },
)

it("uses the standard USD scale for a verified New API deployment", () => {
  expect(
    newApiFinancialAmount(
      "500000",
      "https://custom.example",
      SITE_TYPES.NEW_API,
    ),
  ).toMatchObject({
    asset: { kind: "currency", code: "USD" },
    value: "1",
    nativeUnitsPerAsset: 500_000,
  })
})

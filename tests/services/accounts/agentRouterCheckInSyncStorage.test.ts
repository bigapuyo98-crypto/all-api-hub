import { beforeEach, expect, it, vi } from "vitest"

import { SITE_TYPES } from "~/constants/siteType"
import { accountDataTransfer } from "~/services/accounts/accountStorage/accountDataTransfer"
import { accountMutations } from "~/services/accounts/accountStorage/accountMutations"
import { accountPresentation } from "~/services/accounts/accountStorage/accountPresentation"
import { accountQueries } from "~/services/accounts/accountStorage/accountQueries"
import { AccountUpdateUserTimestampMode } from "~/services/accounts/editing/accountDefaults"
import { buildNewApiBalanceObservation } from "~/services/apiService/newApiFamily/default/accountData"
import * as history from "~/services/history/dailyBalanceHistory/capture"
import { buildSiteAccount } from "~~/tests/test-utils/factories"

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

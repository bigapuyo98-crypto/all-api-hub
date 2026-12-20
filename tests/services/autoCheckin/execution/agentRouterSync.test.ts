import { beforeEach, expect, it, vi } from "vitest"

import { AUTO_CHECKIN_METHOD_IDS } from "~/constants/checkIn"
import { SITE_TYPES } from "~/constants/siteType"
import { loginAccount } from "~/services/accountLogin"
import { accountDataTransfer } from "~/services/accounts/accountStorage/accountDataTransfer"
import { accountMutations } from "~/services/accounts/accountStorage/accountMutations"
import { accountQueries } from "~/services/accounts/accountStorage/accountQueries"
import { accountRefresh } from "~/services/accounts/accountStorage/accountRefresh"
import { AccountUpdateUserTimestampMode } from "~/services/accounts/editing/accountDefaults"
import { incomeSource } from "~/services/apiService/newApiFamily/default/incomeLogParsing"
import { retryAccount } from "~/services/checkin/autoCheckin/execution/runAccountActions"
import { executeSelectedCheckIn } from "~/services/checkin/autoCheckin/methods"
import { autoCheckinStorage } from "~/services/checkin/autoCheckin/storage"
import { userPreferences } from "~/services/preferences/userPreferences"
import {
  PROTECTION_BYPASS_AUTOMATIC_FEATURES,
  PROTECTION_BYPASS_AUTOMATIC_TRIGGERS,
  PROTECTION_BYPASS_USER_COMMANDS,
} from "~/services/protectionBypass/contracts"
import { TEMP_WINDOW_REQUEST_SOURCES } from "~/types/tempWindowFetch"
import {
  automaticExecution,
  userCommandExecution,
} from "~~/tests/services/protectionBypass/fixtures"
import { buildCheckInConfig } from "~~/tests/test-utils/checkIn"
import { createDeferred } from "~~/tests/test-utils/deferred"
import { buildSiteAccount } from "~~/tests/test-utils/factories"

vi.mock("~/services/accountLogin", () => ({ loginAccount: vi.fn() }))
const methodId = AUTO_CHECKIN_METHOD_IDS.AgentRouterLoginCheckIn
const origin = "https://agentrouter.org"
const verified = {
  status: "authenticated",
  identity: "1",
  evidence: { checkedIn: true },
} as const
const reply = { success: true, origin, userId: "1" }
const incomeReply = {
  ...reply,
  income: {
    sources: [
      { ...incomeSource(1), status: "complete", contributedPageCount: 1 },
      {
        ...incomeSource(4),
        status: "complete",
        contributedPageCount: 1,
        usdTextCount: 1,
        usdTextSum: "25",
      },
    ],
  },
}
const run = (id: string) =>
  retryAccount(
    id,
    TEMP_WINDOW_REQUEST_SOURCES.Options,
    userCommandExecution(PROTECTION_BYPASS_USER_COMMANDS.ManualCheckin),
    {
      scheduleRetryAlarm: vi.fn(),
      clearRetryAlarm: vi.fn(),
      clearRetryAlarmAndState: vi.fn(),
    },
  )
beforeEach(async () => {
  await accountDataTransfer.clearAllData()
  await autoCheckinStorage.clearStatus()
  vi.mocked(loginAccount).mockReset()
})
async function setup() {
  const id = await accountMutations.addAccount(
    buildSiteAccount({
      site_type: SITE_TYPES.NEW_API,
      site_url: origin,
      login: { methodId: "github" },
      checkIn: buildCheckInConfig({
        automaticExecutionEnabled: true,
        selection: { mode: "manual", methodId },
        methodKnowledge: {
          methods: {
            [methodId]: {
              detection: {
                outcome: "matched",
                evidence: { source: "probe", observedAt: Date.now() },
              },
            },
          },
        },
      }),
    }),
  )
  const read = async () => (await accountQueries.getAccountById(id))!
  const account = await read()
  const observe = vi.fn()
  const refresh = vi
    .spyOn(accountRefresh, "refreshAccount")
    .mockResolvedValue(null)
  vi.mocked(loginAccount).mockImplementation(async (request) => {
    await request.onAuthenticated?.(
      {
        tabId: 1,
        navigate: vi.fn(),
        waitForReadyPage: vi.fn(),
        setVerificationReason: vi.fn(),
        assertOrigin: vi.fn(),
        sendSiteAction: vi.fn(),
        observeSubmittedAction: observe,
      },
      verified,
    )
    return verified
  })
  return { account, read, id, observe, refresh }
}
it.each([
  "balance",
  "profile",
  "self-failed",
  "refresh",
  "import",
  "disabled",
  "deleted",
  "rebound",
])(
  "preserves the winning generation through the scheduler for %s",
  async (scenario) => {
    const { account, read, id, observe, refresh } = await setup()
    const older = await accountMutations.beginBalanceRefresh(id, account)
    let current = older
    observe
      .mockImplementationOnce(async () => {
        if (scenario === "refresh")
          current = await accountMutations.beginBalanceRefresh(id, account)
        if (scenario === "import")
          await accountDataTransfer.importData(
            await accountDataTransfer.exportData(),
          )
        if (scenario === "disabled")
          await accountMutations.setAccountDisabled(id, true)
        if (scenario === "deleted") await accountMutations.deleteAccount(id)
        if (scenario === "rebound")
          await accountMutations.updateAccount(
            id,
            { account_info: { id: "2" } },
            { userTimestampMode: AccountUpdateUserTimestampMode.Touch },
          )
        if (scenario === "self-failed") return { success: false }
        return {
          ...reply,
          quota: scenario === "profile" ? undefined : 500000,
          group: "standard",
        }
      })
      .mockResolvedValueOnce({ ...reply, models: ["demo"] })
    if (!["profile", "self-failed"].includes(scenario))
      observe.mockResolvedValueOnce(incomeReply)
    const { result } = await run(id)
    expect(result.status).toBe("success")
    expect(refresh).not.toHaveBeenCalled()
    expect(loginAccount).toHaveBeenCalledOnce()
    const after = await read()
    if (scenario === "deleted") {
      expect(after).toBeNull()
      return
    }
    expect(after.account_info.syncedProfile?.userGroup?.value).toBe(
      ["balance", "profile"].includes(scenario) ? "standard" : undefined,
    )
    expect(after.account_info.today_income).toBe(
      scenario === "balance" ? 12_500_000 : 0,
    )
    if (scenario === "import") {
      expect(after.balanceRefreshGeneration).toBe(older! + 1)
      return
    }
    expect(after.balanceRefreshGeneration).toBe(
      scenario === "balance" ? older! + 1 : current,
    )
    if (["disabled", "rebound"].includes(scenario)) return
    const refreshed = await accountMutations.updateAccountFromRefresh(
      id,
      { last_sync_time: 100 },
      undefined,
      account,
      undefined,
      current!,
    )
    expect(refreshed === null).toBe(scenario === "balance")
  },
)
it.each(["self unavailable", "identity only", "invalid fields"])(
  "preserves the previous observation time and profile for %s",
  async (scenario) => {
    const { id, read, observe, refresh, account } = await setup()
    await accountMutations.updateAccountFromCheckInSync({
      accountId: id,
      origin,
      site_type: account.site_type,
      userId: "1",
      expectedGeneration: account.balanceRefreshGeneration,
      observedAt: Date.now() - 60000,
      userGroup: "saved",
      availableModels: ["saved-model"],
    })
    const previous = (await read()).account_info.syncedProfile
    expect(previous?.userGroup?.value).toBe("saved")
    observe
      .mockResolvedValueOnce(
        scenario === "self unavailable"
          ? { success: false }
          : scenario === "identity only"
            ? reply
            : {
                ...reply,
                quota: "invalid",
                group: " ",
                request_count: -1,
                used_quota: -1,
              },
      )
      .mockResolvedValueOnce({ success: false })
    expect((await run(id)).result.status).toBe("success")
    expect(observe).toHaveBeenCalledTimes(
      scenario === "self unavailable" ? 1 : 3,
    )
    expect(refresh).not.toHaveBeenCalled()
    expect((await read()).account_info.syncedProfile).toEqual(previous)
  },
)
it("shares one login and one synchronization through midnight and attributes the receipt to the confirmation day", async () => {
  vi.useFakeTimers({ toFake: ["Date"] })
  try {
    const dayOne = new Date(2026, 11, 17, 23, 59, 58).getTime()
    vi.setSystemTime(dayOne)
    const { account, id, read, observe, refresh } = await setup()
    const started = createDeferred<void>()
    const models = createDeferred<unknown>()
    observe
      .mockResolvedValueOnce({ ...reply, quota: "500000" })
      .mockImplementationOnce(() => {
        started.resolve()
        return models.promise
      })
      .mockResolvedValueOnce(incomeReply)
    const manual = run(id)
    await started.promise
    const automatic = executeSelectedCheckIn({
      account,
      globalAutomaticExecutionEnabled: true,
      context: {
        tempWindowRequestSource: TEMP_WINDOW_REQUEST_SOURCES.Background,
        protectionBypassExecution: automaticExecution(
          PROTECTION_BYPASS_AUTOMATIC_FEATURES.Checkin,
          PROTECTION_BYPASS_AUTOMATIC_TRIGGERS.Scheduled,
        ),
      },
    })
    vi.setSystemTime(dayOne + 4000)
    models.resolve({ ...reply, models: ["demo"] })
    await expect(automatic).resolves.toMatchObject({
      kind: "executed",
      reused: true,
    })
    const { result } = await manual
    expect(result.timestamp).toBe(dayOne)
    expect(result.siteDay).toBeUndefined()
    const receipt = (await autoCheckinStorage.getStatus())?.perAccount?.[id]
    expect(receipt?.timestamp).toBe(dayOne)
    expect(receipt).not.toHaveProperty("skipPostCheckInRefresh")
    expect(
      (await read()).checkIn.methodKnowledge.methods[methodId]?.status,
    ).toMatchObject({ today: "checked", evidence: { observedAt: dayOne } })
    expect(loginAccount).toHaveBeenCalledOnce()
    expect(observe).toHaveBeenCalledTimes(3)
    expect(observe.mock.calls.map(([, details]) => details.part)).toEqual([
      "self",
      "models",
      "income",
    ])
    const saved = await read()
    expect(saved.account_info.today_income).toBe(12_500_000)
    expect(saved.account_info.reportedIncome).toMatchObject([
      {
        window: {
          start: new Date(2026, 11, 17).getTime(),
          end: new Date(2026, 11, 18).getTime(),
        },
        amount: { value: "25", observedAt: dayOne + 4000 },
      },
    ])
    expect(refresh).not.toHaveBeenCalled()
  } finally {
    vi.useRealTimers()
  }
})

it.each(["关闭收支", "偏好读取异常"])(
  "%s 时不请求收入，仍提交资料",
  async (scenario) => {
    const { id, read, observe, refresh } = await setup()
    const prefs = await userPreferences.getPreferences()
    const strict = vi.spyOn(userPreferences, "getPreferencesStrict")
    try {
      if (scenario === "关闭收支")
        strict.mockResolvedValue({ ...prefs, showTodayCashflow: false })
      else strict.mockRejectedValue(new Error("storage failed"))
      observe
        .mockResolvedValueOnce({ ...reply, group: "team" })
        .mockResolvedValueOnce({ ...reply, models: [] })
      expect((await run(id)).result.status).toBe("success")
      expect(strict).toHaveBeenCalledOnce()
      expect(observe.mock.calls.map(([, details]) => details.part)).toEqual([
        "self",
        "models",
      ])
      const info = (await read()).account_info
      expect(info.reportedIncome).toBeUndefined()
      expect(info.syncedProfile?.userGroup?.value).toBe("team")
      expect(refresh).not.toHaveBeenCalled()
    } finally {
      strict.mockRestore()
    }
  },
)

it("仅收入有效也保留签到成功并挡住已启动的旧刷新", async () => {
  const { id, read, observe, refresh, account } = await setup()
  const generation = await accountMutations.beginBalanceRefresh(id, account)
  observe
    .mockResolvedValueOnce(reply)
    .mockResolvedValueOnce({ success: false })
    .mockResolvedValueOnce(incomeReply)
  expect((await run(id)).result.status).toBe("success")
  const saved = await read()
  expect(saved.account_info.syncedProfile).toBeUndefined()
  expect(saved.account_info.reportedIncome).toMatchObject([
    { amount: { value: "25" }, coverage: "complete" },
  ])
  expect(saved.balanceRefreshGeneration).toBe(generation! + 1)
  await expect(
    accountMutations.updateAccountFromRefresh(
      id,
      { last_sync_time: 1 },
      undefined,
      account,
      undefined,
      generation!,
    ),
  ).resolves.toBeNull()
  expect(refresh).not.toHaveBeenCalled()
})

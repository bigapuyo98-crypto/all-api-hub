import { describe, expect, it, vi } from "vitest"

import {
  ACCOUNT_LOGIN_METHODS,
  ACCOUNT_LOGIN_PROVIDERS,
  type AccountLoginProvider,
} from "~/constants/accountLogin"
import { BROWSER_OAUTH_STATUS } from "~/constants/browserOAuth"
import { AUTO_CHECKIN_METHOD_IDS } from "~/constants/checkIn"
import { SITE_TYPES } from "~/constants/siteType"
import { API_DIRECT_REQUEST_REASONS } from "~/services/apiTransport/type"
import { canAutomaticallyRetryCheckinResult } from "~/services/checkin/autoCheckin/execution/resultPolicy"
import {
  agentRouterProvider,
  createAgentRouterProvider,
} from "~/services/checkin/autoCheckin/providers/agentrouter"
import { PROTECTION_BYPASS_USER_COMMANDS } from "~/services/protectionBypass/contracts"
import { AuthTypeEnum } from "~/types"
import { TEMP_WINDOW_REQUEST_SOURCES } from "~/types/tempWindowFetch"
import { userCommandExecution } from "~~/tests/services/protectionBypass/fixtures"
import { buildCheckInConfig } from "~~/tests/test-utils/checkIn"
import { buildSiteAccount } from "~~/tests/test-utils/factories"

const liveDependencies = vi.hoisted(() => ({ login: vi.fn(), status: vi.fn() }))
vi.mock("~/services/accountLogin", () => ({
  loginAccount: liveDependencies.login,
}))
vi.mock("~/services/apiService/agentrouter/status", () => ({
  fetchAgentRouterPublicStatus: liveDependencies.status,
}))

const context = {
  tempWindowRequestSource: TEMP_WINDOW_REQUEST_SOURCES.Background,
  protectionBypassExecution: userCommandExecution(
    PROTECTION_BYPASS_USER_COMMANDS.ManualCheckin,
  ),
}
const account = (
  provider: AccountLoginProvider | null = ACCOUNT_LOGIN_PROVIDERS.Github,
) =>
  buildSiteAccount({
    site_url: "https://agentrouter.org",
    site_type: SITE_TYPES.NEW_API,
    authType: AuthTypeEnum.AccessToken,
    checkIn: buildCheckInConfig(provider ? { loginCheckIn: { provider } } : {}),
  })
function setup() {
  const authenticate = vi.fn().mockResolvedValue({
    status: BROWSER_OAUTH_STATUS.Authenticated,
    identity: "1",
    evidence: { checkedIn: true },
  })
  const deps = {
    shouldSyncTodayIncome: vi.fn().mockResolvedValue(false),
    readAccountBaseline: vi.fn().mockResolvedValue(account()),
    saveSnapshot: vi
      .fn()
      .mockResolvedValue({ committed: true, balanceCommitted: true }),
    loginAccount: authenticate,
    fetchStatus: vi.fn().mockResolvedValue({
      success: true,
      data: { system_name: "Agent Router", github_oauth: true },
    }),
    createRequestId: () => "checkin-request",
  }
  return {
    ...deps,
    authenticate,
    provider: createAgentRouterProvider(deps),
  }
}

describe("AgentRouter login check-in", () => {
  it("refuses a different site type even at a known origin", async () => {
    const { provider, authenticate } = setup()
    const site = { ...account(), site_type: SITE_TYPES.SUB2API }
    await expect(provider.checkIn(site, context)).resolves.toMatchObject({
      status: "failed",
    })
    expect(authenticate).not.toHaveBeenCalled()
  })
  it("explains that the check-in stopped before third-party authorization", async () => {
    const { provider, authenticate } = setup()
    authenticate.mockResolvedValue({
      status: "failed",
      reason: "oauth_preparation_failed",
    })
    await expect(provider.checkIn(account(), context)).resolves.toEqual({
      status: "failed",
      reasonCode: "upstream_error",
      messageKey: "autoCheckin:providerFallback.oauthPreparationFailed",
    })
  })

  it.each([
    [
      "interaction_required",
      "verification_required",
      "failed",
      "manual_verification_required",
    ],
    ["failed", "invalid_response", "failed", "source_unavailable"],
    ["failed", "network_error", "failed", "network_error"],
    [
      "uncertain",
      "verification_required",
      "uncertain",
      "manual_verification_required",
    ],
  ] as const)(
    "keeps the %s / %s cause in the final check-in result",
    async (status, reason, expectedStatus, reasonCode) => {
      const { provider, authenticate } = setup()
      authenticate.mockResolvedValue({ status, reason })
      const result = await provider.checkIn(account(), context)
      expect(result).toMatchObject({
        status: expectedStatus,
        reasonCode,
        messageKey: `autoCheckin:skipReasons.${reason === "verification_required" ? "manual_verification_required" : reasonCode}`,
      })
      if (reason === "verification_required")
        expect(
          canAutomaticallyRetryCheckinResult(
            result,
            AUTO_CHECKIN_METHOD_IDS.AgentRouterLoginCheckIn,
          ),
        ).toBe(false)
    },
  )
  it("requires complete saved password credentials before starting login check-in", async () => {
    const { provider, authenticate } = setup()
    const saved = account()
    saved.login = { methodId: ACCOUNT_LOGIN_METHODS.Password }
    await expect(provider.checkIn(saved, context)).resolves.toMatchObject({
      status: "failed",
      reasonCode: "authentication_required",
    })
    expect(authenticate).not.toHaveBeenCalled()
  })
  it("uses saved password credentials only when password was explicitly selected, without claiming an OAuth identity", async () => {
    const { provider, authenticate } = setup()
    const saved = account()
    saved.login = {
      methodId: ACCOUNT_LOGIN_METHODS.Password,
      credentials: { username: "alice", password: "secret" },
    }
    await expect(provider.checkIn(saved, context)).resolves.toMatchObject({
      status: "success",
    })
    expect(authenticate).toHaveBeenCalledWith(
      expect.objectContaining({
        account: saved,
        methodId: ACCOUNT_LOGIN_METHODS.Password,
      }),
    )
  })

  it("preserves an uncertain password login rather than reporting check-in success", async () => {
    const { provider, authenticate } = setup()
    const saved = account()
    saved.login = {
      methodId: ACCOUNT_LOGIN_METHODS.Password,
      credentials: { username: "alice", password: "secret" },
    }
    authenticate.mockResolvedValue({ status: "uncertain" })
    const result = await provider.checkIn(saved, context)
    expect(result.status).toBe("uncertain")
    expect(result.reasonCode).toBe("checkin_unconfirmed")
  })
  it.each([SITE_TYPES.NEW_API, SITE_TYPES.ONE_API, SITE_TYPES.UNKNOWN])(
    "works on %s accounts without changing authentication",
    async (siteType) => {
      const { provider, authenticate } = setup()
      const saved = account()
      saved.site_type = siteType
      const before = structuredClone(saved)
      await expect(provider.checkIn(saved, context)).resolves.toMatchObject({
        status: "success",
      })
      expect(saved).toEqual(before)
      expect(authenticate).toHaveBeenCalledWith({
        account: saved,
        methodId: "github",
        requestId: "checkin-request",
        bestEffortOnAuthenticated: true,
        onAuthenticated: expect.any(Function),
        attended: false,
        sessionMode: "fresh",
      })
    },
  )
  it("uses the provider selected in check-in settings", async () => {
    const { provider, authenticate } = setup()
    const saved = account(ACCOUNT_LOGIN_PROVIDERS.LinuxDo)
    await provider.checkIn(saved, context)
    expect(authenticate).toHaveBeenCalledWith({
      account: saved,
      methodId: "linuxdo",
      requestId: "checkin-request",
      bestEffortOnAuthenticated: true,
      onAuthenticated: expect.any(Function),
      attended: false,
      sessionMode: "fresh",
    })
  })

  const verified = {
    status: "authenticated",
    identity: "1",
    evidence: { checkedIn: true },
  }
  const reply = {
    origin: "https://agentrouter.org",
    userId: "1",
    success: true,
  }
  function withSession(result = verified) {
    const deps = setup()
    const observeSubmittedAction = vi.fn()
    deps.authenticate.mockImplementation(async (request) => {
      await request.onAuthenticated?.({ observeSubmittedAction }, result)
      return result
    })
    return { ...deps, observeSubmittedAction }
  }
  const zero = {
    logType: 1,
    status: "complete",
    quotaSum: "0",
    quotaCount: 0,
    usdTextSum: "0",
    usdTextCount: 0,
    cnyTextSum: "0",
    cnyTextCount: 0,
    invalidRowCount: 0,
    contributedPageCount: 1,
    pageLimitReached: false,
  }
  const daily = {
    sources: [zero, { ...zero, logType: 4, usdTextSum: "25", usdTextCount: 1 }],
  }
  it.each([
    [2026, 2, 8],
    [2026, 10, 1],
  ])(
    "跨午夜按确认日冻结本地日界并单独记录收入时间 %i-%i-%i",
    async (year, month, date) => {
      vi.useFakeTimers({ toFake: ["Date"] })
      try {
        const end = new Date(year, month, date + 1).getTime()
        const start = new Date(year, month, date).getTime()
        vi.setSystemTime(end - 1000)
        const {
          provider,
          shouldSyncTodayIncome,
          observeSubmittedAction,
          saveSnapshot,
        } = withSession()
        shouldSyncTodayIncome.mockResolvedValue(true)
        observeSubmittedAction
          .mockResolvedValueOnce(reply)
          .mockImplementationOnce(async () => {
            vi.setSystemTime(end + 2000)
            return { success: false }
          })
          .mockImplementationOnce(async () => {
            vi.setSystemTime(end + 3000)
            return { ...reply, income: daily }
          })
        await expect(
          provider.checkIn(account(), context),
        ).resolves.toMatchObject({
          status: "success",
          skipPostCheckInRefresh: true,
        })
        expect(
          observeSubmittedAction.mock.calls.map(([, detail]) => detail.part),
        ).toEqual(["self", "models", "income"])
        expect(observeSubmittedAction.mock.calls[2]![1]).toEqual({
          part: "income",
          expectedOrigin: reply.origin,
          expectedUserId: "1",
          startTimestamp: start / 1000,
          endTimestamp: end / 1000 - 1,
        })
        expect(saveSnapshot).toHaveBeenCalledWith(
          expect.objectContaining({
            observedAt: end - 1000,
            todayIncome: {
              ...daily,
              observedAt: end + 3000,
              windowStartMs: start,
              windowEndMs: end,
              timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            },
          }),
        )
      } finally {
        vi.useRealTimers()
      }
    },
  )
  it("收入独立等待十三秒，超时仍保存已核验的资料和模型", async () => {
    vi.useFakeTimers()
    try {
      const {
        provider,
        shouldSyncTodayIncome,
        observeSubmittedAction,
        saveSnapshot,
      } = withSession()
      shouldSyncTodayIncome.mockResolvedValue(true)
      observeSubmittedAction
        .mockResolvedValueOnce({ ...reply, group: "team" })
        .mockResolvedValueOnce({ ...reply, models: ["demo"] })
        .mockImplementationOnce(() => new Promise(() => {}))
      const outcome = provider.checkIn(account(), context)
      await vi.advanceTimersByTimeAsync(12_999)
      expect(observeSubmittedAction).toHaveBeenCalledTimes(3)
      expect(saveSnapshot).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(saveSnapshot).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          userGroup: "team",
          availableModels: ["demo"],
          todayIncome: undefined,
        }),
      )
      await expect(outcome).resolves.toMatchObject({
        status: "success",
        skipPostCheckInRefresh: true,
      })
    } finally {
      vi.useRealTimers()
    }
  })
  it.each(["偏好读取异常", "收入读取失败", "错误账号", "非法小计"])(
    "%s 时保留资料和模型",
    async (scenario) => {
      const {
        provider,
        shouldSyncTodayIncome,
        observeSubmittedAction,
        saveSnapshot,
      } = withSession()
      if (scenario === "偏好读取异常")
        shouldSyncTodayIncome.mockRejectedValueOnce(new Error("failed"))
      else shouldSyncTodayIncome.mockResolvedValueOnce(true)
      observeSubmittedAction
        .mockResolvedValueOnce({ ...reply, group: "team" })
        .mockResolvedValueOnce({ ...reply, models: ["demo"] })
      if (scenario === "收入读取失败")
        observeSubmittedAction.mockRejectedValueOnce(new Error("failed"))
      else
        observeSubmittedAction.mockResolvedValueOnce({
          ...reply,
          userId: scenario === "错误账号" ? "2" : "1",
          income: scenario === "非法小计" ? { sources: [zero, zero] } : daily,
        })
      await expect(provider.checkIn(account(), context)).resolves.toMatchObject(
        { status: "success" },
      )
      expect(observeSubmittedAction).toHaveBeenCalledTimes(
        scenario === "偏好读取异常" ? 2 : 3,
      )
      expect(saveSnapshot).toHaveBeenCalledWith(
        expect.objectContaining({
          userGroup: "team",
          availableModels: ["demo"],
          todayIncome: undefined,
        }),
      )
    },
  )
  it.each(["https://agentrouter.org", "https://ps.air-outer.com"])(
    "uses USD for cumulative usage on an unclassified account at %s",
    async (site_url) => {
      const saved = { ...account(), site_url, site_type: SITE_TYPES.UNKNOWN }
      const {
        provider,
        observeSubmittedAction,
        saveSnapshot,
        readAccountBaseline,
      } = withSession()
      readAccountBaseline.mockResolvedValueOnce(saved)
      observeSubmittedAction.mockResolvedValueOnce({
        ...reply,
        origin: site_url,
        used_quota: 750000,
      })
      await provider.checkIn(saved, context)
      expect(saveSnapshot).toHaveBeenCalledWith(
        expect.objectContaining({ lifetimeUsedUsd: "1.5" }),
      )
    },
  )
  it("pins the detected site type at the start of the read", async () => {
    const { provider, observeSubmittedAction, saveSnapshot } = withSession()
    observeSubmittedAction.mockResolvedValueOnce({ ...reply, group: "team" })
    await provider.checkIn(
      { ...account(), site_type: SITE_TYPES.UNKNOWN },
      context,
    )
    expect(saveSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ site_type: SITE_TYPES.NEW_API }),
    )
  })
  it.each([{ models: [] }, { models: ["demo"] }])(
    "accepts a models-only observation %j",
    async ({ models }) => {
      const { provider, observeSubmittedAction, saveSnapshot } = withSession()
      observeSubmittedAction
        .mockResolvedValueOnce(reply)
        .mockResolvedValueOnce({ ...reply, models })
      await provider.checkIn(account(), context)
      expect(saveSnapshot).toHaveBeenCalledWith(
        expect.objectContaining({ availableModels: models }),
      )
    },
  )
  it.each(["password", "github", "linuxdo"] as const)(
    "synchronizes %s once with verified identity and no exported credentials",
    async (methodId) => {
      const saved = account()
      saved.login =
        methodId === "password"
          ? { methodId, credentials: { username: "alice", password: "secret" } }
          : { methodId }
      const { provider, authenticate, observeSubmittedAction, saveSnapshot } =
        withSession()
      observeSubmittedAction
        .mockResolvedValueOnce({
          ...reply,
          quota: 0,
          used_quota: 750000,
          request_count: 0,
          group: "team",
          access_token: "private",
        })
        .mockResolvedValueOnce({
          ...reply,
          models: ["a", "b", "a"],
          cookie: "private",
        })
      const result = await provider.checkIn(saved, context)
      expect(result).toMatchObject({
        status: "success",
        skipPostCheckInRefresh: true,
        confirmation: { kind: "response" },
      })
      expect(authenticate).toHaveBeenCalledTimes(1)
      expect(authenticate.mock.calls[0]![0].captureCredential).toBeUndefined()
      expect(
        observeSubmittedAction.mock.calls.map(([, details]) => details.part),
      ).toEqual(["self", "models"])
      expect(saveSnapshot).toHaveBeenCalledWith(
        expect.objectContaining({
          quota: "0",
          lifetimeUsedUsd: "1.5",
          lifetimeRequestCount: 0,
          userGroup: "team",
          availableModels: ["a", "b"],
        }),
      )
      expect(JSON.stringify([saveSnapshot.mock.calls, result])).not.toContain(
        "private",
      )
    },
  )
  it.each([
    { ...reply, userId: "2" },
    { ...reply, origin: "https://ps.air-outer.com" },
    { success: false },
    null,
  ])("stops on an unverified self reply %j", async (data) => {
    const { provider, observeSubmittedAction, saveSnapshot } = withSession()
    observeSubmittedAction.mockResolvedValue(data)
    await expect(provider.checkIn(account(), context)).resolves.toMatchObject({
      status: "success",
      skipPostCheckInRefresh: true,
    })
    expect(observeSubmittedAction).toHaveBeenCalledTimes(1)
    expect(saveSnapshot).not.toHaveBeenCalled()
  })
  it.each([
    { ...verified, identity: "2" },
    { ...verified, evidence: { checkedIn: false } },
  ])(
    "does not read after unconfirmed or mismatched authentication",
    async (result) => {
      const { provider, observeSubmittedAction } = withSession(result)
      expect((await provider.checkIn(account(), context)).status).not.toBe(
        "success",
      )
      expect(observeSubmittedAction).not.toHaveBeenCalled()
    },
  )
  it.each([
    null,
    { ...account(), disabled: true },
    { ...account(), site_url: "https://ps.air-outer.com" },
  ])(
    "does not collect data for a removed, disabled or rebound account",
    async (baseline) => {
      const {
        provider,
        readAccountBaseline,
        observeSubmittedAction,
        saveSnapshot,
      } = withSession()
      readAccountBaseline.mockResolvedValueOnce(baseline)
      await expect(provider.checkIn(account(), context)).resolves.toMatchObject(
        { status: "success", skipPostCheckInRefresh: true },
      )
      expect(observeSubmittedAction).not.toHaveBeenCalled()
      expect(saveSnapshot).not.toHaveBeenCalled()
    },
  )
  it.each(["1.00000000000000001", -1, "9007199254740992"])(
    "rejects a non-integral or unsafe request count %s without losing valid fields",
    async (request_count) => {
      const { provider, observeSubmittedAction, saveSnapshot } = withSession()
      observeSubmittedAction
        .mockResolvedValueOnce({
          ...reply,
          request_count,
          used_quota: -1,
          group: " team ",
        })
        .mockResolvedValueOnce({ ...reply, userId: "2", models: ["other"] })
      await provider.checkIn(account(), context)
      expect(saveSnapshot).toHaveBeenCalledWith(
        expect.objectContaining({
          lifetimeRequestCount: undefined,
          lifetimeUsedUsd: undefined,
          userGroup: "team",
          availableModels: undefined,
        }),
      )
    },
  )
  it("retains self through a models timeout across midnight and a failed storage write", async () => {
    vi.useFakeTimers()
    try {
      const now = new Date(2026, 11, 17, 23, 59, 58).getTime()
      vi.setSystemTime(now)
      const { provider, observeSubmittedAction, saveSnapshot } = withSession()
      observeSubmittedAction
        .mockResolvedValueOnce({ ...reply, group: "team" })
        .mockImplementationOnce(() => new Promise(() => {}))
      saveSnapshot.mockRejectedValueOnce(new Error("private"))
      const pending = provider.checkIn(account(), context)
      await vi.advanceTimersByTimeAsync(9100)
      await expect(pending).resolves.toMatchObject({
        status: "success",
        skipPostCheckInRefresh: true,
        confirmation: { observedAt: now, completedAt: now },
      })
      expect(saveSnapshot).toHaveBeenCalledWith(
        expect.objectContaining({
          userGroup: "team",
          availableModels: undefined,
        }),
      )
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    TEMP_WINDOW_REQUEST_SOURCES.Background,
    TEMP_WINDOW_REQUEST_SOURCES.Popup,
    TEMP_WINDOW_REQUEST_SOURCES.Options,
    TEMP_WINDOW_REQUEST_SOURCES.Sidepanel,
  ])(
    "keeps login check-in unattended when the run came from %s",
    async (source) => {
      const { provider, authenticate } = setup()
      await provider.checkIn(account(), {
        ...context,
        tempWindowRequestSource: source,
      })
      expect(authenticate).toHaveBeenCalledWith(
        expect.objectContaining({ attended: false }),
      )
    },
  )
  it("does not fall back to GitHub when no provider is selected", async () => {
    const { provider, authenticate } = setup()
    await expect(
      provider.checkIn(account(null), context),
    ).resolves.toMatchObject({
      status: "failed",
      reasonCode: "login_provider_required",
      messageKey: "autoCheckin:providerFallback.loginProviderRequired",
    })
    expect(authenticate).not.toHaveBeenCalled()
  })

  it("keeps a missing login method out of the automatic retry queue", async () => {
    const { provider } = setup()

    const result = await provider.checkIn(account(null), context)

    // No run can succeed until the user picks a login method, so the retry
    // queue has to treat this as a dead end.
    expect(
      canAutomaticallyRetryCheckinResult(
        result,
        AUTO_CHECKIN_METHOD_IDS.AgentRouterLoginCheckIn,
      ),
    ).toBe(false)
  })

  it("rejects an unknown persisted provider without a login attempt", async () => {
    const { provider, authenticate } = setup()
    const saved = account()
    saved.checkIn.loginCheckIn = { provider: "untrusted" as never }
    await expect(provider.checkIn(saved, context)).resolves.toMatchObject({
      status: "failed",
      messageKey: "autoCheckin:providerFallback.loginProviderRequired",
    })
    expect(authenticate).not.toHaveBeenCalled()
  })
  it.each([false, undefined])(
    "does not report success without confirmed check-in (%s)",
    async (checkedIn) => {
      const { provider, authenticate } = setup()
      authenticate.mockResolvedValue({
        status: BROWSER_OAUTH_STATUS.Authenticated,
        identity: "1",
        evidence: { checkedIn },
      })
      await expect(provider.checkIn(account(), context)).resolves.toMatchObject(
        { status: "uncertain", reasonCode: "checkin_unconfirmed" },
      )
    },
  )
  it.each([
    BROWSER_OAUTH_STATUS.IdentityMismatch,
    BROWSER_OAUTH_STATUS.Failed,
    BROWSER_OAUTH_STATUS.Cancelled,
  ])("reports %s as an upstream failure", async (status) => {
    const { provider, authenticate } = setup()
    authenticate.mockResolvedValue({ status })
    await expect(provider.checkIn(account(), context)).resolves.toMatchObject({
      status: "failed",
      reasonCode: "upstream_error",
    })
  })
  it("treats authentication without optional evidence as an uncertain check-in", async () => {
    const { provider, authenticate } = setup()
    authenticate.mockResolvedValue({ status: "authenticated", identity: "1" })
    await expect(provider.checkIn(account(), context)).resolves.toMatchObject({
      status: "uncertain",
      reasonCode: "checkin_unconfirmed",
    })
  })
  it("reports required browser interaction", async () => {
    const { provider, authenticate } = setup()
    authenticate.mockResolvedValue({
      status: BROWSER_OAUTH_STATUS.InteractionRequired,
    })
    await expect(provider.checkIn(account(), context)).resolves.toMatchObject({
      status: "failed",
      reasonCode: "authentication_required",
    })
  })

  it("reports a session busy with another login without claiming it expired", async () => {
    const { provider, authenticate } = setup()
    authenticate.mockResolvedValue({
      status: BROWSER_OAUTH_STATUS.SessionBusy,
    })
    const result = await provider.checkIn(account(), context)
    expect(result).toMatchObject({
      status: "failed",
      reasonCode: "session_busy",
      messageKey: "autoCheckin:providerFallback.sessionBusy",
    })
  })

  it.each(["Agent Router", "agent router", "AgentRouter", "Agent Router Pro"])(
    "discovers the deployment with system_name %s without requiring OAuth flags",
    async (system_name) => {
      const { provider, fetchStatus } = setup()
      fetchStatus.mockResolvedValue({
        success: true,
        data: { system_name },
      })
      await expect(
        provider.detect!({ account: account(), observedAt: 123 }),
      ).resolves.toMatchObject({ outcome: "matched" })
    },
  )

  it.each(["New API", "One API", "Router", "Agent", "", undefined])(
    "rejects discovery when system_name is %s",
    async (system_name) => {
      const { provider, fetchStatus } = setup()
      fetchStatus.mockResolvedValue({
        success: true,
        data: { system_name },
      })
      await expect(
        provider.detect!({ account: account(), observedAt: 123 }),
      ).resolves.toMatchObject({ outcome: "unsupported" })
    },
  )

  it("rejects discovery when status request fails", async () => {
    const { provider, fetchStatus } = setup()
    fetchStatus.mockResolvedValue({
      success: false,
      data: { system_name: "Agent Router" },
    })
    await expect(
      provider.detect!({ account: account(), observedAt: 123 }),
    ).resolves.toMatchObject({ outcome: "unsupported" })
  })

  it.each([
    "https://other.example",
    "http://agentrouter.org",
    "https://agentrouter.org.attacker.example",
    "https://agentrouter.org:444",
    "http://ps.air-outer.com",
    "https://ps.air-outer.com.attacker.example",
    "https://ps.air-outer.com:444",
  ])("rejects %s before requests or login", async (site_url) => {
    const { provider, authenticate, fetchStatus } = setup()
    const saved = { ...account(), site_url }
    await expect(
      provider.detect!({ account: saved, observedAt: 123 }),
    ).resolves.toMatchObject({ outcome: "unsupported" })
    await expect(provider.checkIn(saved, context)).resolves.toMatchObject({
      status: "failed",
    })
    expect(authenticate).not.toHaveBeenCalled()
    expect(fetchStatus).not.toHaveBeenCalled()
  })
  it("accepts known mirror ps.air-outer.com for detection and check-in", async () => {
    const { provider, authenticate, fetchStatus } = setup()
    const saved = { ...account(), site_url: "https://ps.air-outer.com" }
    await expect(
      provider.detect!({ account: saved, observedAt: 123 }),
    ).resolves.toMatchObject({ outcome: "matched" })
    await expect(provider.checkIn(saved, context)).resolves.toMatchObject({
      status: "success",
    })
    expect(fetchStatus).toHaveBeenCalled()
    expect(authenticate).toHaveBeenCalledWith(
      expect.objectContaining({
        account: saved,
      }),
    )
  })
  it("requires an account identity", async () => {
    const { provider, authenticate } = setup()
    const saved = account()
    saved.account_info.id = ""
    expect(provider.getReadiness(saved)).toMatchObject({ ready: false })
    await expect(provider.checkIn(saved, context)).resolves.toMatchObject({
      status: "failed",
    })
    expect(authenticate).not.toHaveBeenCalled()
  })
  it("wires public discovery and login without forwarding saved credentials", async () => {
    const saved = account()
    liveDependencies.status.mockResolvedValue({
      success: true,
      data: { system_name: "Agent Router", github_oauth: true },
    })
    expect(agentRouterProvider.getReadiness(saved)).toEqual({ ready: true })
    await expect(
      agentRouterProvider.detect!({ account: saved, observedAt: 123 }),
    ).resolves.toMatchObject({ outcome: "matched" })
    expect(liveDependencies.status).toHaveBeenCalledWith(
      {
        baseUrl: saved.site_url,
        auth: { authType: AuthTypeEnum.None },
        directRequestReason: API_DIRECT_REQUEST_REASONS.Passive,
      },
      undefined,
    )
    liveDependencies.login.mockResolvedValue({
      status: BROWSER_OAUTH_STATUS.Authenticated,
      identity: saved.account_info.id,
      evidence: { checkedIn: true },
    })
    await expect(
      agentRouterProvider.checkIn(saved, context),
    ).resolves.toMatchObject({ status: "success" })
    expect(liveDependencies.login).toHaveBeenCalledWith(
      expect.objectContaining({
        account: saved,
        methodId: "github",
        requestId: expect.any(String),
      }),
    )
  })
})

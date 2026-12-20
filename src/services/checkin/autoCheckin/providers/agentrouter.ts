import { ACCOUNT_LOGIN_METHODS } from "~/constants/accountLogin"
import {
  BROWSER_LOGIN_FAILURE_REASONS,
  BROWSER_LOGIN_SESSION_MODES,
  type BrowserLoginFailureReason,
} from "~/constants/browserLogin"
import { BROWSER_OAUTH_STATUS } from "~/constants/browserOAuth"
import {
  CHECK_IN_METHOD_DETECTION_EVIDENCE_SOURCES,
  CHECK_IN_METHOD_DETECTION_OUTCOMES,
  CHECK_IN_PROVIDER_READINESS_REASONS,
} from "~/constants/checkIn"
import { RuntimeActionIds } from "~/constants/runtimeActions"
import { SITE_TYPES } from "~/constants/siteType"
import { loginAccount } from "~/services/accountLogin"
import { resolveAccountLogin } from "~/services/accountLogin/configCodec"
import { normalizePasswordCredentials } from "~/services/accountLogin/passwordCredentials"
import {
  isAgentRouterAccount,
  isAgentRouterLoginUrl,
  isAgentRouterSystemName,
} from "~/services/accountLogin/providers/agentrouter/config"
import { accountMutations } from "~/services/accounts/accountStorage/accountMutations"
import { accountQueries } from "~/services/accounts/accountStorage/accountQueries"
import {
  isSameRemoteAccountEndpoint,
  normalizeAccountIdentity,
} from "~/services/accounts/identity/accountIdentity"
import type { CheckInAccountSync } from "~/services/accounts/syncedProfile"
import type {
  AccountAuthenticatedSession,
  AccountLoginResult,
} from "~/services/apiAdapters/contracts/accountLogin"
import {
  fetchAgentRouterPublicStatus,
  type AgentRouterPublicStatusEnvelope,
} from "~/services/apiService/agentrouter/status"
import {
  readAgentRouterFields,
  readAgentRouterIncomeSnapshot,
  readAgentRouterModels,
} from "~/services/apiService/newApiFamily/oauth/agentRouterSnapshot"
import { newApiFinancialAmount } from "~/services/apiService/newApiFamily/quotaAsset"
import { runAbortableTask } from "~/services/apiTransport/abortableTask"
import { API_DIRECT_REQUEST_REASONS } from "~/services/apiTransport/type"
import {
  CHECK_IN_CONFIRMATION_KINDS,
  withCheckInConfirmation,
} from "~/services/checkin/autoCheckin/confirmation"
import {
  AUTO_CHECKIN_PROVIDER_FALLBACK_MESSAGE_KEYS,
  createTerminalFailureResult,
} from "~/services/checkin/autoCheckin/providers/shared"
import { userPreferences } from "~/services/preferences/userPreferences"
import type { SiteAccount } from "~/types"
import { AuthTypeEnum } from "~/types/auth"
import {
  AUTO_CHECKIN_SKIP_REASON,
  CHECKIN_RESULT_STATUS,
  getAutoCheckinSkipReasonTranslationKey,
  type AutoCheckinSkipReason,
} from "~/types/autoCheckin"
import { safeRandomUUID } from "~/utils/core/identifier"
import { isRecord } from "~/utils/core/object"

import type {
  AutoCheckinProvider,
  AutoCheckinProviderDetectResult,
  AutoCheckinProviderReadContext,
} from "./contracts"
import type { AutoCheckinProviderOutcome } from "./types"

interface Dependencies {
  shouldSyncTodayIncome(): Promise<boolean>
  readAccountBaseline(id: string): Promise<SiteAccount | null>
  saveSnapshot(snapshot: CheckInAccountSync): Promise<unknown>
  loginAccount: typeof loginAccount
  fetchStatus(
    context: AutoCheckinProviderReadContext,
  ): Promise<AgentRouterPublicStatusEnvelope>
  createRequestId(): string
}

/** 在读取资料前固定归属日，避免跨午夜改变签到记录。 */
function confirmedCheckIn(account: SiteAccount) {
  const confirmedAt = Date.now()
  return withCheckInConfirmation(
    account,
    {
      status: CHECKIN_RESULT_STATUS.SUCCESS,
      messageKey: AUTO_CHECKIN_PROVIDER_FALLBACK_MESSAGE_KEYS.checkinSuccessful,
      skipPostCheckInRefresh: true,
    },
    { kind: CHECK_IN_CONFIRMATION_KINDS.Response, completedAt: confirmedAt },
    confirmedAt,
  )
}

/** 消息回复是跨上下文输入，必须复核站点和远端用户。 */
async function readSnapshotPart(
  session: AccountAuthenticatedSession,
  part: "self" | "models" | "income",
  target: { origin: string; userId: string },
  bounds?: { startTimestamp: number; endTimestamp: number },
) {
  const raw = await runAbortableTask(
    () =>
      session.observeSubmittedAction(
        RuntimeActionIds.ContentReadAgentRouterAccountSnapshot,
        {
          part,
          ...bounds,
          expectedOrigin: target.origin,
          expectedUserId: target.userId,
        },
      ),
    {
      signals: [session.abortSignal],
      timeoutMs: { self: 8000, models: 9000, income: 13_000 }[part],
    },
  ).catch(() => undefined)
  return isRecord(raw) &&
    raw.success === true &&
    raw.origin === target.origin &&
    raw.userId === target.userId
    ? raw
    : undefined
}

/** 以本地日历计算下一次午夜，覆盖夏令时切换日。 */
function checkInDay(confirmedAt: number) {
  const day = new Date(confirmedAt)
  const windowStartMs = day.setHours(0, 0, 0, 0)
  const windowEndMs = day.setHours(24, 0, 0, 0)
  return {
    windowStartMs,
    windowEndMs,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  }
}

/** 先核对收支偏好，再在原会话中读取确认日的汇总。 */
async function readOptionalIncome(
  deps: Dependencies,
  session: AccountAuthenticatedSession,
  target: { origin: string; userId: string },
  day: ReturnType<typeof checkInDay>,
) {
  try {
    if (!(await deps.shouldSyncTodayIncome())) return
    const response = await readSnapshotPart(session, "income", target, {
      startTimestamp: day.windowStartMs / 1000,
      endTimestamp: day.windowEndMs / 1000 - 1,
    })
    const observedAt = Date.now()
    const income = readAgentRouterIncomeSnapshot(response?.income)
    if (income) return { ...income, ...day, observedAt }
  } catch {
    // 收入是独立的可选观测，失败不影响已验证的资料和签到回执。
    return undefined
  }
}

/** 仅身份校验成功时不更新资料时间，零值和空模型列表仍是有效观测。 */
async function readAccountSnapshot(
  session: AccountAuthenticatedSession,
  target: { origin: string; userId: string },
  baseline: SiteAccount,
  deps: Dependencies,
  day: ReturnType<typeof checkInDay>,
): Promise<CheckInAccountSync | undefined> {
  const reply = await readSnapshotPart(session, "self", target)
  if (!reply) return
  const fields = readAgentRouterFields(reply)
  const observedAt = Date.now()
  const models = await readSnapshotPart(session, "models", target)
  const availableModels = readAgentRouterModels(models?.models)
  const todayIncome = await readOptionalIncome(deps, session, target, day)
  if (
    !todayIncome &&
    availableModels === undefined &&
    Object.values(fields).every((value) => value === undefined)
  )
    return
  return {
    origin: target.origin,
    userId: target.userId,
    site_type: baseline.site_type,
    accountId: baseline.id,
    expectedGeneration: baseline.balanceRefreshGeneration,
    observedAt,
    quota: fields.quota,
    lifetimeUsedUsd: newApiFinancialAmount(
      fields.used_quota,
      target.origin,
      SITE_TYPES.NEW_API,
    ).value,
    lifetimeRequestCount: fields.request_count,
    userGroup: fields.group,
    availableModels,
    todayIncome,
  }
}

/** 回调在会话内读取，最终登录结果通过校验后才持久化。 */
function prepareSync(deps: Dependencies, account: SiteAccount, userId: string) {
  const target = {
    origin: new URL(account.site_url).origin,
    userId,
    site_type: account.site_type,
  }
  let confirmed: ReturnType<typeof confirmedCheckIn> | undefined
  let snapshot: CheckInAccountSync | undefined
  return {
    async observe(session: AccountAuthenticatedSession, result: VerifiedLogin) {
      if (!matchesConfirmation(result, userId)) return
      confirmed = confirmedCheckIn(account)
      const day = checkInDay(confirmed.confirmation.observedAt)
      const baseline = await deps.readAccountBaseline(account.id)
      if (
        !baseline ||
        baseline.disabled ||
        !isSameRemoteAccountEndpoint(baseline, target)
      )
        return
      snapshot = await readAccountSnapshot(session, target, baseline, deps, day)
    },
    async finish() {
      const outcome = confirmed ?? confirmedCheckIn(account)
      if (snapshot) await deps.saveSnapshot(snapshot).catch(() => undefined)
      return outcome
    },
  }
}

/** 登录回执与回调都必须证明同一账号已经签到。 */
function matchesConfirmation(result: VerifiedLogin, userId: string) {
  return (
    result.evidence?.checkedIn === true &&
    normalizeAccountIdentity(result.identity) === userId
  )
}

type VerifiedLogin = Extract<
  AccountLoginResult,
  { status: typeof BROWSER_OAUTH_STATUS.Authenticated }
>

const loginFailureReasons: Partial<
  Record<BrowserLoginFailureReason, AutoCheckinSkipReason>
> = {
  [BROWSER_LOGIN_FAILURE_REASONS.VerificationRequired]:
    AUTO_CHECKIN_SKIP_REASON.MANUAL_VERIFICATION_REQUIRED,
  [BROWSER_LOGIN_FAILURE_REASONS.NetworkError]:
    AUTO_CHECKIN_SKIP_REASON.NETWORK_ERROR,
  [BROWSER_LOGIN_FAILURE_REASONS.InvalidResponse]:
    AUTO_CHECKIN_SKIP_REASON.SOURCE_UNAVAILABLE,
  [BROWSER_LOGIN_FAILURE_REASONS.PageUnavailable]:
    AUTO_CHECKIN_SKIP_REASON.SOURCE_UNAVAILABLE,
}

/** 不确定的回执仍需保留验证挑战等不可重试原因。 */
function uncertainResult(
  reasonCode: AutoCheckinSkipReason = AUTO_CHECKIN_SKIP_REASON.CHECKIN_UNCONFIRMED,
): AutoCheckinProviderOutcome {
  return {
    status: CHECKIN_RESULT_STATUS.UNCERTAIN,
    reasonCode,
    messageKey: getAutoCheckinSkipReasonTranslationKey(reasonCode),
  }
}

/** 会话占用发生在登录前，不能归为凭据失效。 */
function loginFailure(
  result: Exclude<AccountLoginResult, VerifiedLogin>,
): AutoCheckinProviderOutcome {
  const failureReason = result.reason && loginFailureReasons[result.reason]
  if (result.status === BROWSER_OAUTH_STATUS.Uncertain)
    return uncertainResult(failureReason)
  if (result.status === BROWSER_OAUTH_STATUS.SessionBusy) {
    return {
      status: CHECKIN_RESULT_STATUS.FAILED,
      reasonCode: AUTO_CHECKIN_SKIP_REASON.SESSION_BUSY,
      messageKey: AUTO_CHECKIN_PROVIDER_FALLBACK_MESSAGE_KEYS.sessionBusy,
    }
  }

  if (failureReason)
    return createTerminalFailureResult({ reasonCode: failureReason })
  if (result.status === BROWSER_OAUTH_STATUS.InteractionRequired) {
    return createTerminalFailureResult({
      reasonCode: AUTO_CHECKIN_SKIP_REASON.AUTHENTICATION_REQUIRED,
    })
  }
  return {
    status: CHECKIN_RESULT_STATUS.FAILED,
    reasonCode: AUTO_CHECKIN_SKIP_REASON.UPSTREAM_ERROR,
    messageKey:
      result.reason === BROWSER_LOGIN_FAILURE_REASONS.OAuthPreparationFailed
        ? AUTO_CHECKIN_PROVIDER_FALLBACK_MESSAGE_KEYS.oauthPreparationFailed
        : AUTO_CHECKIN_PROVIDER_FALLBACK_MESSAGE_KEYS.checkinFailed,
  }
}

/** 只使用账号明确选择的登录方式，避免自动选中另一个身份。 */
async function loginForCheckIn(
  deps: Dependencies,
  account: SiteAccount,
  userId: string,
): Promise<AutoCheckinProviderOutcome> {
  const login = resolveAccountLogin(account)
  const provider = login?.methodId
  if (!provider) {
    return {
      status: CHECKIN_RESULT_STATUS.FAILED,
      reasonCode: AUTO_CHECKIN_SKIP_REASON.LOGIN_PROVIDER_REQUIRED,
      messageKey:
        AUTO_CHECKIN_PROVIDER_FALLBACK_MESSAGE_KEYS.loginProviderRequired,
    }
  }

  if (
    provider === ACCOUNT_LOGIN_METHODS.Password &&
    !normalizePasswordCredentials(login.credentials)
  ) {
    return createTerminalFailureResult({
      reasonCode: AUTO_CHECKIN_SKIP_REASON.AUTHENTICATION_REQUIRED,
    })
  }

  const sync = prepareSync(deps, account, userId)
  const result = await deps.loginAccount({
    onAuthenticated: sync.observe,
    bestEffortOnAuthenticated: true,
    account,
    methodId: provider,
    requestId: deps.createRequestId(),
    sessionMode: BROWSER_LOGIN_SESSION_MODES.Fresh,
    // Check-in uses the browser's existing identity, even when started
    // from a visible UI. Interactive sign-in belongs to the login flow.
    attended: false,
  })
  if (result.status !== BROWSER_OAUTH_STATUS.Authenticated)
    return loginFailure(result)
  return matchesConfirmation(result, userId) ? sync.finish() : uncertainResult()
}

/** 只对已知部署发起探测，避免接触无关站点。 */
async function detectAgentRouter(
  deps: Dependencies,
  context: AutoCheckinProviderReadContext,
): Promise<AutoCheckinProviderDetectResult> {
  const url = context.account?.site_url ?? context.request?.baseUrl
  let matched = false
  if (isAgentRouterLoginUrl(url)) {
    const status = await deps.fetchStatus(context)
    matched =
      status.success === true &&
      isAgentRouterSystemName(status.data?.system_name)
  }
  return {
    outcome: matched
      ? CHECK_IN_METHOD_DETECTION_OUTCOMES.Matched
      : CHECK_IN_METHOD_DETECTION_OUTCOMES.Unsupported,
    evidence: {
      source: CHECK_IN_METHOD_DETECTION_EVIDENCE_SOURCES.Probe,
      observedAt: context.observedAt,
    },
  }
}

/** 账号身份和站点均匹配时才允许启动登录。 */
export function createAgentRouterProvider(
  deps: Dependencies,
): AutoCheckinProvider {
  return {
    getReadiness(account) {
      return account.account_info?.id && isAgentRouterAccount(account)
        ? { ready: true }
        : {
            ready: false,
            reason: CHECK_IN_PROVIDER_READINESS_REASONS.AccountDataMissing,
          }
    },
    detect: (context) => detectAgentRouter(deps, context),
    async checkIn(account) {
      const userId = normalizeAccountIdentity(account.account_info.id)
      if (
        !("site_type" in account) ||
        !userId ||
        !isAgentRouterAccount(account)
      ) {
        return {
          status: CHECKIN_RESULT_STATUS.FAILED,
          reasonCode: AUTO_CHECKIN_SKIP_REASON.UPSTREAM_ERROR,
          messageKey: AUTO_CHECKIN_PROVIDER_FALLBACK_MESSAGE_KEYS.checkinFailed,
        }
      }
      return loginForCheckIn(deps, account, userId)
    },
  }
}

export const agentRouterProvider = createAgentRouterProvider({
  async shouldSyncTodayIncome() {
    try {
      const prefs = await userPreferences.getPreferencesStrict()
      return prefs.showTodayCashflow ?? true
    } catch {
      return false
    }
  },
  readAccountBaseline: (id) => accountQueries.getAccountById(id),
  saveSnapshot: (snapshot) =>
    accountMutations.updateAccountFromCheckInSync(snapshot),
  loginAccount,
  fetchStatus: async (context) =>
    await fetchAgentRouterPublicStatus(
      {
        directRequestReason: API_DIRECT_REQUEST_REASONS.Passive,
        baseUrl: context.account?.site_url ?? context.request!.baseUrl,
        auth: { authType: AuthTypeEnum.None },
      },
      context.signal,
    ),
  createRequestId: () => safeRandomUUID("agentrouter-login-checkin"),
})

import { ACCOUNT_LOGIN_METHODS } from "~/constants/accountLogin"
import {
  BROWSER_LOGIN_FAILURE_REASONS,
  BROWSER_LOGIN_SESSION_KEYS,
  BROWSER_LOGIN_STATUS,
} from "~/constants/browserLogin"
import { RuntimeActionIds } from "~/constants/runtimeActions"
import { SITE_TYPES } from "~/constants/siteType"
import { TURNSTILE_MANUAL_WAIT_MS } from "~/constants/turnstile"
import { normalizePasswordCredentials } from "~/services/accountLogin/passwordCredentials"
import type {
  AccountLoginCredential,
  AccountLoginRequest,
  AccountLoginResult,
} from "~/services/apiAdapters/contracts/accountLogin"
import { fetchSub2ApiPublicSettings } from "~/services/apiService/sub2api/account/publicSettings"
import {
  discoverSub2ApiPanelProof,
  hasSub2ApiPanelProof,
} from "~/services/apiService/sub2api/auth/panelProofCapability"
import { requiresSub2ApiPasswordVerification } from "~/services/apiService/sub2api/auth/passwordSettings"
import {
  normalizeSub2ApiLoginIdentity,
  parseSub2ApiUserIdentity,
} from "~/services/apiService/sub2api/parsing"
import {
  SUB2API_AUTH_LOGIN_ENDPOINT,
  SUB2API_AUTH_ME_ENDPOINT,
} from "~/services/apiService/sub2api/type"
import { API_ERROR_CODES, ApiError } from "~/services/apiTransport/errors"
import { fetchApiResponse } from "~/services/apiTransport/request"
import {
  API_DIRECT_REQUEST_REASONS,
  type ApiServiceRequest,
  type ApiTransportResponse,
} from "~/services/apiTransport/type"
import {
  createBrowserLoginContext,
  type BrowserLoginSession,
} from "~/services/browserLogin/browserLogin"
import { AuthTypeEnum } from "~/types"
import type { AccountPasswordCredentials } from "~/types/accountLogin"
import {
  TEMP_WINDOW_TURNSTILE_STATUSES,
  type TempWindowTurnstileStatus,
} from "~/types/tempWindowFetch"
import { isAllowedIncognitoAccess } from "~/utils/browser/runtime"
import { getTab } from "~/utils/browser/tabs"
import { isRecord } from "~/utils/core/object"
import { trimToNull } from "~/utils/core/string"
import { t } from "~/utils/i18n/core"

import { discardSub2ApiLoginCredential } from "./credentialCleanup"
import {
  getSub2ApiLoginPolicy,
  isSupportedSub2ApiLoginOriginUrl,
} from "./loginPolicy"
import {
  fetchSub2ApiLocalPasswordVerification,
  Sub2ApiPasswordVerificationError,
} from "./passwordVerification"

/** Requires both HTTP success and a successful Sub2API envelope. */
function readSuccessfulAuthData(response: ApiTransportResponse<unknown>) {
  const body = response.body
  if (response.ok && isRecord(body) && body.code === 0 && isRecord(body.data))
    return body.data
}

type PasswordResult = AccountLoginResult & {
  username?: string
  siteName?: string
}

type PasswordAttempt = {
  transport: ApiServiceRequest
  credentials: AccountPasswordCredentials
  expectedIdentity: string | null
  issued?: AccountLoginCredential
  hasPanelProof: boolean
  submitted: boolean
}

const verificationRequired = (message?: string) =>
  ({
    status: BROWSER_LOGIN_STATUS.InteractionRequired,
    reason: BROWSER_LOGIN_FAILURE_REASONS.VerificationRequired,
    ...(message ? { message } : {}),
  }) as const

const onlyTurnstile = (settings: Record<string, unknown>) =>
  settings.turnstile_enabled === true &&
  settings.tencent_captcha_enabled !== true &&
  settings.aliyun_captcha_enabled !== true

/** 在核验之前登记令牌对，后续拒绝或中断时仍可撤销。 */
function readIssuedCredential(
  data: Record<string, unknown>,
  attempt: PasswordAttempt,
) {
  const accessToken = trimToNull(data.access_token)
  const refreshToken = trimToNull(data.refresh_token)
  if (!accessToken || !refreshToken) return
  attempt.issued = { accessToken, sub2apiAuth: { refreshToken } }
  const seconds = data.expires_in
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0)
    return
  const tokenExpiresAt = Date.now() + seconds * 1000
  if (!Number.isFinite(tokenExpiresAt)) return
  const credential = {
    accessToken,
    sub2apiAuth: { refreshToken, tokenExpiresAt },
  }
  attempt.issued = credential
  return credential
}

const matchesExpectedIdentity = (attempt: PasswordAttempt, identity: string) =>
  attempt.expectedIdentity === null || identity === attempt.expectedIdentity

/** 只信任新令牌在同一站点读到的身份，不能用浏览器当前账号补全。 */
async function verifyPasswordSession(
  attempt: PasswordAttempt,
  data: Record<string, unknown>,
  siteName?: string,
): Promise<PasswordResult> {
  const credential = readIssuedCredential(data, attempt)
  if (data.requires_2fa === true)
    return verificationRequired(
      t("messages:errors.api.browserProofSecondFactorRequired"),
    )
  if (!credential || !isRecord(data.user))
    return { status: BROWSER_LOGIN_STATUS.Uncertain }
  const identity = normalizeSub2ApiLoginIdentity(data.user.id)
  if (!identity || !matchesExpectedIdentity(attempt, identity))
    return { status: BROWSER_LOGIN_STATUS.IdentityMismatch }
  const selfData = await readAuthenticatedUser(
    attempt.transport,
    credential.accessToken,
  )
  if (!selfData) return { status: BROWSER_LOGIN_STATUS.Uncertain }
  if (normalizeSub2ApiLoginIdentity(selfData.id) !== identity)
    return { status: BROWSER_LOGIN_STATUS.IdentityMismatch }
  const result = {
    status: BROWSER_LOGIN_STATUS.Authenticated,
    identity,
    credential,
    evidence: { credentialIssued: true },
  } as const
  if (attempt.expectedIdentity) return result
  return { ...result, ...verifiedProfile(selfData, siteName) }
}

/** 仅回填权威资料，防止超大数字 ID 在解析时丢失精度。 */
function verifiedProfile(data: Record<string, unknown>, siteName?: string) {
  const profile = parseSub2ApiUserIdentity(data)
  if (String(profile.userId) !== normalizeSub2ApiLoginIdentity(data.id))
    throw new Error(t("messages:errors.api.invalidResponseFormat"))
  return {
    identity: String(profile.userId),
    username: profile.username,
    ...(siteName ? { siteName } : {}),
  }
}

/** 不跟随重定向，避免把新签发的令牌带到其他站点。 */
async function readAuthenticatedUser(
  transport: ApiServiceRequest,
  accessToken: string,
) {
  transport.abortSignal?.throwIfAborted()
  const response = await fetchApiResponse(
    { ...transport, auth: { authType: AuthTypeEnum.AccessToken, accessToken } },
    {
      endpoint: SUB2API_AUTH_ME_ENDPOINT,
      options: { credentials: "omit", redirect: "error" },
    },
  )
  transport.abortSignal?.throwIfAborted()
  return readSuccessfulAuthData(response)
}

/** 以实际发出请求为界区分提交前失败和提交后结果不确定。 */
async function submitPassword(
  attempt: PasswordAttempt,
  verificationToken?: string,
  siteName?: string,
): Promise<PasswordResult> {
  const { transport, credentials } = attempt
  transport.abortSignal?.throwIfAborted()
  const response = await fetchApiResponse(
    {
      ...transport,
      observer: {
        onDispatch: () => {
          attempt.submitted = true
        },
        onResponse: () => {},
      },
    },
    {
      endpoint: SUB2API_AUTH_LOGIN_ENDPOINT,
      options: {
        method: "POST",
        body: JSON.stringify({
          email: credentials.username,
          password: credentials.password,
          ...(verificationToken ? { turnstile_token: verificationToken } : {}),
        }),
        credentials: "omit",
        redirect: "error",
      },
    },
  )
  const data = readSuccessfulAuthData(response)
  if (!data)
    return {
      status:
        response.status >= 500
          ? BROWSER_LOGIN_STATUS.Uncertain
          : BROWSER_LOGIN_STATUS.Failed,
    }
  return verifyPasswordSession(attempt, data, siteName)
}

/** 只向验证页请求令牌，账号密码始终留在扩展内。 */
async function readTurnstileToken(
  session: BrowserLoginSession,
  requestId: string,
) {
  await session.assertOrigin()
  const verification = await session.sendSiteAction<{
    success?: boolean
    status?: TempWindowTurnstileStatus
    token?: string
  }>(RuntimeActionIds.ContentWaitForTurnstileToken, {
    requestId,
    timeoutMs: TURNSTILE_MANUAL_WAIT_MS,
    expectTurnstile: true,
  })
  if (
    verification.success !== true ||
    verification.status !== TEMP_WINDOW_TURNSTILE_STATUSES.TokenObtained
  )
    return null
  await session.assertOrigin()
  return trimToNull(verification.token)
}

/** 已有账号在验证后重新核对公开设置，避免沿用过期的验证条件。 */
async function submitAfterVerification(
  attempt: PasswordAttempt,
  token: string,
  signal?: AbortSignal,
  siteName?: string,
) {
  attempt.transport = {
    ...attempt.transport,
    abortSignal: signal ?? attempt.transport.abortSignal,
  }
  if (
    attempt.expectedIdentity &&
    !(await fetchSub2ApiPublicSettings(attempt.transport))
  )
    return { status: BROWSER_LOGIN_STATUS.Failed } as const
  return submitPassword(attempt, token, siteName)
}

/** 账号创建禁止使用常规窗口，排队后还要复核实际标签页。 */
async function verifyTurnstile(
  request: AccountLoginRequest,
  attempt: PasswordAttempt,
  siteName?: string,
): Promise<PasswordResult> {
  let pending: Promise<PasswordResult> | undefined
  const context = createBrowserLoginContext<{ credentialIssued: boolean }>({
    id: "sub2api-background-password-verification",
    concurrencyKey: BROWSER_LOGIN_SESSION_KEYS.Sub2Api,
    displayName: "Sub2API",
    loginPath: "/login",
    preferIncognito: true,
    clearEvidenceAction: RuntimeActionIds.ContentClearSub2ApiPasswordLogin,
    captureCredential: async () => attempt.issued ?? null,
    async execute(session) {
      if (
        !attempt.expectedIdentity &&
        (await getTab(session.tabId)).incognito !== true
      )
        return verificationRequired()
      const token = await readTurnstileToken(session, request.requestId)
      if (!token) return verificationRequired()
      pending = submitAfterVerification(
        attempt,
        token,
        session.abortSignal,
        siteName,
      )
      const result = await pending
      if (result.status !== BROWSER_LOGIN_STATUS.Authenticated) return result
      return { ...result, evidence: { credentialIssued: true } }
    },
  })
  const result = await context.authenticate({
    origin: new URL(attempt.transport.baseUrl).origin,
    expectedIdentity: attempt.expectedIdentity ?? undefined,
    requestId: request.requestId,
    captureCredential: true,
    attended: true,
    abortSignal: request.abortSignal,
  })
  // 窗口关闭可能早于后台响应，等待已提交的操作交出待撤销的凭据。
  await pending
  if (result.status === BROWSER_LOGIN_STATUS.Cancelled)
    return cancellationResult(attempt)
  return result
}

/** 既有账号只在面板签名或本地验证明确匹配时提交密码。 */
async function loginKnownIdentity(
  request: AccountLoginRequest,
  attempt: PasswordAttempt,
): Promise<AccountLoginResult | null> {
  const { transport } = attempt
  attempt.hasPanelProof = await hasSub2ApiPanelProof(transport.baseUrl)
  const settings = await fetchSub2ApiPublicSettings(transport)
  if (!settings) return null
  attempt.hasPanelProof ||= await discoverSub2ApiPanelProof(
    transport.baseUrl,
    transport.abortSignal,
  )
  if (onlyTurnstile(settings)) {
    const localToken = await fetchSub2ApiLocalPasswordVerification(transport)
    if (localToken) return submitPassword(attempt, localToken)
  }
  if (!attempt.hasPanelProof) return null
  if (!requiresSub2ApiPasswordVerification(settings))
    return submitPassword(attempt)
  if (request.attended === false) return verificationRequired()
  return onlyTurnstile(settings) ? verifyTurnstile(request, attempt) : null
}

/** 建号不依赖面板签名，协议同意和非 Turnstile 验证必须留给用户。 */
async function discoverPasswordIdentity(
  request: AccountLoginRequest,
  attempt: PasswordAttempt,
): Promise<PasswordResult> {
  const settings: unknown = await fetchSub2ApiPublicSettings(attempt.transport)
  if (!isRecord(settings)) return { status: BROWSER_LOGIN_STATUS.Failed }
  if (settings.login_agreement_enabled === true) return verificationRequired()
  const siteName = trimToNull(settings.site_name) ?? undefined
  if (!requiresSub2ApiPasswordVerification(settings))
    return submitPassword(attempt, undefined, siteName)
  if (!onlyTurnstile(settings) || request.attended === false)
    return verificationRequired()
  if ((await isAllowedIncognitoAccess()) !== true)
    return verificationRequired(
      t("messages:background.incognitoAccessRequired"),
    )
  return verifyTurnstile(request, attempt, siteName)
}

const cancellationResult = (attempt: PasswordAttempt) =>
  ({
    status:
      attempt.submitted && !attempt.issued
        ? BROWSER_LOGIN_STATUS.Uncertain
        : BROWSER_LOGIN_STATUS.Cancelled,
  }) as const

/** 只有未提交的既有账号请求可以交回原生登录。 */
async function transportFailure(
  attempt: PasswordAttempt,
  challenge?: ApiError,
): Promise<AccountLoginResult | null> {
  const { transport, expectedIdentity, submitted } = attempt
  if (transport.abortSignal?.aborted) return cancellationResult(attempt)
  if (submitted) return { status: BROWSER_LOGIN_STATUS.Uncertain }
  if (
    expectedIdentity &&
    !attempt.hasPanelProof &&
    !(await hasSub2ApiPanelProof(transport.baseUrl))
  )
    return null
  return challenge
    ? verificationRequired(challenge.message)
    : { status: BROWSER_LOGIN_STATUS.Failed }
}

/** 保留已识别的验证和签名错误，避免触发页面重试。 */
async function passwordFailure(
  attempt: PasswordAttempt,
  error: unknown,
): Promise<AccountLoginResult | null> {
  if (error instanceof Sub2ApiPasswordVerificationError)
    return verificationRequired(error.message)
  if (error instanceof ApiError) {
    if (error.code === API_ERROR_CODES.REQUEST_PROOF_INVALID)
      return { status: BROWSER_LOGIN_STATUS.Failed, message: error.message }
    if (error.code === API_ERROR_CODES.ROBOT_CHALLENGE)
      return attempt.expectedIdentity
        ? transportFailure(attempt, error)
        : verificationRequired(error.message)
  }
  return transportFailure(attempt)
}

/** 只有调用方接收成功的结果才能取得新会话的所有权。 */
async function runPasswordAttempt(
  request: AccountLoginRequest,
  credentials: AccountPasswordCredentials,
  expectedIdentity: string | null,
) {
  const attempt: PasswordAttempt = {
    transport: {
      siteType: SITE_TYPES.SUB2API,
      baseUrl: request.account.site_url,
      auth: { authType: AuthTypeEnum.None },
      directRequestReason: API_DIRECT_REQUEST_REASONS.ProviderProtocol,
      abortSignal: request.abortSignal,
    },
    credentials,
    expectedIdentity,
    submitted: false,
    hasPanelProof: false,
  }
  let result: PasswordResult | null
  try {
    request.abortSignal?.throwIfAborted()
    result = expectedIdentity
      ? await loginKnownIdentity(request, attempt)
      : await discoverPasswordIdentity(request, attempt)
    request.abortSignal?.throwIfAborted()
  } catch (error) {
    result = await passwordFailure(attempt, error)
  }
  if (attempt.issued && result?.status !== BROWSER_LOGIN_STATUS.Authenticated) {
    try {
      await discardSub2ApiLoginCredential(
        attempt.transport.baseUrl,
        attempt.issued,
      )
    } catch {
      return {
        status: BROWSER_LOGIN_STATUS.Uncertain,
        message: t("messages:errors.api.browserLoginCleanupUnconfirmed"),
      } as const
    }
  }
  return result
}

/** 已有账号必须绑定预期身份，不能通过缺失 ID 进入建号流程。 */
export async function loginSub2ApiBackgroundPassword(
  request: AccountLoginRequest,
  credentials: AccountPasswordCredentials,
): Promise<AccountLoginResult | null> {
  const expectedIdentity = normalizeSub2ApiLoginIdentity(
    request.account.account_info.id,
  )
  if (!expectedIdentity) return { status: BROWSER_LOGIN_STATUS.Failed }
  return runPasswordAttempt(request, credentials, expectedIdentity)
}

/** 不允许借建号接口切换已有账号的身份或登录方式。 */
function isNewPasswordAccount({
  account,
  methodId,
  requestId,
}: AccountLoginRequest) {
  return (
    account.site_type === SITE_TYPES.SUB2API &&
    !account.id &&
    !String(account.account_info.id ?? "").trim() &&
    methodId === ACCOUNT_LOGIN_METHODS.Password &&
    account.login?.methodId === methodId &&
    requestId.trim()
  )
}

/** 仅供新增账号在用户明确选择邮箱密码后获取独立会话。 */
export async function acquireSub2ApiPasswordAccountSession(
  request: AccountLoginRequest,
): Promise<PasswordResult> {
  const credentials = normalizePasswordCredentials(
    request.account.login?.credentials,
  )
  if (
    !credentials ||
    !isNewPasswordAccount(request) ||
    !isSupportedSub2ApiLoginOriginUrl(request.account.site_url)
  )
    return { status: BROWSER_LOGIN_STATUS.Failed }
  if (!getSub2ApiLoginPolicy().password)
    return { status: BROWSER_LOGIN_STATUS.Unsupported }
  return (
    (await runPasswordAttempt(request, credentials, null)) ?? {
      status: BROWSER_LOGIN_STATUS.Failed,
    }
  )
}

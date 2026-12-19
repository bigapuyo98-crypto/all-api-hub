import type { TFunction } from "i18next"
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import { useTranslation } from "react-i18next"

import { BROWSER_LOGIN_STATUS } from "~/constants/browserLogin"
import { DIALOG_MODES, type DialogMode } from "~/constants/dialogModes"
import { type AccountSiteType } from "~/constants/siteType"
import { startAccountDialogAnalyticsAction } from "~/features/AccountManagement/components/AccountDialog/analytics"
import {
  buildSub2ApiAuthFromAccountDialogDraft,
  canAcquireSub2ApiSessionDraft,
  canDiscoverSub2ApiPasswordIdentity,
  getAccountDialogSitePolicy,
} from "~/features/AccountManagement/components/AccountDialog/form/sitePolicy"
import type { AccountDialogDraft } from "~/features/AccountManagement/components/AccountDialog/models"
import toast from "~/lib/notify"
import {
  ACCOUNT_BROWSER_SESSION_SOURCES,
  resolveAccountBrowserSession,
  type AccountBrowserSession,
  type ResolveAccountBrowserSessionOptions,
} from "~/services/accountBrowserSession"
import { verifyRecoveredCredential } from "~/services/accountCredentialRecovery/result"
import { loginAccount } from "~/services/accountLogin"
import {
  discardAccountLoginCredential,
  getIssuedAccountLoginCredential,
} from "~/services/accountLogin/credentialCleanup"
import { normalizeAccountIdentity } from "~/services/accounts/identity/accountIdentity"
import type { AccountLoginResult } from "~/services/apiAdapters/contracts/accountLogin"
import { normalizeSub2ApiAuth } from "~/services/apiAdapters/sub2api/auth/authSession"
import { acquireSub2ApiPasswordAccountSession } from "~/services/apiAdapters/sub2api/auth/backgroundPasswordLogin"
import {
  PRODUCT_ANALYTICS_ACTION_IDS,
  PRODUCT_ANALYTICS_ERROR_CATEGORIES,
  PRODUCT_ANALYTICS_RESULTS,
} from "~/services/productAnalytics/contracts"
import { buildActionFailureDiagnostics } from "~/services/productAnalytics/diagnostics/diagnosticsError"
import { withProtectionBypassUserCommand } from "~/services/protectionBypass/client"
import { PROTECTION_BYPASS_USER_COMMANDS } from "~/services/protectionBypass/contracts"
import type { Sub2ApiAuthConfig } from "~/types"
import { getCurrentTempWindowRequestSource } from "~/utils/browser/tempWindowRequestSource"
import { getErrorMessage } from "~/utils/core/error"
import { trimToNull } from "~/utils/core/string"
import { isHttpUrl } from "~/utils/core/urlParsing"

import {
  UNOWNED_DRAFT_CREDENTIAL_LEASE,
  useDraftCredentialOwnership,
  type DraftCredentialPersistenceLease,
} from "./useDraftCredentialOwnership"
import { useSub2ApiWebsiteSessionBinding } from "./useSub2ApiWebsiteSessionBinding"

const SUB2API_SESSION_OPERATIONS = {
  WebsiteImport: "website_import",
  ConfiguredLogin: "configured_login",
} as const

type Sub2ApiSessionOperation =
  (typeof SUB2API_SESSION_OPERATIONS)[keyof typeof SUB2API_SESSION_OPERATIONS]

/** Gives each configured-login outcome a fallback when the adapter supplies no message. */
function acquisitionFailureMessage(
  t: TFunction<"accountDialog">,
  result: AccountLoginResult,
): string | undefined {
  if (result.status === BROWSER_LOGIN_STATUS.Cancelled) return undefined
  if (result.status === BROWSER_LOGIN_STATUS.IdentityMismatch)
    return t("messages.sub2apiLoginIdentityMismatch")
  if (result.status === BROWSER_LOGIN_STATUS.SessionBusy)
    return t("messages.sub2apiLoginSessionBusy")
  if ("message" in result && result.message) return result.message
  switch (result.status) {
    case BROWSER_LOGIN_STATUS.Failed:
      return t("messages.sub2apiLoginFailed")
    case BROWSER_LOGIN_STATUS.InteractionRequired:
      return t("messages.sub2apiLoginInteractionRequired")
    case BROWSER_LOGIN_STATUS.Uncertain:
      return t("messages.sub2apiLoginUncertain")
    case BROWSER_LOGIN_STATUS.Unsupported:
      return t("messages.sub2apiLoginUnsupported")
    case BROWSER_LOGIN_STATUS.Authenticated:
      return t("messages.sub2apiLoginSessionNotIssued")
  }
}

type SessionResult = Awaited<
  ReturnType<typeof acquireSub2ApiPasswordAccountSession>
>

/** 仅补全空白资料，保留用户在登录过程中编辑的名称。 */
function sessionProfile(previous: AccountDialogDraft, result: LoginSession) {
  return {
    ...(!previous.username.trim() && result.username
      ? { username: result.username }
      : {}),
    ...(!previous.siteName.trim() && result.siteName
      ? { siteName: result.siteName }
      : {}),
  }
}

type SessionOptions = {
  isOpen: boolean
  mode: DialogMode
  accountId?: string
  url: string
  draft: AccountDialogDraft
  updateDraft: (
    update: (previous: AccountDialogDraft) => AccountDialogDraft,
  ) => void
  updateAccessToken: (
    value: string,
    scope: { url: string; siteType: AccountSiteType },
  ) => void
  getCurrentTab: (
    baseUrl: string,
  ) => ResolveAccountBrowserSessionOptions["currentTab"]
}

type SessionRun = Pick<SessionOptions, "mode" | "draft"> & {
  baseUrl: string
  isCurrent: () => boolean
  t: TFunction<"accountDialog">
}

type LoginSession = {
  userId: string
  accessToken: string
  auth: Sub2ApiAuthConfig
  username?: string
  siteName?: string
}

/** 校验通过的凭据必须同时支持访问和续期，已有账号保留原身份。 */
function readLoginSession(
  result: SessionResult,
  draft: AccountDialogDraft,
): LoginSession | undefined {
  if (result.status !== BROWSER_LOGIN_STATUS.Authenticated) return
  const accessToken = result.credential?.accessToken
  const auth = normalizeSub2ApiAuth(result.credential?.sub2apiAuth)
  if (!accessToken?.trim() || !auth) return
  return {
    userId: draft.userId.trim() || result.identity,
    accessToken,
    auth,
    username: result.username,
    siteName: result.siteName,
  }
}

/** 身份核验可能失败或被取消，先记下本次签发的凭据再交给核验流程。 */
async function requestLoginSession(
  run: SessionRun,
  login: NonNullable<AccountDialogDraft["login"]>,
  signal: AbortSignal,
  onIssued: (discard: () => Promise<void>) => void,
): Promise<SessionResult> {
  const { mode, draft, baseUrl, isCurrent } = run
  const target = {
    site_type: draft.siteType,
    site_url: baseUrl,
    authType: draft.authType,
    account_info: { id: draft.userId, access_token: draft.accessToken },
    login,
  }
  const request = {
    account: target,
    methodId: login.methodId,
    requestId: crypto.randomUUID(),
    captureCredential: true,
    attended: true,
    abortSignal: signal,
  }
  const trackIssuedCredential = (result: AccountLoginResult) => {
    const credential = getIssuedAccountLoginCredential(result)
    if (credential)
      onIssued(() => discardAccountLoginCredential(target, credential))
  }
  if (canDiscoverSub2ApiPasswordIdentity({ mode, draft })) {
    const result = await acquireSub2ApiPasswordAccountSession(request)
    trackIssuedCredential(result)
    return result
  }
  const tempWindowRequestSource = getCurrentTempWindowRequestSource()
  return withProtectionBypassUserCommand(
    PROTECTION_BYPASS_USER_COMMANDS.ReauthenticateAccount,
    tempWindowRequestSource,
    async (protectionBypassExecution) => {
      const loggedIn = await loginAccount(request)
      trackIssuedCredential(loggedIn)
      if (!isCurrent()) return loggedIn
      return verifyRecoveredCredential(loggedIn, {
        ...target,
        abortSignal: signal,
        protectionBypassExecution,
        tempWindowRequestSource,
      })
    },
  )
}

/** 只有成功移交给草稿的凭据才能在本次操作结束后保留。 */
async function acquireConfiguredSession(
  run: SessionRun,
  signal: AbortSignal,
  adopt: (
    session: LoginSession,
    discard?: () => Promise<void>,
  ) => Promise<void>,
  onCleanupError: () => void,
) {
  const { mode, draft, baseUrl, isCurrent, t } = run
  const login = draft.login
  if (!login || !canAcquireSub2ApiSessionDraft({ mode, url: baseUrl, draft })) {
    toast.error(t("accountDialog:messages.sub2apiLoginSetupRequired"))
    return PRODUCT_ANALYTICS_RESULTS.Skipped
  }
  let discard: (() => Promise<void>) | undefined
  try {
    const result = await requestLoginSession(run, login, signal, (cleanup) => {
      discard = cleanup
    })
    if (!isCurrent()) return PRODUCT_ANALYTICS_RESULTS.Cancelled
    const session = readLoginSession(result, draft)
    if (!session) {
      const message = acquisitionFailureMessage(t, result)
      if (message) toast.error(message)
      return result.status === BROWSER_LOGIN_STATUS.Cancelled
        ? PRODUCT_ANALYTICS_RESULTS.Cancelled
        : PRODUCT_ANALYTICS_RESULTS.Failure
    }
    const previousCleanup = adopt(session, discard)
    discard = undefined
    toast.success(t("accountDialog:messages.sub2apiLoginSuccess"))
    await previousCleanup
    return PRODUCT_ANALYTICS_RESULTS.Success
  } finally {
    if (discard) await discard().catch(onCleanupError)
  }
}

/** 只把临时窗口错误作为最终导入失败，其他标签页允许没有会话。 */
async function readWebsiteSession(
  { mode, draft: { siteType }, baseUrl }: SessionRun,
  currentTab: ResolveAccountBrowserSessionOptions["currentTab"],
) {
  const tempWindowRequestSource = getCurrentTempWindowRequestSource()
  let importError: unknown
  const imported = await withProtectionBypassUserCommand(
    mode === DIALOG_MODES.ADD
      ? PROTECTION_BYPASS_USER_COMMANDS.AddAccount
      : PROTECTION_BYPASS_USER_COMMANDS.ReauthenticateAccount,
    tempWindowRequestSource,
    (protectionBypassExecution) =>
      resolveAccountBrowserSession({
        baseUrl,
        siteType,
        ...(currentTab ? { currentTab } : {}),
        useExistingTabs: true,
        useTempWindow: true,
        tempWindowRequestSource,
        protectionBypassExecution,
        requestIdPrefix: "account-dialog-sub2api-import",
        isUsableSession: (session) =>
          session.sub2apiWebsiteSessionBound === true ||
          Boolean(normalizeSub2ApiAuth(session.sub2apiAuth)),
        onError: (error, context) => {
          if (context.source === ACCOUNT_BROWSER_SESSION_SOURCES.TEMP_WINDOW)
            importError ??= error
        },
      }),
  )
  return { imported, importError }
}

/** 网页可能只提供续期凭据，缺失的资料不能覆盖现有草稿。 */
function applyWebsiteSession(
  imported: AccountBrowserSession,
  auth: Sub2ApiAuthConfig,
  run: SessionRun,
  {
    updateAccessToken,
    updateDraft,
  }: Pick<SessionOptions, "updateAccessToken" | "updateDraft">,
) {
  const accessToken = trimToNull(imported.accessToken)
  const userId = normalizeAccountIdentity(imported.userId)
  const username = trimToNull(imported.user?.username)
  if (accessToken)
    updateAccessToken(accessToken, {
      url: run.baseUrl,
      siteType: run.draft.siteType,
    })
  updateDraft((previous) => ({
    ...previous,
    sub2apiRefreshToken: auth.refreshToken,
    sub2apiTokenExpiresAt: auth.tokenExpiresAt ?? null,
    ...(userId ? { userId } : {}),
    ...(username ? { username } : {}),
  }))
}

/** 过期的导入结果不能改写当前站点的绑定状态或草稿。 */
async function importWebsiteSession(
  run: SessionRun,
  options: Pick<
    SessionOptions,
    "getCurrentTab" | "updateAccessToken" | "updateDraft"
  >,
  rememberBoundSessionUrl: (url: string) => void,
) {
  const { baseUrl, t } = run
  const { imported, importError } = await readWebsiteSession(
    run,
    options.getCurrentTab(baseUrl),
  )
  if (!run.isCurrent()) return PRODUCT_ANALYTICS_RESULTS.Cancelled
  const { sub2apiWebsiteSessionBound: bound, sub2apiAuth } = imported ?? {}
  if (bound) rememberBoundSessionUrl(baseUrl)
  const auth = normalizeSub2ApiAuth(sub2apiAuth)
  if (!imported || !auth) {
    if (!bound && importError) throw importError
    toast.error(
      bound
        ? t("accountDialog:messages.importSub2apiSessionBound")
        : t("accountDialog:messages.importSub2apiSessionMissing"),
    )
    return PRODUCT_ANALYTICS_RESULTS.Skipped
  }
  applyWebsiteSession(imported, auth, run, options)
  toast.success(t("accountDialog:messages.importSub2apiSessionSuccess"))
  return PRODUCT_ANALYTICS_RESULTS.Success
}

/** Owns refresh-session input, import admission and stale-result rejection for the account draft. */
export function useSub2ApiAccountSession({
  isOpen,
  mode,
  accountId,
  url,
  draft,
  updateDraft,
  updateAccessToken,
  getCurrentTab,
}: SessionOptions) {
  const { t } = useTranslation(["accountDialog", "settings", "messages"])
  const [pendingOperation, setPendingOperation] =
    useState<Sub2ApiSessionOperation>()
  const isImportingSub2apiSession = pendingOperation !== undefined
  const isAcquiringSub2apiSession =
    pendingOperation === SUB2API_SESSION_OPERATIONS.ConfiguredLogin
  const loginController = useRef<AbortController | null>(null)
  const issuedDraft = useRef<{
    scopeKey: string
    snapshotKey: string
    accessToken: string
    refreshToken: string
    previousAccessToken: string
  } | null>(null)
  const credentialScopeKey = (snapshot: {
    baseUrl: string
    userId: string
    siteType: AccountSiteType
  }) =>
    JSON.stringify([
      mode,
      accountId,
      snapshot.baseUrl,
      snapshot.siteType,
      snapshot.userId,
    ])
  const snapshotKey = (
    scope: string,
    accessToken: string,
    refreshToken?: string,
  ) => JSON.stringify([scope, accessToken, refreshToken ?? ""])
  const scopeKey = credentialScopeKey({
    baseUrl: url.trim(),
    userId: draft.userId.trim(),
    siteType: draft.siteType,
  })
  const policy = getAccountDialogSitePolicy(draft.siteType)
  const websiteSessionBinding = useSub2ApiWebsiteSessionBinding({
    isOpen,
    url,
    siteSupportsRefreshToken: policy.allowSub2ApiRefreshTokenState,
    usesRefreshToken: draft.sub2apiUseRefreshToken,
    isAcquiring: isAcquiringSub2apiSession,
  })
  const { rememberBoundSessionUrl, clearBoundSessionUrl } =
    websiteSessionBinding
  const auth = buildSub2ApiAuthFromAccountDialogDraft({ draft, policy })
  const currentSnapshotKey = snapshotKey(
    scopeKey,
    draft.accessToken.trim(),
    auth?.refreshToken,
  )
  const onCleanupError = () =>
    toast.error(t("messages:errors.api.browserLoginCleanupUnconfirmed"))
  const ownership = useDraftCredentialOwnership({
    isOpen,
    snapshotKey: currentSnapshotKey,
    invalidSnapshot: () => new Error(t("messages.sub2apiLoginDraftChanged")),
    onCleanupError,
  })
  const discardDraftCredential = ownership.discard
  const beginPersistence = (
    snapshot: Parameters<typeof credentialScopeKey>[0] & {
      accessToken: string
      refreshToken?: string
    },
  ): DraftCredentialPersistenceLease => {
    if (
      !getAccountDialogSitePolicy(snapshot.siteType)
        .allowSub2ApiRefreshTokenState
    )
      return UNOWNED_DRAFT_CREDENTIAL_LEASE
    const key = snapshotKey(
      credentialScopeKey(snapshot),
      snapshot.accessToken,
      snapshot.refreshToken,
    )
    const lease = ownership.beginPersistence(key)
    const issued = issuedDraft.current
    return {
      settle(success: boolean) {
        if (
          success &&
          issued?.snapshotKey === key &&
          issuedDraft.current === issued
        )
          issuedDraft.current = null
        return lease.settle(success)
      },
    }
  }
  useLayoutEffect(() => {
    const issued = issuedDraft.current
    if (!issued || (isOpen && issued.snapshotKey === currentSnapshotKey)) return
    issuedDraft.current = null
    updateDraft((previous) => {
      const ownsBearer = previous.accessToken.trim() === issued.accessToken
      const ownsRefresh =
        previous.sub2apiRefreshToken.trim() === issued.refreshToken
      return {
        ...previous,
        ...(ownsBearer
          ? {
              accessToken:
                issued.scopeKey === scopeKey ? issued.previousAccessToken : "",
            }
          : {}),
        ...(ownsRefresh ? { sub2apiRefreshToken: "" } : {}),
        ...(ownsRefresh ? { sub2apiTokenExpiresAt: null } : {}),
      }
    })
    if (isOpen) toast.info(t("messages.sub2apiLoginDraftAbandoned"))
  }, [currentSnapshotKey, isOpen, scopeKey, t, updateDraft])
  const generation = useRef(0)
  const preferenceChanged = useRef(false)
  const invalidate = useCallback(() => {
    generation.current += 1
    loginController.current?.abort()
    loginController.current = null
    setPendingOperation(undefined)
  }, [])
  // The reader has no abort interface. Reject its results after any context change,
  // including close/reopen and a newer import; old finally blocks never clear a new loading state.
  useLayoutEffect(invalidate, [
    invalidate,
    isOpen,
    mode,
    accountId,
    url,
    draft.siteType,
    draft.authType,
    draft.accessToken,
    draft.userId,
    draft.sub2apiUseRefreshToken,
    draft.sub2apiRefreshToken,
    draft.sub2apiTokenExpiresAt,
    draft.login,
  ])
  useEffect(
    () => () => {
      generation.current += 1
      loginController.current?.abort()
    },
    [],
  )

  const reset = useCallback(() => {
    invalidate()
    clearBoundSessionUrl()
    preferenceChanged.current = false
    issuedDraft.current = null
  }, [clearBoundSessionUrl, invalidate])
  const setSub2apiUseRefreshToken = useCallback(
    (enabled: boolean) => {
      invalidate()
      updateDraft((previous) => ({
        ...previous,
        sub2apiUseRefreshToken: enabled,
        ...(!enabled
          ? { sub2apiRefreshToken: "", sub2apiTokenExpiresAt: null }
          : {}),
      }))
    },
    [invalidate, updateDraft],
  )
  const setSub2apiRefreshToken = useCallback(
    (value: string) => {
      invalidate()
      updateDraft((previous) => ({
        ...previous,
        sub2apiRefreshToken: value,
        ...(value.trim() !== previous.sub2apiRefreshToken.trim()
          ? { sub2apiTokenExpiresAt: null }
          : {}),
      }))
    },
    [invalidate, updateDraft],
  )
  const setSub2apiTokenExpiresAt = useCallback(
    (value: number | null) => {
      invalidate()
      updateDraft((previous) => ({ ...previous, sub2apiTokenExpiresAt: value }))
    },
    [invalidate, updateDraft],
  )
  const handleSub2apiUseRefreshTokenChange = useCallback(
    (enabled: boolean) => {
      preferenceChanged.current = true
      setSub2apiUseRefreshToken(enabled)
    },
    [setSub2apiUseRefreshToken],
  )

  /** 先按核验后的身份接管凭据，同一批更新完成前不能等待旧会话退出。 */
  const adoptLoginSession = (
    session: LoginSession,
    discard?: () => Promise<void>,
  ) => {
    const { userId, accessToken, auth } = session
    const baseUrl = url.trim()
    const siteType = draft.siteType
    const previousCleanup = discardDraftCredential()
    if (discard) {
      const previous = issuedDraft.current
      const adoptedScopeKey = credentialScopeKey({ baseUrl, siteType, userId })
      const ownedSnapshotKey = snapshotKey(
        adoptedScopeKey,
        accessToken.trim(),
        auth.refreshToken,
      )
      issuedDraft.current = {
        scopeKey: adoptedScopeKey,
        snapshotKey: ownedSnapshotKey,
        accessToken: accessToken.trim(),
        refreshToken: auth.refreshToken,
        previousAccessToken:
          previous?.accessToken === draft.accessToken.trim()
            ? previous.previousAccessToken
            : draft.accessToken,
      }
      ownership.adopt(ownedSnapshotKey, discard)
    } else {
      issuedDraft.current = null
    }
    updateAccessToken(accessToken, { url: baseUrl, siteType })
    updateDraft((previous) => ({
      ...previous,
      userId,
      ...sessionProfile(previous, session),
      sub2apiUseRefreshToken: true,
      sub2apiRefreshToken: auth.refreshToken,
      sub2apiTokenExpiresAt: auth.tokenExpiresAt ?? null,
    }))
    return previousCleanup
  }

  const acquireSub2apiSession = async (operation: Sub2ApiSessionOperation) => {
    const analytics = startAccountDialogAnalyticsAction(
      PRODUCT_ANALYTICS_ACTION_IDS.ImportSub2apiSession,
    )
    const baseUrl = url.trim()
    if (!isHttpUrl(baseUrl)) {
      analytics.complete(PRODUCT_ANALYTICS_RESULTS.Skipped, {
        errorCategory: PRODUCT_ANALYTICS_ERROR_CATEGORIES.Validation,
      })
      toast.error(t("messages.urlRequired"))
      return
    }
    if (!isOpen || !policy.allowSub2ApiRefreshTokenState) {
      analytics.complete(PRODUCT_ANALYTICS_RESULTS.Skipped)
      return
    }
    const run = ++generation.current
    const isCurrent = () => generation.current === run
    const context = { baseUrl, mode, draft, isCurrent, t }
    setPendingOperation(operation)
    try {
      if (operation === SUB2API_SESSION_OPERATIONS.ConfiguredLogin) {
        const controller = new AbortController()
        loginController.current = controller
        analytics.complete(
          await acquireConfiguredSession(
            context,
            controller.signal,
            adoptLoginSession,
            onCleanupError,
          ),
        )
      } else {
        analytics.complete(
          await importWebsiteSession(
            context,
            { getCurrentTab, updateDraft, updateAccessToken },
            rememberBoundSessionUrl,
          ),
        )
      }
    } catch (error) {
      if (!isCurrent()) {
        analytics.complete(PRODUCT_ANALYTICS_RESULTS.Cancelled)
        return
      }
      toast.error(
        t("common:feedback.operationFailed", { error: getErrorMessage(error) }),
      )
      analytics.complete(PRODUCT_ANALYTICS_RESULTS.Failure, {
        diagnostics: { failure: buildActionFailureDiagnostics({ error }) },
      })
    } finally {
      if (isCurrent()) setPendingOperation(undefined)
    }
  }
  const handleImportSub2apiSession = () =>
    acquireSub2apiSession(SUB2API_SESSION_OPERATIONS.WebsiteImport)
  const handleAcquireSub2apiSession = () =>
    acquireSub2apiSession(SUB2API_SESSION_OPERATIONS.ConfiguredLogin)
  return {
    ...websiteSessionBinding,
    isImportingSub2apiSession,
    isAcquiringSub2apiSession,
    isValid:
      !policy.allowSub2ApiRefreshTokenState ||
      !draft.sub2apiUseRefreshToken ||
      Boolean(draft.sub2apiRefreshToken.trim()),
    auth,
    hasUserChangedRefreshMode: () => preferenceChanged.current,
    invalidate,
    reset,
    beginPersistence,
    setSub2apiUseRefreshToken,
    setSub2apiRefreshToken,
    setSub2apiTokenExpiresAt,
    handleSub2apiUseRefreshTokenChange,
    handleImportSub2apiSession,
    handleAcquireSub2apiSession,
  }
}

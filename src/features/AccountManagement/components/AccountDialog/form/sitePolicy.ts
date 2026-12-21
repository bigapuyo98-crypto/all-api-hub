import { ACCOUNT_LOGIN_METHODS } from "~/constants/accountLogin"
import { DIALOG_MODES, type DialogMode } from "~/constants/dialogModes"
import type { AccountSiteType } from "~/constants/siteType"
import type { AccountDialogDraft } from "~/features/AccountManagement/components/AccountDialog/models"
import { getAccountLoginMethods } from "~/services/accountLogin/capabilities"
import { isAccountLoginConfigured } from "~/services/accountLogin/configCodec"
import { getAccountSiteProductProfile } from "~/services/accounts/accountSiteProfile"
import {
  ACCOUNT_SITE_CREATED_TOKEN_SECRET_HANDLING,
  ACCOUNT_SITE_SUPPLEMENTAL_AUTH_KINDS,
} from "~/services/accounts/accountSiteProfile/contracts"
import { supportsAccountCookieValidation } from "~/services/accounts/cookieValidation"
import type { AccountSiteDefinitionOnboardingMetadata } from "~/services/accountSiteDefinitions/contracts"
import { getAccountSiteDefinition } from "~/services/accountSiteDefinitions/registry"
import { getSub2ApiBrowserSessionPolicy } from "~/services/accountSiteDefinitions/sub2apiBrowserSessions"
import { getSiteTypeCapabilities } from "~/services/apiAdapters/registry"
import { AuthTypeEnum, type Sub2ApiAuthConfig } from "~/types"
import { type AccountKeyAutoProvisionMode } from "~/types/accountKeyAutoProvisioning"
import { isHttpUrl } from "~/utils/core/urlParsing"

/**
 * Describes site-specific account-dialog behavior that must stay pure and UI-free.
 */
export interface AccountDialogSitePolicy {
  siteTypeLabel: string
  accessTokenPresentation: Pick<
    NonNullable<AccountSiteDefinitionOnboardingMetadata["accountForm"]>,
    | "accessTokenLabelKey"
    | "accessTokenGuidanceTitleKey"
    | "accessTokenGuidanceKey"
  >
  /** The site can mint its own credential from a browser console session. */
  canAutoCreateAccessToken: boolean
  canonicalSiteUrl?: string
  defaultSiteName?: string
  preserveUserExchangeRateOnDetection?: boolean
  clearAccessTokenOnSiteChange: boolean
  lockSiteUrl: boolean
  forceAccessTokenAuth: boolean
  requiresChromiumForCookie: boolean
  connectBrowserSession: boolean
  allowCookieAuthSession: boolean
  usesBrowserCookieSession?: boolean
  supportsCookieValidation: boolean
  allowCookieAutoImport: boolean
  allowKimiOpenPlatformAuthState: boolean
  allowSub2ApiRefreshTokenState: boolean
  /** The site stores a second static API key beside its primary credential. */
  allowAimlApiKey: boolean
  allowBackupManagementKey: boolean
  openSub2ApiTokenDialogPostSave: boolean
  deferSuccessForOneTimeKeyPostSaveFlow: boolean
  supportsKeyProvisioning: boolean
  requireUsername: boolean
  requireUserId: boolean
}

/**
 * Resolves account-dialog behavior rules for the selected account site type.
 */
export function getAccountDialogSitePolicy(
  siteType: AccountSiteType,
  url?: string,
  mode?: DialogMode,
  authType?: AuthTypeEnum,
): AccountDialogSitePolicy {
  const productProfile = getAccountSiteProductProfile(siteType, url)
  const accountCapabilities = getSiteTypeCapabilities(siteType).account
  const onboarding = getAccountSiteDefinition(siteType)?.onboarding
  const allowsCookieAuth =
    productProfile.auth.allowedAuthTypes.includes(AuthTypeEnum.Cookie) &&
    productProfile.auth.supportsStoredCookie !== false
  const usesSub2ApiRefreshSession =
    productProfile.authSession.kind ===
    ACCOUNT_SITE_SUPPLEMENTAL_AUTH_KINDS.Sub2ApiRefreshToken
  const session = getSub2ApiBrowserSessionPolicy({
    siteType,
    url,
    authType: authType ?? productProfile.auth.defaultAuthType,
  })
  const requiresChromiumForCookie = Boolean(
    mode === DIALOG_MODES.ADD && session && !session.supported,
  )

  const connectBrowserSession =
    !requiresChromiumForCookie && session?.browserOwnedCookieSession === true

  return {
    siteTypeLabel: onboarding?.displayName ?? siteType,
    accessTokenPresentation: {
      accessTokenLabelKey: onboarding?.accountForm?.accessTokenLabelKey,
      accessTokenGuidanceTitleKey:
        onboarding?.accountForm?.accessTokenGuidanceTitleKey,
      accessTokenGuidanceKey: onboarding?.accountForm?.accessTokenGuidanceKey,
    },
    canAutoCreateAccessToken: Boolean(
      onboarding?.accountForm?.autoCreateAccessToken,
    ),
    canonicalSiteUrl: onboarding?.accountForm?.fixedSiteUrl,
    defaultSiteName: onboarding?.accountForm?.defaultSiteName,
    preserveUserExchangeRateOnDetection:
      onboarding?.accountForm?.preserveUserExchangeRateOnDetection,
    clearAccessTokenOnSiteChange: Boolean(
      onboarding?.accountForm?.clearAccessTokenOnSiteChange,
    ),
    lockSiteUrl: Boolean(onboarding?.accountForm?.fixedSiteUrl),
    requireUserId: productProfile.identity.userIdRequired,
    forceAccessTokenAuth:
      requiresChromiumForCookie ||
      (productProfile.auth.allowedAuthTypes.length === 1 &&
        productProfile.auth.allowedAuthTypes[0] === AuthTypeEnum.AccessToken),
    requiresChromiumForCookie,
    connectBrowserSession,
    requireUsername: productProfile.identity.usernameRequired,
    allowCookieAuthSession:
      !requiresChromiumForCookie && (allowsCookieAuth || Boolean(session)),
    usesBrowserCookieSession: productProfile.auth.usesBrowserCookieSession,
    supportsCookieValidation: supportsAccountCookieValidation(siteType),
    allowCookieAutoImport: allowsCookieAuth,
    allowKimiOpenPlatformAuthState:
      productProfile.authSession.kind ===
      ACCOUNT_SITE_SUPPLEMENTAL_AUTH_KINDS.KimiRefreshToken,
    allowSub2ApiRefreshTokenState:
      usesSub2ApiRefreshSession && !connectBrowserSession,
    allowAimlApiKey:
      productProfile.authSession.kind ===
      ACCOUNT_SITE_SUPPLEMENTAL_AUTH_KINDS.SecondaryApiKey,
    allowBackupManagementKey: Boolean(
      accountCapabilities?.persistence?.validateBackupManagementKey,
    ),
    openSub2ApiTokenDialogPostSave: usesSub2ApiRefreshSession,
    deferSuccessForOneTimeKeyPostSaveFlow:
      productProfile.createdToken.secretHandling ===
      ACCOUNT_SITE_CREATED_TOKEN_SECRET_HANDLING.OneTimeSecretDialog,
    supportsKeyProvisioning: Boolean(
      accountCapabilities?.keyResourceManagement,
    ),
  }
}

/**
 * Applies pure site policy constraints to a draft while preserving identity for no-op updates.
 */
export function normalizeAccountDialogDraftForSitePolicy(params: {
  draft: AccountDialogDraft
  policy: AccountDialogSitePolicy
}): AccountDialogDraft {
  const { draft, policy } = params
  const nextDraft: AccountDialogDraft = {
    ...draft,
    authType: policy.forceAccessTokenAuth
      ? AuthTypeEnum.AccessToken
      : draft.authType,
    cookieAuthSessionCookie: policy.allowCookieAutoImport
      ? draft.cookieAuthSessionCookie
      : "",
    sub2apiUseRefreshToken: policy.allowSub2ApiRefreshTokenState
      ? draft.sub2apiUseRefreshToken
      : false,
    sub2apiRefreshToken: policy.allowSub2ApiRefreshTokenState
      ? draft.sub2apiRefreshToken
      : "",
    sub2apiTokenExpiresAt: policy.allowSub2ApiRefreshTokenState
      ? draft.sub2apiTokenExpiresAt
      : null,
    kimiOpenPlatformAuth: policy.allowKimiOpenPlatformAuthState
      ? draft.kimiOpenPlatformAuth
      : null,
    aimlApiKey: policy.allowAimlApiKey ? draft.aimlApiKey : "",
  }

  return arePolicyDraftFieldsEquivalent(draft, nextDraft) ? draft : nextDraft
}

/**
 * Determines whether the dialog should auto-import a browser cookie session.
 */
export function shouldAutoImportCookieAuthForAccountDialogSite(params: {
  policy: AccountDialogSitePolicy
  authType: AuthTypeEnum
  cookieAuthSessionCookie: string
  url: string
}): boolean {
  const { policy, authType, cookieAuthSessionCookie, url } = params

  return (
    policy.allowCookieAutoImport &&
    authType === AuthTypeEnum.Cookie &&
    cookieAuthSessionCookie.trim().length === 0 &&
    url.trim().length > 0
  )
}

type SessionDraft = { mode: DialogMode; draft: AccountDialogDraft }

/** 只有新增账号的密码登录可以从响应中确定身份。 */
export function canDiscoverSub2ApiPasswordIdentity({
  mode,
  draft,
}: SessionDraft) {
  return (
    mode === DIALOG_MODES.ADD &&
    !draft.userId.trim() &&
    draft.login?.methodId === ACCOUNT_LOGIN_METHODS.Password
  )
}

/** 表单、弹窗移交和实际登录使用相同的站点与账号条件。 */
export function canAcquireSub2ApiSessionDraft({
  mode,
  url,
  draft,
}: SessionDraft & { url: string }) {
  return (
    isHttpUrl(url) &&
    getAccountDialogSitePolicy(draft.siteType, url, mode, draft.authType)
      .allowSub2ApiRefreshTokenState &&
    isAccountLoginConfigured(
      draft.login,
      getAccountLoginMethods({
        site_type: draft.siteType,
        site_url: url,
        account_info: { id: draft.userId },
      }),
    ) &&
    (Boolean(draft.userId.trim()) ||
      canDiscoverSub2ApiPasswordIdentity({ mode, draft }))
  )
}

/** 登录区和弹窗移交必须同时展示或隐藏会话入口。 */
export function shouldOfferSub2ApiLoginSession(
  params: SessionDraft & { url: string },
) {
  return (
    (params.draft.sub2apiUseRefreshToken ||
      canDiscoverSub2ApiPasswordIdentity(params)) &&
    canAcquireSub2ApiSessionDraft(params)
  )
}

/** 新增账号可以先配置密码，编辑账号仍需预先指定身份。 */
export function getSub2ApiLoginSetupPromptState({
  mode,
  draft,
  loginConfigured,
}: SessionDraft & { loginConfigured: boolean }) {
  if (!loginConfigured)
    return mode === DIALOG_MODES.EDIT && !draft.userId.trim() ? "both" : "setup"
  if (
    !draft.userId.trim() &&
    !canDiscoverSub2ApiPasswordIdentity({ mode, draft })
  )
    return "identity"
}

/**
 * Builds Sub2API refresh-token auth payloads when the site policy allows them.
 */
export function buildSub2ApiAuthFromAccountDialogDraft(params: {
  draft: AccountDialogDraft
  policy: AccountDialogSitePolicy
}): Sub2ApiAuthConfig | undefined {
  const { draft, policy } = params
  const refreshToken = draft.sub2apiRefreshToken.trim()

  if (
    !policy.allowSub2ApiRefreshTokenState ||
    !draft.sub2apiUseRefreshToken ||
    !refreshToken
  ) {
    return undefined
  }

  return {
    refreshToken,
    ...(typeof draft.sub2apiTokenExpiresAt === "number"
      ? { tokenExpiresAt: draft.sub2apiTokenExpiresAt }
      : {}),
  }
}

/**
 * Defers add completion while the foreground owner provisions keys in either mode.
 */
export function shouldDeferAccountSaveSuccessForAccountDialogSite(params: {
  policy: AccountDialogSitePolicy
  isAddMode: boolean
  autoProvisionKeyOnAccountAdd: boolean
  autoProvisionKeyOnAccountAddMode: AccountKeyAutoProvisionMode
  skipAutoProvisionKeyOnAccountAdd: boolean
}): boolean {
  const {
    policy,
    isAddMode,
    autoProvisionKeyOnAccountAdd,
    skipAutoProvisionKeyOnAccountAdd,
  } = params

  return (
    policy.supportsKeyProvisioning &&
    isAddMode &&
    autoProvisionKeyOnAccountAdd &&
    !skipAutoProvisionKeyOnAccountAdd
  )
}

/**
 * Compares only draft fields that this policy module owns.
 */
function arePolicyDraftFieldsEquivalent(
  left: AccountDialogDraft,
  right: AccountDialogDraft,
): boolean {
  return (
    left.authType === right.authType &&
    left.cookieAuthSessionCookie === right.cookieAuthSessionCookie &&
    left.sub2apiUseRefreshToken === right.sub2apiUseRefreshToken &&
    left.sub2apiRefreshToken === right.sub2apiRefreshToken &&
    left.sub2apiTokenExpiresAt === right.sub2apiTokenExpiresAt &&
    left.kimiOpenPlatformAuth?.refreshToken ===
      right.kimiOpenPlatformAuth?.refreshToken &&
    left.kimiOpenPlatformAuth?.organizationId ===
      right.kimiOpenPlatformAuth?.organizationId &&
    left.kimiOpenPlatformAuth?.tokenExpiresAt ===
      right.kimiOpenPlatformAuth?.tokenExpiresAt &&
    left.aimlApiKey === right.aimlApiKey
  )
}

import { ACCOUNT_LOGIN_METHODS } from "~/constants/accountLogin"
import { resolveDeploymentApiOrigin } from "~/constants/deploymentApiOrigins"
import { SITE_TYPES } from "~/constants/siteType"
import { getAccountSiteDefinition } from "~/services/accountSiteDefinitions"
import { isSub2ApiOAuthProvider } from "~/services/apiService/sub2api/oauth/protocol"
import { tryParseHttpUrl } from "~/utils/core/urlParsing"

/** 后台建号和已有账号共用站点声明的登录方式。 */
export function getSub2ApiLoginPolicy() {
  const { accountLogin, onboarding } =
    getAccountSiteDefinition(SITE_TYPES.SUB2API) ?? {}
  const methods = accountLogin?.methods ?? []
  return {
    providers: methods.filter(isSub2ApiOAuthProvider),
    loginPath: onboarding?.routes.loginPath,
    password: methods.includes(ACCOUNT_LOGIN_METHODS.Password),
    passwordIdentity: accountLogin?.passwordIdentity,
  }
}

/** 登录凭据只能发送到不含内嵌凭据且与控制台同源的 API。 */
export function isSupportedSub2ApiLoginOriginUrl(value: string): boolean {
  const url = tryParseHttpUrl(value)
  return (
    url !== null &&
    !url.username &&
    !url.password &&
    resolveDeploymentApiOrigin(url.origin) === url.origin
  )
}

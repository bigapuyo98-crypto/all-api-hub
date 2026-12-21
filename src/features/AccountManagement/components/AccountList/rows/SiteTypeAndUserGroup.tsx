import { useTranslation } from "react-i18next"

import Tooltip from "~/components/Tooltip"
import { Badge } from "~/components/ui"
import { isSameRemoteAccountEndpoint } from "~/services/accounts/identity/accountIdentity"
import type { DisplaySiteData } from "~/types"

/** 显示前校验来源与用户，避免将其他账号的历史放到当前行。 */
function groupForSite(site: DisplaySiteData) {
  const profile = site.syncedProfile
  if (
    !profile?.userGroup?.value.trim() ||
    !isSameRemoteAccountEndpoint(
      {
        site_url: site.baseUrl,
        site_type: site.siteType,
        account_info: { id: site.userId },
      },
      { ...profile, site_type: site.siteType },
    )
  )
    return

  const names = profile.previousUserGroup
    ? [profile.previousUserGroup.value, profile.userGroup.value]
    : [profile.userGroup.value]
  return {
    label: names.join(" → "),
    initials: names
      .map((name) => Array.from(name.toUpperCase())[0])
      .join(" → "),
    lastKnown: profile.userGroup.lastKnown,
  }
}

/** 站点类型和分组共用一行，完整分组供键盘和悬停提示读取。 */
export function SiteTypeAndUserGroup({ site }: { site: DisplaySiteData }) {
  const { t } = useTranslation("account")
  const group = groupForSite(site)

  const siteType = (
    <Tooltip
      content={`${t("list.site.siteType")}: ${site.siteType}`}
      position="top"
    >
      <Badge
        variant="secondary"
        size="sm"
        className="max-w-[10rem] shrink-0 truncate whitespace-nowrap"
      >
        {site.siteType}
      </Badge>
    </Tooltip>
  )
  if (!group) return siteType

  const hint = `${t("profile.userGroup")}: ${group.label}${group.lastKnown ? ` · ${t("financial.lastKnown")}` : ""}`
  return (
    <div className="flex shrink-0 items-center gap-x-1 @max-[7.5rem]/site-heading:gap-x-0.5 @max-[7.5rem]/site-heading:[&_[data-slot=badge]]:px-1">
      {siteType}
      <Tooltip
        content={hint}
        position="top"
        anchorAsChild
        className="wrap-anywhere"
      >
        <Badge
          tabIndex={0}
          variant={group.lastKnown ? "secondary" : "info"}
          size="sm"
          className="whitespace-nowrap focus-visible:ring-inset"
        >
          {group.initials}
        </Badge>
      </Tooltip>
    </div>
  )
}

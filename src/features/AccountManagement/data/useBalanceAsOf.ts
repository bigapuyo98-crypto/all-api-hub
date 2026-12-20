import { useEffect, useMemo, useState } from "react"

import {
  BALANCE_VALIDITY_KINDS,
  OBSERVATION_STATUSES,
} from "~/services/amounts/financialConstants"
import { getCheckinAwardResetDeadline } from "~/services/checkin/autoCheckin/awards"
import type { DisplaySiteData } from "~/types"

const MAX_TIMEOUT_MS = 2_147_483_647

type ClockSite = Partial<
  Pick<
    DisplaySiteData,
    | "balanceSnapshot"
    | "manualBalanceSnapshot"
    | "allowances"
    | "subscription"
    | "latestCheckInAwardResult"
    | "checkIn"
    | "siteType"
    | "baseUrl"
  >
>

/** 过期、窗口重置和沿用旧值的窗口结束都会改变余额展示。 */
function balanceDeadlines(snapshot: ClockSite["balanceSnapshot"]) {
  return (
    snapshot?.positions.flatMap(({ validity, window, amount }) => [
      ...(validity.kind === BALANCE_VALIDITY_KINDS.Expires
        ? [validity.at]
        : []),
      ...(window?.resetsAt !== undefined ? [window.resetsAt] : []),
      ...(window && amount.status === OBSERVATION_STATUSES.Stale
        ? [window.end]
        : []),
    ]) ?? []
  )
}

/** 套餐的有效期和用量重置各自影响可用额度。 */
function allowanceDeadlines(allowances: ClockSite["allowances"]) {
  return (
    allowances?.entries.flatMap(({ validity, constraint: { window } }) => [
      ...(validity.kind === BALANCE_VALIDITY_KINDS.Expires
        ? [validity.at]
        : []),
      ...("resetsAt" in window && window.resetsAt !== undefined
        ? [window.resetsAt]
        : []),
    ]) ?? []
  )
}

/** 同一账号只需为最近的有效截止时间唤醒一次。 */
function siteDeadlines(site: ClockSite, now: number) {
  const resetAt = getCheckinAwardResetDeadline(
    site.latestCheckInAwardResult,
    site,
    now,
  )
  return [
    ...(resetAt !== undefined ? [resetAt] : []),
    ...(site.subscription?.expireTime
      ? [Date.parse(site.subscription.expireTime)]
      : []),
    ...balanceDeadlines(site.balanceSnapshot),
    ...balanceDeadlines(site.manualBalanceSnapshot),
    ...allowanceDeadlines(site.allowances),
  ]
}

/** 在各类期限到达或视图恢复时重新投影。 */
export function useBalanceAsOf(sites: readonly ClockSite[]): number {
  const [asOf, setAsOf] = useState(Date.now)
  const deadlines = useMemo(() => {
    const now = Date.now()
    return sites.flatMap((site) => siteDeadlines(site, now))
  }, [sites])

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const update = () => {
      clearTimeout(timer)
      const now = Date.now()
      setAsOf(now)
      const nextMidnight = new Date(now)
      nextMidnight.setHours(24, 0, 0, 0)
      const next = deadlines.reduce(
        (nearest, deadline) =>
          deadline > now ? Math.min(nearest, deadline) : nearest,
        nextMidnight.getTime(),
      )
      if (Number.isFinite(next)) {
        timer = setTimeout(
          update,
          Math.min(MAX_TIMEOUT_MS, Math.max(1, next - now)),
        )
      }
    }
    update()
    window.addEventListener("focus", update)
    document.addEventListener("visibilitychange", update)
    return () => {
      clearTimeout(timer)
      window.removeEventListener("focus", update)
      document.removeEventListener("visibilitychange", update)
    }
  }, [deadlines])

  return asOf
}

import type { TFunction } from "i18next"
import React, { useMemo, useState } from "react"
import { useTranslation } from "react-i18next"

import CheckinAwards from "~/components/CheckinAwards"
import { useUserPreferencesContext } from "~/contexts/UserPreferencesContext"
import { useAccountActionsContext } from "~/features/AccountManagement/actions/AccountActionsContext"
import { NetInflowEstimateDisplay } from "~/features/AccountManagement/components/NetInflowEstimateDisplay"
import { useBalanceAsOf } from "~/features/AccountManagement/data/useBalanceAsOf"
import type { ConfirmedAward } from "~/services/amounts/awards"
import {
  safeReadCheckinAwards,
  selectCurrentCheckinAwardsResult,
} from "~/services/checkin/autoCheckin/awards"
import {
  NET_INFLOW_REASONS,
  NET_INFLOW_STATUSES,
} from "~/services/history/dailyBalanceHistory/netInflow"
import { getDisplayCurrency } from "~/services/preferences/currencyDisplay"
import type { CurrencyType, DisplaySiteData } from "~/types"
import type { CheckinAccountResult } from "~/types/autoCheckin"
import { TODAY_INCOME_ESTIMATE_STATUS } from "~/types/dailyBalanceHistory"
import {
  formatCheckinAwardValue,
  selectPrimaryCheckinAward,
} from "~/utils/core/checkinAwardPresentation"
import { getNetInflowReasonLabel } from "~/utils/core/netInflowPresentation"
import { openAccountBaseUrl } from "~/utils/navigation/sitePages"

import { AccountConsumptionDetails } from "./AccountConsumptionDetails"
import { AccountProfileDetails } from "./AccountProfileDetails"
import { renderAccountUsageCounters } from "./accountUsageCounters"
import {
  FinancialBalanceDisplay,
  FinancialSummaryItem,
} from "./FinancialBalanceDisplay"
import { renderSubscriptionSummary } from "./subscriptionSummary"
import { useAccountCashflow } from "./useAccountCashflow"

interface BalanceDisplayProps {
  site: DisplaySiteData
}

/** 摘要属于现有展开按钮，窄屏也要保留签到标签。 */
function renderAwardSummary(
  result: CheckinAccountResult | undefined,
  awards: ConfirmedAward[],
  currencyType: CurrencyType | undefined,
  exchangeRate: number | undefined,
  locale: string,
  t: TFunction<"account">,
) {
  if (!result) return null
  const award = selectPrimaryCheckinAward(awards)
  if (!award) return null
  const { text, isPositive } = formatCheckinAwardValue({
    award,
    result,
    locale,
    currencyType,
    exchangeRate,
    compact: true,
    unknownAssetLabel: t("autoCheckin:execution.awards.unknownAsset"),
    unknownAmountLabel: (asset) =>
      t("autoCheckin:execution.awards.amountUnknown", { asset }),
  })
  return (
    <FinancialSummaryItem>
      <span className="shrink-0 @max-sm/account-row:hidden">
        {t("financial.todayCheckInAward")}
      </span>
      <span className="hidden shrink-0 @max-sm/account-row:inline">
        {t("financial.shortCheckInAward")}
      </span>
      <span
        className={
          isPositive
            ? "text-cashflow-income tabular-nums"
            : "text-muted-foreground tabular-nums"
        }
      >
        {text}
      </span>
      {awards.length > 1 && (
        <span className="shrink-0">+{awards.length - 1}</span>
      )}
    </FinancialSummaryItem>
  )
}

const BalanceDisplay: React.FC<BalanceDisplayProps> = React.memo(({ site }) => {
  const { t, i18n } = useTranslation("account")
  const clockSites = useMemo(() => [site], [site])
  const asOf = useBalanceAsOf(clockSites)
  const {
    currencyType,
    currencyDisplay = currencyType,
    showTodayCashflow,
    preferences,
  } = useUserPreferencesContext()
  const displayCurrency = getDisplayCurrency(currencyDisplay, currencyType)
  const { handleRefreshAccount, refreshingAccountId } =
    useAccountActionsContext()
  const [refreshPending, setRefreshPending] = useState(false)
  const isRefreshing = refreshingAccountId === site.id
  const isAccountDisabled = site.disabled === true
  const counters = renderAccountUsageCounters(
    site,
    asOf,
    displayCurrency,
    showTodayCashflow,
    t,
  )
  const netInflowEnabled =
    preferences?.balanceHistory?.estimatedTodayIncome?.enabled === true
  const isRefreshLocked = isRefreshing || refreshPending
  const refreshAccount = async () => {
    if (isAccountDisabled || isRefreshLocked) return
    setRefreshPending(true)
    try {
      await handleRefreshAccount(site, true)
    } finally {
      setRefreshPending(false)
    }
  }

  const estimate = site.netInflowEstimate
  const netWarnings = new Set<string>()
  if (netInflowEnabled && estimate) {
    for (const { netInflow } of estimate.estimates) {
      if (
        netInflow?.status === NET_INFLOW_STATUSES.Available &&
        netInflow.partial
      )
        netWarnings.add(t("keyManagement:financial.partial"))
      if (
        netInflow?.status === NET_INFLOW_STATUSES.Unavailable &&
        netInflow.reason !== NET_INFLOW_REASONS.Observation
      )
        netWarnings.add(getNetInflowReasonLabel(netInflow.reason, t))
    }
    if (
      !netWarnings.size &&
      (estimate.status === TODAY_INCOME_ESTIMATE_STATUS.historyUnavailable ||
        estimate.status === TODAY_INCOME_ESTIMATE_STATUS.invalidEstimate)
    )
      netWarnings.add(getNetInflowReasonLabel(estimate.status, t))
  }
  const { expense, income } = useAccountCashflow(
    site,
    asOf,
    displayCurrency,
    isRefreshLocked,
  )
  const hasCashflow = expense.visible || income.visible
  const showNet =
    netInflowEnabled &&
    (hasCashflow ||
      netWarnings.size > 0 ||
      estimate?.estimates.some(
        (item) => item.netInflow?.status === NET_INFLOW_STATUSES.Available,
      ))
  const showActivity = showTodayCashflow && (hasCashflow || showNet)
  const { latestCheckInAwardResult } = site
  const currentAwards = useMemo(
    () =>
      latestCheckInAwardResult
        ? safeReadCheckinAwards(latestCheckInAwardResult)
        : [],
    [latestCheckInAwardResult],
  )
  const currentCheckInAwardResult = selectCurrentCheckinAwardsResult(
    latestCheckInAwardResult,
    site,
    asOf,
    currentAwards,
  )
  const checkinAwardSummary = renderAwardSummary(
    currentCheckInAwardResult,
    currentAwards,
    displayCurrency,
    site.exchangeRate,
    i18n.language,
    t,
  )
  const hasSummary = showActivity || Boolean(checkinAwardSummary)
  const activityNote =
    netInflowEnabled && estimate && !showNet
      ? getNetInflowReasonLabel(estimate.status, t)
      : undefined
  const hasUsage = !!(
    site.usage?.cost ||
    site.usageObservations?.some((usage) => usage.cost) ||
    site.settledConsumption?.length ||
    site.reportedIncome?.length ||
    site.referenceConsumption ||
    site.referenceIncome
  )
  const hasActivityDetails = showActivity || hasUsage || Boolean(counters)
  const usage = hasUsage && <AccountConsumptionDetails site={site} inLedger />
  return (
    <FinancialBalanceDisplay
      currencyType={displayCurrency}
      exchangeRate={site.exchangeRate}
      syncedAt={site.last_sync_time}
      activityNote={activityNote}
      activitySite={hasUsage ? site : undefined}
      snapshot={site.balanceSnapshot}
      profileDetails={
        site.syncedProfile && (
          <AccountProfileDetails
            profile={site.syncedProfile}
            currency={displayCurrency}
            exchangeRate={site.exchangeRate}
          />
        )
      }
      manual={site.manualBalanceSnapshot}
      allowances={site.allowances}
      disabled={isAccountDisabled}
      refreshing={isRefreshLocked}
      onVisit={() => void openAccountBaseUrl(site).catch(() => undefined)}
      onRefresh={() => void refreshAccount().catch(() => undefined)}
      activityWarning={
        showTodayCashflow &&
        [
          expense.warning && [expense.label, expense.help].join(" · "),
          income.warning && [income.label, income.help].join(" · "),
          netWarnings.size > 0 &&
            [t("stats.estimatedNetInflow"), ...netWarnings].join(" · "),
        ]
          .filter(Boolean)
          .join(" · ")
      }
      summary={
        hasSummary ? (
          <>
            {showActivity && hasCashflow && (
              <FinancialSummaryItem>
                <span className="@max-sm/account-row:hidden">
                  {t("financial.today")}
                </span>
                {expense.visible && expense.content}
                {expense.visible && income.visible && (
                  <span aria-hidden>/</span>
                )}
                {income.visible && income.content}
              </FinancialSummaryItem>
            )}
            {showActivity && showNet && (
              <FinancialSummaryItem>
                <NetInflowEstimateDisplay estimate={estimate} compact />
              </FinancialSummaryItem>
            )}
            {checkinAwardSummary}
          </>
        ) : undefined
      }
      subscriptionDetails={renderSubscriptionSummary(
        site,
        asOf,
        t,
        i18n.language,
      )}
      usageDetails={
        hasActivityDetails || currentCheckInAwardResult ? (
          <div className="space-y-2">
            {currentCheckInAwardResult && (
              <div className="space-y-1">
                <h4 className="font-medium">
                  {t("financial.todayCheckInAward")}
                </h4>
                <CheckinAwards
                  result={currentCheckInAwardResult}
                  awards={currentAwards}
                  currencyType={displayCurrency}
                  exchangeRate={site.exchangeRate}
                  inLedger
                />
              </div>
            )}
            {!hasActivityDetails && activityNote && (
              <p className="text-muted-foreground">{activityNote}</p>
            )}
            {showActivity && (
              <>
                {expense.visible && (
                  <div className="flex justify-between gap-2">
                    <span>{expense.label}</span>
                    {expense.content}
                  </div>
                )}
                {expense.visible &&
                  expense.help &&
                  (!income.visible || expense.help !== income.help) && (
                    <p className="text-muted-foreground">{expense.help}</p>
                  )}
                {income.visible && (
                  <div className="flex justify-between gap-2">
                    <span>{income.label}</span>
                    {income.content}
                  </div>
                )}
                {income.visible && income.help && (
                  <p className="text-muted-foreground">{income.help}</p>
                )}
                {showNet && (
                  <NetInflowEstimateDisplay estimate={site.netInflowEstimate} />
                )}
              </>
            )}
            {counters}
            {hasUsage &&
              (showTodayCashflow ? (
                <details className="border-t border-border pt-2">
                  <summary className="cursor-pointer font-medium text-muted-foreground hover:text-foreground">
                    {t("financial.activitySources")}
                  </summary>
                  {usage}
                </details>
              ) : currentCheckInAwardResult ? (
                <div className="border-t border-border pt-2">{usage}</div>
              ) : (
                usage
              ))}
          </div>
        ) : undefined
      }
    />
  )
})
export default BalanceDisplay

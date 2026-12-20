import { Fragment } from "react"
import { useTranslation } from "react-i18next"

import { FinancialObservationDetails } from "~/components/FinancialObservationDetails"
import type { ConfirmedAward } from "~/services/amounts/awards"
import { isKnownOrStaleObservation } from "~/services/amounts/balance"
import {
  AWARD_FULFILLMENT,
  AWARD_KINDS,
  AWARD_RESTRICTIONS,
  AWARD_TARGETS,
  BALANCE_VALIDITY_KINDS,
  EVIDENCE_KINDS,
  OBSERVATION_STATUSES,
} from "~/services/amounts/financialConstants"
import { safeReadCheckinAwards } from "~/services/checkin/autoCheckin/awards"
import type { CurrencyType } from "~/types"
import type { CheckinAccountResult } from "~/types/autoCheckin"
import {
  formatBalanceScope,
  formatBalanceSource,
} from "~/utils/core/balancePresentation"
import { formatCheckinAwardValue } from "~/utils/core/checkinAwardPresentation"
import { formatLocaleDateTime } from "~/utils/core/formatters"
import { getAssetLabel } from "~/utils/core/money"

/** 即使执行状态后续改变，也保留已确认的奖励明细。 */
export default function CheckinAwards({
  result,
  awards = safeReadCheckinAwards(result),
  currencyType,
  exchangeRate,
  inLedger = false,
}: {
  result: CheckinAccountResult
  awards?: ConfirmedAward[]
  currencyType?: CurrencyType
  exchangeRate?: number
  inLedger?: boolean
}) {
  const { t, i18n } = useTranslation("autoCheckin")
  if (!awards.length) return null
  const fulfillmentLabels = {
    [AWARD_FULFILLMENT.Credited]: t("execution.awards.credited"),
    [AWARD_FULFILLMENT.PendingRedemption]: t(
      "execution.awards.pendingRedemption",
    ),
    [AWARD_FULFILLMENT.Redeemed]: t("execution.awards.redeemed"),
    [AWARD_FULFILLMENT.Unknown]: t("execution.awards.fulfillmentUnknown"),
  }
  const restrictionLabels = {
    [AWARD_RESTRICTIONS.EligibleGroupsOnly]: t(
      "execution.awards.restrictions.eligibleGroupsOnly",
    ),
    [AWARD_RESTRICTIONS.NonWithdrawable]: t(
      "execution.awards.restrictions.nonWithdrawable",
    ),
    [AWARD_RESTRICTIONS.NonTransferable]: t(
      "execution.awards.restrictions.nonTransferable",
    ),
  }
  const unknownAssetLabel = t("execution.awards.unknownAsset")
  return (
    <ul aria-label={t("execution.awards.title")} className="space-y-2">
      {awards.map((award, index) => {
        const { asset, amount } = award
        const descriptions = [
          ...(award.kind === AWARD_KINDS.GiftCredit
            ? [t("execution.awards.giftCredit")]
            : []),
          ...new Set(
            (award.restrictions ?? []).map(
              (restriction) => restrictionLabels[restriction],
            ),
          ),
        ]
        const unit = getAssetLabel(asset, unknownAssetLabel)
        const { text: value } = formatCheckinAwardValue({
          award,
          result,
          locale: i18n.language,
          currencyType,
          exchangeRate,
          unknownAssetLabel,
          unknownAmountLabel: (asset) =>
            t("execution.awards.amountUnknown", { asset }),
        })
        return (
          <li key={`${award.id}-${index}`}>
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
              <span className="font-medium text-foreground tabular-nums">
                {value}
              </span>
              <span className="text-xs text-muted-foreground">
                {fulfillmentLabels[award.fulfillment]}
              </span>
              {amount.status === OBSERVATION_STATUSES.Stale && (
                <span className="text-xs text-muted-foreground">
                  {t("account:financial.lastKnown")}
                </span>
              )}
              {amount.source.kind === EVIDENCE_KINDS.Legacy && (
                <span className="text-xs text-muted-foreground">
                  {t("account:financial.olderRecord")}
                </span>
              )}
            </div>
            {descriptions.length > 0 && (
              <p className="mt-1 text-xs text-muted-foreground">
                {descriptions.map((description, index) => (
                  <Fragment key={description}>
                    {index > 0 && " · "}
                    <span className="inline-block">{description}</span>
                  </Fragment>
                ))}
              </p>
            )}
            <AwardDetails award={award} unit={unit} inLedger={inLedger} />
          </li>
        )
      })}
    </ul>
  )
}

/** 明细保留原始数值和归属信息，账本内不叠加开发者入口。 */
function AwardDetails({
  award,
  unit,
  inLedger,
}: {
  award: ConfirmedAward
  unit: string
  inLedger: boolean
}) {
  const { t } = useTranslation("autoCheckin")
  const { amount } = award
  const targetLabels = {
    [AWARD_TARGETS.Wallet]: t("execution.awards.wallet"),
    [AWARD_TARGETS.Entitlement]: t("execution.awards.entitlement"),
    [AWARD_TARGETS.Unknown]: t("execution.awards.targetUnknown"),
  }
  return (
    <details className="mt-1 text-xs text-muted-foreground">
      <summary className="w-fit cursor-pointer underline-offset-4 hover:underline focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
        {t("execution.awards.details")}
      </summary>
      <div className="mt-2 space-y-1 break-words">
        {isKnownOrStaleObservation(amount) && (
          <p className="text-foreground tabular-nums">
            {amount.value} {unit}
          </p>
        )}
        <p>{targetLabels[award.target]}</p>
        {(amount.source.kind === EVIDENCE_KINDS.Reported ||
          amount.source.kind === EVIDENCE_KINDS.Derived) && (
          <p>{formatBalanceSource(amount.source, t)}</p>
        )}
        {isKnownOrStaleObservation(amount) && (
          <p>
            {t("execution.awards.observedAt", {
              date: formatLocaleDateTime(amount.observedAt, "-"),
            })}
          </p>
        )}
        {formatBalanceScope(award.scope, t).map((line) => (
          <p key={line}>{line}</p>
        ))}
        {award.validity.kind === BALANCE_VALIDITY_KINDS.Expires && (
          <p>
            {t("account:financial.expires", {
              date: formatLocaleDateTime(award.validity.at, "-"),
            })}
          </p>
        )}
        {award.validity.kind === BALANCE_VALIDITY_KINDS.NoExpiry && (
          <p>{t("execution.awards.noExpiry")}</p>
        )}
        {!inLedger && <AwardEvidence award={award} />}
      </div>
    </details>
  )
}

/** 仅在独立结果页提供技术来源和钱包标识。 */
function AwardEvidence({ award }: { award: ConfirmedAward }) {
  const { t } = useTranslation("autoCheckin")
  const { amount } = award
  return (
    <FinancialObservationDetails>
      <p>{formatBalanceSource(amount.source, t, true)}</p>
      <p>
        {award.scope.authority} · {award.scope.organizationId ?? "—"} ·{" "}
        {award.scope.walletId ?? "—"}
      </p>
      {formatBalanceScope(award.scope, t, true).map((line) => (
        <p key={line}>{line}</p>
      ))}
      {award.validity.kind === BALANCE_VALIDITY_KINDS.Unknown && (
        <p>{t("account:financial.validityUnknown")}</p>
      )}
      {award.exchangedFrom && (
        <p>
          {t("execution.awards.exchangedFrom", {
            event: `${award.exchangedFrom.namespace}/${award.exchangedFrom.id}`,
          })}
        </p>
      )}
    </FinancialObservationDetails>
  )
}

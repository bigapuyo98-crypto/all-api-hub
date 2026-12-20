import { CURRENCIES, QUOTA_PER_USD } from "~/constants/money"
import type { ConfirmedAward } from "~/services/amounts/awards"
import {
  isKnownOrStaleObservation,
  type Amount,
} from "~/services/amounts/balance"
import {
  compareDecimal,
  normalizeDecimalUnits,
} from "~/services/amounts/decimal"
import { ASSET_KINDS } from "~/services/amounts/financialConstants"
import { LEGACY_CHECKIN_AWARD_ID } from "~/services/checkin/autoCheckin/awards"
import type { CurrencyType } from "~/types"
import type { CheckinAccountResult } from "~/types/autoCheckin"
import {
  formatAssetAmount,
  formatBalanceAmount,
  getAssetLabel,
} from "~/utils/core/money"

const COMPACT_FINANCIAL_AMOUNT = { maximumIntegerDigits: 4 } as const

/** 每档留出两个顺位，同档货币优先。 */
function awardPriority({ amount, asset }: ConfirmedAward) {
  const currency = Number(asset.kind === ASSET_KINDS.Currency)
  if (!isKnownOrStaleObservation(amount)) return currency
  return (compareDecimal(amount.value, "0") > 0 ? 4 : 2) + currency
}

/** 只比较金额是否可读及正负，不跨资产比较面值。同档保留首笔。 */
export function selectPrimaryCheckinAward(awards: readonly ConfirmedAward[]) {
  return awards.reduce<ConfirmedAward | undefined>(
    (best, award) =>
      !best || awardPriority(award) > awardPriority(best) ? award : best,
    undefined,
  )
}

interface AwardFormatOptions {
  award: ConfirmedAward
  result: CheckinAccountResult
  locale: string
  currencyType?: CurrencyType
  exchangeRate?: number
  compact?: boolean
  unknownAssetLabel: string
  unknownAmountLabel: (asset: string) => string
}

/** 只有旧版货币奖励使用内部配额单位，原生积分不能换算。 */
function displayAmount(
  { award, result }: AwardFormatOptions,
  value: string,
  convert: boolean,
): Amount | undefined {
  if (convert && award.id === LEGACY_CHECKIN_AWARD_ID) {
    const usd = normalizeDecimalUnits(result.reward?.quota, QUOTA_PER_USD)
    if (usd !== undefined)
      return {
        asset: { kind: ASSET_KINDS.Currency, code: CURRENCIES.USD },
        value: usd,
      }
  }
  return award.asset.kind === ASSET_KINDS.Unknown
    ? undefined
    : { asset: award.asset, value }
}

/** 摘要与明细共用换算条件，防止无效汇率触发默认换算。 */
function canConvertAward({ currencyType, exchangeRate }: AwardFormatOptions) {
  return (
    currencyType !== undefined &&
    exchangeRate !== undefined &&
    Number.isFinite(exchangeRate) &&
    exchangeRate > 0
  )
}

/** 未选择币种或缺少有效汇率时，明细显示原资产。 */
function formatKnownAward(options: AwardFormatOptions, value: string) {
  const {
    award,
    locale,
    currencyType,
    exchangeRate,
    compact,
    unknownAssetLabel,
  } = options
  const convert = canConvertAward(options)
  const amount = displayAmount(options, value, convert)
  if (!amount)
    return value + " " + getAssetLabel(award.asset, unknownAssetLabel)
  if (!compact && !convert) return "+" + formatAssetAmount(amount, locale)
  return (
    "+" +
    formatBalanceAmount(
      amount,
      locale,
      convert ? currencyType : undefined,
      convert ? exchangeRate : undefined,
      compact ? COMPACT_FINANCIAL_AMOUNT : undefined,
    )
  )
}

/** 摘要使用余额的紧凑格式，明细保留原生资产单位及精度。 */
export function formatCheckinAwardValue(options: AwardFormatOptions) {
  const { amount, asset } = options.award
  if (!isKnownOrStaleObservation(amount)) {
    const text = options.unknownAmountLabel(
      getAssetLabel(asset, options.unknownAssetLabel),
    )
    return { text, isKnown: false, isPositive: false }
  }
  return {
    text: formatKnownAward(options, amount.value),
    isKnown: true,
    isPositive: compareDecimal(amount.value, "0") > 0,
  }
}

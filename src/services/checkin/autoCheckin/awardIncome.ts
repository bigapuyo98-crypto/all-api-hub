import { AUTO_CHECKIN_METHOD_IDS } from "~/constants/checkIn"
import { CURRENCIES } from "~/constants/money"
import type { ConfirmedAward } from "~/services/amounts/awards"
import {
  ASSET_KINDS,
  AWARD_FULFILLMENT,
  AWARD_TARGETS,
  EVIDENCE_KINDS,
  FINANCIAL_COVERAGE,
  FINANCIAL_SUBJECT_KINDS,
  INCOME_CLASSIFICATIONS,
  OBSERVATION_STATUSES,
} from "~/services/amounts/financialConstants"
import type { FinancialIncomeFact } from "~/services/amounts/income"
import {
  GOGOGO_CHECK_IN_ENDPOINT,
  GOGOGO_REWARD_FIELD,
} from "~/services/apiService/sub2api/checkin/gogogoCheckInProtocol"
import {
  safeReadCheckinAwards,
  selectCurrentCheckinAwardsResult,
} from "~/services/checkin/autoCheckin/awards"
import type { DisplaySiteData } from "~/types"
import { sanitizeOriginUrl } from "~/utils/core/url"

export type AwardIncomeAccount = Pick<DisplaySiteData, "id"> &
  Partial<
    Pick<
      DisplaySiteData,
      | "siteType"
      | "baseUrl"
      | "authType"
      | "userId"
      | "checkIn"
      | "latestCheckInAwardResult"
    >
  >

/** 只有轻享AI 原生回执证明了这一笔美元已记入钱包。 */
function isWalletCredit({
  id,
  asset,
  amount,
  target,
  fulfillment,
}: ConfirmedAward) {
  const { source } = amount
  return (
    id === GOGOGO_REWARD_FIELD &&
    target === AWARD_TARGETS.Wallet &&
    fulfillment === AWARD_FULFILLMENT.Credited &&
    asset.kind === ASSET_KINDS.Currency &&
    asset.code === CURRENCIES.USD &&
    source.kind === EVIDENCE_KINDS.Reported &&
    source.operation === GOGOGO_CHECK_IN_ENDPOINT &&
    source.inputs?.includes(GOGOGO_REWARD_FIELD)
  )
}

/** 同一来源的重复账号共用远端身份，缺少身份时只认本地记录。 */
function incomeIdentity(account: AwardIncomeAccount) {
  const user = account.userId?.trim()
  const origin = sanitizeOriginUrl(account.baseUrl)
  return user && origin
    ? JSON.stringify([account.siteType, origin, user])
    : JSON.stringify([account.id])
}

/** 按已保存的站点日和方法判断回执是否仍属于当前周期。 */
function currentAward(account: AwardIncomeAccount, asOf: number) {
  const result = account.latestCheckInAwardResult
  if (
    result?.methodId !== AUTO_CHECKIN_METHOD_IDS.GogogoDailyCheckIn ||
    result.accountId !== account.id ||
    !account.siteType ||
    result.timestamp > asOf
  )
    return
  const awards = safeReadCheckinAwards(result)
  if (!selectCurrentCheckinAwardsResult(result, account, asOf, awards)) return
  return awards.find(
    (award) =>
      award.amount.source.adapter === account.siteType && isWalletCredit(award),
  )
}

/** 回执可随同日后续结果保留，收入日期始终取原始到账观测。 */
function gogogoIncome(
  account: AwardIncomeAccount,
  asOf: number,
  window: FinancialIncomeFact["window"],
) {
  const award = currentAward(account, asOf)
  if (!award) return
  const { asset, amount, scope } = award
  if (
    scope.subject.kind !== FINANCIAL_SUBJECT_KINDS.Account ||
    scope.subject.accountId !== account.id ||
    scope.authority !== sanitizeOriginUrl(account.baseUrl) ||
    amount.status !== OBSERVATION_STATUSES.Known ||
    amount.observedAt < window.start ||
    amount.observedAt > asOf
  )
    return
  const fact: FinancialIncomeFact = {
    asset,
    amount,
    scope,
    window,
    coverage: FINANCIAL_COVERAGE.Partial,
    classification: INCOME_CLASSIFICATIONS.Grant,
  }
  return { id: account.id, fact, value: amount.value }
}

/** 原生流水覆盖同一用户的所有本地副本，钱包用途限制保留在回执内。 */
export function checkInIncomeCredits(
  accounts: readonly AwardIncomeAccount[],
  nativeIds: ReadonlySet<string>,
  asOf: number,
  window: FinancialIncomeFact["window"],
) {
  if (!accounts.some((account) => account.latestCheckInAwardResult)) return []
  const covered = new Set(
    accounts.filter(({ id }) => nativeIds.has(id)).map(incomeIdentity),
  )
  return accounts.flatMap((account) => {
    if (!account.latestCheckInAwardResult) return []
    const wallet = incomeIdentity(account)
    if (covered.has(wallet)) return []
    const credit = gogogoIncome(account, asOf, window)
    return credit ? [{ ...credit, deduplicationKey: wallet }] : []
  })
}

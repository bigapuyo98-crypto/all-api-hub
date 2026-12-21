import {
  CHECK_IN_METHOD_DETECTION_OUTCOMES,
  CHECK_IN_METHOD_STATUS_OUTCOMES,
  CHECK_IN_METHOD_TODAY_STATUSES,
} from "~/constants/checkIn"
import { accountBalanceScope } from "~/services/accounts/balanceSnapshot"
import { quotaAssetSchema, type Asset } from "~/services/amounts/assets"
import {
  confirmedAward,
  confirmedAwardSchema,
  mergeConfirmedAwards,
  type ConfirmedAward,
} from "~/services/amounts/awards"
import {
  isKnownOrStaleObservation,
  type EvidenceRef,
} from "~/services/amounts/balance"
import {
  ASSET_KINDS,
  AWARD_FULFILLMENT,
  AWARD_TARGETS,
  BALANCE_VALIDITY_KINDS,
  EVIDENCE_KINDS,
  FINANCIAL_SUBJECT_KINDS,
  SCOPE_SELECTION_KINDS,
} from "~/services/amounts/financialConstants"
import { resolveSelectedCheckInMethod } from "~/services/checkin/autoCheckin/discovery/inspection"
import {
  getCheckInSiteAttribution,
  getReportedCheckInDay,
  isCheckInMethodStatusCurrent,
} from "~/services/checkin/autoCheckin/domain"
import {
  canAutomaticallyRetryCheckinResult,
  isRetryableCheckinResult,
} from "~/services/checkin/autoCheckin/execution/resultPolicy"
import {
  getAutoCheckinCandidateMethodIds,
  getCheckInMethodNextPeriodResetAt,
  getCheckInMethodStatusPeriodKey,
  getCheckInResetTimeZone,
  isCheckInMethodId,
  reportsCheckInResetTimeZone,
  reportsCheckInServerDay,
} from "~/services/checkin/autoCheckin/providers/registry"
import {
  getCheckInDayDispatchDeadline,
  isCheckInObservationCurrent,
} from "~/services/checkin/statusObservation"
import type { DisplaySiteData, SiteAccount } from "~/types"
import {
  CHECKIN_RESULT_STATUS,
  type CheckinAccountResult,
} from "~/types/autoCheckin"
import type { CheckInMethodId, CheckInMethodStatus } from "~/types/checkIn"
import {
  createUnixDayKeyFormatter,
  formatLocalDayKey,
  getDayKeyFromUnixSeconds,
  parseDayKey,
} from "~/utils/core/dayKey"

/** Identifies the legacy reward projection whose display still supports quota conversion. */
export const LEGACY_CHECKIN_AWARD_ID = "legacy-reward"

/** Adapt one confirmed grant; unknown amount, scope and expiry never become zero or unrestricted. */
export function accountAward(
  account: SiteAccount,
  input: {
    id: string
    operation: string
    field: string
    asset: Asset
    value: unknown
    nativeUnitsPerAsset?: number
    target?: ConfirmedAward["target"]
    fulfillment?: ConfirmedAward["fulfillment"]
    kind?: ConfirmedAward["kind"]
    restrictions?: ConfirmedAward["restrictions"]
    event?: ConfirmedAward["event"]
    validity?: ConfirmedAward["validity"]
    scope?: ConfirmedAward["scope"]
    observedAt?: number
    adapter?: string
    contractVersion?: string
    amountInputs?: EvidenceRef["amountInputs"]
  },
): ConfirmedAward {
  const source: EvidenceRef = {
    adapter: input.adapter ?? account.site_type,
    operation: input.operation,
    contractVersion: input.contractVersion ?? "1",
    kind: EVIDENCE_KINDS.Reported,
    inputs: [input.field],
    ...(input.amountInputs ? { amountInputs: input.amountInputs } : {}),
  }
  return confirmedAward({
    id: input.id,
    asset: input.asset,
    value: input.value,
    nativeUnitsPerAsset: input.nativeUnitsPerAsset,
    source,
    observedAt: input.observedAt ?? Date.now(),
    scope:
      input.scope ??
      accountBalanceScope({ baseUrl: account.site_url, accountId: account.id }),
    validity: input.validity ?? { kind: BALANCE_VALIDITY_KINDS.Unknown },
    target: input.target ?? AWARD_TARGETS.Unknown,
    fulfillment: input.fulfillment ?? AWARD_FULFILLMENT.Unknown,
    ...(input.kind ? { kind: input.kind } : {}),
    ...(input.restrictions ? { restrictions: input.restrictions } : {}),
    ...(input.event ? { event: input.event } : {}),
  })
}

/** The sole legacy reward read bridge; reading never rewrites the stored result. */
export function readCheckinAwards(
  result: Pick<
    CheckinAccountResult,
    "accountId" | "timestamp" | "awards" | "reward"
  >,
): ConfirmedAward[] {
  if (result.awards !== undefined)
    return confirmedAwardSchema.array().parse(result.awards)
  const reward = result.reward
  if (!reward || typeof reward !== "object") return []
  const native = quotaAssetSchema.safeParse(reward.asset)
  const asset: Asset =
    reward.asset !== undefined
      ? native.success
        ? { kind: ASSET_KINDS.Quota, ...native.data }
        : { kind: ASSET_KINDS.Unknown }
      : {
          kind: ASSET_KINDS.Quota,
          id: "legacy:checkin:quota",
          label: "quota",
          displayScale: 1,
          displayLabel: "quota",
        }
  return [
    confirmedAward({
      id: LEGACY_CHECKIN_AWARD_ID,
      asset,
      value: reward.asset !== undefined ? reward.amount : reward.quota,
      observedAt: result.timestamp,
      source: {
        adapter: "legacy",
        contractVersion: "1",
        operation: "stored-checkin-reward",
        kind: EVIDENCE_KINDS.Legacy,
        inputs: [reward.asset !== undefined ? "reward.amount" : "reward.quota"],
      },
      scope: {
        subject: {
          kind: FINANCIAL_SUBJECT_KINDS.Account,
          accountId: result.accountId,
        },
        authority: `legacy:${result.accountId}`,
        models: { kind: SCOPE_SELECTION_KINDS.Unknown },
        keys: { kind: SCOPE_SELECTION_KINDS.Unknown },
        projects: { kind: SCOPE_SELECTION_KINDS.Unknown },
        groups: { kind: SCOPE_SELECTION_KINDS.Unknown },
      },
    }),
  ]
}

type AwardAccount = Partial<
  Pick<DisplaySiteData, "checkIn" | "siteType" | "baseUrl" | "authType">
>

/** 单条损坏的历史记录不影响其他账号展示。 */
export function safeReadCheckinAwards(
  result: CheckinAccountResult,
): ConfirmedAward[] {
  try {
    return readCheckinAwards(result)
  } catch {
    return []
  }
}

/** 停用或暂未选择方法不抹去奖励，已知归属冲突才排除。 */
function ownsMethod(
  methodId: CheckInMethodId,
  { checkIn, siteType, baseUrl, authType }: AwardAccount,
) {
  const knowledge = checkIn?.methodKnowledge.methods[methodId]
  if (
    knowledge?.detection?.outcome ===
    CHECK_IN_METHOD_DETECTION_OUTCOMES.Unsupported
  )
    return false
  if (!siteType) return true
  if (
    !getAutoCheckinCandidateMethodIds(siteType, baseUrl, authType).includes(
      methodId,
    )
  )
    return false
  if (!checkIn) return true
  const selected = resolveSelectedCheckInMethod({
    config: checkIn,
    siteType,
    siteUrl: baseUrl,
    authType,
  })
  return selected === null || selected === methodId
}

/** 忽略旧记录里格式正确但实际不存在的日期。 */
function validSiteDay({ siteDay }: CheckinAccountResult) {
  return typeof siteDay === "string" && parseDayKey(siteDay)
    ? siteDay
    : undefined
}

/** 本地日历优先使用已保存的归属日。 */
function isLocalAwardCurrent(result: CheckinAccountResult, now: number) {
  const day = validSiteDay(result)
  return day
    ? day === formatLocalDayKey(new Date(now))
    : isCheckInObservationCurrent(result.timestamp, undefined, now)
}

/** 上次确认的日期和时区在探测失败时仍有参考价值。 */
function knownStatus(status?: CheckInMethodStatus) {
  return status?.outcome === CHECK_IN_METHOD_STATUS_OUTCOMES.Unknown
    ? status.lastKnown
    : status
}

/** 用实际日期格式化器校验运行环境支持的时区。 */
function validTimeZone(zone?: string) {
  if (!zone) return undefined
  try {
    createUnixDayKeyFormatter(zone)
    return zone
  } catch {
    return undefined
  }
}

/** 只有能报告时区的部署可以覆盖方法的静态日历。 */
function resolveValidCheckInResetTimeZone(
  methodId: CheckInMethodId,
  siteUrl?: string,
  observedTimeZone?: string,
) {
  const observed = reportsCheckInResetTimeZone(methodId, siteUrl)
    ? validTimeZone(observedTimeZone)
    : undefined
  if (observed) return observed
  return validTimeZone(getCheckInResetTimeZone(methodId))
}

/** 优先使用奖励发生时保存的日历，旧记录再读取方法状态。 */
function awardTimeZone(
  result: CheckinAccountResult,
  methodId: CheckInMethodId,
  account: AwardAccount,
) {
  const status = account.checkIn?.methodKnowledge.methods[methodId]?.status
  return resolveValidCheckInResetTimeZone(
    methodId,
    account.baseUrl,
    result.resetTimeZone ?? knownStatus(status)?.resetTimeZone,
  )
}

/** 超出日期范围的旧时间戳无法确定站点日期。 */
function safeGetAwardSiteDay(result: CheckinAccountResult, timeZone: string) {
  const day = validSiteDay(result)
  if (day) return day
  try {
    return getDayKeyFromUnixSeconds(
      Math.floor(result.timestamp / 1000),
      timeZone,
    )
  } catch {
    return undefined
  }
}

/** 没有站点归属日时，须同时有当天结果和有效的已签到证据。 */
function serverDayMatches(
  result: CheckinAccountResult,
  methodId: CheckInMethodId,
  status: CheckInMethodStatus | undefined,
  now: number,
) {
  const current = isCheckInMethodStatusCurrent(methodId, status, now)
  const today =
    status?.outcome === CHECK_IN_METHOD_STATUS_OUTCOMES.Known && current
      ? status.today
      : undefined
  if (today === CHECK_IN_METHOD_TODAY_STATUSES.NotChecked) return false
  const day = validSiteDay(result)
  const recent = isCheckInObservationCurrent(result.timestamp, undefined, now)
  if (!day) return today === CHECK_IN_METHOD_TODAY_STATUSES.Checked && recent
  return matchesReportedDay(day, methodId, knownStatus(status), now, recent)
}

/** 站点未提供重置时区时，以服务端日期为准，并兼顾设备跨午夜。 */
function matchesReportedDay(
  day: string,
  methodId: CheckInMethodId,
  known: CheckInMethodStatus | undefined,
  now: number,
  recent: boolean,
) {
  const reported = getReportedCheckInDay(methodId, known)
  const local = day === formatLocalDayKey(new Date(now))
  if (!reported) return local || recent
  return (
    day === reported &&
    (local || isCheckInMethodStatusCurrent(methodId, known, now))
  )
}

/** 非午夜周期需要核对每笔已知金额的原始观测，防止后续执行延长奖励。 */
function isAwardCurrent(
  result: CheckinAccountResult,
  awards: ConfirmedAward[],
  account: AwardAccount,
  now: number,
) {
  const { methodId } = result
  if (!isCheckInMethodId(methodId)) return isLocalAwardCurrent(result, now)
  if (!ownsMethod(methodId, account)) return false
  const period = getCheckInMethodStatusPeriodKey(methodId, now)
  if (period !== undefined) {
    const current = (timestamp: number) =>
      getCheckInMethodStatusPeriodKey(methodId, timestamp) === period
    return (
      current(result.timestamp) &&
      awards.every(
        ({ amount }) =>
          !isKnownOrStaleObservation(amount) || current(amount.observedAt),
      )
    )
  }
  return isCalendarAwardCurrent(result, methodId, account, now)
}

/** 先看服务端直接报告的日期，其次是重置时区，最后使用设备日期。 */
function isCalendarAwardCurrent(
  result: CheckinAccountResult,
  methodId: CheckInMethodId,
  account: AwardAccount,
  now: number,
) {
  if (reportsCheckInServerDay(methodId))
    return serverDayMatches(
      result,
      methodId,
      account.checkIn?.methodKnowledge.methods[methodId]?.status,
      now,
    )
  const zone = awardTimeZone(result, methodId, account)
  return zone
    ? safeGetAwardSiteDay(result, zone) ===
        getDayKeyFromUnixSeconds(Math.floor(now / 1000), zone)
    : isLocalAwardCurrent(result, now)
}

/** 签到结果可能被后续失败或停用覆盖，已确认的奖励独立判断。 */
export function selectCurrentCheckinAwardsResult(
  result: CheckinAccountResult | undefined,
  account: AwardAccount,
  now: number,
  awards = result ? safeReadCheckinAwards(result) : [],
) {
  if (!result || !Number.isFinite(result.timestamp)) return undefined
  return awards.length && isAwardCurrent(result, awards, account, now)
    ? result
    : undefined
}

/** 设备午夜由余额时钟统一处理，只需追加站点特有的截止时间。 */
export function getCheckinAwardResetDeadline(
  result: CheckinAccountResult | undefined,
  account: AwardAccount,
  now: number,
) {
  if (!result || !isCheckInMethodId(result.methodId)) return undefined
  const periodEnd = getCheckInMethodNextPeriodResetAt(result.methodId, now)
  if (periodEnd !== undefined) return periodEnd
  const zone = awardTimeZone(result, result.methodId, account)
  if (!zone) return undefined
  const day = getDayKeyFromUnixSeconds(Math.floor(now / 1000), zone)
  return getCheckInDayDispatchDeadline(day, zone, now)
}

/** Only award-bearing executions contribute receipt identity; legacy observations have none. */
function awardReceiptIds(result: CheckinAccountResult): string[] {
  if (!result.awards?.length) return []
  const ids = result.awardExecutionReceiptIds ?? [result.executionReceiptId]
  return [
    ...new Set(
      ids.filter((id): id is string => typeof id === "string" && id.length > 0),
    ),
  ]
}

/** 归属日优先取自记录，旧记录再用方法日历推导。 */
function getAwardSiteDay(
  result: CheckinAccountResult,
  methodId?: string,
  resetTimeZone?: string,
): string | undefined {
  const day = validSiteDay(result)
  if (day) return day
  const { resetTimeZone: zone = resetTimeZone } = result
  return getCheckInSiteAttribution(methodId, result.timestamp, zone).siteDay
}

/** 协议周期优先于自然日，避免跨重置合并或在午夜提前清空。 */
function sharedAwardPeriod(
  previous: CheckinAccountResult,
  incoming: CheckinAccountResult,
  methodId: string | undefined,
  resetTimeZone: string | undefined,
) {
  if (isCheckInMethodId(methodId)) {
    const period = getCheckInMethodStatusPeriodKey(methodId, previous.timestamp)
    if (period !== undefined)
      return period ===
        getCheckInMethodStatusPeriodKey(methodId, incoming.timestamp)
        ? { siteDay: validSiteDay(previous) || validSiteDay(incoming) }
        : undefined
  }
  const previousDay = getAwardSiteDay(previous, methodId, resetTimeZone)
  const incomingDay = getAwardSiteDay(incoming, methodId, resetTimeZone)
  const start = previousDay || formatLocalDayKey(new Date(previous.timestamp))
  const end = incomingDay || formatLocalDayKey(new Date(incoming.timestamp))
  if (start !== end) return undefined
  return { siteDay: previousDay || incomingDay }
}

type AwardOwner = Pick<
  SiteAccount,
  "site_type" | "site_url" | "checkIn" | "authType"
>

/** 旧记录可能缺少方法标识，已知的方法仍须属于当前账号。 */
function sameAwardOwner(
  previous: CheckinAccountResult,
  incoming: CheckinAccountResult,
  account?: AwardOwner,
) {
  if (previous.accountId !== incoming.accountId) return false
  if (
    previous.methodId &&
    incoming.methodId &&
    previous.methodId !== incoming.methodId
  )
    return false
  const methodId = incoming.methodId ?? previous.methodId
  if (!account || !isCheckInMethodId(methodId)) return true
  return ownsMethod(methodId, {
    siteType: account.site_type,
    baseUrl: account.site_url,
    checkIn: account.checkIn,
    authType: account.authType,
  })
}

/** 只有同一账号、同一方法、同一周期的记录才可共享奖励凭据。 */
export function preserveCheckinAwards(
  previous: CheckinAccountResult | undefined,
  incoming: CheckinAccountResult,
  {
    account,
    preferPreviousResult = false,
  }: { account?: AwardOwner; preferPreviousResult?: boolean } = {},
): CheckinAccountResult {
  if (!previous) return incoming
  const selected = preferPreviousResult ? previous : incoming
  if (!sameAwardOwner(previous, incoming, account)) return selected
  const { methodId = previous.methodId } = incoming
  const resetTimeZone =
    selected.resetTimeZone ?? incoming.resetTimeZone ?? previous.resetTimeZone
  const period = sharedAwardPeriod(previous, incoming, methodId, resetTimeZone)
  if (!period) return selected
  return mergeAwardReceipts(previous, incoming, selected, {
    methodId,
    resetTimeZone,
    siteDay: period.siteDay,
  })
}

/** 回填方法只可收紧重试资格，不能重新开放已禁止的重试。 */
function withAwardMethod(
  result: CheckinAccountResult,
  methodId?: string,
): CheckinAccountResult {
  if (!methodId || result.methodId) return result
  if (
    result.status === CHECKIN_RESULT_STATUS.FAILED ||
    result.status === CHECKIN_RESULT_STATUS.UNCERTAIN
  ) {
    return {
      ...result,
      methodId,
      retryable:
        isRetryableCheckinResult(result) &&
        canAutomaticallyRetryCheckinResult(result, methodId),
    }
  }
  return { ...result, methodId }
}

/** 合并已确认奖励和本地执行凭据，保留选定记录的执行状态。 */
function mergeAwardReceipts(
  previous: CheckinAccountResult,
  incoming: CheckinAccountResult,
  selected: CheckinAccountResult,
  {
    methodId,
    resetTimeZone,
    siteDay,
  }: Pick<CheckinAccountResult, "methodId" | "resetTimeZone" | "siteDay">,
) {
  const previousAwards = readCheckinAwards(previous)
  const incomingAwards = readCheckinAwards(incoming)
  if (
    !incomingAwards.length &&
    (selected === previous || !previousAwards.length)
  )
    return selected
  const previousReceipts = awardReceiptIds(previous)
  const incomingReceipts = awardReceiptIds(incoming)
  const awards = isAwardReplay(
    previous,
    incoming,
    previousReceipts,
    incomingReceipts,
  )
    ? previousAwards
    : mergeConfirmedAwards(previousAwards, incomingAwards)
  return {
    ...withAwardMethod(selected, methodId),
    ...(siteDay ? { siteDay } : {}),
    ...(resetTimeZone ? { resetTimeZone } : {}),
    awards,
    awardExecutionReceiptIds: [
      ...new Set([...previousReceipts, ...incomingReceipts]),
    ],
  }
}

/** 重复投递可能只包含部分观测，凭据或同一组奖励均可识别重放。 */
function isAwardReplay(
  previous: CheckinAccountResult,
  incoming: CheckinAccountResult,
  previousReceipts: string[],
  incomingReceipts: string[],
) {
  return (
    (incomingReceipts.length > 0 &&
      incomingReceipts.every((id) => previousReceipts.includes(id))) ||
    (incoming.awards === previous.awards && incoming.awards !== undefined)
  )
}

import { z } from "zod"

import { isAgentRouterLoginUrl } from "~/services/accountLogin/providers/agentrouter/config"
import { isSameRemoteAccountEndpoint } from "~/services/accounts/identity/accountIdentity"
import { parseDecimal } from "~/services/amounts/decimal"
import type { IncomeSourceSummary } from "~/services/apiService/newApiFamily/default/incomeLogParsing"
import type {
  AccountObservedMetric,
  AccountSyncedProfileSnapshot,
  SiteAccount,
} from "~/types"

const timestamp = z.number().int().nonnegative()
const name = z.string().trim().min(1)
const metric = <T extends z.ZodType>(value: T) =>
  z
    .object({ value, observedAt: timestamp, lastKnown: z.boolean().optional() })
    .optional()
const profileSchema = z.object({
  origin: name.refine(isAgentRouterLoginUrl),
  userId: name,
  observedAt: timestamp,
  lifetimeUsedUsd: metric(
    z
      .string()
      .refine(
        (value) => parseDecimal(value) === value && !value.startsWith("-"),
      ),
  ),
  lifetimeRequestCount: metric(z.number().int().nonnegative()),
  userGroup: metric(name),
  previousUserGroup: metric(name).catch(undefined),
  availableModels: metric(
    z.array(name).transform((names) => [...new Set(names)]),
  ),
})

/** 分组按各自的有效观测时间比较，资料的其他字段可能更新得更晚。 */
function changedFrom(
  current?: AccountObservedMetric<string>,
  previous?: AccountObservedMetric<string>,
) {
  if (
    current &&
    previous &&
    previous.observedAt < current.observedAt &&
    previous.value !== current.value
  ) {
    return { value: previous.value, observedAt: previous.observedAt }
  }
}

/** 导入的可选资料有误时仍允许读取账号本身。 */
export function normalizeSyncedProfile(
  raw: unknown,
): AccountSyncedProfileSnapshot | undefined {
  const profile = profileSchema.safeParse(raw).data
  if (profile?.previousUserGroup) {
    profile.previousUserGroup = changedFrom(
      profile.userGroup,
      profile.previousUserGroup,
    )
  }
  return profile
}

/** 即使备份中混入其他账号的数据，也不向当前账号展示或合并。 */
export function profileForAccount(account: SiteAccount) {
  const profile = account.account_info.syncedProfile
  return profile &&
    isSameRemoteAccountEndpoint(account, {
      ...profile,
      site_type: account.site_type,
    })
    ? profile
    : undefined
}

export interface CheckInAccountSync {
  accountId: string
  site_type: SiteAccount["site_type"]
  expectedGeneration?: number
  origin: string
  userId: string
  observedAt: number
  quota?: string
  lifetimeUsedUsd?: string
  lifetimeRequestCount?: number
  userGroup?: string
  availableModels?: string[]
  todayIncome?: {
    sources: IncomeSourceSummary[]
    windowStartMs: number
    windowEndMs: number
    timeZone: string
    observedAt: number
  }
}

/** 重复回执不清除已有变更，读取失败则保留最近两次有效分组。 */
function mergeGroup(
  previous: AccountSyncedProfileSnapshot | undefined,
  read: CheckInAccountSync,
) {
  const current = previous?.userGroup
  const previousUserGroup = previous?.previousUserGroup
  const { observedAt } = read
  if (current && observedAt <= current.observedAt)
    return { userGroup: current, previousUserGroup }
  const value = name.safeParse(read.userGroup).data
  if (!value)
    return {
      userGroup: current && { ...current, lastKnown: true },
      previousUserGroup,
    }
  const userGroup = { value, observedAt }
  return { userGroup, previousUserGroup: changedFrom(userGroup, current) }
}

/** 仅在来源和远端账号保持一致时沿用上一次读取。 */
function matchingProfile(
  profile: AccountSyncedProfileSnapshot | undefined,
  read: CheckInAccountSync,
) {
  return profile?.origin === read.origin && profile.userId === read.userId
    ? profile
    : undefined
}

/** 部分读取失败时按字段沿用旧值，保留原观测时间。 */
export function mergeSyncedProfile(
  saved: AccountSyncedProfileSnapshot | undefined,
  read: CheckInAccountSync,
): AccountSyncedProfileSnapshot {
  const { origin, userId, observedAt } = read
  const previous = matchingProfile(saved, read)
  if (previous && observedAt < previous.observedAt) return previous
  /** 零值和空列表均是有效的新观测。 */
  function update<T>(value: T | undefined, old?: AccountObservedMetric<T>) {
    if (value !== undefined) return { value, observedAt }
    return old && { ...old, lastKnown: true }
  }
  return {
    origin,
    userId,
    observedAt,
    lifetimeUsedUsd: update(read.lifetimeUsedUsd, previous?.lifetimeUsedUsd),
    lifetimeRequestCount: update(
      read.lifetimeRequestCount,
      previous?.lifetimeRequestCount,
    ),
    ...mergeGroup(previous, read),
    availableModels: update(read.availableModels, previous?.availableModels),
  }
}

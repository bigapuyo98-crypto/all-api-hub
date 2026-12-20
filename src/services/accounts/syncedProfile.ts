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
  availableModels: metric(
    z.array(name).transform((names) => [...new Set(names)]),
  ),
})

/** 导入的可选资料有误时仍允许读取账号本身。 */
export function normalizeSyncedProfile(
  raw: unknown,
): AccountSyncedProfileSnapshot | undefined {
  return profileSchema.safeParse(raw).data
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

/** 部分读取失败时按字段沿用旧值，保留原观测时间。 */
export function mergeSyncedProfile(
  previous: AccountSyncedProfileSnapshot | undefined,
  read: CheckInAccountSync,
): AccountSyncedProfileSnapshot {
  const { origin, userId, observedAt } = read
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
    userGroup: update(read.userGroup, previous?.userGroup),
    availableModels: update(read.availableModels, previous?.availableModels),
  }
}

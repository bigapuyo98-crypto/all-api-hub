import { logger } from "~/services/checkin/autoCheckin/diagnostics"
import type { SiteAccount } from "~/types"
import { pingRuntimeKeepAlive } from "~/utils/browser/runtime"
import { tryParseOrigin } from "~/utils/core/urlParsing"

export const SAME_SITE_CHECKIN_MIN_DELAY_MS = 55_000
export const SAME_SITE_CHECKIN_MAX_DELAY_MS = 180_000

const MV3_KEEPALIVE_INTERVAL_MS = 20_000

type SiteAccountKeyInput = Pick<SiteAccount, "id" | "site_url">

interface IndexedAccount<TAccount> {
  account: TAccount
  index: number
}

export interface SameSitePacingOptions<TResult> {
  pickDelayMs?: () => number
  wait?: (delayMs: number) => Promise<void>
  shouldPaceAfter?: (result: TResult) => boolean
}

/** 仅对合法同源站点串行限速；缺少或无法解析 URL 的账号按各自 ID 隔离。 */
export function resolveSameSiteCheckInKey(
  account: SiteAccountKeyInput,
): string {
  return tryParseOrigin(account.site_url) ?? `account:${account.id}`
}

/** 在 [55_000, 180_000] 毫秒区间内均匀采样整数等待时长。 */
export function randomSameSiteCheckInDelayMs(
  random: () => number = Math.random,
): number {
  const span =
    SAME_SITE_CHECKIN_MAX_DELAY_MS - SAME_SITE_CHECKIN_MIN_DELAY_MS + 1
  const clamped = Math.min(Math.max(random(), 0), 1 - Number.EPSILON)
  return SAME_SITE_CHECKIN_MIN_DELAY_MS + Math.floor(clamped * span)
}

/** MV3 后台空闲 30 秒会被回收，等待期间每 20 秒触发一次零副作用 API 保活。 */
export function waitWithExtensionKeepAlive(delayMs: number): Promise<void> {
  if (delayMs <= 0) return Promise.resolve()

  return new Promise((resolve) => {
    const keepaliveId = globalThis.setInterval(
      pingRuntimeKeepAlive,
      MV3_KEEPALIVE_INTERVAL_MS,
    )

    globalThis.setTimeout(() => {
      globalThis.clearInterval(keepaliveId)
      resolve()
    }, delayMs)
  })
}

/** 按规范化站点 origin 分组，保留每条账号的原始索引顺序。 */
function groupAccountsBySiteKey<TAccount extends SiteAccountKeyInput>(
  accounts: readonly TAccount[],
): Map<string, IndexedAccount<TAccount>[]> {
  const groups = new Map<string, IndexedAccount<TAccount>[]>()
  accounts.forEach((account, index) => {
    const key = resolveSameSiteCheckInKey(account)
    const group = groups.get(key)
    if (group) group.push({ account, index })
    else groups.set(key, [{ account, index }])
  })
  return groups
}

/** 同源账号串行执行并在相邻实际签到间插入随机 55-180 秒间隔，不同站点并行。 */
export async function runAccountsWithSameSitePacing<
  TAccount extends SiteAccountKeyInput,
  TResult,
>(
  accounts: readonly TAccount[],
  execute: (account: TAccount) => Promise<TResult>,
  options: SameSitePacingOptions<TResult> = {},
): Promise<TResult[]> {
  const {
    pickDelayMs = randomSameSiteCheckInDelayMs,
    wait = waitWithExtensionKeepAlive,
    shouldPaceAfter = () => true,
  } = options
  const results = new Array<TResult>(accounts.length)
  const groups = groupAccountsBySiteKey(accounts)

  await Promise.all(
    Array.from(groups.entries(), async ([origin, items]) => {
      let shouldPaceNext = false
      for (const { account, index } of items) {
        if (shouldPaceNext) {
          const delayMs = pickDelayMs()
          logger.debug("Waiting before next same-site check-in", {
            accountId: account.id,
            origin,
            delayMs,
          })
          await wait(delayMs)
        }
        const outcome = await execute(account)
        results[index] = outcome
        shouldPaceNext = shouldPaceAfter(outcome)
      }
    }),
  )

  return results
}

import { parseDecimal } from "~/services/amounts/decimal"
import {
  INCOME_LOG_TYPES,
  incomeSource,
  type IncomeSourceSummary,
} from "~/services/apiService/newApiFamily/default/incomeLogParsing"
import { isPlainObject, isRecord } from "~/utils/core/object"

/** 先校验十进制原文，避免非整数被浮点舍入成有效次数。 */
function requestCount(raw: unknown) {
  const count = parseDecimal(raw)
  if (!count || !/^\d+$/.test(count)) return undefined
  const value = Number(count)
  return Number.isSafeInteger(value) ? value : undefined
}

/** 内容脚本与后台均只接纳资料白名单中的独立有效字段。 */
export function readAgentRouterFields(data: Record<string, unknown>) {
  const used = parseDecimal(data.used_quota)
  return {
    quota: parseDecimal(data.quota),
    used_quota: used?.startsWith("-") ? undefined : used,
    request_count: requestCount(data.request_count),
    group:
      typeof data.group === "string"
        ? data.group.trim() || undefined
        : undefined,
  }
}

/** 畸形列表不能被当作空列表覆盖上次已确认的模型。 */
export function readAgentRouterModels(data: unknown) {
  if (!Array.isArray(data)) return undefined
  const names = new Set<string>()
  for (const entry of data) {
    let name: unknown = entry
    if (isRecord(entry)) {
      const fallback = entry.name ?? entry.id
      name = entry.model_name ?? fallback
    }
    if (typeof name !== "string" || !name.trim()) return undefined
    names.add(name.trim())
  }
  return [...names]
}

export const AGENT_ROUTER_INCOME_MAX_PAGES = 5

/** 跨上下文的计数只接收非负安全整数。 */
function count(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0
}

/** 累计值必须已经规范化，未记录任何行时金额只能为零。 */
function validSubtotal(sum: unknown, entries: unknown) {
  return (
    typeof sum === "string" &&
    parseDecimal(sum) === sum &&
    count(entries) &&
    (entries > 0 || sum === "0")
  )
}

/** 后台复核内容脚本可读取的最大页数。 */
function validPageCount(value: unknown): value is number {
  return count(value) && value <= AGENT_ROUTER_INCOME_MAX_PAGES
}

/** 区分完整空页、未读到首屏和预算耗尽，防止失败被误认作零收入。 */
function validCoverage(raw: Record<string, unknown>) {
  const pages = raw.contributedPageCount
  if (!validPageCount(pages) || typeof raw.pageLimitReached !== "boolean")
    return false
  if (raw.status === "partial") return pages > 0 || raw.pageLimitReached
  if (raw.pageLimitReached) return false
  if (raw.status === "complete") return pages > 0 && raw.invalidRowCount === 0
  return (
    ["failed", "invalid"].some((status) => raw.status === status) && pages === 0
  )
}

/** 未贡献任何页面的来源不能携带行数或金额。 */
function validSource(
  raw: unknown,
  logType: number,
): raw is IncomeSourceSummary {
  if (
    !isPlainObject(raw) ||
    raw.logType !== logType ||
    !count(raw.invalidRowCount)
  )
    return false
  if (
    !validCoverage(raw) ||
    !validSubtotal(raw.quotaSum, raw.quotaCount) ||
    !validSubtotal(raw.usdTextSum, raw.usdTextCount) ||
    !validSubtotal(raw.cnyTextSum, raw.cnyTextCount)
  )
    return false
  return (
    raw.contributedPageCount !== 0 ||
    [
      raw.quotaCount,
      raw.usdTextCount,
      raw.cnyTextCount,
      raw.invalidRowCount,
    ].every((value) => value === 0)
  )
}

/** 只接收两种有序来源，拒绝额外字段，原始日志不得进入后台。 */
export function readAgentRouterIncomeSnapshot(raw: unknown) {
  if (
    !isPlainObject(raw) ||
    Object.keys(raw).length !== 1 ||
    !Array.isArray(raw.sources)
  )
    return
  const sources: IncomeSourceSummary[] = []
  if (raw.sources.length !== INCOME_LOG_TYPES.length) return
  for (const [index, logType] of INCOME_LOG_TYPES.entries()) {
    const source: unknown = raw.sources[index]
    if (
      !validSource(source, logType) ||
      Object.keys(source).length !== Object.keys(incomeSource(logType)).length
    )
      return
    sources.push(source)
  }
  return sources.some((source) => source.contributedPageCount > 0)
    ? { sources }
    : undefined
}

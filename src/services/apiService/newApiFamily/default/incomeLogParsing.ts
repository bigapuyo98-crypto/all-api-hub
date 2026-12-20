import { CURRENCIES } from "~/constants/money"
import { addDecimal, parseDecimal } from "~/services/amounts/decimal"
import { LogType } from "~/services/history/usageHistory/usageLogModel"
import { isPlainObject, isRecord } from "~/utils/core/object"

import { matchIncomeLogAmount } from "./accountDataUtils"

type IncomeRow =
  | { kind: "invalid" }
  | { kind: "quota"; quotaDecimal: string }
  | { kind: "text"; currency: "USD" | "CNY"; value: string }

/** 先归一化全角货币符号，无法证明币种时不推断美元。 */
function parseTextAmount(
  match: NonNullable<ReturnType<typeof matchIncomeLogAmount>>,
): IncomeRow {
  const symbol = match.currencySymbol.normalize("NFKC")
  const value = parseDecimal(match.rawAmount)
  if (value === undefined) return { kind: "invalid" }
  if (symbol === "$") return { kind: "text", currency: CURRENCIES.USD, value }
  if (symbol === "¥") return { kind: "text", currency: CURRENCIES.CNY, value }
  return { kind: "invalid" }
}

/** 仅缺少额度或明确的零额度允许从正文取值。 */
export function parseIncomeLogRow(item: unknown): IncomeRow {
  if (!isRecord(item)) return { kind: "invalid" }
  const hasQuota = Object.hasOwn(item, "quota")
  if (hasQuota && item.quota !== 0) {
    const quotaDecimal =
      typeof item.quota === "number" ? parseDecimal(item.quota) : undefined
    return quotaDecimal === undefined
      ? { kind: "invalid" }
      : { kind: "quota", quotaDecimal }
  }
  const match =
    typeof item.content === "string" ? matchIncomeLogAmount(item.content) : null
  if (match) return parseTextAmount(match)
  return hasQuota ? { kind: "quota", quotaDecimal: "0" } : { kind: "invalid" }
}

export const INCOME_LOG_TYPES = [LogType.Topup, LogType.System] as const
export type IncomeLogType = (typeof INCOME_LOG_TYPES)[number]

export interface IncomeSourceSummary {
  logType: IncomeLogType
  status: "complete" | "partial" | "invalid" | "failed"
  quotaSum: string
  quotaCount: number
  usdTextSum: string
  usdTextCount: number
  cnyTextSum: string
  cnyTextCount: number
  invalidRowCount: number
  contributedPageCount: number
  pageLimitReached: boolean
}

/** 在收到可信页前，空小计不能代表已确认的零收入。 */
export function incomeSource(logType: IncomeLogType): IncomeSourceSummary {
  return {
    logType,
    status: "failed",
    quotaSum: "0",
    quotaCount: 0,
    usdTextSum: "0",
    usdTextCount: 0,
    cnyTextSum: "0",
    cnyTextCount: 0,
    invalidRowCount: 0,
    contributedPageCount: 0,
    pageLimitReached: false,
  }
}

/** 正文币种与额度各自累计，保留原始计价单位。 */
function textKey(currency: "USD" | "CNY") {
  return currency === CURRENCIES.USD ? "usdText" : "cnyText"
}

/** 各币种独立求和，单行越界不能抹掉其他已确认金额。 */
export function addIncomeRow(source: IncomeSourceSummary, row: IncomeRow) {
  if (row.kind === "invalid") {
    source.invalidRowCount++
    return
  }
  const key = row.kind === "quota" ? "quota" : textKey(row.currency)
  const value = row.kind === "quota" ? row.quotaDecimal : row.value
  try {
    source[`${key}Sum`] = addDecimal(source[`${key}Sum`], value)
    source[`${key}Count`]++
  } catch {
    source.invalidRowCount++
  }
}

interface IncomeQuery {
  startTimestamp: number
  endTimestamp: number
  matchesUser(value: unknown): boolean
}

/** 上游按秒使用闭区间，缺失时间沿用请求窗口。 */
function timeScope(at: unknown, query: IncomeQuery) {
  if (at == null) return "include"
  if (typeof at !== "number" || !Number.isFinite(at)) return "invalid"
  return at < query.startTimestamp || at > query.endTimestamp
    ? "skip"
    : "include"
}

/** 先核验用户再过滤类型，防止异常身份被去重或过滤掩盖。 */
function rowScope(
  item: Record<string, unknown>,
  query: IncomeQuery,
  logType: IncomeLogType,
) {
  if (item.user_id != null && !query.matchesUser(item.user_id))
    return "identity_mismatch"
  if (item.type != null) {
    if (!Number.isSafeInteger(item.type)) return "invalid"
    if (item.type !== logType) return "skip"
  }
  return timeScope(item.created_at, query)
}

/** 分页和日志标识不接受字符串或舍入后的大整数。 */
function safeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value)
}

/** 服务端可能缩小每页条数，但不能通过扩大页长提早截断。 */
function effectivePageSize(size: unknown, requested: number) {
  return safeInteger(size) && size > 0 ? Math.min(size, requested) : requested
}

/** 缺失总数的响应无法证明已读完所有页。 */
function pageData(raw: unknown, currentPage: number, requestedSize: number) {
  if (!isPlainObject(raw) || !Array.isArray(raw.items)) return
  const { total, page_size: size } = raw
  if (!safeInteger(total) || total < 0) return
  if (Object.hasOwn(raw, "page") && raw.page !== currentPage) return
  const effectiveSize = effectivePageSize(size, requestedSize)
  return { items: raw.items as unknown[], total, effectiveSize }
}

/** 一个实例只处理一种日志，页数统计与去重后的金额统计互相独立。 */
export class IncomeLogPages {
  readonly summary: IncomeSourceSummary
  private readonly seen = new Set<number>()
  private received = 0
  private total = 0

  constructor(
    logType: IncomeLogType,
    private readonly query: IncomeQuery,
  ) {
    this.summary = incomeSource(logType)
  }

  private include(item: unknown) {
    if (!isRecord(item)) return "invalid"
    const scope = rowScope(item, this.query, this.summary.logType)
    if (scope !== "include") return scope
    if (safeInteger(item.id)) {
      if (this.seen.has(item.id)) return "skip"
      this.seen.add(item.id)
    }
    addIncomeRow(this.summary, parseIncomeLogRow(item))
    return scope
  }

  private addPage(items: unknown[]) {
    for (const item of items) {
      const result = this.include(item)
      if (result === "identity_mismatch") return result
      if (result === "invalid") this.summary.invalidRowCount++
    }
    this.summary.contributedPageCount++
    this.received += items.length
  }

  accept(raw: unknown, page: number, requestedSize: number) {
    const data = pageData(raw, page, requestedSize)
    if (!data || (data.total > 0 && data.items.length === 0)) {
      this.summary.status = this.received ? "partial" : "invalid"
      return "stop"
    }
    const error = this.addPage(data.items)
    if (error) return error
    this.total = Math.max(this.total, data.total)
    this.summary.status = "partial"
    if (this.received < this.total)
      return page * data.effectiveSize < this.total ? "more" : "stop"
    if (!this.summary.invalidRowCount) this.summary.status = "complete"
    return "stop"
  }
}

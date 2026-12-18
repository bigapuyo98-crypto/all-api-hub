import { parseDecimal } from "~/services/amounts/decimal"
import { isRecord } from "~/utils/core/object"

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
    const name = isRecord(entry)
      ? (entry.model_name ?? entry.name ?? entry.id)
      : entry
    if (typeof name !== "string" || !name.trim()) return undefined
    names.add(name.trim())
  }
  return [...names]
}

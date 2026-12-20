import { ACCOUNT_CREDENTIAL_RECOVERY_OPERATIONS } from "~/constants/accountLogin"
import {
  CURRENCIES,
  DEFAULT_USD_TO_CNY_RATE,
  QUOTA_PER_USD,
} from "~/constants/money"
import { SITE_TYPES } from "~/constants/siteType"
import { isAgentRouterLoginUrl } from "~/services/accountLogin/providers/agentrouter/config"
import type {
  AccountData,
  ApiServiceAccountRequest,
  TodayIncomeDataWithAvailability,
  TodayUsageData,
  TodayUsageDataWithAvailability,
} from "~/services/accounts/accountDataModel"
import {
  accountBalanceObservation,
  accountBalanceScope,
  accountReportingScope as createAccountReportingScope,
} from "~/services/accounts/balanceSnapshot"
import { normalizeAccountIdentity } from "~/services/accounts/identity/accountIdentity"
import {
  balancePosition,
  observeAmount,
  type EvidenceRef,
} from "~/services/amounts/balance"
import { parseDecimal, sumDecimals } from "~/services/amounts/decimal"
import {
  ASSET_KINDS,
  EVIDENCE_KINDS,
  FINANCIAL_COVERAGE,
  FINANCIAL_ENUMERATION,
  FINANCIAL_SETTLEMENT_STATUSES,
  INCOME_CLASSIFICATIONS,
  WALLET_BALANCE_COLLECTION_KEY,
} from "~/services/amounts/financialConstants"
import type { FinancialIncomeFact } from "~/services/amounts/income"
import { collectAccountData } from "~/services/apiService/newApiFamily/default/accountDataCollection"
import {
  aggregateUsageData,
  getTodayTimestampRange,
  type AggregatedUsageData,
  type MetricAggregationCoverage,
  type TodayTimestampRange,
} from "~/services/apiService/newApiFamily/default/accountDataUtils"
import {
  addIncomeRow,
  INCOME_LOG_TYPES,
  IncomeLogPages,
  incomeSource,
  parseIncomeLogRow,
  type IncomeLogType,
  type IncomeSourceSummary,
} from "~/services/apiService/newApiFamily/default/incomeLogParsing"
import { isQulinkBaseUrl } from "~/services/apiService/newApiFamily/dialect"
import { NEW_API_FINANCIAL_CONTRACT_VERSIONS } from "~/services/apiService/newApiFamily/financialContractVersions"
import { newApiFinancialAmount } from "~/services/apiService/newApiFamily/quotaAsset"
import { newApiFamilyRequests } from "~/services/apiService/newApiFamily/request"
import {
  fetchPointsIncome,
  fetchPointsUsage,
  fetchQulinkBalance,
  fetchQulinkPointsWalletBalance,
} from "~/services/apiService/newApiFamily/variants/qulinkStats"
import { REQUEST_CONFIG } from "~/services/apiTransport/constant"
import type { ApiServiceRequest } from "~/services/apiTransport/type"
import { LogType } from "~/services/history/usageHistory/usageLogModel"
import type {
  LogStatResponseData,
  TodayLogQueryConfig,
} from "~/services/history/usageHistory/usageLogModel"
import {
  ACCOUNT_TODAY_METRIC_REASONS,
  ACCOUNT_TODAY_METRIC_STATUSES,
  type AccountTodayMetricAvailability,
} from "~/types"
import { createLogger } from "~/utils/core/logger"
import { isRecord } from "~/utils/core/object"

const logger = createLogger("NewApiFamilyAccountData")
const NEW_API_FINANCIAL_ADAPTER = "new-api-family"
const EMPTY_TODAY_USAGE: TodayUsageData = {
  today_quota_consumption: 0,
  today_prompt_tokens: 0,
  today_completion_tokens: 0,
  today_requests_count: 0,
}

type NativeTodayUsage = TodayUsageDataWithAvailability &
  Pick<AccountData, "settledConsumption">

/** These self-log queries omit token/model/group filters; report coverage is independent of spending restrictions. */
function accountReportingScope(request: ApiServiceAccountRequest) {
  return createAccountReportingScope(
    request,
    request.auth.userId ? { walletId: `user:${request.auth.userId}` } : {},
  )
}

/** The query supplies its own day interval; native quota never acquires a USD denomination. */
function withNativeConsumption(
  request: ApiServiceAccountRequest,
  usage: TodayUsageDataWithAvailability,
  range: TodayTimestampRange,
  operation: string,
  value: unknown = usage.today_quota_consumption,
): NativeTodayUsage {
  const observedAt = Date.now()
  const metric = usage.todayStatsAvailability.consumption
  const nativeAmount = newApiFinancialAmount(
    value,
    request.baseUrl,
    request.siteType,
  )
  const source = {
    adapter: request.siteType ?? NEW_API_FINANCIAL_ADAPTER,
    operation,
    contractVersion: nativeAmount.contractVersion,
    kind: EVIDENCE_KINDS.Reported,
    amountInputs: nativeAmount.amountInputs,
  }
  const scope = accountReportingScope(request)
  return {
    ...usage,
    ...(metric.status === ACCOUNT_TODAY_METRIC_STATUSES.Unavailable
      ? {}
      : {
          settledConsumption: [
            {
              asset: nativeAmount.asset,
              amount: observeAmount(nativeAmount.value, source, observedAt),
              scope,
              window: {
                start: range.start * 1000,
                end: (range.end + 1) * 1000,
                timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
              },
              settlement: FINANCIAL_SETTLEMENT_STATUSES.Settled,
              cumulative: true,
              coverage:
                metric.status === ACCOUNT_TODAY_METRIC_STATUSES.Complete
                  ? FINANCIAL_COVERAGE.Complete
                  : FINANCIAL_COVERAGE.Partial,
            },
          ],
        }),
    todayStatsAvailability: {
      ...usage.todayStatsAvailability,
      consumption:
        metric.status === ACCOUNT_TODAY_METRIC_STATUSES.Unavailable
          ? metric
          : unavailableAvailability(
              ACCOUNT_TODAY_METRIC_REASONS.LegacyUnclassified,
            ),
    },
  }
}

const DEFAULT_TODAY_LOG_QUERY_CONFIG: Required<
  Omit<TodayLogQueryConfig, "extraParams">
> & {
  extraParams: Record<string, string>
} = {
  endpoint: "/api/log/self",
  pageIndexOffset: 0,
  paginateArraysUntilEmpty: false,
  pageParamName: "p",
  pageSizeParamName: "page_size",
  logTypeParamName: "type",
  itemsField: "items",
  totalField: "total",
  includeGroupParam: true,
  extraParams: {},
}

interface AccountDataImplementation {
  fetchAccountData: (request: ApiServiceAccountRequest) => Promise<AccountData>
}

interface PaginatedCollectionResult<T> {
  value: T
  successfulSourceCount: number
  failedSourceCount: number
  invalidSourceCount: number
  contributedPageCount: number
  pageLimitReached: boolean
}

const completeAvailability = (): AccountTodayMetricAvailability => ({
  status: ACCOUNT_TODAY_METRIC_STATUSES.Complete,
})

const unavailableAvailability = (
  reason: AccountTodayMetricAvailability["reason"],
): AccountTodayMetricAvailability => ({
  status: ACCOUNT_TODAY_METRIC_STATUSES.Unavailable,
  reason,
})

const partialAvailability = (
  reason: AccountTodayMetricAvailability["reason"],
): AccountTodayMetricAvailability => ({
  status: ACCOUNT_TODAY_METRIC_STATUSES.Partial,
  reason,
})

const classifyPaginatedCollection = <T>(
  result: PaginatedCollectionResult<T>,
): AccountTodayMetricAvailability => {
  if (result.pageLimitReached) {
    return partialAvailability(ACCOUNT_TODAY_METRIC_REASONS.PageLimit)
  }

  if (result.invalidSourceCount > 0) {
    return result.successfulSourceCount > 0 || result.contributedPageCount > 0
      ? partialAvailability(ACCOUNT_TODAY_METRIC_REASONS.SourcePartial)
      : unavailableAvailability(ACCOUNT_TODAY_METRIC_REASONS.InvalidPayload)
  }

  if (result.failedSourceCount > 0) {
    return result.successfulSourceCount > 0 || result.contributedPageCount > 0
      ? partialAvailability(ACCOUNT_TODAY_METRIC_REASONS.SourcePartial)
      : unavailableAvailability(ACCOUNT_TODAY_METRIC_REASONS.RequestFailed)
  }

  return completeAvailability()
}

interface MetricCollectionCoverage extends MetricAggregationCoverage {
  completeSourceCount: number
}

const classifyMetricCollection = <T>(
  result: PaginatedCollectionResult<T>,
  coverage: MetricCollectionCoverage,
): AccountTodayMetricAvailability => {
  const collectionAvailability = classifyPaginatedCollection(result)
  if (coverage.invalidCount === 0) return collectionAvailability

  const hasValidCoverage =
    coverage.validCount > 0 || coverage.completeSourceCount > 0
  if (!hasValidCoverage) {
    return unavailableAvailability(ACCOUNT_TODAY_METRIC_REASONS.InvalidPayload)
  }

  return collectionAvailability.status === ACCOUNT_TODAY_METRIC_STATUSES.Partial
    ? collectionAvailability
    : partialAvailability(ACCOUNT_TODAY_METRIC_REASONS.SourcePartial)
}

/**
 * Fetch default New API-family account quota/balance.
 * @param request ApiServiceRequest.
 * @returns The raw native amount; missing and malformed values remain observable.
 */
export async function fetchAccountQuota(
  request: ApiServiceRequest,
): Promise<unknown> {
  if (isQulinkBaseUrl(request.baseUrl)) {
    return (await fetchQulinkPointsWalletBalance(request)).points
  }
  const userData = await newApiFamilyRequests.data<{ quota?: unknown }>(
    request,
    {
      endpoint: "/api/user/self",
      credentialRecovery: ACCOUNT_CREDENTIAL_RECOVERY_OPERATIONS.Read,
    },
  )

  return userData?.quota
}

/** Observe the common default USD denomination; unknown deployments retain native quota. */
export async function fetchAccountBalance(
  request: ApiServiceAccountRequest,
  readQuota = fetchAccountQuota,
) {
  if (isQulinkBaseUrl(request.baseUrl)) {
    return fetchQulinkBalance(request, NEW_API_FINANCIAL_ADAPTER)
  }
  const value = await readQuota(request)
  return buildNewApiBalanceObservation(request, value, Date.now())
}

/** 站点重新识别后，两个适配器的美元记录仍代表同一个钱包。 */
function replacedWalletSources(source: EvidenceRef, agentRouter: boolean) {
  const native = {
    ...source,
    contractVersion: NEW_API_FINANCIAL_CONTRACT_VERSIONS.NativeQuota,
  }
  if (!agentRouter) return [native]
  const other =
    source.adapter === SITE_TYPES.ONE_API
      ? SITE_TYPES.NEW_API
      : SITE_TYPES.ONE_API
  return [
    native,
    { ...native, adapter: SITE_TYPES.UNKNOWN },
    { ...source, adapter: other },
  ]
}

type FinancialRequest = Pick<
  ApiServiceAccountRequest,
  "accountId" | "siteType" | "baseUrl"
>

/** 只对已知 AgentRouter 部署补足未识别的资产协议。 */
function financialSiteType(request: FinancialRequest) {
  if (request.siteType && request.siteType !== SITE_TYPES.UNKNOWN)
    return request.siteType
  return isAgentRouterLoginUrl(request.baseUrl)
    ? SITE_TYPES.NEW_API
    : request.siteType
}

/** 常规刷新与签到共用同一钱包来源，防止站点识别后重复计入余额。 */
export function buildNewApiBalanceObservation(
  request: FinancialRequest,
  value: unknown,
  observedAt: number,
) {
  const agentRouter = isAgentRouterLoginUrl(request.baseUrl)
  const siteType = financialSiteType(request)
  const adapter = siteType ?? NEW_API_FINANCIAL_ADAPTER
  const nativeAmount = newApiFinancialAmount(value, request.baseUrl, siteType)
  const scope = accountBalanceScope(request)
  const observation = accountBalanceObservation(
    scope,
    [
      balancePosition({
        id: "quota",
        collectionKey: WALLET_BALANCE_COLLECTION_KEY,
        scope,
        value: nativeAmount.value,
        observedAt,
        asset: nativeAmount.asset,
        source: {
          adapter,
          operation: "/api/user/self:quota",
          contractVersion: nativeAmount.contractVersion,
          kind: EVIDENCE_KINDS.Reported,
          amountInputs: nativeAmount.amountInputs,
        },
      }),
    ],
    observedAt,
    FINANCIAL_ENUMERATION.Complete,
  )
  if (
    nativeAmount.contractVersion ===
      NEW_API_FINANCIAL_CONTRACT_VERSIONS.StandardUsd &&
    nativeAmount.value !== undefined
  ) {
    const source = observation.balance.positions[0]!.amount.source
    for (const previous of replacedWalletSources(source, agentRouter))
      observation.balanceRefreshParts.push({
        collectionKey: WALLET_BALANCE_COLLECTION_KEY,
        source: previous,
        enumeration: FINANCIAL_ENUMERATION.Complete,
        positions: [],
      })
  }
  return observation
}

/**
 * Merge backend-specific today-log overrides with the default query config.
 * @param config Optional endpoint/query customization for backend variants.
 * @returns Normalized today-log query configuration.
 */
const resolveTodayLogQueryConfig = (
  config?: TodayLogQueryConfig,
): typeof DEFAULT_TODAY_LOG_QUERY_CONFIG => ({
  ...DEFAULT_TODAY_LOG_QUERY_CONFIG,
  ...config,
  extraParams: {
    ...DEFAULT_TODAY_LOG_QUERY_CONFIG.extraParams,
    ...(config?.extraParams ?? {}),
  },
})

/**
 * Build a normalized "today logs" query string for compatible backends.
 * @param logType Log category to request.
 * @param timestampRange Frozen day boundary shared by the account snapshot.
 * @param params Optional pagination overrides.
 * @param params.page Page number override.
 * @param params.pageSize Page size override.
 * @param config Optional endpoint/query customization for backend variants.
 */
const buildTodayLogQueryParams = (
  logType: LogType,
  timestampRange: TodayTimestampRange,
  params?: {
    page?: number
    pageSize?: number
  },
  config?: TodayLogQueryConfig,
) => {
  const { start: startTimestamp, end: endTimestamp } = timestampRange
  const resolvedConfig = resolveTodayLogQueryConfig(config)

  const searchParams = new URLSearchParams({
    [resolvedConfig.pageParamName]: String(params?.page ?? 1),
    [resolvedConfig.pageSizeParamName]: String(
      params?.pageSize ?? REQUEST_CONFIG.DEFAULT_PAGE_SIZE,
    ),
    token_name: "",
    model_name: "",
    start_timestamp: String(startTimestamp),
    end_timestamp: String(endTimestamp),
  })

  if (resolvedConfig.logTypeParamName) {
    searchParams.set(resolvedConfig.logTypeParamName, String(logType))
  }

  if (resolvedConfig.includeGroupParam) {
    searchParams.set("group", "")
  }

  for (const [key, value] of Object.entries(resolvedConfig.extraParams)) {
    if (key === "start_timestamp" || key === "end_timestamp") continue
    searchParams.set(key, value)
  }

  return searchParams
}

/** 常规刷新沿用各站点的分页参数和凭据恢复策略。 */
function fetchLogPage(
  request: ApiServiceRequest,
  logType: LogType,
  timestampRange: TodayTimestampRange,
  currentPage: number,
  resolvedQueryConfig: ReturnType<typeof resolveTodayLogQueryConfig>,
) {
  const params = buildTodayLogQueryParams(
    logType,
    timestampRange,
    {
      page: currentPage + resolvedQueryConfig.pageIndexOffset,
      pageSize: REQUEST_CONFIG.DEFAULT_PAGE_SIZE,
    },
    resolvedQueryConfig,
  )

  return newApiFamilyRequests.data<unknown>(request, {
    endpoint: `${resolvedQueryConfig.endpoint}?${params.toString()}`,
    credentialRecovery: ACCOUNT_CREDENTIAL_RECOVERY_OPERATIONS.Read,
  })
}

/**
 * Fetch paginated logs and aggregate results for the current day.
 * @param request ApiServiceRequest.
 * @param logTypes Log categories to fetch.
 * @param dataAggregator Reducer to merge items into accumulator.
 * @param initialValue Initial accumulator value.
 * @param timestampRange Frozen day boundary shared by the account snapshot.
 * @param errorHandler Optional handler per log type error.
 * @param queryConfig Optional override for non-standard log pagination APIs.
 * @returns Aggregated value plus source, page, failure, invalid-payload, and page-limit metadata.
 */
const fetchPaginatedLogs = async <T>(
  request: ApiServiceRequest,
  logTypes: LogType[],
  dataAggregator: (
    accumulator: T,
    items: readonly unknown[],
    logType: LogType,
  ) => T,
  initialValue: T,
  timestampRange: TodayTimestampRange,
  errorHandler?: (error: unknown, logType: LogType) => void,
  queryConfig?: TodayLogQueryConfig,
): Promise<PaginatedCollectionResult<T>> => {
  let aggregatedData = initialValue
  let successfulSourceCount = 0
  let failedSourceCount = 0
  let invalidSourceCount = 0
  let contributedPageCount = 0
  let pageLimitReached = false
  const resolvedQueryConfig = resolveTodayLogQueryConfig(queryConfig)

  const normalizeLogResponse = (
    payload: unknown,
  ):
    | {
        valid: true
        items: unknown[]
        total: number | null
      }
    | { valid: false } => {
    if (Array.isArray(payload)) {
      return {
        valid: true,
        items: payload,
        total: null,
      }
    }

    if (payload === null || typeof payload !== "object") {
      return { valid: false }
    }

    const payloadRecord = payload as Record<string, unknown>
    const itemsValue = payloadRecord[resolvedQueryConfig.itemsField]
    const totalValue = payloadRecord[resolvedQueryConfig.totalField]

    if (
      !Array.isArray(itemsValue) ||
      typeof totalValue !== "number" ||
      !Number.isFinite(totalValue) ||
      totalValue < 0
    ) {
      return { valid: false }
    }

    return {
      valid: true,
      items: itemsValue,
      total: totalValue,
    }
  }

  for (const logType of logTypes) {
    try {
      let currentPage = 1
      while (currentPage <= REQUEST_CONFIG.MAX_PAGES) {
        const logData = await fetchLogPage(
          request,
          logType,
          timestampRange,
          currentPage,
          resolvedQueryConfig,
        )
        const normalizedLogData = normalizeLogResponse(logData)
        if (!normalizedLogData.valid) {
          invalidSourceCount += 1
          logger.warn("日志响应结构无效", {
            logType,
            page: currentPage,
            itemsField: resolvedQueryConfig.itemsField,
            totalField: resolvedQueryConfig.totalField,
          })
          break
        }

        const items = normalizedLogData.items
        contributedPageCount += 1
        aggregatedData = dataAggregator(aggregatedData, items, logType)

        const totalPages =
          normalizedLogData.total === null
            ? resolvedQueryConfig.paginateArraysUntilEmpty && items.length > 0
              ? Infinity
              : 1
            : Math.ceil(
                normalizedLogData.total / REQUEST_CONFIG.DEFAULT_PAGE_SIZE,
              )
        if (currentPage >= totalPages) {
          successfulSourceCount += 1
          break
        }
        if (currentPage === REQUEST_CONFIG.MAX_PAGES) {
          pageLimitReached = true
          successfulSourceCount += 1
          break
        }
        currentPage += 1
      }
    } catch (error) {
      failedSourceCount += 1
      if (errorHandler) {
        errorHandler(error, logType)
      } else {
        logger.warn("获取日志类型失败", { logType, error })
      }
    }
  }

  if (pageLimitReached) {
    logger.warn("达到最大分页限制，数据可能不完整", {
      maxPages: REQUEST_CONFIG.MAX_PAGES,
    })
  }

  return {
    value: aggregatedData,
    successfulSourceCount,
    failedSourceCount,
    invalidSourceCount,
    contributedPageCount,
    pageLimitReached,
  }
}

/**
 * Build "today consume logs" query params using the optional backend override.
 * @param timestampRange Frozen day boundary shared by the account snapshot.
 * @param params Optional pagination overrides.
 * @param params.page Page number override.
 * @param params.pageSize Page size override.
 * @param queryConfig Optional endpoint/query customization for backend variants.
 */
const buildTodayConsumeLogParams = (
  timestampRange: TodayTimestampRange,
  params?: {
    page?: number
    pageSize?: number
  },
  queryConfig?: TodayLogQueryConfig,
) =>
  buildTodayLogQueryParams(LogType.Consume, timestampRange, params, queryConfig)

/**
 * Legacy full aggregation path for today's usage metrics.
 * @param request ApiServiceAccountRequest.
 * @param timestampRange Frozen day boundary shared by the account snapshot.
 * @param queryConfig Optional override for non-standard log pagination APIs.
 * @returns Fully aggregated quota, token, and request totals.
 */
const fetchTodayUsageFromLogs = async (
  request: ApiServiceAccountRequest,
  timestampRange: TodayTimestampRange,
  queryConfig?: TodayLogQueryConfig,
): Promise<NativeTodayUsage> => {
  const usageAggregator = (
    accumulator: AggregatedUsageData,
    items: readonly unknown[],
  ) => aggregateUsageData(items, accumulator)

  const result = await fetchPaginatedLogs(
    request,
    [LogType.Consume],
    usageAggregator,
    aggregateUsageData([]),
    timestampRange,
    undefined,
    queryConfig,
  )

  const consumptionCoverage = result.value.coverage.consumption
  const requestCoverage = result.value.coverage.rows
  const tokenCoverage = {
    validCount:
      result.value.coverage.promptTokens.validCount +
      result.value.coverage.completionTokens.validCount,
    invalidCount:
      result.value.coverage.promptTokens.invalidCount +
      result.value.coverage.completionTokens.invalidCount,
  }
  const usage: TodayUsageDataWithAvailability = {
    today_quota_consumption: result.value.today_quota_consumption,
    today_prompt_tokens: result.value.today_prompt_tokens,
    today_completion_tokens: result.value.today_completion_tokens,
    // This is validated consume-log row count, not a stronger backend request-total contract.
    today_requests_count: requestCoverage.validCount,
    todayStatsAvailability: {
      consumption: classifyMetricCollection(result, {
        ...consumptionCoverage,
        completeSourceCount:
          consumptionCoverage.invalidCount === 0
            ? result.successfulSourceCount
            : 0,
      }),
      requests: classifyMetricCollection(result, {
        ...requestCoverage,
        completeSourceCount:
          requestCoverage.invalidCount === 0 ? result.successfulSourceCount : 0,
      }),
      tokens: classifyMetricCollection(result, {
        ...tokenCoverage,
        completeSourceCount:
          tokenCoverage.invalidCount === 0 ? result.successfulSourceCount : 0,
      }),
    },
  }
  return withNativeConsumption(
    request,
    usage,
    timestampRange,
    `${queryConfig?.endpoint ?? DEFAULT_TODAY_LOG_QUERY_CONFIG.endpoint}:consumption`,
    result.value.nativeQuotaConsumption ?? usage.today_quota_consumption,
  )
}

/**
 * Lightweight today-usage path.
 *
 * Uses the stat endpoint for exact quota only. Request counts and token totals
 * remain zero on this path because supported backends do not expose equivalent
 * lightweight day-total stat endpoints across variants.
 * @param request ApiServiceAccountRequest.
 * @param timestampRange Frozen day boundary shared by the account snapshot.
 * @param queryConfig Optional override for non-standard log pagination APIs.
 * @returns Fast today-usage snapshot.
 */
const fetchTodayUsageFast = async (
  request: ApiServiceAccountRequest,
  timestampRange: TodayTimestampRange,
  queryConfig?: TodayLogQueryConfig,
): Promise<NativeTodayUsage> => {
  const resolvedQueryConfig = resolveTodayLogQueryConfig(queryConfig)
  const statParams = buildTodayConsumeLogParams(
    timestampRange,
    undefined,
    resolvedQueryConfig,
  )
  const statData = await newApiFamilyRequests.data<LogStatResponseData>(
    request,
    {
      endpoint: `/api/log/self/stat?${statParams.toString()}`,
      credentialRecovery: ACCOUNT_CREDENTIAL_RECOVERY_OPERATIONS.Read,
    },
  )

  const quota = parseDecimal(statData?.quota)
  if (quota === undefined) {
    throw new Error("Today usage stat quota is missing or non-finite")
  }

  return withNativeConsumption(
    request,
    {
      ...EMPTY_TODAY_USAGE,
      today_quota_consumption: Number(quota),
      todayStatsAvailability: {
        consumption: completeAvailability(),
        requests: unavailableAvailability(
          ACCOUNT_TODAY_METRIC_REASONS.Unsupported,
        ),
        tokens: unavailableAvailability(
          ACCOUNT_TODAY_METRIC_REASONS.Unsupported,
        ),
      },
    },
    timestampRange,
    "/api/log/self/stat:quota",
    quota,
  )
}

/**
 * Fetch default New API-family today's usage.
 *
 * Fast path:
 * - `/api/log/self/stat` for exact quota totals
 *
 * Token totals and request counts stay zero on the fast path because supported
 * backends do not expose equivalent day-total stat endpoints across variants.
 * If the lightweight path is unavailable, fall back to full log pagination.
 * @param request ApiServiceAccountRequest (uses `includeTodayCashflow` to gate expensive log fetches).
 * @param queryConfig Optional override for non-standard log pagination APIs.
 * @returns Usage totals for the current day.
 */
export async function fetchTodayUsage(
  request: ApiServiceAccountRequest,
  queryConfig?: TodayLogQueryConfig,
  timestampRange: TodayTimestampRange = getTodayTimestampRange(),
): Promise<NativeTodayUsage> {
  if (request.includeTodayCashflow === false) {
    const notCollected = unavailableAvailability(
      ACCOUNT_TODAY_METRIC_REASONS.NotCollected,
    )
    return {
      ...EMPTY_TODAY_USAGE,
      todayStatsAvailability: {
        consumption: notCollected,
        requests: notCollected,
        tokens: notCollected,
      },
    }
  }

  if (isQulinkBaseUrl(request.baseUrl))
    return fetchPointsUsage(request, timestampRange)
  try {
    return await fetchTodayUsageFast(request, timestampRange, queryConfig)
  } catch (error) {
    logger.warn("今日消费快路径失败，回退到日志聚合", error)
    return fetchTodayUsageFromLogs(request, timestampRange, queryConfig)
  }
}

/**
 * Fetch default New API-family today's income (recharge/system logs).
 * @param request ApiServiceAccountRequest (uses `includeTodayCashflow` to gate expensive log fetches).
 * @param queryConfig Optional override for non-standard log pagination APIs.
 * @returns Total income amount for today.
 */
export async function fetchTodayIncome(
  request: ApiServiceAccountRequest,
  queryConfig?: TodayLogQueryConfig,
  timestampRange: TodayTimestampRange = getTodayTimestampRange(),
): Promise<
  TodayIncomeDataWithAvailability & Pick<AccountData, "reportedIncome">
> {
  if (request.includeTodayCashflow === false) {
    return {
      today_income: 0,
      todayStatsAvailability: {
        income: unavailableAvailability(
          ACCOUNT_TODAY_METRIC_REASONS.NotCollected,
        ),
      },
    }
  }

  if (isQulinkBaseUrl(request.baseUrl)) return fetchPointsIncome(request)
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const sources: IncomeSource[] = []
  const fetchSource = isAgentRouterLoginUrl(request.baseUrl)
    ? fetchAgentRouterIncomeSource
    : fetchCompatibleIncomeSource
  for (const logType of INCOME_LOG_TYPES) {
    const result = await fetchSource(
      request,
      logType,
      timestampRange,
      queryConfig,
    )
    if (!result)
      return {
        today_income: 0,
        todayStatsAvailability: {
          income: unavailableAvailability(
            ACCOUNT_TODAY_METRIC_REASONS.InvalidPayload,
          ),
        },
      }
    sources.push(result)
  }
  return buildNewApiIncomeObservation(
    { ...request, userId: request.auth.userId },
    {
      sources,
      windowStartMs: timestampRange.start * 1000,
      windowEndMs: (timestampRange.end + 1) * 1000,
      timeZone,
      observedAt: Date.now(),
    },
    queryConfig?.endpoint,
  )
}

/** 沿用账号汇率，缺失或不可用时才采用产品默认值。 */
function incomeRate(rate: number | undefined) {
  return rate !== undefined && Number.isFinite(rate) && rate > 0
    ? rate
    : DEFAULT_USD_TO_CNY_RATE
}

/** 未确认美元协议的普通站点保留独立原生额度，不能把高精度文本转成浮点计数。 */
function usesNativeIncomeQuota(request: FinancialRequest) {
  const type = financialSiteType(request)
  return !type || type === SITE_TYPES.UNKNOWN
}

/** 仅普通站点的原生字符串额度留在本地，不纳入浮点兼容计数或 IPC。 */
type IncomeSource = IncomeSourceSummary & { nativeQuotaText?: string }

/** 解析一次，只有原生协议可把字符串额度作为精确观测，绝不回退正文。 */
function addRefreshIncomeRow(
  source: IncomeSource,
  item: unknown,
  nativeQuota: boolean,
) {
  const row = parseIncomeLogRow(item)
  if (
    nativeQuota &&
    row.kind === "invalid" &&
    isRecord(item) &&
    typeof item.quota === "string"
  ) {
    const value = parseDecimal(item.quota)
    if (value !== undefined) {
      try {
        source.nativeQuotaText = sumDecimals([
          source.nativeQuotaText ?? "0",
          value,
        ])
        return
      } catch {
        // 与其他额度行一致，保留已接受的小计并将本行标为无效。
      }
    }
  }
  addIncomeRow(source, row)
}

/** 常规 AgentRouter 刷新也要验证每页的归属和总数，避免随后刷新覆盖已确认的签到收入。 */
async function fetchAgentRouterIncomeSource(
  request: ApiServiceAccountRequest,
  logType: IncomeLogType,
  range: TodayTimestampRange,
  config?: TodayLogQueryConfig,
) {
  const userId = normalizeAccountIdentity(request.auth.userId)
  const pages = new IncomeLogPages(logType, {
    startTimestamp: range.start,
    endTimestamp: range.end,
    matchesUser: (value) =>
      userId !== null && normalizeAccountIdentity(value) === userId,
  })
  const query = resolveTodayLogQueryConfig(config)
  for (let page = 1; page <= REQUEST_CONFIG.MAX_PAGES; page++) {
    let payload: unknown
    try {
      payload = await fetchLogPage(request, logType, range, page, query)
    } catch {
      break
    }
    const next = pages.accept(payload, page, REQUEST_CONFIG.DEFAULT_PAGE_SIZE)
    if (next === "identity_mismatch") return
    if (next === "stop") break
    if (page === REQUEST_CONFIG.MAX_PAGES) pages.summary.pageLimitReached = true
  }
  return pages.summary
}

/** 独立记录每种日志的分页完成度，某个来源失败不丢弃另一个来源。 */
async function fetchCompatibleIncomeSource(
  request: ApiServiceAccountRequest,
  logType: IncomeLogType,
  range: TodayTimestampRange,
  config?: TodayLogQueryConfig,
) {
  const nativeQuota = usesNativeIncomeQuota(request)
  const result = await fetchPaginatedLogs(
    request,
    [logType],
    (source, items) => {
      for (const item of items) addRefreshIncomeRow(source, item, nativeQuota)
      return source
    },
    incomeSource(logType),
    range,
    undefined,
    config,
  )
  const source = result.value
  source.contributedPageCount = result.contributedPageCount
  source.pageLimitReached = result.pageLimitReached
  if (!result.contributedPageCount)
    source.status = result.invalidSourceCount ? "invalid" : "failed"
  else
    source.status =
      result.successfulSourceCount &&
      !result.pageLimitReached &&
      !source.invalidRowCount
        ? "complete"
        : "partial"
  return source
}

type IncomeRequest = FinancialRequest & {
  exchangeRate?: number
  userId?: number | string
}
interface IncomeReading {
  sources: readonly IncomeSource[]
  windowStartMs: number
  windowEndMs: number
  timeZone: string
  observedAt: number
}

/** 每个请求的日志类型都要有完整的分页结果。 */
function hasCompleteIncomeSources(sources: readonly IncomeSource[]) {
  return INCOME_LOG_TYPES.every((logType) =>
    sources.some(
      (source) => source.logType === logType && source.status === "complete",
    ),
  )
}

/** 仅所有来源均完整且确实无记录时，才生成明确的零额度。 */
function incomeTotals(sources: readonly IncomeSource[]) {
  const valid = sources.filter(
    (source) => source.status === "complete" || source.status === "partial",
  )
  let exact = hasCompleteIncomeSources(sources)
  /** 分币种处理十进制溢出，保留仍可用的其他资产。 */
  function total(values: string[]) {
    if (!values.length) return
    try {
      return sumDecimals(values)
    } catch {
      exact = false
      return undefined
    }
  }
  /** 保留显式零值与没有金额记录的区别。 */
  function subtotals(key: "quota" | "usdText" | "cnyText") {
    return valid
      .filter((source) => source[`${key}Count`])
      .map((source) => source[`${key}Sum`])
  }
  const usd = total(subtotals("usdText"))
  const cny = total(subtotals("cnyText"))
  const numeric = subtotals("quota")
  const numericQuota = total(numeric)
  const native = valid.flatMap((source) => source.nativeQuotaText ?? [])
  const quota = native.length ? total([...numeric, ...native]) : numericQuota
  const empty = exact && [usd, cny, quota].every((value) => value === undefined)
  return { usd, cny, numericQuota, quota: empty ? "0" : quota, complete: exact }
}

type IncomeAmount = {
  asset: FinancialIncomeFact["asset"]
  value: string
  inputs: string[]
  amountInputs?: ReturnType<typeof newApiFinancialAmount>["amountInputs"]
}

/** 只有已确认按美元计价的额度能和美元正文合并。 */
function usdIncomeAmount(
  credited: ReturnType<typeof newApiFinancialAmount>,
  text: string | undefined,
): IncomeAmount | undefined {
  const quota =
    credited.asset.kind === ASSET_KINDS.Currency ? credited.value : undefined
  if (quota === undefined && text === undefined) return
  return {
    asset: { kind: ASSET_KINDS.Currency, code: CURRENCIES.USD },
    value: sumDecimals([quota ?? "0", text ?? "0"]),
    inputs: [
      ...(quota === undefined ? [] : ["quota"]),
      ...(text === undefined ? [] : ["content"]),
    ],
    amountInputs: quota === undefined ? undefined : credited.amountInputs,
  }
}

/** 保留原币种和取值依据，汇率只影响兼容计数。 */
function incomeAmounts(
  request: IncomeRequest,
  totals: ReturnType<typeof incomeTotals>,
) {
  const credited = newApiFinancialAmount(
    totals.quota,
    request.baseUrl,
    financialSiteType(request),
  )
  const amounts: IncomeAmount[] = []
  let complete =
    totals.complete &&
    (totals.quota === undefined || credited.value !== undefined)
  try {
    const usd = usdIncomeAmount(credited, totals.usd)
    if (usd) amounts.push(usd)
  } catch {
    // 美元合计越界时，其他独立币种仍可作为部分观测保留。
    complete = false
  }
  if (totals.cny !== undefined)
    amounts.push({
      asset: { kind: ASSET_KINDS.Currency, code: CURRENCIES.CNY },
      value: totals.cny,
      inputs: ["content"],
    })
  if (
    credited.asset.kind !== ASSET_KINDS.Currency &&
    credited.value !== undefined
  )
    amounts.push({
      asset: credited.asset,
      value: credited.value,
      inputs: ["quota"],
      amountInputs: credited.amountInputs,
    })
  return { amounts, complete, contractVersion: credited.contractVersion }
}

/** 未分类收入由事实投影显示，旧计数不能被视为独立的完整收入。 */
function incomeAvailability(sources: readonly IncomeSource[]) {
  const usable = sources.some(
    (source) =>
      source.status === "complete" ||
      source.nativeQuotaText !== undefined ||
      source.quotaCount + source.usdTextCount + source.cnyTextCount > 0,
  )
  if (usable)
    return unavailableAvailability(
      ACCOUNT_TODAY_METRIC_REASONS.LegacyUnclassified,
    )
  return unavailableAvailability(
    sources.some(
      (source) => source.status === "invalid" || source.invalidRowCount,
    )
      ? ACCOUNT_TODAY_METRIC_REASONS.InvalidPayload
      : ACCOUNT_TODAY_METRIC_REASONS.RequestFailed,
  )
}

/** 只消费已冻结的窗口和时间，避免写锁等待改变收入归属日。 */
export function buildNewApiIncomeObservation(
  request: IncomeRequest,
  reading: IncomeReading,
  endpoint = DEFAULT_TODAY_LOG_QUERY_CONFIG.endpoint,
): TodayIncomeDataWithAvailability & Pick<AccountData, "reportedIncome"> {
  const totals = incomeTotals(reading.sources)
  const { amounts, complete, contractVersion } = incomeAmounts(request, totals)
  const userId = normalizeAccountIdentity(request.userId)
  const scope = createAccountReportingScope(
    request,
    userId ? { walletId: `user:${userId}` } : {},
  )
  const adapter = financialSiteType(request) ?? NEW_API_FINANCIAL_ADAPTER
  const reportedIncome = amounts.map((total): FinancialIncomeFact => ({
    asset: total.asset,
    scope,
    amount: observeAmount(
      total.value,
      {
        adapter,
        operation: `${endpoint}:credited-quota`,
        contractVersion,
        kind: EVIDENCE_KINDS.Derived,
        amountInputs: total.amountInputs,
        inputs: [
          `type=${LogType.Topup}`,
          `type=${LogType.System}`,
          ...total.inputs,
        ],
      },
      reading.observedAt,
    ),
    window: {
      start: reading.windowStartMs,
      end: reading.windowEndMs,
      timeZone: reading.timeZone,
    },
    classification: INCOME_CLASSIFICATIONS.Unclassified,
    cumulative: true,
    coverage: complete
      ? FINANCIAL_COVERAGE.Complete
      : FINANCIAL_COVERAGE.Partial,
  }))
  const todayIncome =
    Number(totals.numericQuota ?? 0) +
    QUOTA_PER_USD *
      (Number(totals.usd ?? 0) +
        Number(totals.cny ?? 0) / incomeRate(request.exchangeRate))
  return {
    reportedIncome: reportedIncome.length ? reportedIncome : undefined,
    today_income: todayIncome,
    todayStatsAvailability: { income: incomeAvailability(reading.sources) },
  }
}

/**
 * Fetch the default New API-family account snapshot.
 */
export async function fetchAccountData(
  request: ApiServiceAccountRequest,
  queryConfig?: TodayLogQueryConfig,
): Promise<AccountData> {
  return collectAccountData(request, {
    balance: () => fetchAccountBalance(request),
    usage: (range) => fetchTodayUsage(request, queryConfig, range),
    income: (range) => fetchTodayIncome(request, queryConfig, range),
  })
}

export const defaultAccountDataImplementation: AccountDataImplementation = {
  fetchAccountData,
}

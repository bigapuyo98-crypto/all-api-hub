import { describe, expect, it } from "vitest"

import { AUTO_CHECKIN_METHOD_IDS } from "~/constants/checkIn"
import { SITE_TYPES } from "~/constants/siteType"
import {
  confirmedAward,
  mergeConfirmedAwards,
  type ConfirmedAward,
} from "~/services/amounts/awards"
import { staleObservation } from "~/services/amounts/balance"
import {
  ASSET_KINDS,
  AWARD_KINDS,
  AWARD_RESTRICTIONS,
  EVIDENCE_KINDS,
  FINANCIAL_SUBJECT_KINDS,
  SCOPE_SELECTION_KINDS,
} from "~/services/amounts/financialConstants"
import {
  getCheckinAwardResetDeadline,
  preserveCheckinAwards,
  readCheckinAwards,
  selectCurrentCheckinAwardsResult,
} from "~/services/checkin/autoCheckin/awards"
import {
  canAutomaticallyRetryCheckinResult,
  isRetryableCheckinResult,
} from "~/services/checkin/autoCheckin/execution/resultPolicy"
import { mergeRunResults } from "~/services/checkin/autoCheckin/scheduling/retryQueue"
import { AuthTypeEnum } from "~/types/auth"
import {
  AUTO_CHECKIN_SKIP_REASON,
  CHECKIN_RECONCILIATION_OUTCOME,
  CHECKIN_RESULT_STATUS,
} from "~/types/autoCheckin"
import type { CheckInMethodId, CheckInMethodStatus } from "~/types/checkIn"
import {
  formatLocalDayKey,
  getDayKeyFromUnixSeconds,
} from "~/utils/core/dayKey"
import { buildCheckInConfig } from "~~/tests/test-utils/checkIn"

describe("check-in award presentation facts", () => {
  const grant = (
    value: unknown,
    nativeUnitsPerAsset?: number,
    observedAt = 1234,
  ) =>
    confirmedAward({
      id: "grant",
      asset: { kind: ASSET_KINDS.Currency, code: "USD" },
      value,
      nativeUnitsPerAsset,
      source: {
        adapter: "test",
        operation: "claim",
        contractVersion: "1",
        kind: EVIDENCE_KINDS.Reported,
      },
      observedAt,
      scope: {
        subject: {
          kind: FINANCIAL_SUBJECT_KINDS.Account,
          accountId: "account",
        },
        authority: "https://example.test",
        models: { kind: SCOPE_SELECTION_KINDS.Unknown },
        keys: { kind: SCOPE_SELECTION_KINDS.Unknown },
        groups: { kind: SCOPE_SELECTION_KINDS.Unknown },
        projects: { kind: SCOPE_SELECTION_KINDS.Unknown },
      },
      event: { namespace: "claim", id: "record-1" },
    })
  const reset = Date.parse("2026-12-20T04:00:00Z")
  const receipt = (timestamp: number, methodId?: string) => ({
    accountId: "account",
    accountName: "Test",
    status: CHECKIN_RESULT_STATUS.SUCCESS,
    timestamp,
    methodId,
    awards: [grant("10.50", undefined, timestamp)],
  })

  it("按 Chatflows 的 04:00 UTC 划分奖励，允许跨午夜保留同一周期奖励", () => {
    const previous = receipt(
      reset - 1,
      AUTO_CHECKIN_METHOD_IDS.ChatflowsDailyCheckIn,
    )
    const failed = {
      ...previous,
      awards: [],
      status: CHECKIN_RESULT_STATUS.FAILED,
    }
    const next = { ...failed, timestamp: reset }
    expect(preserveCheckinAwards(previous, next)).toBe(next)
    const previousDay = { ...previous, siteDay: "2026-12-19" }
    expect(preserveCheckinAwards(previousDay, failed).siteDay).toBe(
      previousDay.siteDay,
    )
    expect(
      preserveCheckinAwards(previousDay, {
        ...next,
        siteDay: previousDay.siteDay,
      }).awards,
    ).toEqual([])
    expect(
      preserveCheckinAwards(
        { ...previous, timestamp: reset - 8 * 3600000 },
        failed,
      ).awards,
    ).toEqual(previous.awards)
  })

  const select = selectCurrentCheckinAwardsResult
  const {
    ChatflowsDailyCheckIn: chatflows,
    GogogoDailyCheckIn: gogogo,
    NewApiDailyCheckIn: newApi,
  } = AUTO_CHECKIN_METHOD_IDS
  const localNow = new Date(2026, 11, 20, 1).getTime()
  const yesterday = new Date(2026, 11, 19, 23).getTime()
  const withStatus = (
    methodId: CheckInMethodId,
    status?: CheckInMethodStatus,
  ) =>
    buildCheckInConfig({
      selection: { mode: "manual", methodId },
      methodKnowledge: {
        methods: {
          [methodId]: {
            detection: {
              outcome: "matched",
              evidence: { source: "probe", observedAt: localNow },
            },
            status,
          },
        },
      },
    })

  it("只合并同账号同方法奖励，兼容缺少方法标识的历史记录", () => {
    const previous = receipt(localNow, newApi)
    const empty = { ...previous, awards: [] }
    const other = { ...empty, accountId: "other" }
    const switched = { ...empty, methodId: chatflows }
    expect(preserveCheckinAwards(previous, other)).toBe(other)
    expect(preserveCheckinAwards(previous, switched)).toBe(switched)
    expect(
      preserveCheckinAwards(previous, switched, { preferPreviousResult: true }),
    ).toBe(previous)
    expect(preserveCheckinAwards(receipt(localNow), empty).awards).toEqual(
      previous.awards,
    )
    expect(
      preserveCheckinAwards(previous, empty, { preferPreviousResult: true }),
    ).toBe(previous)
    expect(
      preserveCheckinAwards(
        empty,
        { ...previous },
        { preferPreviousResult: true },
      ).awards,
    ).toEqual(previous.awards)
    expect(preserveCheckinAwards(empty, { ...empty })).toEqual(empty)
    const dated = { ...previous, siteDay: "2026-12-20" }
    expect(preserveCheckinAwards(dated, empty).siteDay).toBe(dated.siteDay)
    expect(
      preserveCheckinAwards(
        previous,
        { ...empty, siteDay: dated.siteDay },
        { preferPreviousResult: true },
      ),
    ).toBe(previous)
    const undated = preserveCheckinAwards(previous, empty)
    expect(undated).not.toHaveProperty("siteDay")
    expect(
      preserveCheckinAwards({ ...previous, siteDay: "2026-12-19" }, empty),
    ).toBe(empty)
    expect(
      preserveCheckinAwards(previous, { ...empty, methodId: undefined }),
    ).not.toHaveProperty("siteDay")
  })

  it("无事件编号的奖励仅在执行凭据重放或复用原奖励集合时去重", () => {
    const award = { ...grant(1), event: undefined }
    const first = {
      ...receipt(localNow),
      awards: [award],
      executionReceiptId: "r1",
    }
    const again = { ...first, awards: [{ ...award }] }
    expect(preserveCheckinAwards(first, again).awards).toHaveLength(1)
    expect(
      preserveCheckinAwards(first, { ...again, executionReceiptId: "r2" })
        .awards,
    ).toHaveLength(2)
    expect(
      preserveCheckinAwards(first, { ...again, executionReceiptId: undefined })
        .awards,
    ).toHaveLength(2)
    expect(
      preserveCheckinAwards(first, { ...first, executionReceiptId: undefined })
        .awards,
    ).toHaveLength(1)
    const legacy = {
      ...receipt(localNow),
      awards: undefined,
      reward: { quota: 1 },
    }
    expect(preserveCheckinAwards(legacy, { ...legacy }).awards).toHaveLength(2)
  })

  it("本地记录和未知方法仍能显示，未保存的方法状态不提供站点时区", () => {
    const checkIn = buildCheckInConfig()
    const local = receipt(localNow, newApi)
    expect(select(local, { checkIn }, localNow)).toBe(local)
    const dated = { ...receipt(localNow, gogogo), siteDay: "2026-12-20" }
    expect(select(dated, { checkIn }, localNow)).toBe(dated)
    expect(
      select(receipt(yesterday, "retired:method"), {}, localNow),
    ).toBeUndefined()
    const legacy = JSON.parse(
      '{"methodKnowledge":{"methods":{"new-api:daily-checkin":{}}}}',
    )
    expect(select(local, { checkIn: legacy }, localNow)).toBe(local)
  })

  it("同时检验结果与每笔已知奖励的 Chatflows 周期", () => {
    const before = receipt(reset - 1, chatflows)
    expect(select(before, {}, reset - 1)).toBe(before)
    expect(select(before, {}, reset)).toBeUndefined()
    expect(select({ ...before, timestamp: reset }, {}, reset)).toBeUndefined()
    const stale = before.awards.map((award) => ({
      ...award,
      amount: staleObservation(award.amount),
    }))
    const after = receipt(reset, chatflows)
    expect(
      select({ ...after, awards: [...after.awards, ...stale] }, {}, reset),
    ).toBeUndefined()
    expect(
      select({ ...before, awards: after.awards }, {}, reset),
    ).toBeUndefined()
    const unknown = { ...receipt(reset, chatflows), awards: [grant(undefined)] }
    expect(select(unknown, {}, reset)).toBe(unknown)
  })

  it("仅展示可读奖励，旧记录优先按有效日期归属", () => {
    const current = receipt(localNow)
    expect(select(undefined, {}, localNow)).toBeUndefined()
    for (const invalid of [
      { timestamp: NaN },
      { awards: [] },
      { awards: [{ ...grant(1), id: "" }] },
      { siteDay: "2026-12-19" },
    ]) {
      expect(select({ ...current, ...invalid }, {}, localNow)).toBeUndefined()
    }
    expect(select(receipt(yesterday), {}, localNow)).toBeUndefined()
    const old = { ...receipt(yesterday), siteDay: "2026-12-20" }
    expect(select(old, {}, localNow)).toBe(old)
    for (const status of [
      CHECKIN_RESULT_STATUS.SKIPPED,
      CHECKIN_RESULT_STATUS.FAILED,
    ]) {
      const preserved = { ...current, status, siteDay: "invalid" }
      expect(select(preserved, {}, localNow)).toBe(preserved)
    }
  })

  it.each(["automatic", "manual"] as const)(
    "Luna 从令牌切换为 Cookie 后排除旧奖励并接受本站回执（%s）",
    (mode) => {
      const account = {
        siteType: SITE_TYPES.SUB2API,
        baseUrl: "https://luna-ai.shop",
        authType: AuthTypeEnum.AccessToken,
        checkIn: mode === "manual" ? withStatus(gogogo) : buildCheckInConfig(),
      }
      const old = { ...receipt(localNow, gogogo), siteDay: "2026-12-20" }
      expect(select(old, account, localNow)).toBe(old)
      const browser = { ...account, authType: AuthTypeEnum.Cookie }
      expect(select(old, browser, localNow)).toBeUndefined()
      const luna = receipt(localNow, AUTO_CHECKIN_METHOD_IDS.LunaAiDailyCheckIn)
      expect(select(luna, browser, localNow)).toBe(luna)
    },
  )

  const lunaAccount = {
    site_type: SITE_TYPES.SUB2API,
    site_url: "https://luna-ai.shop",
    authType: AuthTypeEnum.AccessToken,
    checkIn: buildCheckInConfig(),
  }
  const skipped = {
    accountId: "account",
    accountName: "Test",
    status: CHECKIN_RESULT_STATUS.SKIPPED,
    timestamp: localNow + 1,
  }
  const failed = {
    ...skipped,
    status: CHECKIN_RESULT_STATUS.FAILED,
    reasonCode: AUTO_CHECKIN_SKIP_REASON.NETWORK_ERROR,
    retryable: true,
  }
  const freeApi = AUTO_CHECKIN_METHOD_IDS.FreeApiDailyCheckIn
  const tokenSite = {
    siteType: lunaAccount.site_type,
    baseUrl: lunaAccount.site_url,
    authType: lunaAccount.authType,
    checkIn: lunaAccount.checkIn,
  }
  it.each([
    { old: receipt(localNow, freeApi), next: skipped },
    {
      old: { ...receipt(localNow, gogogo), siteDay: "2026-12-20" },
      next: failed,
    },
  ])(
    "Luna Cookie 不把旧方法奖励写回无方法的 $next.status 结果",
    ({ old, next }) => {
      const account = { ...lunaAccount, authType: AuthTypeEnum.Cookie }
      expect(select(old, tokenSite, localNow)).toBe(old)
      const browser = { ...tokenSite, authType: account.authType }
      expect(select(old, browser, localNow)).toBeUndefined()
      const result = preserveCheckinAwards(old, next, { account })
      expect(select(result, browser, next.timestamp)).toBeUndefined()
      expect(isRetryableCheckinResult(result)).toBe(
        canAutomaticallyRetryCheckinResult(result, result.methodId),
      )
      expect(result).toEqual(next)
    },
  )

  it("同一认证方式下跳过仍保留无站点日期的 FreeApi 奖励及方法", () => {
    const old = receipt(localNow, freeApi)
    const result = preserveCheckinAwards(old, skipped, { account: lunaAccount })
    expect(result).toMatchObject({
      ...skipped,
      methodId: freeApi,
      awards: old.awards,
    })
    expect(result).not.toHaveProperty("siteDay")
    expect(select(result, tokenSite, skipped.timestamp)).toBe(result)
  })

  it("同一认证方式下回填轻享奖励和方法后不再允许自动重试", () => {
    const old = { ...receipt(localNow, gogogo), siteDay: "2026-12-20" }
    const result = preserveCheckinAwards(old, failed, { account: lunaAccount })
    expect(result).toMatchObject({
      ...failed,
      retryable: false,
      methodId: gogogo,
      siteDay: old.siteDay,
      awards: old.awards,
    })
    expect(isRetryableCheckinResult(result)).toBe(false)
    expect(
      mergeRunResults({
        today: "2026-12-20",
        enabled: true,
        maxAttempts: 3,
        current: {
          day: "2026-12-20",
          pendingAccountIds: [result.accountId],
          attemptsByAccount: { account: 1 },
        },
        results: { account: result },
        replacePendingWithResults: false,
      }),
    ).toEqual({
      day: "2026-12-20",
      pendingAccountIds: [],
      attemptsByAccount: { account: 1 },
    })
  })

  it("支持重试的方法保留网络失败的重试资格，不放开已禁止的未确认结果", () => {
    const old = receipt(localNow, newApi)
    expect(preserveCheckinAwards(old, failed)).toMatchObject({
      methodId: newApi,
      retryable: true,
    })
    const uncertain = {
      ...failed,
      status: CHECKIN_RESULT_STATUS.UNCERTAIN,
      reconciliation: CHECKIN_RECONCILIATION_OUTCOME.UNAVAILABLE,
      retryable: false,
    }
    expect(preserveCheckinAwards(old, uncertain)).toMatchObject({
      methodId: newApi,
      retryable: false,
    })
  })

  it("当前记录较新且无方法时也拒绝迟到的异模式奖励", () => {
    const account = { ...lunaAccount, authType: AuthTypeEnum.Cookie }
    expect(
      preserveCheckinAwards(failed, receipt(localNow, freeApi), {
        account,
        preferPreviousResult: true,
      }),
    ).toBe(failed)
  })

  it("空方法标识不能使旧令牌奖励变成无归属的本地奖励", () => {
    const old = receipt(localNow, freeApi)
    const next = { ...skipped, methodId: "" }
    const account = { ...lunaAccount, authType: AuthTypeEnum.Cookie }
    expect(preserveCheckinAwards(old, next, { account })).toBe(next)
    expect(
      preserveCheckinAwards(old, next, { account: lunaAccount }),
    ).toMatchObject({
      methodId: freeApi,
      awards: old.awards,
    })
  })

  it("回填非幂等方法后，未确认结果也不能继续自动重试", () => {
    const uncertain = {
      ...failed,
      status: CHECKIN_RESULT_STATUS.UNCERTAIN,
      reconciliation: CHECKIN_RECONCILIATION_OUTCOME.UNAVAILABLE,
    }
    const result = preserveCheckinAwards(
      receipt(localNow, freeApi),
      uncertain,
      { account: lunaAccount },
    )
    expect(result).toMatchObject({
      ...uncertain,
      methodId: freeApi,
      retryable: false,
    })
    expect(isRetryableCheckinResult(result)).toBe(false)
  })

  it("旧回执没有方法时不虚构方法或重试标记", () => {
    const old = receipt(localNow)
    const result = preserveCheckinAwards(old, skipped, { account: lunaAccount })
    expect(result.awards).toEqual(old.awards)
    expect(result).not.toHaveProperty("methodId")
    expect(result).not.toHaveProperty("retryable")
  })

  it("保留已有方法的历史失败行，不为旧记录补写重试决定", () => {
    const old = receipt(localNow, newApi)
    const result = preserveCheckinAwards(old, {
      ...skipped,
      status: CHECKIN_RESULT_STATUS.FAILED,
      methodId: newApi,
    })
    expect(result.awards).toEqual(old.awards)
    expect(result).not.toHaveProperty("retryable")
  })

  it("同账号改选其他方法或站点后，跳过记录不继承旧奖励", () => {
    const old = receipt(localNow, freeApi)
    for (const account of [
      { ...lunaAccount, checkIn: withStatus(gogogo) },
      { ...lunaAccount, site_type: SITE_TYPES.NEW_API },
    ]) {
      expect(preserveCheckinAwards(old, skipped, { account })).toBe(skipped)
    }
  })

  it("排除方法已切换、站点不匹配或已探明不支持的记录", () => {
    const result = receipt(reset, chatflows)
    const siteType = SITE_TYPES.SUB2API
    expect(
      select(result, { siteType, checkIn: buildCheckInConfig() }, reset),
    ).toBe(result)
    expect(select(result, { siteType }, reset)).toBe(result)
    expect(
      select(result, { siteType, checkIn: withStatus(chatflows) }, reset),
    ).toBe(result)
    expect(
      select(result, { siteType, checkIn: withStatus(gogogo) }, reset),
    ).toBeUndefined()
    expect(
      select(result, { siteType: SITE_TYPES.NEW_API }, reset),
    ).toBeUndefined()
    const checkIn = buildCheckInConfig({
      methodKnowledge: {
        methods: {
          [chatflows]: {
            detection: {
              outcome: "unsupported",
              evidence: { source: "probe", observedAt: reset },
            },
          },
        },
      },
    })
    expect(select(result, { siteType, checkIn }, reset)).toBeUndefined()
  })

  const checked = (observedAt: number, periodKey?: string) =>
    ({
      outcome: "known",
      today: "checked",
      evidence: { source: "probe", observedAt, periodKey },
    }) as const
  const lastKnown = (
    status: ReturnType<typeof checked> & { resetTimeZone?: string },
  ) =>
    ({
      outcome: "unknown",
      reason: "network",
      attemptedAt: localNow,
      lastKnown: status,
    }) as const

  it("Gogogo 以服务端日期与有效观测共同判定跨日记录", () => {
    const current = { ...receipt(yesterday, gogogo), siteDay: "2026-12-20" }
    const dayAhead = { ...current, siteDay: "2026-12-21" }
    const account = (status: CheckInMethodStatus) => ({
      checkIn: withStatus(gogogo, status),
    })
    const observed = checked(localNow, dayAhead.siteDay)
    expect(select(dayAhead, account(observed), localNow)).toBe(dayAhead)
    expect(select(current, account(observed), localNow)).toBeUndefined()
    expect(select(dayAhead, account(lastKnown(observed)), localNow)).toBe(
      dayAhead,
    )
    expect(
      select(dayAhead, account(checked(yesterday, dayAhead.siteDay)), localNow),
    ).toBeUndefined()
    expect(
      select(current, account(checked(yesterday, current.siteDay)), localNow),
    ).toBe(current)
    expect(
      select(
        current,
        account({ ...checked(localNow), today: "not_checked" }),
        localNow,
      ),
    ).toBeUndefined()
    expect(select(current, {}, localNow)).toBe(current)
    expect(select(dayAhead, {}, localNow)).toBeUndefined()
    const unverifiedDay = { ...dayAhead, timestamp: localNow }
    expect(select(unverifiedDay, {}, localNow)).toBe(unverifiedDay)
  })

  it("Gogogo 缺少有效站点日期时要求当日结果与当前已签到证据", () => {
    const current = { ...receipt(localNow, gogogo), siteDay: "2026-02-31" }
    const account = { checkIn: withStatus(gogogo, checked(localNow)) }
    expect(select(current, account, localNow)).toBe(current)
    expect(
      select(receipt(yesterday, gogogo), account, localNow),
    ).toBeUndefined()
    for (const status of [
      undefined,
      checked(yesterday),
      lastKnown(checked(localNow)),
    ]) {
      expect(
        select(current, { checkIn: withStatus(gogogo, status) }, localNow),
      ).toBeUndefined()
    }
  })

  it("仅允许 Qulink 的 New API 时区，支持上次有效观测，并安全回退无效时区", () => {
    const now = Date.parse("2026-12-20T16:00:00Z")
    const result = {
      ...receipt(now - 1, newApi),
      resetTimeZone: "Asia/Shanghai",
    }
    const qulink = {
      baseUrl: "https://qulink.cyou",
      siteType: SITE_TYPES.QULINK,
    }
    expect(select(result, qulink, now - 1)).toBe(result)
    expect(select(result, qulink, now)).toBeUndefined()
    const siteDay = formatLocalDayKey(new Date(now))
    // 设备已到次日时改用仍在前一天的时区，保证两种日历总能区分。
    const resetTimeZone = siteDay === "2026-12-20" ? "Asia/Shanghai" : "UTC"
    const local = { ...result, siteDay, resetTimeZone }
    const otherSite = {
      baseUrl: "https://example.org",
      siteType: SITE_TYPES.NEW_API,
    }
    expect(getDayKeyFromUnixSeconds(now / 1000, resetTimeZone)).not.toBe(
      siteDay,
    )
    expect(select(local, otherSite, now)).toBe(local)
    expect(select(local, qulink, now)).toBeUndefined()
    expect(
      select({ ...result, siteDay: "2026-12-20" }, qulink, now),
    ).toBeUndefined()
    const checkIn = withStatus(
      newApi,
      lastKnown({ ...checked(now - 1), resetTimeZone: result.resetTimeZone }),
    )
    expect(
      select(receipt(now - 1, newApi), { ...qulink, checkIn }, now),
    ).toBeUndefined()
    const invalid = { ...result, resetTimeZone: "Invalid/Zone" }
    expect(
      getCheckinAwardResetDeadline(
        { ...result, resetTimeZone: "" },
        { ...qulink, checkIn },
        now,
      ),
    ).toBeUndefined()
    expect(
      getCheckinAwardResetDeadline(receipt(now, newApi), qulink, now),
    ).toBeUndefined()
    expect(
      select(
        { ...invalid, methodId: AUTO_CHECKIN_METHOD_IDS.HuihuiDailyCheckIn },
        {},
        now,
      ),
    ).toBeUndefined()
    const fallback = { ...invalid, timestamp: localNow }
    expect(select(fallback, qulink, localNow)).toBe(fallback)
    const dated = { ...result, siteDay: "2026-12-21" }
    expect(select(dated, qulink, now)).toBe(dated)
    expect(
      select({ ...result, timestamp: Number.MAX_VALUE }, qulink, now),
    ).toBeUndefined()
    expect(getCheckinAwardResetDeadline(result, qulink, now - 1)).toBe(now)
    expect(
      getCheckinAwardResetDeadline(
        result,
        { baseUrl: "https://example.org" },
        now - 1,
      ),
    ).toBeUndefined()
    expect(getCheckinAwardResetDeadline(invalid, qulink, now)).toBeUndefined()
    expect(
      getCheckinAwardResetDeadline(
        receipt(reset - 1, chatflows),
        {},
        reset - 1,
      ),
    ).toBe(reset)
    expect(getCheckinAwardResetDeadline(receipt(now), {}, now)).toBeUndefined()
    expect(getCheckinAwardResetDeadline(undefined, {}, now)).toBeUndefined()
  })

  it("distinguishes an unreported grant amount from an invalid reported value", () => {
    expect(grant(undefined).amount.status).toBe("unknown")
    expect(grant(null).amount.status).toBe("unknown")
    expect(grant("invalid").amount.status).toBe("unavailable")
    expect(grant(-1).amount.status).toBe("unavailable")
    expect(grant(0).amount).toMatchObject({ status: "known", value: "0" })
  })
  it("reads structured gift facts without deriving them from a provider or wallet name", () => {
    const award = {
      ...grant("0.9"),
      kind: "gift-credit",
      restrictions: [
        "eligible-groups-only",
        "non-withdrawable",
        "non-transferable",
      ],
    }
    const stored = JSON.parse(
      JSON.stringify({
        accountId: "account",
        timestamp: 1234,
        awards: [award],
      }),
    )
    expect(readCheckinAwards(stored)).toEqual([award])
    const unspecified = grant("1")
    expect(readCheckinAwards({ ...stored, awards: [unspecified] })).toEqual([
      unspecified,
    ])
  })
  it.each([{ restrictions: ["free-form-provider-warning"] }, { kind: "vc" }])(
    "rejects unrecognized benefit semantics instead of presenting backend text: %j",
    (facts) => {
      expect(() =>
        readCheckinAwards({
          accountId: "account",
          timestamp: 1234,
          awards: [{ ...grant("1"), ...facts }] as ConfirmedAward[],
        }),
      ).toThrow()
    },
  )
  it.each([false, true])(
    "preserves known restrictions when another receipt supplies only an amount (reversed=%s)",
    (reversed) => {
      const described: ConfirmedAward = {
        ...grant(undefined),
        kind: AWARD_KINDS.GiftCredit,
        restrictions: [
          AWARD_RESTRICTIONS.EligibleGroupsOnly,
          AWARD_RESTRICTIONS.NonTransferable,
        ],
      }
      const priced: ConfirmedAward = {
        ...grant("0.9"),
        restrictions: [
          AWARD_RESTRICTIONS.NonWithdrawable,
          AWARD_RESTRICTIONS.NonTransferable,
        ],
      }
      const [first, second] = reversed
        ? [priced, described]
        : [described, priced]
      const merged = mergeConfirmedAwards([first], [second])
      expect(merged).toHaveLength(1)
      expect(merged[0]).toMatchObject({
        kind: "gift-credit",
        amount: { value: "0.9" },
      })
      expect([...(merged[0]?.restrictions ?? [])].sort()).toEqual([
        "eligible-groups-only",
        "non-transferable",
        "non-withdrawable",
      ])
    },
  )
  it.each([false, true])(
    "preserves both the confirmed amount and the credited fulfillment (reversed: %s)",
    (reversed) => {
      const amount = {
        ...grant("1"),
        fulfillment: "pending-redemption" as const,
      }
      const receipt = { ...grant(undefined), fulfillment: "credited" as const }
      const [first, second] = reversed ? [receipt, amount] : [amount, receipt]
      expect(mergeConfirmedAwards([first], [second])).toMatchObject([
        { amount: { status: "known", value: "1" }, fulfillment: "credited" },
      ])
    },
  )

  it("retains conflicting event evidence without duplicating it on repeated readback", () => {
    const prior = [grant("1"), grant("2")]
    expect(mergeConfirmedAwards(prior, [grant("2")])).toEqual(prior)
  })
  it("scales a representable quota grant without overflowing an intermediate amount", () => {
    expect(grant(`6${"0".repeat(255)}`, 500000).amount).toMatchObject({
      status: "known",
      value: `12${"0".repeat(249)}`,
    })
  })
  it("keeps a confirmed grant when its protocol amount cannot be represented exactly", () => {
    expect(grant("1", 3)).toMatchObject({
      amount: {
        status: "unavailable",
        reason: "unsupported-amount-precision",
      },
    })
    expect(mergeConfirmedAwards([grant("1")], [grant("1", 3)])).toEqual([
      grant("1"),
    ])
  })

  it("deduplicates the same grant only within its native asset and usage scope", () => {
    const prior = grant("1")
    const quota = {
      ...prior,
      asset: {
        kind: ASSET_KINDS.Quota,
        id: "test:credits",
        label: "Credit",
        displayScale: 1,
        displayLabel: "Credit",
      },
    }
    const crypto = {
      ...prior,
      asset: { kind: ASSET_KINDS.Crypto, id: "XNO" as const },
    }
    const unknown = { ...prior, asset: { kind: ASSET_KINDS.Unknown } }
    const firstRoute = {
      ...prior,
      scope: {
        ...prior.scope,
        routes: { kind: SCOPE_SELECTION_KINDS.Restricted, ids: ["/b", "/a"] },
      },
    }
    const secondRoute = {
      ...firstRoute,
      scope: {
        ...prior.scope,
        routes: { kind: SCOPE_SELECTION_KINDS.Restricted, ids: ["/c"] },
      },
    }
    const repeatedRoute = {
      ...firstRoute,
      scope: {
        ...prior.scope,
        routes: {
          kind: SCOPE_SELECTION_KINDS.Restricted,
          ids: ["/a", "/b", "/a"],
        },
      },
    }
    expect(
      mergeConfirmedAwards(
        [prior, quota, crypto, unknown, firstRoute, secondRoute],
        [quota, crypto, unknown, repeatedRoute],
      ),
    ).toEqual([prior, quota, crypto, unknown, repeatedRoute, secondRoute])
  })

  it("reads old quota rewards as legacy facts without changing the persisted result", () => {
    const stored = {
      accountId: "old-account",
      timestamp: 1234,
      reward: { quota: 1000000 },
    }
    const original = structuredClone(stored)
    expect(readCheckinAwards(stored)).toMatchObject([
      {
        asset: { kind: "quota", id: "legacy:checkin:quota" },
        amount: {
          status: "known",
          value: "1000000",
          observedAt: 1234,
          source: { kind: "legacy" },
        },
        fulfillment: "unknown",
      },
    ])
    expect(stored).toEqual(original)
  })
})

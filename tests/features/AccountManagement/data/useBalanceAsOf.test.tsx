import { act, renderHook } from "@testing-library/react"
import { expect, it, vi } from "vitest"

import { AUTO_CHECKIN_METHOD_IDS } from "~/constants/checkIn"
import { useBalanceAsOf } from "~/features/AccountManagement/data/useBalanceAsOf"
import { CHECKIN_RESULT_STATUS } from "~/types/autoCheckin"

it.each([
  [
    AUTO_CHECKIN_METHOD_IDS.ChatflowsDailyCheckIn,
    undefined,
    "2026-12-20T04:00:00Z",
  ],
  [
    AUTO_CHECKIN_METHOD_IDS.NewApiDailyCheckIn,
    "Asia/Tokyo",
    "2026-12-20T15:00:00Z",
  ],
  [
    AUTO_CHECKIN_METHOD_IDS.HuihuiDailyCheckIn,
    "Invalid/Zone",
    "2026-12-20T16:00:00Z",
  ],
] as const)("在 %s 奖励重置时准确更新时钟", (methodId, resetTimeZone, end) => {
  vi.useFakeTimers()
  const reset = Date.parse(end)
  const timestamp = reset - 1500
  vi.setSystemTime(timestamp)
  const sites = [
    {
      baseUrl: "https://qulink.cyou",
      latestCheckInAwardResult: {
        accountId: "a",
        accountName: "Test",
        timestamp,
        methodId,
        resetTimeZone,
        status: CHECKIN_RESULT_STATUS.SUCCESS,
        reward: { quota: 500000 },
      },
    },
  ]
  const { result, unmount } = renderHook(() => useBalanceAsOf(sites))
  try {
    act(() => {
      vi.advanceTimersByTime(1499)
    })
    expect(result.current).toBe(timestamp)
    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(result.current).toBe(reset)
  } finally {
    unmount()
    vi.useRealTimers()
  }
})

it("invalidates daily projections at local midnight without an account update", () => {
  vi.useFakeTimers()
  const before = new Date(2026, 10, 18, 23, 59, 59)
  vi.setSystemTime(before)
  const sites: never[] = []
  const { result, unmount } = renderHook(() => useBalanceAsOf(sites))
  try {
    expect(result.current).toBe(before.getTime())
    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(result.current).toBe(new Date(2026, 10, 19).getTime())
  } finally {
    unmount()
    vi.useRealTimers()
  }
})

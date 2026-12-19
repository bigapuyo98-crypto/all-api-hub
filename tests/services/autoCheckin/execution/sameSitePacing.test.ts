import { afterEach, describe, expect, it, vi } from "vitest"

import {
  randomSameSiteCheckInDelayMs,
  resolveSameSiteCheckInKey,
  runAccountsWithSameSitePacing,
  SAME_SITE_CHECKIN_MAX_DELAY_MS,
  SAME_SITE_CHECKIN_MIN_DELAY_MS,
  waitWithExtensionKeepAlive,
} from "~/services/checkin/autoCheckin/execution/sameSitePacing"
import {
  CHECKIN_RESULT_STATUS,
  type CheckinResultStatus,
} from "~/types/autoCheckin"

describe("sameSitePacing", () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("samples random delays inclusively within 55 to 180 seconds", () => {
    expect(SAME_SITE_CHECKIN_MIN_DELAY_MS).toBe(55_000)
    expect(SAME_SITE_CHECKIN_MAX_DELAY_MS).toBe(180_000)
    expect(randomSameSiteCheckInDelayMs(() => 0)).toBe(55_000)
    expect(randomSameSiteCheckInDelayMs(() => 0.5)).toBe(117_500)
    expect(randomSameSiteCheckInDelayMs(() => 1 - 1e-12)).toBe(180_000)
    expect(randomSameSiteCheckInDelayMs(() => 1)).toBe(180_000)
    expect(randomSameSiteCheckInDelayMs(() => -0.5)).toBe(55_000)

    for (let i = 0; i < 100; i++) {
      const value = randomSameSiteCheckInDelayMs()
      expect(Number.isInteger(value)).toBe(true)
      expect(value).toBeGreaterThanOrEqual(55_000)
      expect(value).toBeLessThanOrEqual(180_000)
    }
  })

  it("normalizes same-site URLs to origin and isolates invalid URLs per account", () => {
    expect(
      resolveSameSiteCheckInKey({
        id: "a1",
        site_url: "https://AgentRouter.org/console/personal",
      }),
    ).toBe("https://agentrouter.org")
    expect(
      resolveSameSiteCheckInKey({
        id: "a2",
        site_url: "https://agentrouter.org/",
      }),
    ).toBe("https://agentrouter.org")
    expect(
      resolveSameSiteCheckInKey({
        id: "b1",
        site_url: "https://other.example.com",
      }),
    ).toBe("https://other.example.com")
    expect(resolveSameSiteCheckInKey({ id: "bad-1", site_url: "" })).toBe(
      "account:bad-1",
    )
    expect(
      resolveSameSiteCheckInKey({ id: "bad-2", site_url: "not-a-url" }),
    ).toBe("account:bad-2")
  })

  it("serializes same-site accounts with random 55-180s waits while running distinct sites in parallel", async () => {
    const events: string[] = []
    const waits: number[] = []
    const accounts = [
      { id: "a1", site_url: "https://agentrouter.org" },
      { id: "b1", site_url: "https://other.example.com" },
      { id: "a2", site_url: "https://AgentRouter.org/console" },
      { id: "a3", site_url: "https://agentrouter.org/" },
    ]

    let siteAActive = 0
    let maxSiteAActive = 0
    const delays = [61_000, 142_000]

    const results = await runAccountsWithSameSitePacing(
      accounts,
      async (account) => {
        events.push(`start:${account.id}`)
        if (account.id.startsWith("a")) {
          siteAActive += 1
          maxSiteAActive = Math.max(maxSiteAActive, siteAActive)
          await Promise.resolve()
          siteAActive -= 1
        }
        events.push(`end:${account.id}`)
        return {
          result: {
            accountId: account.id,
            status: CHECKIN_RESULT_STATUS.SUCCESS as CheckinResultStatus,
          },
        }
      },
      {
        pickDelayMs: () => delays.shift()!,
        wait: async (ms) => {
          waits.push(ms)
          events.push(`wait:${ms}`)
        },
        shouldPaceAfter: (outcome) =>
          outcome.result.status !== CHECKIN_RESULT_STATUS.SKIPPED,
      },
    )

    expect(maxSiteAActive).toBe(1)
    expect(waits).toEqual([61_000, 142_000])
    expect(results.map((item) => item.result.accountId)).toEqual([
      "a1",
      "b1",
      "a2",
      "a3",
    ])
    // Distinct site b1 starts before any same-site wait completes.
    expect(events.indexOf("start:b1")).toBeLessThan(
      events.indexOf("wait:61000"),
    )
    // Strict sequential order within the same site: a1 -> wait -> a2 -> wait -> a3.
    expect(events.indexOf("end:a1")).toBeLessThan(events.indexOf("wait:61000"))
    expect(events.indexOf("wait:61000")).toBeLessThan(
      events.indexOf("start:a2"),
    )
    expect(events.indexOf("end:a2")).toBeLessThan(events.indexOf("wait:142000"))
    expect(events.indexOf("wait:142000")).toBeLessThan(
      events.indexOf("start:a3"),
    )
  })

  it("skips the cooldown wait when the preceding same-site account was skipped", async () => {
    const waits: number[] = []
    const accounts = [
      { id: "a1", site_url: "https://same.example.com" },
      { id: "a2", site_url: "https://same.example.com" },
      { id: "a3", site_url: "https://same.example.com" },
    ]

    await runAccountsWithSameSitePacing(
      accounts,
      async (account) => ({
        result: {
          accountId: account.id,
          status:
            account.id === "a1"
              ? CHECKIN_RESULT_STATUS.SKIPPED
              : CHECKIN_RESULT_STATUS.SUCCESS,
        },
      }),
      {
        pickDelayMs: () => 90_000,
        wait: async (ms) => {
          waits.push(ms)
        },
        shouldPaceAfter: (outcome) =>
          outcome.result.status !== CHECKIN_RESULT_STATUS.SKIPPED,
      },
    )

    expect(waits).toEqual([90_000])
  })

  it("keeps the MV3 service worker awake during waits and clears the keepalive timer on completion", async () => {
    vi.useFakeTimers()
    const getPlatformInfo = vi
      .spyOn(browser.runtime, "getPlatformInfo")
      .mockResolvedValue({ os: "mac", arch: "arm64", nacl_arch: "arm" } as any)

    let resolved = false
    const pending = waitWithExtensionKeepAlive(65_000).then(() => {
      resolved = true
    })

    await vi.advanceTimersByTimeAsync(60_000)
    expect(resolved).toBe(false)
    expect(getPlatformInfo).toHaveBeenCalledTimes(3)

    await vi.advanceTimersByTimeAsync(5_000)
    expect(resolved).toBe(true)
    await pending

    await vi.advanceTimersByTimeAsync(60_000)
    expect(getPlatformInfo).toHaveBeenCalledTimes(3)
  })

  it("resolves immediately without scheduling keepalive for non-positive delays", async () => {
    vi.useFakeTimers()
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout")
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval")

    const zeroWait = waitWithExtensionKeepAlive(0)
    const negativeWait = waitWithExtensionKeepAlive(-50)

    expect(setTimeoutSpy).not.toHaveBeenCalled()
    expect(setIntervalSpy).not.toHaveBeenCalled()
    await zeroWait
    await negativeWait

    const oneMsWait = waitWithExtensionKeepAlive(1)
    expect(setTimeoutSpy).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await oneMsWait
  })

  it("paces consecutive same-site accounts with default options when none are provided", async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, "random").mockReturnValue(0)
    const started: string[] = []
    const accounts = [
      { id: "d1", site_url: "https://default.example.com" },
      { id: "d2", site_url: "https://default.example.com" },
    ]

    const pending = runAccountsWithSameSitePacing(accounts, async (account) => {
      started.push(account.id)
      return account.id
    })

    await vi.advanceTimersByTimeAsync(54_999)
    expect(started).toEqual(["d1"])

    await vi.advanceTimersByTimeAsync(1)
    expect(started).toEqual(["d1", "d2"])
    await expect(pending).resolves.toEqual(["d1", "d2"])
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ACCOUNT_LOGIN_METHODS } from "~/constants/accountLogin"
import { RuntimeActionIds } from "~/constants/runtimeActions"
import { SITE_TYPES } from "~/constants/siteType"
import * as siteDefinitions from "~/services/accountSiteDefinitions"
import {
  acquireSub2ApiPasswordAccountSession,
  loginSub2ApiBackgroundPassword,
} from "~/services/apiAdapters/sub2api/auth/backgroundPasswordLogin"
import * as panelProof from "~/services/apiService/sub2api/auth/panelProofCapability"

const browser = vi.hoisted(() => ({
  allowed: vi.fn(),
  context: vi.fn(),
  password: vi.fn(),
  action: vi.fn(),
  tab: vi.fn(),
}))
vi.mock("~/utils/browser/runtime", async (original) => ({
  ...(await original<typeof import("~/utils/browser/runtime")>()),
  isAllowedIncognitoAccess: browser.allowed,
}))
vi.mock("~/utils/browser/tabs", async (original) => ({
  ...(await original<typeof import("~/utils/browser/tabs")>()),
  getTab: browser.tab,
}))
vi.mock("~/services/browserLogin/browserLogin", () => ({
  createBrowserLoginContext: browser.context,
}))
vi.mock("~/services/accountLogin/browserPassword", () => ({
  createBrowserPasswordContext: browser.password,
}))

const origin = "https://sub2api.example"
const credentials = {
  username: " alice@example.com ",
  password: " example password ",
}
const request = {
  account: {
    site_type: SITE_TYPES.SUB2API,
    site_url: origin,
    account_info: { id: "" },
    login: { methodId: ACCOUNT_LOGIN_METHODS.Password, credentials },
  },
  methodId: ACCOUNT_LOGIN_METHODS.Password,
  requestId: "add-account",
}
const issued = {
  access_token: "issued",
  refresh_token: "renew",
  expires_in: 60,
  user: { id: 17, username: "unverified" },
}
const self = { id: "17", username: " Alice " }
const ok = (data: unknown) => Response.json({ code: 0, message: "ok", data })
const challenge = () =>
  new Response("", { status: 403, headers: { "cf-mitigated": "challenge" } })
const transport = vi.fn<(url: string, init: RequestInit) => Promise<Response>>()
const paths = () => transport.mock.calls.map(([url]) => new URL(url).pathname)
const acquire = acquireSub2ApiPasswordAccountSession

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal("fetch", transport)
  browser.allowed.mockResolvedValue(true)
  browser.tab.mockResolvedValue({ incognito: true })
  browser.action.mockResolvedValue({
    success: true,
    status: "token_obtained",
    token: "verification",
  })
  browser.context.mockImplementation((flow) => ({
    authenticate: () =>
      flow.execute({
        tabId: 7,
        assertOrigin: vi.fn(),
        sendSiteAction: browser.action,
      }),
  }))
  transport.mockImplementation(async (url) => {
    switch (new URL(url).pathname) {
      case "/api/v1/settings/public":
        return ok({ site_name: " Example " })
      case "/api/v1/auth/login":
        return ok(issued)
      case "/api/v1/auth/me":
        return ok(self)
      case "/api/v1/auth/logout":
        return ok({})
      default:
        throw new Error("Unexpected request")
    }
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  expect(browser.password).not.toHaveBeenCalled()
  for (const [url, init] of transport.mock.calls) {
    expect(new URL(url).origin).toBe(origin)
    expect(init.credentials).toBe("omit")
    expect(new Headers(init.headers).has("cookie")).toBe(false)
  }
})

describe("Sub2API password account acquisition", () => {
  it("obtains an independent session without panel proof and trusts only the verified profile", async () => {
    const now = Date.now()
    vi.spyOn(Date, "now").mockReturnValue(now)
    expect(await acquire(request)).toEqual({
      status: "authenticated",
      identity: "17",
      username: "Alice",
      siteName: "Example",
      credential: {
        accessToken: "issued",
        sub2apiAuth: { refreshToken: "renew", tokenExpiresAt: now + 60000 },
      },
      evidence: { credentialIssued: true },
    })
    expect(paths()).toEqual([
      "/api/v1/settings/public",
      "/api/v1/auth/login",
      "/api/v1/auth/me",
    ])
    const [, login, me] = transport.mock.calls
    expect(login![1]).toMatchObject({ method: "POST", redirect: "error" })
    expect(JSON.parse(await new Response(login![1].body).text())).toEqual({
      email: "alice@example.com",
      password: credentials.password,
    })
    expect(me![1]).toMatchObject({ method: "GET", redirect: "error" })
    expect(new Headers(me![1].headers).get("authorization")).toBe(
      "Bearer issued",
    )
    expect(browser.context).not.toHaveBeenCalled()
  })

  it("rejects a different login identity before sending the issued bearer to the profile endpoint", async () => {
    vi.spyOn(panelProof, "hasSub2ApiPanelProof").mockResolvedValue(true)
    const result = await loginSub2ApiBackgroundPassword(
      {
        ...request,
        account: { ...request.account, account_info: { id: "18" } },
      },
      credentials,
    )
    expect(result).toEqual({ status: "identity_mismatch" })
    expect(paths()).toEqual([
      "/api/v1/settings/public",
      "/api/v1/auth/login",
      "/api/v1/auth/logout",
    ])
  })

  it("leaves saved accounts without proof or verification to native login before submitting", async () => {
    vi.spyOn(panelProof, "hasSub2ApiPanelProof").mockResolvedValue(false)
    vi.spyOn(panelProof, "discoverSub2ApiPanelProof").mockResolvedValue(false)
    const result = await loginSub2ApiBackgroundPassword(
      {
        ...request,
        account: { ...request.account, account_info: { id: "17" } },
      },
      credentials,
    )
    expect(result).toBeNull()
    expect(paths()).toEqual(["/api/v1/settings/public"])
  })

  it("cancels before dispatch without reporting an uncertain submission", async () => {
    const controller = new AbortController()
    controller.abort()
    expect(
      await acquire({ ...request, abortSignal: controller.signal }),
    ).toEqual({ status: "cancelled" })
    expect(transport).not.toHaveBeenCalled()
  })

  it("keeps a lost login response uncertain once the password was dispatched", async () => {
    transport
      .mockResolvedValueOnce(ok({}))
      .mockRejectedValueOnce(new TypeError("Connection closed"))
    expect(await acquire(request)).toEqual({ status: "uncertain" })
    expect(paths()).toEqual(["/api/v1/settings/public", "/api/v1/auth/login"])
  })

  it.each(["disabled", "missing"])(
    "does not send credentials when the password policy is %s",
    async (policy) => {
      const definition = siteDefinitions.getAccountSiteDefinition(
        SITE_TYPES.SUB2API,
      )!
      vi.spyOn(siteDefinitions, "getAccountSiteDefinition").mockReturnValue(
        policy === "missing"
          ? undefined
          : {
              ...definition,
              accountLogin: { methods: ["google"] },
            },
      )
      expect(await acquire(request)).toEqual({ status: "unsupported" })
      expect(transport).not.toHaveBeenCalled()
      expect(browser.context).not.toHaveBeenCalled()
    },
  )

  it("keeps the saved account entry closed to missing identities", async () => {
    await expect(
      loginSub2ApiBackgroundPassword(request, credentials),
    ).resolves.toMatchObject({ status: "failed" })
    expect(transport).not.toHaveBeenCalled()
  })

  it.each([
    { account_info: { id: "17" } },
    { id: "saved" },
    { site_type: SITE_TYPES.NEW_API },
    { site_url: "https://ai-router.dev" },
    { site_url: "https://member@sub2api.example" },
    { site_url: "https://:example@sub2api.example" },
    { site_url: "file:///local" },
    { login: { methodId: "google" } },
    {
      login: {
        methodId: "password",
        credentials: { ...credentials, password: "" },
      },
    },
  ])(
    "rejects invalid onboarding targets before transport %j",
    async (overrides) => {
      expect(
        (
          await acquire({
            ...request,
            account: { ...request.account, ...overrides },
          })
        ).status,
      ).toBe("failed")
      expect(transport).not.toHaveBeenCalled()
    },
  )

  it.each([
    { login_agreement_enabled: true },
    { tencent_captcha_enabled: true },
    { aliyun_captcha_enabled: true },
    { turnstile_enabled: true, tencent_captcha_enabled: true },
    { turnstile_enabled: true, aliyun_captcha_enabled: true },
    { turnstile_enabled: true, login_agreement_enabled: true },
  ])(
    "does not submit a password when interaction is required %j",
    async (settings) => {
      transport.mockResolvedValueOnce(ok(settings))
      expect(await acquire(request)).toMatchObject({
        status: "interaction_required",
      })
      expect(paths()).toEqual(["/api/v1/settings/public"])
      expect(browser.context).not.toHaveBeenCalled()
    },
  )

  it.each([false, null])(
    "requires explicit private browsing permission (%s)",
    async (allowed) => {
      browser.allowed.mockResolvedValue(allowed)
      transport.mockResolvedValueOnce(ok({ turnstile_enabled: true }))
      expect(await acquire(request)).toMatchObject({
        status: "interaction_required",
      })
      expect(browser.context).not.toHaveBeenCalled()
      expect(transport).toHaveBeenCalledOnce()
    },
  )

  it("rejects incomplete settings and does not try a native login", async () => {
    transport.mockResolvedValueOnce(ok(null))
    expect(await acquire(request)).toMatchObject({ status: "failed" })
    expect(transport).toHaveBeenCalledOnce()
  })

  it("does not launch an unattended challenge", async () => {
    transport.mockResolvedValueOnce(ok({ turnstile_enabled: true }))
    expect(await acquire({ ...request, attended: false })).toMatchObject({
      status: "interaction_required",
    })
    expect(browser.context).not.toHaveBeenCalled()
  })

  it("keeps the password undispatched if the token cannot be obtained", async () => {
    transport.mockResolvedValueOnce(ok({ turnstile_enabled: true }))
    browser.action.mockResolvedValueOnce({ success: false })
    expect(await acquire(request)).toMatchObject({
      status: "interaction_required",
    })
    expect(transport).toHaveBeenCalledOnce()
  })

  it("revokes the issued credential if verification is cancelled after dispatch", async () => {
    transport.mockResolvedValueOnce(ok({ turnstile_enabled: true }))
    browser.context.mockImplementationOnce((flow) => ({
      authenticate: async () => {
        await flow.execute({
          tabId: 7,
          assertOrigin: vi.fn(),
          sendSiteAction: browser.action,
        })
        return { status: "cancelled" }
      },
    }))
    expect(await acquire(request)).toMatchObject({ status: "cancelled" })
    expect(paths().at(-1)).toBe("/api/v1/auth/logout")
  })

  it("uses a private tab only to request Turnstile verification", async () => {
    transport.mockResolvedValueOnce(ok({ turnstile_enabled: true }))
    expect(await acquire(request)).toMatchObject({
      status: "authenticated",
      identity: "17",
      username: "Alice",
    })
    expect(browser.context).toHaveBeenCalledWith(
      expect.objectContaining({ preferIncognito: true }),
    )
    expect(browser.action).toHaveBeenCalledExactlyOnceWith(
      RuntimeActionIds.ContentWaitForTurnstileToken,
      expect.objectContaining({ expectTurnstile: true }),
    )
    expect(paths()).toEqual([
      "/api/v1/settings/public",
      "/api/v1/auth/login",
      "/api/v1/auth/me",
    ])
    expect(
      JSON.parse(await new Response(transport.mock.calls[1]![1].body).text()),
    ).toMatchObject({ turnstile_token: "verification" })
  })

  it("won't use a non-private verification tab", async () => {
    browser.tab.mockResolvedValue({ incognito: false })
    transport.mockResolvedValueOnce(ok({ turnstile_enabled: true }))
    expect(await acquire(request)).toMatchObject({
      status: "interaction_required",
    })
    expect(browser.action).not.toHaveBeenCalled()
    expect(transport).toHaveBeenCalledOnce()
  })

  it.each(["settings", "login", "me"])(
    "stops on a protection page at %s",
    async (phase) => {
      if (phase !== "settings") transport.mockResolvedValueOnce(ok({}))
      if (phase === "me") transport.mockResolvedValueOnce(ok(issued))
      transport.mockResolvedValueOnce(challenge())
      expect(await acquire(request)).toMatchObject({
        status: "interaction_required",
      })
      expect(paths().filter((path) => path.endsWith("/logout"))).toHaveLength(
        phase === "me" ? 1 : 0,
      )
      expect(browser.context).not.toHaveBeenCalled()
    },
  )

  it.each([
    ["identity mismatch", issued, { id: 18 }, "identity_mismatch"],
    [
      "invalid identities",
      { ...issued, user: { id: 0 } },
      { id: 0 },
      "identity_mismatch",
    ],
    [
      "second factor",
      { ...issued, requires_2fa: true },
      self,
      "interaction_required",
    ],
    ["missing expiry", { ...issued, expires_in: 0 }, self, "uncertain"],
    [
      "overflowing expiry",
      { ...issued, expires_in: Number.MAX_VALUE },
      self,
      "uncertain",
    ],
  ] as const)(
    "revokes a rejected family once on %s",
    async (_name, login, me, status) => {
      transport.mockResolvedValueOnce(ok({})).mockResolvedValueOnce(ok(login))
      if (login === issued) transport.mockResolvedValueOnce(ok(me))
      expect(await acquire(request)).toMatchObject({ status })
      if (login !== issued) expect(paths()).not.toContain("/api/v1/auth/me")
      expect(paths().filter((path) => path.endsWith("/logout"))).toHaveLength(1)
      const [, init] = transport.mock.calls.at(-1)!
      expect(new Headers(init.headers).get("authorization")).toBe(
        "Bearer issued",
      )
      expect(JSON.parse(await new Response(init.body).text())).toEqual({
        refresh_token: "renew",
      })
    },
  )

  it("revokes a profile whose numeric ID cannot round-trip through the account model", async () => {
    const id = "9007199254740993"
    transport
      .mockResolvedValueOnce(ok({}))
      .mockResolvedValueOnce(ok({ ...issued, user: { id } }))
      .mockResolvedValueOnce(ok({ ...self, id }))
    expect(await acquire(request)).toEqual({ status: "uncertain" })
    expect(paths().slice(-2)).toEqual([
      "/api/v1/auth/me",
      "/api/v1/auth/logout",
    ])
  })

  it("reports unconfirmed cleanup without returning the rejected credentials", async () => {
    transport
      .mockResolvedValueOnce(ok({}))
      .mockResolvedValueOnce(ok(issued))
      .mockResolvedValueOnce(ok({ id: 18 }))
      .mockResolvedValueOnce(Response.json({ code: 500 }, { status: 500 }))
    expect(await acquire(request)).toEqual({
      status: "uncertain",
      message: expect.any(String),
    })
    expect(paths().filter((path) => path.endsWith("/logout"))).toHaveLength(1)
  })

  it("revokes even if the caller cancels while verifying the issued token", async () => {
    const controller = new AbortController()
    transport
      .mockResolvedValueOnce(ok({}))
      .mockResolvedValueOnce(ok(issued))
      .mockImplementationOnce(async () => {
        controller.abort()
        throw new DOMException("Cancelled", "AbortError")
      })
    expect(
      await acquire({ ...request, abortSignal: controller.signal }),
    ).toMatchObject({ status: "cancelled" })
    expect(paths().at(-1)).toBe("/api/v1/auth/logout")
  })
})

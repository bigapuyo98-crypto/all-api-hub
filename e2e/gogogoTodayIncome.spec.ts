import { AUTO_CHECKIN_METHOD_IDS } from "~/constants/checkIn"
import { SITE_TYPES } from "~/constants/siteType"
import { getAccountManagementListItemTestId } from "~/features/AccountManagement/testIds"
import { createUnsupportedTodayStatsAvailability } from "~/services/accounts/metrics/accountTodayStats"
import { accountAward } from "~/services/checkin/autoCheckin/awards"
import type { AutoCheckinStatus } from "~/types/autoCheckin"
import { formatLocalDayKey } from "~/utils/core/dayKey"
import { expect, test } from "~~/e2e/fixtures/extensionTest"
import {
  createStoredAccount,
  forceExtensionLanguage,
  seedAutoCheckinStatus,
  seedStoredAccounts,
  seedUserPreferences,
  stubLlmMetadataIndex,
} from "~~/e2e/utils/commonUserFlows"
import { getServiceWorker } from "~~/e2e/utils/extensionState"

const methodId = AUTO_CHECKIN_METHOD_IDS.GogogoDailyCheckIn

test("轻享AI 已存奖励在账号行、筛选和重载后的弹窗各计一次", async ({
  context,
  page,
  extensionId,
}, testInfo) => {
  const worker = await getServiceWorker(context)
  await forceExtensionLanguage(page, "en")
  await stubLlmMetadataIndex(context)
  await seedUserPreferences(worker, {
    showTodayCashflow: true,
    currencyType: "USD",
    themeMode: "light",
  })
  const accounts = ["first", "second"].map((id, index) =>
    createStoredAccount({
      id,
      site_type: SITE_TYPES.SUB2API,
      site_name: `Gogogo ${id}`,
      site_url: `https://${id}.example`,
      account_info: {
        id: String(index + 1),
        todayStatsAvailability: createUnsupportedTodayStatsAvailability(),
      },
      checkIn: { selection: { mode: "manual", methodId } },
    }),
  )
  await seedStoredAccounts(worker, accounts)
  const now = Date.now()
  const status: AutoCheckinStatus = { schemaVersion: 2, perAccount: {} }
  for (const account of accounts) {
    status.perAccount![account.id] = {
      accountId: account.id,
      accountName: account.site_name,
      timestamp: now,
      status: "success",
      methodId,
      siteDay: formatLocalDayKey(new Date(now)),
      awards: [
        accountAward(account, {
          id: "reward_amount",
          operation: "/api/v1/check-in",
          field: "reward_amount",
          asset: { kind: "currency", code: "USD" },
          value: "10.75",
          observedAt: now,
          target: "wallet",
          fulfillment: "credited",
        }),
      ],
    }
  }
  await seedAutoCheckinStatus(worker, status)
  await page.emulateMedia({ reducedMotion: "reduce" })
  await page.goto(`chrome-extension://${extensionId}/options.html#account`)
  for (const account of accounts) {
    const row = page.getByTestId(getAccountManagementListItemTestId(account.id))
    await expect(
      row.getByRole("group", { name: /Today's Income/i }),
    ).toHaveText(/^\+\s*\$10\.75$/u)
  }
  await page
    .getByRole("textbox", {
      name: "Enter site information or account information to search",
    })
    .fill("Gogogo first")
  await expect(
    page
      .getByRole("region", { name: "1 account", exact: true })
      .getByRole("group", { name: "Today's income", exact: true })
      .getByText("USD 10.75", { exact: true }),
  ).toBeVisible()
  await page.goto(`chrome-extension://${extensionId}/popup.html`)
  const total = page
    .getByRole("region", { name: "Today's income", exact: true })
    .getByText("USD 21.50", { exact: true })
  await expect(total).toBeVisible()
  await seedAutoCheckinStatus(worker, {
    ...status,
    lastRunAt: new Date(now).toISOString(),
  })
  await page.reload()
  await expect(total).toBeVisible()
  await page.screenshot({
    path: testInfo.outputPath("gogogo-income.png"),
    animations: "disabled",
    fullPage: true,
  })
})

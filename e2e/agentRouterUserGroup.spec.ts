import { getAccountManagementListItemTestId } from "~/features/AccountManagement/testIds"
import { expect, test } from "~~/e2e/fixtures/extensionTest"
import {
  createStoredAccount,
  forceExtensionLanguage,
  seedStoredAccounts,
  seedUserPreferences,
  stubLlmMetadataIndex,
} from "~~/e2e/utils/commonUserFlows"
import { getServiceWorker } from "~~/e2e/utils/extensionState"

const origin = "https://agentrouter.org"

test("Agent Router 站点类型右侧始终只显示大写分组首字母，聚焦可查全名", async ({
  context,
  extensionId,
  page,
}, testInfo) => {
  const worker = await getServiceWorker(context)
  await stubLlmMetadataIndex(context)
  await forceExtensionLanguage(page, "en")
  await seedUserPreferences(worker, { themeMode: "light" })
  const cases = [
    { id: "first", current: "default", before: undefined, compact: "D" },
    { id: "change", current: "vip", before: "default", compact: "D → V" },
    { id: "same", current: "developer", before: "default", compact: "D → D" },
    {
      id: "long",
      current: "enterprise".repeat(15),
      before: "vip",
      compact: "V → E",
    },
  ]
  await seedStoredAccounts(
    worker,
    cases.map(({ id, current, before }) =>
      createStoredAccount({
        id,
        site_url: origin,
        site_name: `Agent Router ${id}`,
        account_info: {
          id,
          syncedProfile: {
            origin,
            userId: id,
            observedAt: 2,
            userGroup: { value: current, observedAt: 2 },
            ...(before
              ? { previousUserGroup: { value: before, observedAt: 1 } }
              : {}),
          },
        },
      }),
    ),
  )
  await page.emulateMedia({ reducedMotion: "reduce" })
  await page.goto(`chrome-extension://${extensionId}/options.html#account`)
  for (const width of [1280, 740, 390, 320, 1280]) {
    await page.setViewportSize({ width, height: 900 })
    for (const { id, current, before, compact } of cases) {
      const row = page.getByTestId(getAccountManagementListItemTestId(id))
      const type = row.getByText("new-api", { exact: true })
      const label = before ? `${before} → ${current}` : current
      const badge = row
        .locator('[data-slot="badge"][tabindex="0"]')
        .filter({ hasText: compact })
      await expect(type).toBeVisible()
      await expect(badge).toHaveAccessibleDescription(`User group: ${label}`)
      await expect(badge).toHaveText(compact)
      const left = await type.boundingBox(),
        right = await badge.boundingBox()
      expect(right!.x).toBeGreaterThanOrEqual(left!.x + left!.width)
      expect(Math.abs(left!.y - right!.y)).toBeLessThan(2)
      await expect
        .poll(() =>
          badge.evaluate((el) => {
            const rect = el.getBoundingClientRect()
            for (
              let parent = el.parentElement;
              parent;
              parent = parent.parentElement
            ) {
              if (
                getComputedStyle(parent).overflowX !== "visible" &&
                rect.right > parent.getBoundingClientRect().right + 1
              )
                return false
            }
            return rect.right <= innerWidth
          }),
        )
        .toBe(true)
      if (id === "same" && width === 390) {
        await badge.focus()
        await expect(page.getByRole("tooltip")).toContainText(label)
        await badge.blur()
      }
    }
    if (width === 390 || width === 1280)
      await page.screenshot({
        path: testInfo.outputPath(`groups-${width}.png`),
        fullPage: true,
        animations: "disabled",
      })
  }
})

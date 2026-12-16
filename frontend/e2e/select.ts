import { expect, type Locator, type Page } from "@playwright/test";

export type ChooseSelectOptions = {
  by?: "auto" | "value" | "label";
};

const AUTO_VALUE_GRACE_MS = 400;
const MENU_BUSY_TIMEOUT_MS = 5_000;

async function selectMenuBusy(page: Page): Promise<boolean> {
  const listbox = page.getByRole("listbox").first();
  if ((await listbox.getAttribute("aria-busy").catch(() => null)) === "true") {
    return true;
  }
  const loading = listbox
    .locator("xpath=..")
    .locator('[aria-busy="true"], [role="progressbar"], [data-loading="true"]')
    .first();
  return loading.isVisible().catch(() => false);
}

/**
 * Open the shared custom Select and choose an option by value or visible label.
 *
 * `by: "value"` waits only for the exact data-value option, `by: "label"` waits
 * only for the accessible option name, and the default `"auto"` prefers an
 * exact data-value match while giving staged async option batches a short
 * grace window before falling back to a visible label match.
 */
export async function chooseSelect(
  trigger: Locator,
  valueOrLabel: string,
  options: ChooseSelectOptions = {},
) {
  const by = options.by ?? "auto";
  await trigger.click();
  const page = trigger.page();
  const escaped = valueOrLabel.replace(/["\\]/g, "\\$&");
  const byValue = page.locator(`[role="option"][data-value="${escaped}"]`);
  const byName = page.getByRole("option", { name: valueOrLabel, exact: true });

  if (by === "value") {
    const valueOption = byValue.first();
    await expect(valueOption).toBeVisible();
    await valueOption.click();
    return;
  }

  if (by === "label") {
    const labelOption = byName.first();
    await expect(labelOption).toBeVisible();
    await labelOption.click();
    return;
  }

  // Options can load asynchronously after the popover opens. Wait for the
  // dropdown to populate and for either match to appear before deciding.
  await expect(page.getByRole("option").first()).toBeVisible();
  await expect(byValue.or(byName).first()).toBeVisible();

  // An explicit data-value always wins when a colliding option label arrives
  // first. If only the label matches so far, wait a short grace window for the
  // value match; a busy/loading menu extends that window until it settles.
  let graceDeadline = Date.now() + AUTO_VALUE_GRACE_MS;
  const busyDeadline = Date.now() + MENU_BUSY_TIMEOUT_MS;
  while (true) {
    if (await byValue.first().isVisible().catch(() => false)) {
      await byValue.first().click();
      return;
    }
    if ((await selectMenuBusy(page)) && Date.now() < busyDeadline) {
      graceDeadline = Date.now() + AUTO_VALUE_GRACE_MS;
      await page.waitForTimeout(25);
      continue;
    }
    if (Date.now() >= graceDeadline) break;
    await page.waitForTimeout(25);
  }

  if (await byValue.first().isVisible().catch(() => false)) {
    await byValue.first().click();
    return;
  }
  const labelOption = byName.first();
  await expect(labelOption).toBeVisible();
  await labelOption.click();
}

import { expect, type Locator } from "@playwright/test";

/** Open the shared custom Select and choose an option by value or visible label. */
export async function chooseSelect(trigger: Locator, valueOrLabel: string) {
  await trigger.click();
  const page = trigger.page();
  const escaped = valueOrLabel.replace(/["\\]/g, "\\$&");
  const byValue = page.locator(`[role="option"][data-value="${escaped}"]`);
  const byName = page.getByRole("option", { name: valueOrLabel, exact: true });
  // Options can load asynchronously after the popover opens. Wait for the
  // dropdown to populate and for either match to appear before deciding, so
  // checking an explicit data-value first still wins over a colliding label
  // without adding a separate value-only poll timeout for label callers.
  await expect(page.getByRole("option").first()).toBeVisible();
  await expect(byValue.or(byName).first()).toBeVisible();
  if ((await byValue.count()) > 0) {
    await byValue.first().click();
    return;
  }
  await byName.first().click();
}

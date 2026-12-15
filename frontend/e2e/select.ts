import { expect, type Locator } from "@playwright/test";

/** Open the shared custom Select and choose an option by value or visible label. */
export async function chooseSelect(trigger: Locator, valueOrLabel: string) {
  await trigger.click();
  const page = trigger.page();
  const escaped = valueOrLabel.replace(/["\\]/g, "\\$&");
  const byValue = page.locator(`[role="option"][data-value="${escaped}"]`);
  // Check value immediately: an explicit data-value must win when another
  // option's label collides with it, and a label-only call must not sit
  // through a value poll timeout (which lets API connections idle past the
  // server keep-alive window).
  if ((await byValue.count()) > 0) {
    await byValue.first().click();
    return;
  }
  const byName = page.getByRole("option", { name: valueOrLabel, exact: true });
  await expect(byName.first()).toBeVisible();
  await byName.first().click();
}

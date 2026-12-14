import { expect, type Locator } from "@playwright/test";

/** Open the shared custom Select and choose an option by value or visible label. */
export async function chooseSelect(trigger: Locator, valueOrLabel: string) {
  await trigger.click();
  const page = trigger.page();
  const escaped = valueOrLabel.replace(/["\\]/g, "\\$&");
  const byValue = page.locator(`[role="option"][data-value="${escaped}"]`);
  const byName = page.getByRole("option", { name: valueOrLabel, exact: true });
  // Match both forms at once: callers that pass a visible label must not sit
  // through the value poll timeout first (which also lets test API connections
  // idle past the server keep-alive window).
  const option = byValue.or(byName).first();
  await expect(option).toBeVisible();
  await option.click();
}

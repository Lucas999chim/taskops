import { expect, type Locator } from "@playwright/test";

/** Open the shared custom Select and choose an option by value, then label. */
export async function chooseSelect(trigger: Locator, valueOrLabel: string) {
  await trigger.click();
  const byValue = trigger.page().locator(`[role="option"][data-value="${valueOrLabel}"]`);
  try {
    await expect
      .poll(async () => byValue.count(), { timeout: 5_000 })
      .toBeGreaterThan(0);
    await byValue.first().click();
    return;
  } catch {
    // Fall back to a label match for callers that know the visible text.
  }
  const byName = trigger.page().getByRole("option", { name: valueOrLabel, exact: true });
  await expect(byName.first()).toBeVisible();
  await byName.first().click();
}

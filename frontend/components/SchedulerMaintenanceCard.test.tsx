// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SchedulerMaintenanceCard } from "@/components/SchedulerMaintenanceCard";
import { UIProvider } from "@/components/ui/kit";
import { apiFetch } from "@/lib/api";

const refresh = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("@/lib/api", () => ({
  apiFetch: vi.fn(),
}));

vi.mock("@/components/SessionGate", () => ({
  useSession: () => ({ me: null, ready: true, refresh }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const apiFetchMock = vi.mocked(apiFetch);

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function findButton(label: string): HTMLButtonElement {
  const button = Array.from(document.querySelectorAll("button")).find(
    (item) => item.textContent?.trim() === label,
  );
  expect(button, label).toBeTruthy();
  return button as HTMLButtonElement;
}

describe("SchedulerMaintenanceCard", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    apiFetchMock.mockReset();
    refresh.mockClear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.innerHTML = "";
  });

  function render() {
    act(() =>
      root.render(
        <UIProvider>
          <SchedulerMaintenanceCard />
        </UIProvider>,
      ),
    );
  }

  async function settle() {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  function statusText() {
    return document.querySelector<HTMLElement>('[data-testid="scheduler-maintenance-status"]')
      ?.textContent;
  }

  function reasonInput() {
    return document.querySelector<HTMLInputElement>('input[aria-label="Maintenance reason"]');
  }

  function blockManualCheckbox() {
    return document.querySelector<HTMLInputElement>(
      'input[aria-label="Also block manual triggers"]',
    );
  }

  function skipCheckbox() {
    return document.querySelector<HTMLInputElement>(
      'input[aria-label="Skip missed schedules on resume"]',
    );
  }

  it("confirms before pausing and sends the reason and skip default", async () => {
    apiFetchMock
      .mockResolvedValueOnce(
        jsonResponse({ paused: false, reason: "", paused_by: null, paused_at: null }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          paused: true,
          reason: "DB upgrade",
          paused_by: "local-admin",
          paused_at: "2026-10-15T08:00:00",
        }),
      );
    render();
    await settle();

    expect(statusText()).toBe("Active");
    expect(apiFetchMock).toHaveBeenNthCalledWith(1, "/admin/settings/scheduler");
    expect(reasonInput()).not.toBeNull();

    act(() => setInputValue(reasonInput()!, "  DB upgrade  "));
    expect(blockManualCheckbox()?.checked).toBe(false);
    act(() => findButton("Pause scheduled runs").click());

    // Opening the confirmation dialog does not call the API yet.
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain("Pause scheduled runs?");
    expect(dialog?.textContent).toContain("DB upgrade");
    expect(apiFetchMock).toHaveBeenCalledTimes(1);

    act(() => {
      const buttons = Array.from(dialog!.querySelectorAll("button"));
      const ok = buttons.find((item) => item.textContent?.trim() === "Pause scheduled runs");
      ok!.click();
    });
    await settle();

    expect(apiFetchMock).toHaveBeenCalledTimes(2);
    const [path, init] = apiFetchMock.mock.calls[1];
    expect(path).toBe("/admin/settings/scheduler");
    expect(init?.method).toBe("PUT");
    expect(JSON.parse(String(init?.body))).toEqual({
      paused: true,
      reason: "DB upgrade",
      block_manual_triggers: false,
    });

    expect(statusText()).toBe("Paused");
    const details = document.querySelector('[data-testid="scheduler-maintenance-details"]');
    expect(details?.textContent).toContain("Manual triggers: Allowed");
    expect(details?.textContent).toContain("DB upgrade");
    expect(details?.textContent).toContain("local-admin");
    expect(details?.textContent).toContain("Paused at: 2026-10-15 16:00:00 Asia/Macau");
    expect(skipCheckbox()?.checked).toBe(true);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("sends block_manual_triggers=true when checked", async () => {
    apiFetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          paused: false,
          reason: "",
          paused_by: null,
          paused_at: null,
          block_manual_triggers: false,
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          paused: true,
          reason: "Full freeze",
          paused_by: "local-admin",
          paused_at: "2026-10-15T08:00:00",
          block_manual_triggers: true,
        }),
      );
    render();
    await settle();

    act(() => setInputValue(reasonInput()!, "Full freeze"));
    act(() => blockManualCheckbox()!.click());
    expect(blockManualCheckbox()?.checked).toBe(true);
    act(() => findButton("Pause scheduled runs").click());
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain("Manual triggers will also be blocked");
    act(() => {
      const buttons = Array.from(dialog!.querySelectorAll("button"));
      const ok = buttons.find((item) => item.textContent?.trim() === "Pause scheduled runs");
      ok!.click();
    });
    await settle();

    const [, init] = apiFetchMock.mock.calls[1];
    expect(JSON.parse(String(init?.body))).toEqual({
      paused: true,
      reason: "Full freeze",
      block_manual_triggers: true,
    });
    const details = document.querySelector('[data-testid="scheduler-maintenance-details"]');
    expect(details?.textContent).toContain("Manual triggers: Blocked");
  });

  it("resumes with skip missed schedules unchecked when the admin unticks it", async () => {
    apiFetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          paused: true,
          reason: "DR cutover",
          paused_by: "local-admin",
          paused_at: "2026-10-15T08:00:00",
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ paused: false, reason: "", paused_by: null, paused_at: null }),
      );
    render();
    await settle();

    expect(statusText()).toBe("Paused");
    const checkbox = skipCheckbox();
    expect(checkbox?.checked).toBe(true);
    expect(document.body.textContent).toContain("not queued");

    // No pause confirmation is shown for a resume.
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    act(() => checkbox!.click());
    expect(skipCheckbox()?.checked).toBe(false);
    expect(document.body.textContent).toContain("catch-up enabled");

    act(() => findButton("Resume schedules").click());
    await settle();

    const [path, init] = apiFetchMock.mock.calls[1];
    expect(path).toBe("/admin/settings/scheduler");
    expect(init?.method).toBe("PUT");
    expect(JSON.parse(String(init?.body))).toEqual({
      paused: false,
      skip_missed_on_resume: false,
    });
    expect(statusText()).toBe("Active");
    expect(reasonInput()).not.toBeNull();
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("sends skip_missed_on_resume=true by default when resuming", async () => {
    apiFetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          paused: true,
          reason: "",
          paused_by: "local-admin",
          paused_at: "2026-10-15T08:00:00",
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ paused: false, reason: "", paused_by: null, paused_at: null }),
      );
    render();
    await settle();

    act(() => findButton("Resume schedules").click());
    await settle();

    const [, init] = apiFetchMock.mock.calls[1];
    expect(JSON.parse(String(init?.body))).toEqual({
      paused: false,
      skip_missed_on_resume: true,
    });
  });

  it("toggles block_manual_triggers directly while paused without resuming", async () => {
    apiFetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          paused: true,
          reason: "DR cutover",
          paused_by: "local-admin",
          paused_at: "2026-10-15T08:00:00",
          block_manual_triggers: false,
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          paused: true,
          reason: "DR cutover",
          paused_by: "local-admin",
          paused_at: "2026-10-15T08:00:00",
          block_manual_triggers: true,
        }),
      );
    render();
    await settle();

    expect(statusText()).toBe("Paused");
    expect(blockManualCheckbox()?.checked).toBe(false);
    act(() => blockManualCheckbox()!.click());
    await settle();

    expect(apiFetchMock).toHaveBeenCalledTimes(2);
    const [path, init] = apiFetchMock.mock.calls[1];
    expect(path).toBe("/admin/settings/scheduler");
    expect(init?.method).toBe("PUT");
    expect(JSON.parse(String(init?.body))).toEqual({
      paused: true,
      reason: "DR cutover",
      block_manual_triggers: true,
    });
    expect(blockManualCheckbox()?.checked).toBe(true);
    expect(document.querySelector('[data-testid="scheduler-maintenance-details"]')?.textContent).toContain(
      "Manual triggers: Blocked",
    );
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("keeps the card actionable-free and shows an error when loading fails", async () => {
    apiFetchMock.mockResolvedValueOnce(jsonResponse({ detail: "forbidden" }, 403));
    render();
    await settle();

    expect(document.body.textContent).toContain("forbidden");
    expect(findButton("Pause scheduled runs").disabled).toBe(true);
    expect(findButton("Retry")).toBeTruthy();
  });
});

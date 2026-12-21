// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TriggerTaskFields } from "@/components/operators/SensorOperatorFields";
import { UIProvider } from "@/components/ui/kit";
import { defaultConfig, type OperatorConfig } from "@/lib/dagDefinition";
import { apiFetch } from "@/lib/api";

vi.mock("@/lib/api", () => ({
  apiFetch: vi.fn(),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const apiFetchMock = vi.mocked(apiFetch);

function setTextareaValue(textarea: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLTextAreaElement.prototype,
    "value",
  )?.set;
  setter?.call(textarea, value);
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("TriggerTaskFields", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    apiFetchMock.mockReset();
    apiFetchMock.mockResolvedValue({
      ok: true,
      json: async () => [
        { id: 7, name: "Child Task" },
        { id: 9, name: "Other Task" },
      ],
    } as Response);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.innerHTML = "";
  });

  function render(config: OperatorConfig, patch: (partial: OperatorConfig) => void) {
    act(() => {
      root.render(
        <UIProvider>
          <TriggerTaskFields config={config} patch={patch} />
        </UIProvider>,
      );
    });
  }

  it("renders every trigger_task option and loads the target task picker", async () => {
    const patch = vi.fn<(partial: OperatorConfig) => void>();
    render(defaultConfig("trigger_task"), patch);
    await flush();
    expect(apiFetchMock).toHaveBeenCalledWith("/dags");
    const text = document.body.textContent ?? "";
    expect(text).toContain("Target task");
    expect(text).toContain("Inputs (JSON)");
    expect(text).toContain("Wait for completion");
    expect(text).toContain("Check every (seconds)");
    expect(text).toContain("On concurrency conflict");
    expect(text).toContain("Propagate child failure");
    expect(text).toContain("independent lifecycles");
    const interval = document.querySelector(
      '[data-field="poke_interval_seconds"] input',
    ) as HTMLInputElement;
    expect(interval.value).toBe("15");
    expect(interval.min).toBe("5");
    expect(interval.max).toBe("3600");
    const wait = document.querySelector(
      '[data-field="wait_for_completion"] [role="switch"]',
    ) as HTMLButtonElement;
    expect(wait.getAttribute("aria-checked")).toBe("true");
    const propagate = document.querySelector(
      '[data-field="propagate_failure"] [role="switch"]',
    ) as HTMLButtonElement;
    expect(propagate.getAttribute("aria-checked")).toBe("true");
  });

  it("patches inputs text, wait mode, and failure propagation", async () => {
    const patch = vi.fn<(partial: OperatorConfig) => void>();
    render({ ...defaultConfig("trigger_task"), target_dag_id: "7" }, patch);
    await flush();
    const textarea = document.querySelector(
      '[data-field="inputs"] textarea',
    ) as HTMLTextAreaElement;
    expect(textarea).not.toBeNull();
    act(() => {
      setTextareaValue(textarea, '{"region": "{{ input.region }}"}');
    });
    expect(patch).toHaveBeenCalledWith({ inputs: '{"region": "{{ input.region }}"}' });

    const wait = document.querySelector(
      '[data-field="wait_for_completion"] [role="switch"]',
    ) as HTMLButtonElement;
    act(() => {
      wait.click();
    });
    expect(patch).toHaveBeenCalledWith({ wait_for_completion: false });

    const propagate = document.querySelector(
      '[data-field="propagate_failure"] [role="switch"]',
    ) as HTMLButtonElement;
    act(() => {
      propagate.click();
    });
    expect(patch).toHaveBeenCalledWith({ propagate_failure: false });
  });

  it("renders object inputs as pretty JSON text", async () => {
    const patch = vi.fn<(partial: OperatorConfig) => void>();
    render(
      {
        ...defaultConfig("trigger_task"),
        target_dag_id: "7",
        inputs: { region: "eu", count: 2 },
        wait_for_completion: false,
        propagate_failure: false,
      },
      patch,
    );
    await flush();
    const textarea = document.querySelector(
      '[data-field="inputs"] textarea',
    ) as HTMLTextAreaElement;
    expect(JSON.parse(textarea.value)).toEqual({ region: "eu", count: 2 });
    const wait = document.querySelector(
      '[data-field="wait_for_completion"] [role="switch"]',
    ) as HTMLButtonElement;
    expect(wait.getAttribute("aria-checked")).toBe("false");
    const propagate = document.querySelector(
      '[data-field="propagate_failure"] [role="switch"]',
    ) as HTMLButtonElement;
    expect(propagate.getAttribute("aria-checked")).toBe("false");
  });
});

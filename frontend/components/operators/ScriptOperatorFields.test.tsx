// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PythonToolFields } from "@/components/operators/ScriptOperatorFields";
import { UIProvider } from "@/components/ui/kit";
import { apiFetch } from "@/lib/api";
import type { NodeOperator, OperatorConfig } from "@/lib/dagDefinition";
import { readOperatorScripts, resetOperatorScriptsCache } from "@/lib/operatorScripts";
import { clearQueryCache, setQueryCacheOwner } from "@/lib/queryCache";

vi.mock("@/lib/api", () => ({
  apiFetch: vi.fn(),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const apiFetchMock = vi.mocked(apiFetch);

function okJson(data: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => data,
  } as Response;
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function flush(ticks = 4) {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

describe("ScriptOperatorFields script picker", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    clearQueryCache();
    setQueryCacheOwner("ada");
    resetOperatorScriptsCache();
    apiFetchMock.mockReset();
    apiFetchMock.mockResolvedValue(
      okJson({
        root_configured: true,
        scripts: ["etl/daily.py", "jobs/sync.py"],
        truncated: false,
      }),
    );
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.innerHTML = "";
    resetOperatorScriptsCache();
    clearQueryCache();
  });

  function render(
    operator: NodeOperator,
    config: OperatorConfig,
    patch: (partial: OperatorConfig) => void,
    readOnly = false,
  ) {
    act(() => {
      root.render(
        <UIProvider>
          <PythonToolFields
            operator={operator}
            config={config}
            patch={patch}
            readOnly={readOnly}
            downstream={[{ id: "next", label: "Next" }]}
          />
        </UIProvider>,
      );
    });
  }

  it("does not fetch scripts when execution mode is inline", async () => {
    const patch = vi.fn();
    render("python", { mode: "inline", code: "print(1)" }, patch);
    await flush();
    expect(apiFetchMock).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="script-picker"]')).toBeNull();
  });

  it("lists discovered scripts in file mode, allows picking, and allows manual templated paths", async () => {
    let current: OperatorConfig = { mode: "file", script: "" };
    const patch = vi.fn((partial: OperatorConfig) => {
      current = { ...current, ...partial };
      render("python", current, patch);
    });
    render("python", current, patch);
    await flush();

    expect(apiFetchMock).toHaveBeenCalledWith("/operators/scripts");

    const trigger = document.querySelector(
      '[aria-label="Discovered script files"]',
    ) as HTMLElement;
    expect(trigger).not.toBeNull();
    act(() => {
      trigger.click();
    });
    await flush(1);

    const options = Array.from(document.querySelectorAll('[role="option"]'));
    expect(options.map((el) => el.textContent?.trim())).toEqual([
      "etl/daily.py",
      "jobs/sync.py",
    ]);

    act(() => {
      (options[0] as HTMLElement).click();
    });
    expect(current.script).toBe("etl/daily.py");

    const manualInput = document.querySelector(
      'input[aria-label="Script file path"]',
    ) as HTMLInputElement;
    expect(manualInput.value).toBe("etl/daily.py");
    act(() => {
      setInputValue(manualInput, "jobs/{{ input.script }}.py");
    });
    expect(current.script).toBe("jobs/{{ input.script }}.py");
  });

  it("shows empty and unconfigured hints and supports refresh for python_branch", async () => {
    apiFetchMock.mockResolvedValueOnce(
      okJson({ root_configured: true, scripts: [], truncated: false }),
    );
    const patch = vi.fn();
    render("python_branch", { mode: "file", script: "" }, patch);
    await flush();

    expect(document.querySelector('[data-testid="script-picker-hint"]')?.textContent).toContain(
      "No .py files found in PYTHON_SCRIPTS_DIR",
    );

    apiFetchMock.mockResolvedValueOnce(
      okJson({
        root_configured: true,
        scripts: ["branch/route.py"],
        truncated: true,
      }),
    );
    const refreshBtn = document.querySelector(
      'button[aria-label="Refresh scripts"]',
    ) as HTMLButtonElement;
    act(() => {
      refreshBtn.click();
    });
    await flush();
    expect(apiFetchMock).toHaveBeenCalledTimes(2);
    expect(document.querySelector('[data-testid="script-picker-hint"]')?.textContent).toContain(
      "directory limit reached",
    );
  });

  it("disables controls in readOnly mode", async () => {
    const patch = vi.fn();
    render("python", { mode: "file", script: "etl/daily.py" }, patch, true);
    await flush();
    const manualInput = document.querySelector(
      'input[aria-label="Script file path"]',
    ) as HTMLInputElement;
    const refreshBtn = document.querySelector(
      'button[aria-label="Refresh scripts"]',
    ) as HTMLButtonElement;
    expect(manualInput.disabled).toBe(true);
    expect(refreshBtn.disabled).toBe(true);
  });

  it("defensively filters unsafe paths in readOperatorScripts", () => {
    expect(
      readOperatorScripts({
        root_configured: true,
        scripts: ["ok/job.py", "../escape.py", "/abs/path.py", "notes.txt", "a\\b.py"],
        truncated: false,
      }),
    ).toEqual({
      root_configured: true,
      scripts: ["ok/job.py"],
      truncated: false,
    });
    expect(readOperatorScripts({ scripts: [] })).toBeNull();
  });
});

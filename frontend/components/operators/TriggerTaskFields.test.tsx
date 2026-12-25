// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TriggerTaskFields } from "@/components/operators/TriggerTaskFields";
import { UIProvider } from "@/components/ui/kit";
import { defaultConfig, type OperatorConfig } from "@/lib/dagDefinition";
import { apiFetch } from "@/lib/api";
import { clearQueryCache, setQueryCacheOwner } from "@/lib/queryCache";

vi.mock("@/lib/api", () => ({
  apiFetch: vi.fn(),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const apiFetchMock = vi.mocked(apiFetch);

const HELLO_PARAMETERS_DEFINITION = {
  nodes: [
    {
      id: "start",
      display_name: "Start",
      operator: "start",
      config: {},
      inputs: [
        { name: "name", type: "string", required: true, default: "Ada" },
        {
          name: "greeting",
          type: "select",
          required: true,
          options: ["Hello", "Hi", "Welcome"],
          default: "Hello",
        },
        { name: "repeat", type: "number", required: true, default: 2 },
        { name: "excited", type: "boolean", required: false, default: true },
      ],
    },
  ],
  edges: [],
};

const SECOND_TASK_DEFINITION = {
  nodes: [
    {
      id: "start",
      display_name: "Start",
      operator: "start",
      config: {},
      inputs: [
        {
          name: "name",
          type: "string",
          required: true,
          default: "World",
          description: "Recipient name",
        },
        { name: "env", type: "string", required: false, default: "staging" },
      ],
    },
  ],
  edges: [],
};

const EMPTY_INPUTS_DEFINITION = {
  nodes: [
    {
      id: "start",
      display_name: "Start",
      operator: "start",
      config: {},
    },
  ],
  edges: [],
};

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

function setTextareaValue(textarea: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLTextAreaElement.prototype,
    "value",
  )?.set;
  setter?.call(textarea, value);
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

async function flush(ticks = 4) {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

describe("TriggerTaskFields", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    clearQueryCache();
    setQueryCacheOwner("ada");
    apiFetchMock.mockReset();
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === "/dags") {
        return okJson([
          { id: 1, name: "01 Hello Parameters" },
          { id: 7, name: "Child Task" },
          { id: 9, name: "Empty Inputs Task" },
          { id: 11, name: "Draft Only Task" },
        ]);
      }
      if (path === "/dags/1") return okJson({ id: 1, active_version_id: 101 });
      if (path === "/dags/1/versions/101") {
        return okJson({ id: 101, dag_id: 1, definition: HELLO_PARAMETERS_DEFINITION });
      }
      if (path === "/dags/7") return okJson({ id: 7, active_version_id: 107 });
      if (path === "/dags/7/versions/107") {
        return okJson({ id: 107, dag_id: 7, definition: SECOND_TASK_DEFINITION });
      }
      if (path === "/dags/9") return okJson({ id: 9, active_version_id: 109 });
      if (path === "/dags/9/versions/109") {
        return okJson({ id: 109, dag_id: 9, definition: EMPTY_INPUTS_DEFINITION });
      }
      if (path === "/dags/11") return okJson({ id: 11, active_version_id: null });
      return { ok: false, status: 404, json: async () => ({ detail: "not found" }) } as Response;
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.innerHTML = "";
    clearQueryCache();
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
    expect(apiFetchMock).toHaveBeenCalledWith("/dags", expect.anything());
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

  it("auto-discovers Example 12 target 01 Hello Parameters and displays saved values", async () => {
    const patch = vi.fn<(partial: OperatorConfig) => void>();
    render(
      {
        ...defaultConfig("trigger_task"),
        target_dag_id: "1",
        wait_for_completion: false,
        inputs: {
          name: "{{ input.callee_name }}",
          greeting: "Welcome",
          repeat: 2,
          excited: true,
        },
      },
      patch,
    );
    await flush();

    expect(apiFetchMock).toHaveBeenCalledWith("/dags/1", expect.anything());
    expect(apiFetchMock).toHaveBeenCalledWith("/dags/1/versions/101", expect.anything());
    expect(document.querySelector('[data-testid="trigger-structured-inputs"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="trigger-input-field-name"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="trigger-input-field-greeting"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="trigger-input-field-repeat"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="trigger-input-field-excited"]')).not.toBeNull();

    const nameInput = document.querySelector('input[aria-label="name"]') as HTMLInputElement;
    const repeatInput = document.querySelector('input[aria-label="repeat"]') as HTMLInputElement;
    expect(nameInput.value).toBe("{{ input.callee_name }}");
    expect(repeatInput.value).toBe("2");
    expect(
      document.querySelector('[data-testid="trigger-input-field-greeting"]')?.textContent,
    ).toContain("Welcome");
    expect(
      document.querySelector('[data-testid="trigger-input-field-excited"]')?.textContent,
    ).toContain("true");
  });

  it("round-trips template expressions for number, select, and boolean fields", async () => {
    let current: OperatorConfig = {
      ...defaultConfig("trigger_task"),
      target_dag_id: "1",
      inputs: {
        name: "Ada",
        greeting: "Welcome",
        repeat: 2,
        excited: "{{ input.excited }}",
      },
    };
    const patch = vi.fn((partial: OperatorConfig) => {
      current = { ...current, ...partial };
      render(current, patch);
    });
    render(current, patch);
    await flush();

    // Number field accepts template strings without coercing to NaN.
    const repeatInput = document.querySelector('input[aria-label="repeat"]') as HTMLInputElement;
    act(() => {
      setInputValue(repeatInput, "{{ input.repeat }}");
    });
    expect(current.inputs).toMatchObject({ repeat: "{{ input.repeat }}" });

    // Entering a plain number stores a JSON number.
    act(() => {
      setInputValue(repeatInput, "5");
    });
    expect(current.inputs).toMatchObject({ repeat: 5 });

    // Select field toggles into template mode and updates string value.
    const toggleBtn = document.querySelector(
      '[data-testid="trigger-input-template-toggle-greeting"]',
    ) as HTMLButtonElement;
    act(() => {
      toggleBtn.click();
    });
    const greetingTemplateInput = document.querySelector(
      'input[aria-label="greeting"]',
    ) as HTMLInputElement;
    act(() => {
      setInputValue(greetingTemplateInput, "{{ input.greeting }}");
    });
    expect(current.inputs).toMatchObject({ greeting: "{{ input.greeting }}" });

    // Boolean field already holding a template shows its template input cleanly.
    const boolTemplateInput = document.querySelector(
      'input[aria-label="excited template"]',
    ) as HTMLInputElement;
    expect(boolTemplateInput.value).toBe("{{ input.excited }}");
    act(() => {
      setInputValue(boolTemplateInput, "{{ xcom.flags.excited }}");
    });
    expect(current.inputs).toMatchObject({ excited: "{{ xcom.flags.excited }}" });
  });

  it("switches targets without clobbering matching keys and exposes extra keys for removal", async () => {
    let current: OperatorConfig = {
      ...defaultConfig("trigger_task"),
      target_dag_id: "1",
      inputs: {
        name: "{{ input.callee_name }}",
        legacy_key: "keep-me",
      },
    };
    const patch = vi.fn((partial: OperatorConfig) => {
      current = { ...current, ...partial };
      render(current, patch);
    });
    render(current, patch);
    await flush();

    // Extra key shown with warning and remove button.
    expect(document.querySelector('[data-testid="trigger-extra-input-legacy_key"]')).not.toBeNull();

    // Switch target to task 7: matching key `name` stays intact, new field `env` appears.
    current = { ...current, target_dag_id: "7" };
    render(current, patch);
    await flush();

    expect(document.querySelector('[data-testid="trigger-input-field-env"]')).not.toBeNull();
    const envHelp = document.querySelector(
      '[data-testid="trigger-input-field-env"] [data-testid="field-help-trigger"]',
    ) as HTMLButtonElement;
    act(() => envHelp.click());
    expect(document.querySelector('[role="tooltip"]')?.textContent).not.toContain("Recipient name");
    act(() => envHelp.click());

    const nameHelp = document.querySelector(
      '[data-testid="trigger-input-field-name"] [data-testid="field-help-trigger"]',
    ) as HTMLButtonElement;
    act(() => nameHelp.click());
    expect(document.querySelector('[role="tooltip"]')?.textContent).toContain("Recipient name");
    act(() => nameHelp.click());
    expect((document.querySelector('input[aria-label="name"]') as HTMLInputElement).value).toBe(
      "{{ input.callee_name }}",
    );

    // Fill defaults populates only missing `env`, preserving `name` and `legacy_key`.
    const fillBtn = document.querySelector(
      '[data-testid="trigger-fill-defaults"]',
    ) as HTMLButtonElement;
    act(() => {
      fillBtn.click();
    });
    expect(current.inputs).toEqual({
      name: "{{ input.callee_name }}",
      legacy_key: "keep-me",
      env: "staging",
    });

    // Remove extra key cleanly.
    const removeBtn = document.querySelector(
      '[data-testid="trigger-extra-input-legacy_key"] button',
    ) as HTMLButtonElement;
    act(() => {
      removeBtn.click();
    });
    expect(current.inputs).toEqual({
      name: "{{ input.callee_name }}",
      env: "staging",
    });
  });

  it("ignores stale responses when switching targets rapidly (AbortController)", async () => {
    let resolveSlow!: (value: Response) => void;
    const slowPromise = new Promise<Response>((resolve) => {
      resolveSlow = resolve;
    });
    let abortedFirst = false;

    apiFetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/dags") {
        return okJson([
          { id: 1, name: "Slow Task" },
          { id: 7, name: "Fast Task" },
        ]);
      }
      if (path === "/dags/1") {
        init?.signal?.addEventListener("abort", () => {
          abortedFirst = true;
        });
        return slowPromise;
      }
      if (path === "/dags/7") return okJson({ id: 7, active_version_id: 107 });
      if (path === "/dags/7/versions/107") {
        return okJson({ id: 107, dag_id: 7, definition: SECOND_TASK_DEFINITION });
      }
      return { ok: false, status: 404, json: async () => ({}) } as Response;
    });

    const patch = vi.fn<(partial: OperatorConfig) => void>();
    render({ ...defaultConfig("trigger_task"), target_dag_id: "1" }, patch);
    await flush(1);
    render({ ...defaultConfig("trigger_task"), target_dag_id: "7" }, patch);
    await flush();

    expect(abortedFirst).toBe(true);
    expect(document.querySelector('[data-testid="trigger-input-field-env"]')).not.toBeNull();

    // Resolving the stale task 1 request afterwards must not overwrite task 7 fields.
    await act(async () => {
      resolveSlow(okJson({ id: 1, active_version_id: 101 }));
    });
    await flush();
    expect(document.querySelector('[data-testid="trigger-input-field-env"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="trigger-input-field-greeting"]')).toBeNull();
  });

  it("supports Raw JSON toggle and falls back cleanly for 0 inputs, draft-only, and template targets", async () => {
    const patch = vi.fn<(partial: OperatorConfig) => void>();
    render(
      {
        ...defaultConfig("trigger_task"),
        target_dag_id: "1",
        inputs: { name: "Ada" },
      },
      patch,
    );
    await flush();

    const toggleBtn = document.querySelector(
      '[data-testid="trigger-inputs-mode-toggle"]',
    ) as HTMLButtonElement;
    act(() => {
      toggleBtn.click();
    });
    const textarea = document.querySelector(
      '[data-field="inputs"] textarea',
    ) as HTMLTextAreaElement;
    expect(textarea).not.toBeNull();
    expect(JSON.parse(textarea.value)).toEqual({ name: "Ada" });
    act(() => {
      setTextareaValue(textarea, '{"name": "Grace"}');
    });
    expect(patch).toHaveBeenCalledWith({ inputs: '{"name": "Grace"}' });

    // Target with 0 inputs.
    render({ ...defaultConfig("trigger_task"), target_dag_id: "9" }, patch);
    await flush();
    expect(
      document.querySelector('[data-testid="trigger-schema-status"]')?.textContent,
    ).toContain("Target task defines no input parameters.");
    expect(document.querySelector('[data-field="inputs"] textarea')).not.toBeNull();

    // Target with no active published version.
    render({ ...defaultConfig("trigger_task"), target_dag_id: "11" }, patch);
    await flush();
    expect(
      document.querySelector('[data-testid="trigger-schema-status"]')?.textContent,
    ).toContain("no active published version");
    expect(document.querySelector('[data-field="inputs"] textarea')).not.toBeNull();

    // Templated target_dag_id skips schema fetch and stays Raw JSON.
    const callsBefore = apiFetchMock.mock.calls.length;
    render(
      { ...defaultConfig("trigger_task"), target_dag_id: "{{ input.target_id }}" },
      patch,
    );
    await flush();
    expect(apiFetchMock.mock.calls.length).toBe(callsBefore);
    expect(document.querySelector('[data-field="inputs"] textarea')).not.toBeNull();
  });

  it("hides wait-only fields when wait_for_completion is false based on on_conflict", async () => {
    const patch = vi.fn<(partial: OperatorConfig) => void>();

    // Case 1: wait=false + on_conflict="fail" -> hides propagate_failure and poke_interval_seconds.
    render(
      {
        ...defaultConfig("trigger_task"),
        wait_for_completion: false,
        on_conflict: "fail",
        poke_interval_seconds: 25,
        propagate_failure: false,
      },
      patch,
    );
    await flush();
    expect(document.querySelector('[data-field="wait_for_completion"]')).not.toBeNull();
    expect(document.querySelector('[data-field="on_conflict"]')).not.toBeNull();
    expect(document.querySelector('[data-field="poke_interval_seconds"]')).toBeNull();
    expect(document.querySelector('[data-field="propagate_failure"]')).toBeNull();
    expect(
      document.querySelector('[data-testid="trigger-fire-and-forget-note"]')?.textContent,
    ).toContain("waiting options (check interval and child failure propagation) are hidden");

    // Case 2: wait=false + on_conflict="wait" -> hides propagate_failure, keeps poke_interval_seconds.
    render(
      {
        ...defaultConfig("trigger_task"),
        wait_for_completion: false,
        on_conflict: "wait",
        poke_interval_seconds: 25,
        propagate_failure: false,
      },
      patch,
    );
    await flush();
    expect(document.querySelector('[data-field="poke_interval_seconds"]')).not.toBeNull();
    expect(
      (document.querySelector('[data-field="poke_interval_seconds"] input') as HTMLInputElement)
        .value,
    ).toBe("25");
    expect(document.querySelector('[data-field="propagate_failure"]')).toBeNull();
    expect(
      document.querySelector('[data-testid="trigger-fire-and-forget-note"]')?.textContent,
    ).toContain("Check interval remains visible");

    // Case 3: wait=true -> shows both poke_interval_seconds and propagate_failure, hides note.
    render(
      {
        ...defaultConfig("trigger_task"),
        wait_for_completion: true,
        on_conflict: "fail",
        poke_interval_seconds: 25,
        propagate_failure: false,
      },
      patch,
    );
    await flush();
    expect(document.querySelector('[data-field="poke_interval_seconds"]')).not.toBeNull();
    expect(document.querySelector('[data-field="propagate_failure"]')).not.toBeNull();
    expect(
      (
        document.querySelector(
          '[data-field="propagate_failure"] [role="switch"]',
        ) as HTMLButtonElement
      ).getAttribute("aria-checked"),
    ).toBe("false");
    expect(document.querySelector('[data-testid="trigger-fire-and-forget-note"]')).toBeNull();
  });

  it("uses semantic CSS tone tokens for required and extra-input badges", async () => {
    const patch = vi.fn<(partial: OperatorConfig) => void>();
    render(
      {
        ...defaultConfig("trigger_task"),
        target_dag_id: "1",
        inputs: {
          name: "Ada",
          extra_key: "value",
        },
      },
      patch,
    );
    await flush();
    const html = container.innerHTML;
    expect(html).not.toContain("text-danger");
    expect(html).not.toContain("border-warning");
    expect(html).not.toContain("bg-warning");
    expect(html).not.toContain("text-warning");
    expect(html).toContain("--tone-failed-text");
    expect(html).toContain("--tone-cancelled-border");
    expect(html).toContain("--tone-cancelled-bg");
    expect(html).toContain("--tone-cancelled-text");
  });
});

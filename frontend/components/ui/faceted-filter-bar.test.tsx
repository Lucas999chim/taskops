// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  FacetedFilterBar,
  optionCounts,
  type FacetField,
} from "@/components/ui/FacetedFilterBar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
});

function Harness({ onReset }: { onReset?: () => void }) {
  const [statuses, setStatuses] = useState<string[]>([]);
  const [actors, setActors] = useState<string[]>([]);
  const [search, setSearch] = useState("");
  const [dates, setDates] = useState({ from: "", to: "" });
  const fields: FacetField[] = [
    {
      key: "status",
      label: "Status",
      ariaLabel: "Status filter",
      selected: statuses,
      onChange: setStatuses,
      options: [
        { value: "failed", label: "Failed", count: 3, dot: "var(--tone-failed-dot)" },
        { value: "running", label: "Running", count: 2, dot: "var(--tone-running-dot)" },
        { value: "success", label: "Succeeded", count: 7, dot: "var(--tone-success-dot)" },
      ],
    },
    {
      key: "actor",
      label: "Actor",
      ariaLabel: "Filter by actor",
      selected: actors,
      onChange: setActors,
      options: [
        { value: "alice", label: "alice", count: 5 },
        { value: "bob", label: "bob", count: 1 },
      ],
    },
  ];
  return (
    <FacetedFilterBar
      fields={fields}
      search={{ value: search, onChange: setSearch, label: "Search audit entries" }}
      dateRange={{
        from: dates.from,
        to: dates.to,
        onChange: setDates,
        ariaLabel: "Date range",
      }}
      shown={4}
      total={12}
      onReset={() => {
        setStatuses([]);
        setActors([]);
        setSearch("");
        setDates({ from: "", to: "" });
        onReset?.();
      }}
    />
  );
}

function click(element: Element | null | undefined) {
  expect(element).toBeTruthy();
  act(() => {
    (element as HTMLElement).click();
  });
}

function option(value: string): HTMLElement {
  const found = document.body.querySelector<HTMLElement>(`[role="option"][data-value="${value}"]`);
  if (!found) throw new Error(`option ${value} not found`);
  return found;
}

describe("FacetedFilterBar", () => {
  it("renders pills, search, range summary, and the showing count", () => {
    act(() => root.render(<Harness />));
    expect(container.textContent).toContain("Showing 4 of 12");
    expect(container.querySelector('[data-testid="filter-showing"]')?.textContent).toBe(
      "Showing 4 of 12",
    );
    expect(container.querySelector('[data-testid="facet-pill-status"]')).toBeTruthy();
    expect(container.querySelector('[aria-label="Filter by actor"]')).toBeTruthy();
    expect(container.querySelector('[aria-label="Search audit entries"]')).toBeTruthy();
    const reset = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Reset",
    );
    expect(reset?.disabled).toBe(true);
  });

  it("selects, searches, selects all, clears, and closes from Done", () => {
    act(() => root.render(<Harness />));
    click(container.querySelector('[data-testid="facet-pill-status"]'));
    expect(document.body.querySelector('[role="listbox"]')).toBeTruthy();
    expect(option("failed").textContent).toContain("3");
    expect(option("failed").querySelector('input[type="checkbox"]')).toBeTruthy();

    click(option("failed"));
    click(option("running"));
    expect(container.querySelector('[data-testid="facet-pill-status"]')?.textContent).toContain(
      "Failed +1",
    );
    expect(container.querySelector('[data-testid="facet-pill-status"]')?.textContent).toContain(
      "2",
    );
    const chip = container.querySelector('[data-testid="active-filter-chips"]');
    expect(chip?.textContent).toContain("Status: Failed");
    expect(chip?.textContent).toContain("Status: Running");

    const popoverSearch = document.body.querySelector<HTMLInputElement>(
      'input[aria-label="Search status options"]',
    );
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set;
      setter?.call(popoverSearch, "run");
      popoverSearch?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(document.body.querySelectorAll('[role="option"]')).toHaveLength(1);
    click(document.body.querySelector('[role="option"][data-value="running"]'));
    expect(chip?.textContent).toContain("Status: Failed");

    click(Array.from(document.body.querySelectorAll("button")).find((b) => b.textContent === "Select all"));
    const selectedChips = container.querySelector('[data-testid="active-filter-chips"]');
    expect(selectedChips?.textContent).toContain("Status: Failed");
    expect(selectedChips?.textContent).toContain("Status: Running");
    click(Array.from(document.body.querySelectorAll("button")).find((b) => b.textContent === "Clear"));
    expect(container.querySelector('[data-testid="active-filter-chips"]')).toBeNull();

    click(document.body.querySelector('[aria-label="Clear option search"]'));
    click(option("failed"));
    click(Array.from(document.body.querySelectorAll("button")).find((b) => b.textContent === "Done"));
    expect(document.body.querySelector('[role="listbox"]')).toBeNull();
  });

  it("removes one chip, reopens from a chip, clears all, and clears the search", () => {
    const onReset = vi.fn();
    act(() => root.render(<Harness onReset={onReset} />));
    click(container.querySelector('[data-testid="facet-pill-status"]'));
    click(option("failed"));
    click(container.querySelector('[data-testid="facet-pill-actor"]'));
    click(option("alice"));

    const search = container.querySelector<HTMLInputElement>('input[aria-label="Search audit entries"]');
    expect(search?.type).toBe("text");
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(search, "needle");
      search?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const chipsNow = () => container.querySelector('[data-testid="active-filter-chips"]');
    expect(chipsNow()?.textContent).toContain("Status: Failed");
    expect(chipsNow()?.textContent).toContain("Actor: alice");
    expect(chipsNow()?.textContent).toContain("Search: needle");

    click(container.querySelector('[aria-label="Remove Status: Failed chip"]'));
    expect(chipsNow()?.textContent).not.toContain("Status: Failed");
    expect(chipsNow()?.textContent).toContain("Actor: alice");

    click(Array.from(chipsNow()?.querySelectorAll("button") ?? []).find((b) => b.textContent === "Actor: alice"));
    expect(document.body.querySelector('[role="listbox"]')).toBeTruthy();

    click(Array.from(chipsNow()?.querySelectorAll("button") ?? []).find((b) => b.textContent === "Clear all"));
    expect(onReset).toHaveBeenCalledTimes(1);
    expect(chipsNow()).toBeNull();
    expect(container.textContent).not.toContain("Search: needle");
  });

  it("renders one chip per selected value and removes only the clicked value", () => {
    act(() => root.render(<Harness />));
    click(container.querySelector('[data-testid="facet-pill-status"]'));
    click(option("failed"));
    click(option("running"));
    click(option("success"));
    click(document.body.querySelector('[aria-label="Search status options"]'));
    expect(
      document.body.querySelector<HTMLInputElement>('input[aria-label="Search status options"]')
        ?.type,
    ).toBe("text");

    const chips = container.querySelectorAll<HTMLElement>(
      '[data-testid="active-filter-chips"] [data-chip-field="status"]',
    );
    expect(Array.from(chips).map((chip) => chip.textContent?.trim())).toEqual([
      "Status: Failed",
      "Status: Running",
      "Status: Succeeded",
    ]);

    click(container.querySelector('[aria-label="Remove Status: Running chip"]'));
    const remaining = Array.from(
      container.querySelectorAll('[data-testid="active-filter-chips"] [data-chip-field="status"]'),
    ).map((chip) => chip.textContent?.trim());
    expect(remaining).toEqual(["Status: Failed", "Status: Succeeded"]);
    expect(container.querySelector('[data-testid="active-filter-chips"]')?.textContent).toContain(
      "Clear all",
    );
    expect(container.querySelector('[data-testid="facet-pill-status"]')?.textContent).toContain(
      "Failed +1",
    );
  });

  it("uses a wider search field when a facet search asks for one", () => {
    function WideHarness() {
      const [search, setSearch] = useState("");
      return (
        <FacetedFilterBar
          fields={[]}
          search={{
            value: search,
            onChange: setSearch,
            label: "Search users",
            minWidthClass: "min-w-[14rem]",
            maxWidthClass: "sm:max-w-[20rem]",
          }}
          shown={0}
          total={0}
          onReset={() => undefined}
        />
      );
    }
    act(() => root.render(<WideHarness />));
    const label = container.querySelector<HTMLElement>('input[aria-label="Search users"]')
      ?.parentElement;
    expect(label?.className).toContain("min-w-[14rem]");
    expect(label?.className).toContain("sm:max-w-[20rem]");
  });

  it("closes on Escape and outside clicks, and commits a valid date range", () => {
    act(() => root.render(<Harness />));
    click(container.querySelector('[data-testid="facet-pill-status"]'));
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.body.querySelector('[role="listbox"]')).toBeNull();

    click(container.querySelector('[data-testid="facet-pill-status"]'));
    act(() => {
      document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(document.body.querySelector('[role="listbox"]')).toBeNull();

    click(container.querySelector('[data-testid="facet-pill-date"]'));
    const from = document.body.querySelector<HTMLInputElement>('input[aria-label="From"]');
    const to = document.body.querySelector<HTMLInputElement>('input[aria-label="To"]');
    expect(from && to).toBeTruthy();
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(from, "2026-04-02T00:00");
      from?.dispatchEvent(new Event("input", { bubbles: true }));
      setter?.call(to, "2026-04-01T00:00");
      to?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain(
      "The end cannot be before the start",
    );
    const done = Array.from(document.body.querySelectorAll("button")).find(
      (b) => b.textContent === "Done",
    ) as HTMLButtonElement | undefined;
    expect(done?.disabled).toBe(true);

    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(from, "2026-04-01T00:00");
      from?.dispatchEvent(new Event("input", { bubbles: true }));
      setter?.call(to, "2026-04-02T00:00");
      to?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    click(Array.from(document.body.querySelectorAll("button")).find((b) => b.textContent === "Done"));
    expect(document.body.querySelector('[data-testid="facet-date-popover"]')).toBeNull();
    expect(container.querySelector('[data-testid="active-filter-chips"]')?.textContent).toContain(
      "Date:",
    );
  });

  it("counts repeated values across rows", () => {
    const counts = optionCounts(
      [
        { status: "failed", tags: ["a", "b"] },
        { status: "failed", tags: ["b"] },
        { status: "running", tags: [] },
      ],
      (row) => row.tags,
    );
    expect(counts.get("a")).toBe(1);
    expect(counts.get("b")).toBe(2);
    expect(optionCounts([{ s: "x" }, { s: "y" }], (row) => row.s).get("x")).toBe(1);
  });
});

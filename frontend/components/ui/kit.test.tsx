// @vitest-environment jsdom
import { act, useEffect, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  App,
  computeSelectMenuPosition,
  Select,
  Table,
  Tabs,
  UIProvider,
  type TableColumnsType,
} from "@/components/ui/kit";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Row = { id: number; name: string };

const columns: TableColumnsType<Row> = [
  { title: "ID", dataIndex: "id", width: 80 },
  { title: "Name", dataIndex: "name" },
];

describe("kit.Table loading behavior", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  function render(node: ReactNode) {
    act(() => root.render(node));
  }

  it("keeps existing rows without a blur overlay and shows a delayed thin bar", () => {
    render(
      <Table<Row>
        columns={columns}
        dataSource={[{ id: 1, name: "Alpha" }]}
        rowKey="id"
        loading
      />,
    );

    expect(container.textContent).toContain("Alpha");
    expect(container.textContent).not.toContain("No data");
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(container.querySelector('[class*="backdrop-blur"]')).toBeNull();
    expect(container.querySelector('[data-testid="table-loading-bar"]')).toBeNull();

    act(() => {
      vi.advanceTimersByTime(149);
    });
    expect(container.querySelector('[data-testid="table-loading-bar"]')).toBeNull();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    const bar = container.querySelector('[data-testid="table-loading-bar"]');
    expect(bar).not.toBeNull();
    expect(bar?.getAttribute("role")).toBe("progressbar");
    expect(container.textContent).toContain("Alpha");

    render(
      <Table<Row>
        columns={columns}
        dataSource={[{ id: 1, name: "Alpha" }]}
        rowKey="id"
        loading={false}
      />,
    );
    expect(container.querySelector('[data-testid="table-loading-bar"]')).toBeNull();
    expect(container.textContent).toContain("Alpha");
  });

  it("waits 150ms before showing column-aligned skeleton rows for an empty table", () => {
    const empty = <span>Nothing here</span>;
    render(
      <Table<Row>
        columns={columns}
        dataSource={[]}
        rowKey="id"
        loading
        locale={{ emptyText: empty }}
      />,
    );

    expect(container.textContent).not.toContain("Nothing here");
    expect(container.querySelectorAll('[data-testid="table-skeleton-row"]')).toHaveLength(0);

    act(() => {
      vi.advanceTimersByTime(150);
    });
    const skeletonRows = container.querySelectorAll('[data-testid="table-skeleton-row"]');
    expect(skeletonRows).toHaveLength(4);
    expect(skeletonRows[0]?.querySelectorAll("td")).toHaveLength(columns.length);
    expect(container.textContent).not.toContain("Nothing here");

    render(
      <Table<Row>
        columns={columns}
        dataSource={[]}
        rowKey="id"
        loading={false}
        locale={{ emptyText: empty }}
      />,
    );
    expect(container.querySelectorAll('[data-testid="table-skeleton-row"]')).toHaveLength(0);
    expect(container.textContent).toContain("Nothing here");
  });
});

describe("kit.Select loading", () => {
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
  });

  it("marks the open listbox busy and keeps existing options clickable while loading", () => {
    const onChange = vi.fn();
    const options = [
      { value: "alpha", label: "Alpha" },
      { value: "beta", label: "Beta" },
    ];
    const trigger = () => container.querySelector<HTMLButtonElement>('[role="combobox"]');

    act(() =>
      root.render(
        <Select aria-label="Source" loading options={options} onChange={onChange} />,
      ),
    );
    act(() => trigger()?.click());

    const listbox = document.body.querySelector<HTMLElement>('[role="listbox"]');
    expect(listbox).not.toBeNull();
    expect(listbox?.getAttribute("aria-busy")).toBe("true");
    expect(listbox?.getAttribute("data-loading")).toBe("true");
    expect(listbox?.textContent).toContain("Loading…");
    expect(listbox?.textContent).not.toContain("No matches");

    const option = listbox?.querySelector<HTMLButtonElement>(
      '[role="option"][data-value="beta"]',
    );
    expect(option).not.toBeNull();
    act(() => option?.click());
    expect(onChange).toHaveBeenCalledWith("beta");

    act(() =>
      root.render(
        <Select
          aria-label="Source"
          loading={false}
          options={options}
          onChange={onChange}
        />,
      ),
    );
    act(() => trigger()?.click());
    const idleListbox = document.body.querySelector<HTMLElement>('[role="listbox"]');
    expect(idleListbox).not.toBeNull();
    expect(idleListbox?.hasAttribute("aria-busy")).toBe(false);
    expect(idleListbox?.hasAttribute("data-loading")).toBe(false);
    expect(idleListbox?.textContent).not.toContain("Loading…");
  });

  it("shows the loading row instead of No matches while options are pending", () => {
    act(() =>
      root.render(<Select aria-label="Source" loading options={[]} />),
    );
    act(() => container.querySelector<HTMLButtonElement>('[role="combobox"]')?.click());
    const listbox = document.body.querySelector<HTMLElement>('[role="listbox"]');
    expect(listbox?.getAttribute("aria-busy")).toBe("true");
    expect(listbox?.textContent).toContain("Loading…");
    expect(listbox?.textContent).not.toContain("No matches");
  });
});

describe("kit.Tabs keepMounted", () => {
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
  });

  it("lazily mounts visited tabs and keeps hidden panels alive", () => {
    const mounts: Record<string, number> = {};
    function Panel({ name }: { name: string }) {
      useEffect(() => {
        mounts[name] = (mounts[name] ?? 0) + 1;
        return () => {
          mounts[name] = (mounts[name] ?? 0) - 1;
        };
      }, [name]);
      return <div data-testid={`panel-${name}`}>{name}</div>;
    }
    const items = [
      { key: "users", label: "Users", children: <Panel name="users" /> },
      { key: "teams", label: "Teams", children: <Panel name="teams" /> },
      { key: "roles", label: "Roles", children: <Panel name="roles" /> },
    ];
    act(() =>
      root.render(<Tabs keepMounted defaultActiveKey="users" items={items} />),
    );

    expect(mounts.users).toBe(1);
    expect(mounts.teams ?? 0).toBe(0);
    expect(mounts.roles ?? 0).toBe(0);
    const usersNode = container.querySelector('[data-testid="panel-users"]');

    const tabButtons = () => container.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    act(() => tabButtons()[1]?.click());
    expect(mounts.teams).toBe(1);
    expect(mounts.users).toBe(1);
    expect(container.querySelector('[data-testid="panel-users"]')).toBe(usersNode);
    const usersPanel = container.querySelector('[data-tab-key="users"]');
    expect(usersPanel?.hasAttribute("hidden")).toBe(true);
    expect(usersPanel?.getAttribute("aria-hidden")).toBe("true");
    expect(
      container.querySelector('[data-tab-key="teams"]')?.hasAttribute("hidden"),
    ).toBe(false);

    act(() => tabButtons()[2]?.click());
    expect(mounts.roles).toBe(1);
    expect(mounts.teams).toBe(1);
    expect(mounts.users).toBe(1);

    act(() => tabButtons()[0]?.click());
    expect(container.querySelector('[data-testid="panel-users"]')).toBe(usersNode);
    expect(mounts.users).toBe(1);
    expect(
      container.querySelector('[data-tab-key="teams"]')?.getAttribute("aria-hidden"),
    ).toBe("true");
  });

  it("mounts a tab that becomes active through controlled state", () => {
    const items = [
      { key: "a", label: "A", children: <div data-testid="panel-a">A</div> },
      { key: "b", label: "B", children: <div data-testid="panel-b">B</div> },
      { key: "c", label: "C", children: <div data-testid="panel-c">C</div> },
    ];
    act(() => root.render(<Tabs keepMounted activeKey="a" items={items} />));
    expect(container.querySelector('[data-testid="panel-c"]')).toBeNull();

    act(() => root.render(<Tabs keepMounted activeKey="c" items={items} />));
    expect(container.querySelector('[data-testid="panel-c"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="panel-a"]')).not.toBeNull();
    expect(
      container.querySelector('[data-tab-key="a"]')?.getAttribute("aria-hidden"),
    ).toBe("true");
  });
});

describe("kit.Tabs repeat click", () => {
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
  });

  it("does not call onChange when the active tab is clicked again", () => {
    const onChange = vi.fn();
    const items = [
      { key: "users", label: "Users", children: <div>Users</div> },
      { key: "teams", label: "Teams", children: <div>Teams</div> },
    ];
    act(() => root.render(<Tabs activeKey="users" onChange={onChange} items={items} />));
    const tabs = () => container.querySelectorAll<HTMLButtonElement>('[role="tab"]');

    act(() => tabs()[0]?.click());
    expect(onChange).not.toHaveBeenCalled();

    act(() => tabs()[1]?.click());
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith("teams");
  });
});

describe("kit.Select anti-truncation", () => {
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
  });

  it("expands to fit content width, shifts left near the right edge, and caps to viewport", () => {
    // Near the right edge of a 1440px viewport: 320px trigger at x=1100, 420px content.
    const shifted = computeSelectMenuPosition(
      { left: 1100, top: 200, bottom: 236, width: 320 },
      1440,
      900,
      420,
    );
    expect(shifted.minWidth).toBe(320);
    expect(shifted.maxWidth).toBe(1424);
    expect(shifted.width).toBe("max-content");
    expect(shifted.left).toBe(1012);
    expect(shifted.left + 420).toBeLessThanOrEqual(1440 - 8);

    // Narrow viewport caps maxWidth cleanly without negative left.
    const narrow = computeSelectMenuPosition(
      { left: 200, top: 760, bottom: 796, width: 300 },
      360,
      800,
      500,
    );
    expect(narrow.maxWidth).toBe(344);
    expect(narrow.minWidth).toBe(300);
    expect(narrow.left).toBe(8);
    expect(narrow.transform).toBe("translateY(-100%)");
  });

  it("renders full title tooltips and wrapping option labels without truncation", () => {
    const longLabel = "None failed, at least one succeeded (branch join)";
    act(() =>
      root.render(
        <Select
          aria-label="Trigger rule"
          value="none_failed_min_one_success"
          options={[
            {
              value: "all_success",
              label: "All upstream succeeded",
            },
            {
              value: "none_failed_min_one_success",
              label: longLabel,
              description: "Wait for parents and ignore unselected branches.",
            },
          ]}
        />,
      ),
    );
    const trigger = container.querySelector<HTMLButtonElement>('[role="combobox"]')!;
    expect(trigger.getAttribute("title")).toBe(longLabel);

    act(() => trigger.click());
    const option = document.body.querySelector<HTMLButtonElement>(
      '[role="option"][data-value="none_failed_min_one_success"]',
    )!;
    expect(option.getAttribute("title")).toBe(
      `${longLabel} — Wait for parents and ignore unselected branches.`,
    );
    const labelSpan = option.querySelector("span.whitespace-normal");
    expect(labelSpan).not.toBeNull();
    expect(labelSpan?.textContent).toBe(longLabel);
    expect(labelSpan?.className).toContain("break-words");
    expect(labelSpan?.className).not.toContain("truncate");
  });
});

describe("kit.UIProvider toasts", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.innerHTML = "";
  });

  it("anchors toasts at the bottom-left and caps stacked toasts to 3", () => {
    function Trigger() {
      const { message } = App.useApp();
      return (
        <button
          type="button"
          onClick={() => {
            message.info("Toast 1");
            message.info("Toast 2");
            message.info("Toast 3");
            message.info("Toast 4");
          }}
        >
          Fire
        </button>
      );
    }

    act(() => {
      root.render(
        <UIProvider>
          <Trigger />
        </UIProvider>,
      );
    });
    const toastContainer = document.querySelector("[data-toast-container]");
    expect(toastContainer).not.toBeNull();
    expect(toastContainer?.className).toContain("left-4");
    expect(toastContainer?.className).not.toContain("right-4");
    expect(toastContainer?.className).toContain("bottom-4");
    expect(toastContainer?.className).toContain("z-[80]");
    expect(toastContainer?.className).not.toContain("top-2");

    act(() => {
      container.querySelector("button")!.click();
    });
    const statuses = Array.from(toastContainer!.querySelectorAll('[role="status"]')).map(
      (el) => el.textContent,
    );
    expect(statuses).toEqual(["Toast 2", "Toast 3", "Toast 4"]);
  });

  it("caps stacked toasts to 2 on narrow viewports", () => {
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query === "(max-width: 640px)",
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    })) as typeof window.matchMedia;
    try {
      function Trigger() {
        const { message } = App.useApp();
        return (
          <button
            type="button"
            onClick={() => {
              message.info("Toast 1");
              message.info("Toast 2");
              message.info("Toast 3");
            }}
          >
            Fire
          </button>
        );
      }

      act(() => {
        root.render(
          <UIProvider>
            <Trigger />
          </UIProvider>,
        );
      });
      const toastContainer = document.querySelector("[data-toast-container]");
      expect(toastContainer).not.toBeNull();
      expect(toastContainer?.className).toContain("left-4");
      expect(toastContainer?.className).toContain("bottom-4");

      act(() => {
        container.querySelector("button")!.click();
      });
      const statuses = Array.from(toastContainer!.querySelectorAll('[role="status"]')).map(
        (el) => el.textContent,
      );
      expect(statuses).toEqual(["Toast 2", "Toast 3"]);
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });
});

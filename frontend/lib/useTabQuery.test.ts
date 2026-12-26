// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { tabFromSearch, useTabQuery } from "@/lib/useTabQuery";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const KEYS = ["users", "teams", "roles"] as const;

describe("tabFromSearch", () => {
  it("returns a valid tab from the query string", () => {
    expect(tabFromSearch("?tab=teams", KEYS, "users")).toBe("teams");
    expect(tabFromSearch("?foo=1&tab=roles", KEYS, "users")).toBe("roles");
  });

  it("falls back for missing or unknown tabs", () => {
    expect(tabFromSearch("", KEYS, "users")).toBe("users");
    expect(tabFromSearch("?tab=unknown", KEYS, "users")).toBe("users");
    expect(tabFromSearch("?tab=", KEYS, "users")).toBe("users");
  });

  it("resolves legacy tab aliases", () => {
    const aliases = { ldap: "users", branding: "roles" } as const;
    expect(tabFromSearch("?tab=ldap", KEYS, "users", aliases)).toBe("users");
    expect(tabFromSearch("?tab=branding", KEYS, "users", aliases)).toBe("roles");
    expect(tabFromSearch("?tab=unknown", KEYS, "users", aliases)).toBe("users");
  });
});

describe("useTabQuery selectTab", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    window.history.replaceState(null, "", "/admin?tab=users");
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it("pushes history once per new tab and does nothing when re-selecting the active tab", () => {
    let selectTab: ((next: (typeof KEYS)[number]) => void) | null = null;
    let currentTab = "";
    const changeEvents = vi.fn();
    window.addEventListener("taskops:tabchange", changeEvents);

    function Harness() {
      const [tab, select] = useTabQuery(KEYS, "users");
      currentTab = tab;
      selectTab = select;
      return createElement("span", null, tab);
    }

    act(() => root.render(createElement(Harness)));
    expect(currentTab).toBe("users");

    const pushState = vi.spyOn(window.history, "pushState");

    // Re-selecting the already active tab is a complete no-op.
    act(() => selectTab?.("users"));
    expect(pushState).not.toHaveBeenCalled();
    expect(changeEvents).not.toHaveBeenCalled();
    expect(window.location.search).toBe("?tab=users");

    // Applying the fallback tab when no ?tab= is present is also a no-op.
    window.history.replaceState(null, "", "/admin");
    act(() => root.unmount());
    root = createRoot(container);
    act(() => root.render(createElement(Harness)));
    expect(currentTab).toBe("users");
    act(() => selectTab?.("users"));
    expect(pushState).not.toHaveBeenCalled();
    expect(window.location.search).toBe("");

    // Moving to a different tab pushes exactly one history entry.
    pushState.mockClear();
    changeEvents.mockClear();
    act(() => selectTab?.("teams"));
    expect(pushState).toHaveBeenCalledTimes(1);
    expect(changeEvents).toHaveBeenCalledTimes(1);
    expect(window.location.search).toBe("?tab=teams");
    expect(currentTab).toBe("teams");

    // Selecting the now-active tab again does not add another entry.
    pushState.mockClear();
    changeEvents.mockClear();
    act(() => selectTab?.("teams"));
    expect(pushState).not.toHaveBeenCalled();
    expect(changeEvents).not.toHaveBeenCalled();
    expect(window.location.search).toBe("?tab=teams");

    window.removeEventListener("taskops:tabchange", changeEvents);
  });
});

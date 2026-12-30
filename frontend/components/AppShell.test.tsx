// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AppShell } from "@/components/AppShell";
import { UIProvider } from "@/components/ui/kit";
import { announceBrandIconVersion } from "@/lib/brandIcon";

const session = vi.hoisted(() => ({
  me: null as null | {
    username: string;
    role: string;
    auth_source: string;
    is_global_admin?: boolean;
    team_admin_of?: number[];
    can_read_connections?: boolean;
    can_read_variables?: boolean;
    scheduler_paused?: {
      paused: boolean;
      reason?: string;
      paused_at?: string | null;
      block_manual_triggers?: boolean;
    };
  },
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

vi.mock("next/link", () => ({
  default: ({
    children,
    href,
    ...props
  }: {
    children?: ReactNode;
    href: string;
    [key: string]: unknown;
  }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

vi.mock("@/components/SessionGate", () => ({
  useSession: () => ({ me: session.me, ready: true }),
}));

vi.mock("@/components/theme-provider", () => ({
  useTheme: () => ({
    theme: "light",
    resolvedTheme: "light",
    mounted: true,
    setTheme: vi.fn(),
  }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("AppShell change-password entry", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    document.title = "Dashboard · TaskOps";
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.innerHTML = "";
    document.head.innerHTML = "";
    document.title = "";
    session.me = null;
    vi.unstubAllGlobals();
  });

  function render() {
    act(() =>
      root.render(
        <UIProvider>
          <AppShell>
            <div>content</div>
          </AppShell>
        </UIProvider>,
      ),
    );
  }

  async function settle() {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  function changePasswordButtons() {
    return Array.from(document.querySelectorAll("button")).filter(
      (button) => button.getAttribute("aria-label") === "Change password",
    );
  }

  function envBadge() {
    return document.querySelector<HTMLElement>('[data-testid="environment-badge"]');
  }

  function maintenanceBanner() {
    return document.querySelector<HTMLElement>('[data-testid="scheduler-paused-banner"]');
  }

  function mockEnv(body: unknown, status = 200) {
    const fetchMock = vi.fn(async () => jsonResponse(body, status));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("shows Change password for local accounts and opens the dialog", () => {
    session.me = { username: "dev", role: "user", auth_source: "local" };
    render();
    const buttons = changePasswordButtons();
    expect(buttons).toHaveLength(1);
    expect(buttons[0].textContent).toContain("Change password");

    act(() => buttons[0].click());
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain("Change password");
    expect(document.getElementById("change-password-current")).not.toBeNull();
    expect(document.getElementById("change-password-new")).not.toBeNull();
    expect(document.getElementById("change-password-confirm")).not.toBeNull();
  });

  it("hides Change password for LDAP accounts", () => {
    session.me = { username: "bob", role: "user", auth_source: "ldap" };
    render();
    expect(changePasswordButtons()).toHaveLength(0);
    expect(document.body.textContent).not.toContain("Change password");
  });

  it("shows a red PROD pill and prefixes the title once across route changes", async () => {
    const fetchMock = mockEnv({ environment_label: "PROD", environment_tone: "red" });
    session.me = { username: "admin", role: "admin", auth_source: "local" };
    render();
    await settle();

    const badge = envBadge();
    expect(badge).not.toBeNull();
    expect(badge?.textContent).toBe("PROD");
    expect(badge?.getAttribute("data-tone")).toBe("red");
    expect(badge?.className).toContain("bg-rose-600");
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/system/env",
      expect.objectContaining({ cache: "no-store", credentials: "same-origin" }),
    );
    expect(document.title).toBe("[PROD] Dashboard · TaskOps");

    // Next.js metadata updates replace the <title> text on navigation; the
    // observer re-applies one prefix rather than stacking another.
    document.title = "Tasks · TaskOps";
    await settle();
    expect(document.title).toBe("[PROD] Tasks · TaskOps");

    document.title = "[PROD] Tasks · TaskOps";
    await settle();
    expect(document.title).toBe("[PROD] Tasks · TaskOps");
    expect(document.title).not.toContain("[PROD] [PROD]");
  });

  it("shows an amber UAT pill and [UAT] title prefix", async () => {
    mockEnv({ environment_label: "UAT", environment_tone: "amber" });
    document.title = "Sign in · TaskOps";
    render();
    await settle();

    const badge = envBadge();
    expect(badge?.textContent).toBe("UAT");
    expect(badge?.getAttribute("data-tone")).toBe("amber");
    expect(badge?.className).toContain("bg-amber-400");
    expect(document.title).toBe("[UAT] Sign in · TaskOps");
  });

  it("supports custom labels/tones and the subtle DEV neutral pill", async () => {
    mockEnv({ environment_label: "CANARY-EU", environment_tone: "blue" });
    render();
    await settle();

    expect(envBadge()?.textContent).toBe("CANARY-EU");
    expect(envBadge()?.getAttribute("data-tone")).toBe("blue");
    expect(envBadge()?.className).toContain("bg-blue-600");
    expect(document.title).toBe("[CANARY-EU] Dashboard · TaskOps");
  });

  it("shows a subtle slate DEV pill with a neutral tone", async () => {
    mockEnv({ environment_label: "DEV", environment_tone: "neutral" });
    render();
    await settle();

    expect(envBadge()?.textContent).toBe("DEV");
    expect(envBadge()?.getAttribute("data-tone")).toBe("neutral");
    expect(envBadge()?.className).toContain("bg-slate-100");
    const badgeClasses = (envBadge()?.className ?? "").split(/\s+/);
    expect(badgeClasses).toContain("shrink-0");
    expect(badgeClasses).not.toContain("shrink");
    expect(document.title).toBe("[DEV] Dashboard · TaskOps");
  });

  it("hides the badge and leaves the title unchanged when /system/env fails", async () => {
    mockEnv({ detail: "unavailable" }, 503);
    render();
    await settle();

    expect(envBadge()).toBeNull();
    expect(document.title).toBe("Dashboard · TaskOps");
  });

  it("switches the sidebar brand mark and favicon to the versioned custom icon and back", async () => {
    document.head.innerHTML = '<link rel="icon" href="/favicon.ico">';
    mockEnv({
      environment_label: "DEV",
      environment_tone: "neutral",
      brand_icon_version: "abc123def456",
    });
    session.me = { username: "admin", role: "admin", auth_source: "local" };
    render();
    await settle();

    const image = document.querySelector<HTMLImageElement>('header img[alt="TaskOps"]');
    expect(image).not.toBeNull();
    expect(image?.getAttribute("src")).toBe(
      "/api/system/brand-icon?v=abc123def456",
    );
    expect(
      document.head
        .querySelector('link[rel~="icon"]')
        ?.getAttribute("href"),
    ).toBe("/api/system/brand-icon?v=abc123def456");

    act(() => announceBrandIconVersion(null));
    await settle();

    expect(document.querySelector('header img[alt="TaskOps"]')).toBeNull();
    expect(document.querySelector("header")?.textContent).toContain("TO");
    expect(
      document.head
        .querySelector('link[rel~="icon"]')
        ?.getAttribute("href"),
    ).toBe("/favicon.ico");
  });

  it("truncates a long workspace name with full-title tooltip in the brand", async () => {
    const longName = "Lucas Regional Data Platform Operations";
    mockEnv({ environment_label: "DEV", environment_tone: "neutral", workspace_name: longName });
    session.me = { username: "admin", role: "admin", auth_source: "local" };
    render();
    await settle();

    const name = document.querySelector<HTMLElement>('[data-testid="workspace-brand-name"]');
    expect(name).not.toBeNull();
    expect(name?.textContent).toBe(longName);
    expect(name?.title).toBe(longName);
    expect(name?.className).toContain("max-w-[160px]");
    expect(name?.className).toContain("overflow-hidden");
    expect(name?.className).toContain("text-ellipsis");
    expect(name?.className).toContain("whitespace-nowrap");
    expect(envBadge()?.textContent).toBe("DEV");
    expect((envBadge()?.className ?? "").split(/\s+/)).toContain("shrink-0");
  });

  it("shows an amber maintenance banner with the reason while schedules are paused", async () => {
    mockEnv({ environment_label: "DEV", environment_tone: "neutral" });
    session.me = {
      username: "viewer",
      role: "user",
      auth_source: "local_user",
      scheduler_paused: { paused: true, reason: "DB upgrade", paused_at: "2026-10-15T08:00:00" },
    };
    render();
    await settle();

    const banner = maintenanceBanner();
    expect(banner).not.toBeNull();
    expect(banner?.getAttribute("role")).toBe("status");
    expect(banner?.textContent).toContain("Scheduled runs paused for maintenance");
    expect(banner?.textContent).toContain("DB upgrade");
    expect(banner?.className).toContain("bg-amber-50");
    expect(document.querySelector("header")).not.toBeNull();
    expect(document.querySelector("main")?.textContent).toBe("content");
  });

  it("shows when manual triggers are blocked during maintenance", async () => {
    mockEnv({ environment_label: "DEV", environment_tone: "neutral" });
    session.me = {
      username: "viewer",
      role: "user",
      auth_source: "local_user",
      scheduler_paused: {
        paused: true,
        reason: "Schema freeze",
        block_manual_triggers: true,
      },
    };
    render();
    await settle();

    const banner = maintenanceBanner();
    expect(banner?.textContent).toContain("Scheduled runs paused · Manual triggers blocked");
    expect(banner?.textContent).toContain("Schema freeze");
  });

  it("omits the reason separator when the pause has no reason", async () => {
    mockEnv({ environment_label: "DEV", environment_tone: "neutral" });
    session.me = {
      username: "viewer",
      role: "user",
      auth_source: "local_user",
      scheduler_paused: { paused: true, reason: "   " },
    };
    render();
    await settle();

    const banner = maintenanceBanner();
    expect(banner?.textContent).toBe("Scheduled runs paused for maintenance");
    expect(banner?.textContent).not.toContain("·");
  });

  it("renders no maintenance strip when schedules are active", async () => {
    mockEnv({ environment_label: "DEV", environment_tone: "neutral" });
    session.me = {
      username: "viewer",
      role: "user",
      auth_source: "local_user",
      scheduler_paused: { paused: false, reason: "stale", paused_at: null },
    };
    render();
    await settle();

    expect(maintenanceBanner()).toBeNull();
    expect(document.body.textContent).not.toContain("Scheduled runs paused for maintenance");
  });

  it("shows Variables navigation for team admins and task editors without Connections access", async () => {
    mockEnv({ environment_label: "DEV", environment_tone: "neutral" });
    session.me = {
      username: "team-admin",
      role: "user",
      auth_source: "local_user",
      team_admin_of: [4],
      can_read_variables: true,
      can_read_connections: false,
    };
    render();
    await settle();

    expect(document.querySelector('a[href="/variables"]')).not.toBeNull();
    expect(document.querySelector('a[href="/connections"]')).toBeNull();

    session.me = {
      username: "editor",
      role: "user",
      auth_source: "local_user",
      can_read_variables: true,
      can_read_connections: true,
    };
    render();
    await settle();
    expect(document.querySelector('a[href="/variables"]')).not.toBeNull();
  });

  it("hides Variables navigation from a plain viewer with no read permission", async () => {
    mockEnv({ environment_label: "DEV", environment_tone: "neutral" });
    session.me = {
      username: "viewer",
      role: "viewer",
      auth_source: "local_user",
      can_read_variables: false,
      can_read_connections: false,
      team_admin_of: [],
    };
    render();
    await settle();

    expect(document.querySelector('a[href="/variables"]')).toBeNull();
  });
});

"use client";

import {
  Cable,
  ChevronRight,
  LayoutDashboard,
  LogOut,
  Monitor,
  Moon,
  Play,
  ScrollText,
  Search,
  Settings,
  Sun,
  Workflow,
  type LucideIcon,
} from "lucide-react";
import { usePathname } from "next/navigation";
import { useEffect, useMemo, useState, type ReactNode } from "react";

import { ThemeToggle } from "@/components/theme-toggle";
import { useTheme } from "@/components/theme-provider";
import { LeaveGuard, useLeaveGuard } from "@/components/LeaveGuard";
import { useSession } from "@/components/SessionGate";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { apiFetch } from "@/lib/api";
import type { RoleName } from "@/lib/session";
import { beginSessionEnd, isGlobalAdmin, managesAnyTeam } from "@/lib/session";
import { cn } from "@/lib/utils";

type NavItem = {
  href: string;
  label: string;
  icon: LucideIcon;
};

const NAV_ITEMS: NavItem[] = [
  { href: "/", label: "Dashboard", icon: LayoutDashboard },
  { href: "/tasks", label: "Tasks", icon: Workflow },
  { href: "/runs", label: "Runs", icon: Play },
  { href: "/connections", label: "Connections", icon: Cable },
  { href: "/audit", label: "Audit", icon: ScrollText },
  { href: "/admin", label: "Admin", icon: Settings },
];

const PAGE_TITLES: Record<string, string> = {
  "/": "Dashboard",
  "/tasks": "Tasks",
  "/runs": "Runs",
  "/connections": "Connections",
  "/audit": "Audit",
  "/admin": "Admin",
  "/api-docs": "Integration API",
};

function selectedKey(pathname: string, items: NavItem[]): string {
  const match = items.find(
    (item) => pathname === item.href || pathname.startsWith(`${item.href}/`),
  );
  return match?.href ?? "";
}

function pageTitle(pathname: string, items: NavItem[]): string {
  const active = selectedKey(pathname, items);
  if (active) return PAGE_TITLES[active] ?? active;
  if (pathname.startsWith("/api-docs")) return PAGE_TITLES["/api-docs"];
  return "Console";
}

function visible(me: { role: RoleName; is_global_admin?: boolean; team_admin_of?: number[] }, href: string) {
  if (href === "/connections") return isGlobalAdmin(me as never);
  if (href === "/admin") return isGlobalAdmin(me as never) || managesAnyTeam(me as never);
  return true;
}

function Brand() {
  const { requestNavigate } = useLeaveGuard();
  return (
    <button
      type="button"
      onClick={() => requestNavigate("/")}
      aria-label="TaskOps home"
      className="flex min-w-0 items-center gap-2.5 rounded-md p-1 text-left outline-none transition-colors duration-150 ease-[var(--ease-precision)] hover:bg-surface-2/70 focus-visible:ring-2 focus-visible:ring-ring/60"
    >
      <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-primary text-[11px] font-bold tracking-tight text-primary-foreground shadow-sm">
        TO
      </span>
      <span className="hidden min-w-0 md:block">
        <span className="block truncate text-sm font-semibold leading-5 text-foreground">
          TaskOps
        </span>
        <span className="block truncate text-[11px] leading-4 text-fg-muted">Task control</span>
      </span>
    </button>
  );
}

function Avatar({ name }: { name: string }) {
  return (
    <span className="grid size-7 shrink-0 place-items-center rounded-full border border-border bg-surface-2 text-[11px] font-semibold uppercase text-fg-secondary">
      {name.slice(0, 1) || "?"}
    </span>
  );
}

type CommandAction = {
  id: string;
  label: string;
  hint: string;
  icon: LucideIcon;
  run: () => void;
};

function CommandPalette({
  onClose,
  items,
}: {
  onClose: () => void;
  items: NavItem[];
}) {
  const { requestNavigate } = useLeaveGuard();
  const { setTheme, theme } = useTheme();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);

  const actions = useMemo<CommandAction[]>(() => {
    const navigation = items.map((item) => {
      const Icon = item.icon;
      return {
        id: `nav:${item.href}`,
        label: item.label,
        hint: "Go to page",
        icon: Icon,
        run: () => requestNavigate(item.href),
      };
    });
    const themes: CommandAction[] = [
      {
        id: "theme:light",
        label: "Light theme",
        hint: theme === "light" ? "Current" : "Switch appearance",
        icon: Sun,
        run: () => setTheme("light"),
      },
      {
        id: "theme:dark",
        label: "Dark theme",
        hint: theme === "dark" ? "Current" : "Switch appearance",
        icon: Moon,
        run: () => setTheme("dark"),
      },
      {
        id: "theme:system",
        label: "System theme",
        hint: theme === "system" ? "Current" : "Follow the operating system",
        icon: Monitor,
        run: () => setTheme("system"),
      },
    ];
    return [...navigation, ...themes];
  }, [items, requestNavigate, setTheme, theme]);

  const needle = query.trim().toLowerCase();
  const filtered = actions.filter(
    (action) =>
      action.label.toLowerCase().includes(needle) ||
      action.hint.toLowerCase().includes(needle),
  );
  const activeIndex = filtered.length === 0 ? 0 : Math.min(active, filtered.length - 1);

  function choose(action: CommandAction | undefined) {
    if (!action) return;
    onClose();
    action.run();
  }

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent
        showClose={false}
        className="top-[14%] translate-y-0 gap-0 overflow-hidden p-0 sm:max-w-lg"
      >
        <DialogTitle className="sr-only">Command palette</DialogTitle>
        <DialogDescription className="sr-only">
          Jump to a page or change the color theme.
        </DialogDescription>
        <div className="flex items-center gap-2 border-b border-border px-3.5">
          <Search className="size-4 shrink-0 text-fg-muted" aria-hidden="true" />
          <input
            autoFocus
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActive(0);
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setActive((index) => (index + 1) % Math.max(1, filtered.length));
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                setActive(
                  (index) => (index - 1 + Math.max(1, filtered.length)) % Math.max(1, filtered.length),
                );
              } else if (event.key === "Enter") {
                event.preventDefault();
                choose(filtered[activeIndex]);
              }
            }}
            placeholder="Search pages and actions…"
            aria-label="Search commands"
            aria-controls="command-palette-list"
            aria-activedescendant={filtered[activeIndex] ? `command-${filtered[activeIndex].id}` : undefined}
            className="h-12 min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-fg-muted"
          />
          <kbd className="hidden rounded border border-border bg-surface-2 px-1.5 py-0.5 font-mono text-[10px] text-fg-muted sm:inline">
            ESC
          </kbd>
        </div>
        <div
          id="command-palette-list"
          role="listbox"
          aria-label="Commands"
          className="max-h-[min(22rem,60vh)] overflow-y-auto p-1.5"
        >
          {filtered.length === 0 ? (
            <div className="px-3 py-8 text-center text-sm text-fg-muted">No matching commands</div>
          ) : (
            filtered.map((action, index) => {
              const Icon = action.icon;
              return (
                <button
                  key={action.id}
                  id={`command-${action.id}`}
                  type="button"
                  role="option"
                  aria-selected={index === activeIndex}
                  onMouseMove={() => setActive(index)}
                  onClick={() => choose(action)}
                  className={cn(
                    "flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-sm outline-none transition-colors duration-100",
                    index === activeIndex
                      ? "bg-surface-2 text-foreground"
                      : "text-fg-secondary hover:bg-surface-2/70 hover:text-foreground",
                  )}
                >
                  <Icon className="size-4 shrink-0 text-fg-muted" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate">{action.label}</span>
                  <span className="truncate text-xs text-fg-muted">{action.hint}</span>
                </button>
              );
            })
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  return (
    <LeaveGuard>
      <AppShellFrame>{children}</AppShellFrame>
    </LeaveGuard>
  );
}

function AppShellFrame({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const { me } = useSession();
  const { requestNavigate } = useLeaveGuard();
  const { resolvedTheme, setTheme } = useTheme();
  const [paletteOpen, setPaletteOpen] = useState(false);

  const items = useMemo(
    () => (me ? NAV_ITEMS.filter((item) => visible(me, item.href)) : []),
    [me],
  );

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setPaletteOpen((open) => !open);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  function logout() {
    requestNavigate("/login", () => {
      void finishLogout();
    });
  }

  function toggleMobileTheme() {
    setTheme(resolvedTheme === "dark" ? "light" : "dark");
  }

  return (
    <div className="min-h-screen bg-background text-foreground">
      <aside className="fixed inset-y-0 left-0 z-30 flex w-16 flex-col border-r border-border bg-sidebar md:w-60">
        <div className="flex h-14 shrink-0 items-center px-2 md:px-3">
          <Brand />
        </div>
        <nav aria-label="Primary" className="flex-1 space-y-0.5 overflow-y-auto px-2 py-2">
          {items.map((item) => {
            const Icon = item.icon;
            const active = selectedKey(pathname, items) === item.href;
            return (
              <button
                key={item.href}
                type="button"
                aria-current={active ? "page" : undefined}
                onClick={() => requestNavigate(item.href)}
                className={cn(
                  "relative flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium outline-none transition-[color,background-color] duration-150 ease-[var(--ease-precision)] focus-visible:ring-2 focus-visible:ring-ring/60",
                  active
                    ? "bg-surface-2 text-foreground"
                    : "text-fg-secondary hover:bg-surface-2/60 hover:text-foreground",
                )}
              >
                {active ? (
                  <span className="absolute left-0 top-1/2 h-4 w-0.5 -translate-y-1/2 rounded-full bg-primary" />
                ) : null}
                <Icon className="size-4 shrink-0" aria-hidden="true" />
                <span className="hidden truncate md:inline">{item.label}</span>
              </button>
            );
          })}
          {!me ? <div className="mx-1 mt-2 h-8 animate-pulse rounded-md bg-surface-2" /> : null}
        </nav>
        <div className="shrink-0 space-y-2 border-t border-border p-2 md:p-3">
          <ThemeToggle className="hidden w-full justify-center md:inline-flex" />
          <button
            type="button"
            onClick={toggleMobileTheme}
            aria-label={resolvedTheme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
            className="inline-flex size-8 items-center justify-center rounded-md border border-border bg-surface-2/70 text-fg-muted outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 md:hidden"
          >
            {resolvedTheme === "dark" ? (
              <Sun className="size-4" aria-hidden="true" />
            ) : (
              <Moon className="size-4" aria-hidden="true" />
            )}
          </button>
          <div className="flex items-center gap-2">
            <div className="hidden min-w-0 flex-1 items-center gap-2 md:flex">
              <Avatar name={me?.username ?? "?"} />
              <span className="min-w-0">
                <span className="block truncate text-xs font-medium leading-4 text-foreground">
                  {me?.username ?? "Loading…"}
                </span>
                <span className="block truncate text-[11px] leading-4 text-fg-muted">
                  {me?.role ?? ""}
                </span>
              </span>
            </div>
            <button
              type="button"
              onClick={() => void logout()}
              aria-label="Log out"
              className="inline-flex size-8 shrink-0 items-center justify-center gap-2 rounded-md text-fg-muted outline-none transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 md:ml-auto md:w-auto md:px-2"
            >
              <LogOut className="size-4" aria-hidden="true" />
              <span className="hidden text-xs md:inline">Log out</span>
            </button>
          </div>
        </div>
      </aside>

      <div className="flex min-h-screen min-w-0 flex-col pl-16 md:pl-60">
        <header className="sticky top-0 z-20 flex h-14 items-center gap-3 border-b border-border bg-background/85 px-4 backdrop-blur md:px-8">
          <div className="flex min-w-0 flex-1 items-center gap-1.5 text-sm">
            <span className="hidden text-fg-muted sm:inline">Console</span>
            <ChevronRight className="hidden size-3.5 shrink-0 text-fg-muted sm:inline" aria-hidden="true" />
            <span className="truncate font-medium text-foreground">
              {pageTitle(pathname, items)}
            </span>
          </div>
          <button
            type="button"
            onClick={() => setPaletteOpen(true)}
            aria-label="Open command palette"
            className="inline-flex h-8 items-center gap-2 rounded-md border border-border bg-surface px-2.5 text-xs text-fg-muted shadow-sm outline-none transition-colors duration-150 hover:bg-surface-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
          >
            <Search className="size-3.5" aria-hidden="true" />
            <span className="hidden sm:inline">Search</span>
            <kbd className="rounded border border-border bg-surface-2 px-1 py-px font-mono text-[10px] leading-4">
              ⌘K
            </kbd>
          </button>
        </header>
        <main className="mx-auto w-full max-w-[1440px] flex-1 px-4 py-6 md:px-8 md:py-8">
          {children}
        </main>
      </div>

      {paletteOpen ? (
        <CommandPalette onClose={() => setPaletteOpen(false)} items={items} />
      ) : null}
    </div>
  );
}

async function finishLogout() {
  beginSessionEnd();
  try {
    await apiFetch("/auth/logout", { method: "POST" });
  } finally {
    // A full document navigation drops in-flight route prefetches and the
    // router cache. router.push() could race those RSC requests after the
    // cookie is gone and produce a 404 for /login?_rsc=...
    window.location.replace("/login");
  }
}

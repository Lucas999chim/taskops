"use client";

import {
  AlertTriangle,
  BookOpen,
  Cable,
  KeyRound,
  LayoutDashboard,
  LogOut,
  Menu,
  Monitor,
  Moon,
  Play,
  ScrollText,
  Search,
  Settings,
  Sun,
  Variable as VariableIcon,
  Workflow,
  X,
  type LucideIcon,
} from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useMemo, useState, type ReactNode } from "react";

import { BrandMark } from "@/components/BrandMark";
import { ChangePasswordDialog } from "@/components/ChangePasswordDialog";
import { EnvBadgeView } from "@/components/EnvBadge";
import { ThemeToggle } from "@/components/theme-toggle";
import { useTheme } from "@/components/theme-provider";
import { LeaveGuard, useLeaveGuard } from "@/components/LeaveGuard";
import { useSession } from "@/components/SessionGate";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { apiFetch } from "@/lib/api";
import {
  DEFAULT_WORKSPACE_TAGLINE,
  resolveWorkspaceName,
  resolveWorkspaceTagline,
} from "@/lib/appearance";
import { clearQueryCache } from "@/lib/queryCache";
import { useBrandIconVersion } from "@/lib/brandIcon";
import { useSystemEnv } from "@/lib/envBadge";
import { saveReturnPath } from "@/lib/returnPath";
import { TAB_CHANGE_EVENT } from "@/lib/useTabQuery";
import {
  beginSessionEnd,
  canChangePassword,
  canConfigure,
  canReadVariables,
  isGlobalAdmin,
  managesAnyTeam,
  type RoleName,
  type SessionUser,
} from "@/lib/session";
import { cn } from "@/lib/utils";

type NavItem = {
  href: string;
  label: string;
  icon: LucideIcon;
  /** Audit Log stays out of the top bar; admins reach it from Admin and ⌘K. */
  primary?: boolean;
};

const NAV_ITEMS: NavItem[] = [
  { href: "/", label: "Dashboard", icon: LayoutDashboard },
  { href: "/tasks", label: "Tasks", icon: Workflow },
  { href: "/runs", label: "Runs", icon: Play },
  { href: "/connections", label: "Connections", icon: Cable },
  { href: "/variables", label: "Variables", icon: VariableIcon },
  { href: "/admin?tab=audit", label: "Audit Log", icon: ScrollText, primary: false },
  { href: "/admin", label: "Admin", icon: Settings },
];

const TOP_BAR_HEIGHT = 52;

function selectedKey(pathname: string, items: NavItem[]): string {
  const match = items.find(
    (item) => pathname === item.href || pathname.startsWith(`${item.href}/`),
  );
  return match?.href ?? "";
}

function visible(
  me: {
    role: RoleName;
    is_global_admin?: boolean;
    team_admin_of?: number[];
    can_read_connections?: boolean;
    can_read_variables?: boolean;
  },
  href: string,
) {
  if (href === "/connections") {
    return canConfigure(me.role) || isGlobalAdmin(me as never);
  }
  if (href === "/variables") {
    return canReadVariables(me as SessionUser);
  }
  if (href === "/admin") return isGlobalAdmin(me as never) || managesAnyTeam(me as never);
  if (href === "/admin?tab=audit") return isGlobalAdmin(me as never);
  return true;
}

function Brand({
  iconVersion,
  workspaceName,
  workspaceTagline,
}: {
  iconVersion: string | null;
  workspaceName: string;
  workspaceTagline: string;
}) {
  return (
    <Link
      href="/"
      aria-label={`${workspaceName} home`}
      className="flex min-w-0 shrink items-center gap-2 rounded-md p-1 text-left outline-none transition-colors duration-150 ease-[var(--ease-precision)] hover:bg-surface-2/70 focus-visible:ring-2 focus-visible:ring-ring/60"
    >
      <BrandMark version={iconVersion} alt={workspaceName} />
      <span className="hidden min-w-0 sm:block">
        <span
          data-testid="workspace-brand-name"
          title={workspaceName}
          className="block max-w-[160px] overflow-hidden text-ellipsis whitespace-nowrap text-sm font-semibold leading-4 text-foreground"
        >
          {workspaceName}
        </span>
        {workspaceTagline ? (
          <span
            title={workspaceTagline}
            className="block max-w-[160px] overflow-hidden text-ellipsis whitespace-nowrap text-[10px] leading-3 text-fg-muted"
          >
            {workspaceTagline}
          </span>
        ) : null}
      </span>
    </Link>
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
    const guide: CommandAction[] = [
      {
        id: "guide:operator",
        label: "Operator Guide",
        hint: "Open operator reference",
        icon: BookOpen,
        run: () => requestNavigate("/operator-guide"),
      },
    ];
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
    return [...navigation, ...guide, ...themes];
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
        className="top-[14%] w-full translate-y-0 gap-0 overflow-hidden p-0 sm:max-w-lg"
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
  const env = useSystemEnv();
  const brandIconVersion = useBrandIconVersion(env?.brand_icon_version ?? null);
  const workspaceName = resolveWorkspaceName(env?.workspace_name);
  const workspaceTagline =
    env && "workspace_tagline" in env
      ? resolveWorkspaceTagline(env.workspace_tagline)
      : DEFAULT_WORKSPACE_TAGLINE;
  const { requestNavigate } = useLeaveGuard();
  const { resolvedTheme, setTheme } = useTheme();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [passwordOpen, setPasswordOpen] = useState(false);
  const localPasswordAccount = canChangePassword(me);
  const pausedStatus = me?.scheduler_paused;
  const maintenance = pausedStatus && pausedStatus.paused === true ? pausedStatus : null;
  const maintenanceBlocksManual = maintenance?.block_manual_triggers === true;
  const maintenanceReason =
    typeof maintenance?.reason === "string" ? maintenance.reason.trim() : "";

  const items = useMemo(
    () => (me ? NAV_ITEMS.filter((item) => visible(me, item.href)) : []),
    [me],
  );
  const topItems = useMemo(() => items.filter((item) => item.primary !== false), [items]);
  const activeKey = selectedKey(pathname, items);
  const fullBleed = pathname === "/tasks" || pathname.startsWith("/tasks/");

  useEffect(() => {
    if (typeof window === "undefined") return;
    const syncReturnPath = () => {
      saveReturnPath(
        `${window.location.pathname}${window.location.search}${window.location.hash}`,
      );
    };
    syncReturnPath();
    window.addEventListener("popstate", syncReturnPath);
    window.addEventListener("hashchange", syncReturnPath);
    window.addEventListener(TAB_CHANGE_EVENT, syncReturnPath);
    return () => {
      window.removeEventListener("popstate", syncReturnPath);
      window.removeEventListener("hashchange", syncReturnPath);
      window.removeEventListener(TAB_CHANGE_EVENT, syncReturnPath);
    };
  }, [pathname]);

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

  useEffect(() => {
    if (!menuOpen) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") setMenuOpen(false);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [menuOpen]);

  function logout() {
    requestNavigate("/login", () => {
      void finishLogout();
    });
  }

  function toggleMobileTheme() {
    setTheme(resolvedTheme === "dark" ? "light" : "dark");
  }

  return (
    <div
      className={cn(
        "flex flex-col bg-background text-foreground",
        fullBleed ? "h-dvh overflow-hidden" : "min-h-dvh",
      )}
    >
      <header
        className="sticky top-0 z-40 flex shrink-0 items-center gap-2 border-b border-border bg-background/85 px-3 backdrop-blur md:px-5"
        style={{ height: TOP_BAR_HEIGHT }}
      >
        <Brand
          iconVersion={brandIconVersion}
          workspaceName={workspaceName}
          workspaceTagline={workspaceTagline}
        />
        <EnvBadgeView env={env} className="shrink-0" />

        <nav aria-label="Primary" className="hidden min-w-0 shrink-0 items-center gap-0.5 lg:flex">
          {topItems.map((item) => {
            const active = activeKey === item.href;
            return (
              <Link
                key={item.href}
                href={item.href}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "relative inline-flex h-[51px] items-center rounded-t-md px-3 text-sm font-medium outline-none transition-colors duration-150 ease-[var(--ease-precision)] focus-visible:ring-2 focus-visible:ring-ring/60",
                  active
                    ? "text-foreground"
                    : "text-fg-muted hover:bg-surface-2/60 hover:text-foreground",
                )}
              >
                {item.label}
                {active ? (
                  <span className="absolute inset-x-2 bottom-0 h-0.5 rounded-full bg-primary" />
                ) : null}
              </Link>
            );
          })}
        </nav>

        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => setPaletteOpen(true)}
            aria-label="Open command palette"
            className="inline-flex h-8 items-center gap-2 rounded-md border border-border bg-surface px-2.5 text-xs text-fg-muted shadow-sm outline-none transition-colors duration-150 hover:bg-surface-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
          >
            <Search className="size-3.5" aria-hidden="true" />
            <span className="hidden sm:inline">Search</span>
            <kbd className="hidden rounded border border-border bg-surface-2 px-1 py-px font-mono text-[10px] leading-4 md:inline">
              ⌘K
            </kbd>
          </button>

          <Link
            href="/operator-guide"
            aria-label="Operator Guide"
            title="Operator Guide"
            className="inline-flex size-8 items-center justify-center rounded-md border border-border bg-surface text-fg-secondary shadow-sm outline-none transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
          >
            <BookOpen className="size-3.5" aria-hidden="true" />
          </Link>

          <ThemeToggle className="hidden md:inline-flex" />

          <div className="hidden items-center gap-2 border-l border-border pl-2 xl:flex">
            <Avatar name={me?.username ?? "?"} />
            <span className="min-w-0">
              <span className="block max-w-32 truncate text-xs font-medium leading-4 text-foreground">
                {me?.username ?? "Loading…"}
              </span>
              <span className="block truncate text-[11px] leading-4 text-fg-muted">
                {me?.role ?? ""}
              </span>
            </span>
          </div>

          {localPasswordAccount ? (
            <button
              type="button"
              onClick={() => setPasswordOpen(true)}
              aria-label="Change password"
              className="inline-flex h-8 items-center gap-1.5 rounded-md px-2 text-fg-muted outline-none transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
            >
              <KeyRound className="size-3.5" aria-hidden="true" />
              <span className="hidden text-xs xl:inline">Change password</span>
            </button>
          ) : null}

          <button
            type="button"
            onClick={() => void logout()}
            aria-label="Log out"
            className="inline-flex h-8 items-center gap-1.5 rounded-md px-2 text-fg-muted outline-none transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
          >
            <LogOut className="size-4" aria-hidden="true" />
            <span className="hidden text-xs lg:inline">Log out</span>
          </button>

          <button
            type="button"
            aria-label={menuOpen ? "Close navigation menu" : "Open navigation menu"}
            aria-expanded={menuOpen}
            aria-controls="mobile-navigation"
            onClick={() => setMenuOpen((open) => !open)}
            className="inline-flex size-8 items-center justify-center rounded-md text-fg-secondary outline-none transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 lg:hidden"
          >
            {menuOpen ? (
              <X className="size-4" aria-hidden="true" />
            ) : (
              <Menu className="size-4" aria-hidden="true" />
            )}
          </button>
        </div>
      </header>

      {maintenance ? (
        <div
          role="status"
          data-testid="scheduler-paused-banner"
          className="sticky z-30 flex shrink-0 items-center gap-2 border-b border-amber-300/80 bg-amber-50 px-3 py-1.5 text-xs text-amber-900 md:px-5 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200"
          style={{ top: TOP_BAR_HEIGHT }}
        >
          <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 truncate">
            <span className="font-semibold">
              {maintenanceBlocksManual
                ? "Scheduled runs paused · Manual triggers blocked"
                : "Scheduled runs paused for maintenance"}
            </span>
            {maintenanceReason ? (
              <span className="opacity-90"> · {maintenanceReason}</span>
            ) : null}
          </span>
        </div>
      ) : null}

      {menuOpen ? (
        <>
          <button
            type="button"
            aria-label="Close navigation menu"
            onClick={() => setMenuOpen(false)}
            className="fixed inset-x-0 bottom-0 top-[52px] z-50 bg-black/30 lg:hidden"
          />
          <div
            id="mobile-navigation"
            className="fixed right-2 top-[58px] z-50 w-64 rounded-xl border border-border bg-popover p-2 text-popover-foreground shadow-xl lg:hidden"
          >
            <nav aria-label="Primary mobile" className="flex flex-col gap-0.5">
              {items.map((item) => {
                const Icon = item.icon;
                const active = activeKey === item.href;
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    aria-current={active ? "page" : undefined}
                    onClick={() => setMenuOpen(false)}
                    className={cn(
                      "flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/60",
                      active
                        ? "bg-surface-2 text-foreground"
                        : "text-fg-secondary hover:bg-surface-2/70 hover:text-foreground",
                    )}
                  >
                    <Icon className="size-4 shrink-0 text-fg-muted" aria-hidden="true" />
                    {item.label}
                  </Link>
                );
              })}
            </nav>
            <div className="my-2 h-px bg-border" />
            <div className="flex items-center justify-between gap-2 px-1">
              <span className="text-xs text-fg-muted">Theme</span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={toggleMobileTheme}
                  aria-label={
                    resolvedTheme === "dark" ? "Switch to light theme" : "Switch to dark theme"
                  }
                  className="inline-flex size-7 items-center justify-center rounded-md border border-border bg-surface-2/70 text-fg-muted outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
                >
                  {resolvedTheme === "dark" ? (
                    <Sun className="size-4" aria-hidden="true" />
                  ) : (
                    <Moon className="size-4" aria-hidden="true" />
                  )}
                </button>
              </div>
            </div>
            <div className="mt-2 flex items-center gap-2 rounded-md border border-border px-2 py-1.5">
              <Avatar name={me?.username ?? "?"} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-xs font-medium text-foreground">
                  {me?.username ?? "Loading…"}
                </span>
                <span className="block truncate text-[11px] text-fg-muted">{me?.role ?? ""}</span>
              </span>
            </div>
            {localPasswordAccount ? (
              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  setPasswordOpen(true);
                }}
                className="mt-1 flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-sm text-fg-secondary outline-none transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
              >
                <KeyRound className="size-4" aria-hidden="true" />
                Change password
              </button>
            ) : null}
            <button
              type="button"
              onClick={() => {
                setMenuOpen(false);
                void logout();
              }}
              className="mt-1 flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-sm text-fg-secondary outline-none transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
            >
              <LogOut className="size-4" aria-hidden="true" />
              Log out
            </button>
          </div>
        </>
      ) : null}

      <main
        id="main-content"
        className={cn(
          "min-w-0 flex-1",
          fullBleed
            ? "flex min-h-0 overflow-hidden"
            : "w-full px-4 py-6 md:px-8 md:py-8",
        )}
      >
        {children}
      </main>

      {paletteOpen ? (
        <CommandPalette onClose={() => setPaletteOpen(false)} items={items} />
      ) : null}

      {localPasswordAccount && passwordOpen ? (
        <ChangePasswordDialog open onOpenChange={setPasswordOpen} />
      ) : null}
    </div>
  );
}

async function finishLogout() {
  beginSessionEnd();
  clearQueryCache();
  try {
    await apiFetch("/auth/logout", { method: "POST" });
  } finally {
    // A full document navigation drops in-flight route prefetches and the
    // router cache. router.push() could race those RSC requests after the
    // cookie is gone and produce a 404 for /login?_rsc=...
    window.location.replace("/login");
  }
}

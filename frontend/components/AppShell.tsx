"use client";

import {
  ApartmentOutlined,
  AuditOutlined,
  DatabaseOutlined,
  PlayCircleOutlined,
  SettingOutlined,
} from "@ant-design/icons";
import { Layout, Menu } from "antd";
import type { MenuProps } from "antd";
import { usePathname, useRouter } from "next/navigation";
import type { ReactNode } from "react";
import { apiFetch } from "@/lib/api";
import { LeaveGuard, useLeaveGuard } from "@/components/LeaveGuard";
import { clearSession, type RoleName } from "@/lib/session";
import { useSession } from "@/components/SessionGate";

const NAV_ITEMS: MenuProps["items"] = [
  { key: "/tasks", icon: <ApartmentOutlined />, label: "Tasks" },
  { key: "/runs", icon: <PlayCircleOutlined />, label: "Runs" },
  { key: "/connections", icon: <DatabaseOutlined />, label: "Connections" },
  { key: "/audit", icon: <AuditOutlined />, label: "Audit" },
  { key: "/admin", icon: <SettingOutlined />, label: "Admin" },
];

function selectedKey(pathname: string): string {
  const match = NAV_ITEMS?.find((item) => {
    if (!item || !("key" in item) || typeof item.key !== "string") return false;
    return pathname === item.key || pathname.startsWith(`${item.key}/`);
  });
  return match && "key" in match && typeof match.key === "string" ? match.key : "";
}

function Brand() {
  const { requestNavigate } = useLeaveGuard();
  return (
    <button
      type="button"
      onClick={() => requestNavigate("/tasks")}
      style={{
        display: "flex",
        alignItems: "center",
        gap: 10,
        height: 56,
        padding: 0,
        border: 0,
        background: "transparent",
        cursor: "pointer",
        color: "#111827",
      }}
    >
      <span
        style={{
          width: 28,
          height: 28,
          borderRadius: 8,
          background: "#2563EB",
          color: "#FFFFFF",
          display: "inline-grid",
          placeItems: "center",
          fontSize: 11,
          fontWeight: 700,
        }}
      >
        TO
      </span>
      <span style={{ fontWeight: 600, fontSize: 16, lineHeight: "24px" }}>Orchestrator</span>
    </button>
  );
}

function visible(role: RoleName, key: string) {
  if (key === "/connections") return role === "developer" || role === "admin";
  if (key === "/admin") return role === "admin";
  return true;
}

export function AppShell({ children }: { children: ReactNode }) {
  return (
    <LeaveGuard>
      <AppShellFrame>{children}</AppShellFrame>
    </LeaveGuard>
  );
}

function AppShellFrame({ children }: { children: ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const { me } = useSession();
  const { requestNavigate } = useLeaveGuard();
  const items = (NAV_ITEMS ?? []).filter((item) => {
    if (!item || !("key" in item) || typeof item.key !== "string" || !me) return false;
    return visible(me.role, item.key);
  });

  function logout() {
    requestNavigate("/login", () => {
      void finishLogout(router);
    });
  }

  return (
    <Layout style={{ minHeight: "100vh", background: "#F9FAFB" }}>
      <Layout.Header
        style={{
          display: "flex",
          alignItems: "center",
          height: 56,
          lineHeight: "56px",
          padding: "0 24px",
          background: "#FFFFFF",
          borderBottom: "1px solid #E5E7EB",
        }}
      >
        <Brand />
        <span style={{ marginLeft: "auto", display: "inline-flex", alignItems: "center", gap: 12 }}>
          <span style={{ color: "#6B7280", fontSize: 14, lineHeight: "22px" }}>
            {me ? `${me.username} · ${me.role}` : ""}
          </span>
          <button
            type="button"
            onClick={() => void logout()}
            style={{
              border: 0,
              background: "transparent",
              color: "#2563EB",
              cursor: "pointer",
              fontSize: 14,
              lineHeight: "22px",
              padding: 0,
            }}
          >
            Log out
          </button>
        </span>
      </Layout.Header>
      <Layout style={{ background: "#F9FAFB" }}>
        <Layout.Sider
          width={200}
          theme="light"
          style={{
            background: "#FFFFFF",
            borderRight: "1px solid #E5E7EB",
          }}
        >
          <Menu
            mode="inline"
            theme="light"
            style={{ borderInlineEnd: 0, paddingTop: 8, background: "#FFFFFF" }}
            selectedKeys={[selectedKey(pathname)]}
            items={items}
            onClick={({ key }) => requestNavigate(key)}
          />
        </Layout.Sider>
        <Layout.Content style={{ background: "#F9FAFB", padding: 32 }}>{children}</Layout.Content>
      </Layout>
    </Layout>
  );
}

async function finishLogout(router: ReturnType<typeof useRouter>) {
  await apiFetch("/auth/logout", { method: "POST" });
  clearSession();
  router.push("/login");
  router.refresh();
}

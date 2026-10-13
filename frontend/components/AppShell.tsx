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

const NAV_ITEMS: MenuProps["items"] = [
  { key: "/tasks", icon: <ApartmentOutlined />, label: "任务" },
  { key: "/runs", icon: <PlayCircleOutlined />, label: "运行" },
  { key: "/connections", icon: <DatabaseOutlined />, label: "连接" },
  { key: "/audit", icon: <AuditOutlined />, label: "审计" },
  { key: "/admin", icon: <SettingOutlined />, label: "管理" },
];

function selectedKey(pathname: string): string {
  const match = NAV_ITEMS?.find((item) => {
    if (!item || !("key" in item) || typeof item.key !== "string") return false;
    return pathname === item.key || pathname.startsWith(`${item.key}/`);
  });
  return match && "key" in match && typeof match.key === "string" ? match.key : "";
}

function Brand() {
  const router = useRouter();
  return (
    <button
      type="button"
      onClick={() => router.push("/tasks")}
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
          fontSize: 13,
          fontWeight: 700,
        }}
      >
        编
      </span>
      <span style={{ fontWeight: 600, fontSize: 16, lineHeight: "24px" }}>编排</span>
    </button>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();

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
            items={NAV_ITEMS}
            onClick={({ key }) => router.push(key)}
          />
        </Layout.Sider>
        <Layout.Content style={{ background: "#F9FAFB", padding: 32 }}>{children}</Layout.Content>
      </Layout>
    </Layout>
  );
}

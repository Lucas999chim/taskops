"use client";

import {
  ApartmentOutlined,
  AuditOutlined,
  DatabaseOutlined,
  PlayCircleOutlined,
  SettingOutlined,
} from "@ant-design/icons";
import { Button, Layout, Menu, Typography } from "antd";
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
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 10,
        padding: "18px 20px 8px",
        color: "#f3faf6",
      }}
    >
      <span
        style={{
          width: 28,
          height: 28,
          borderRadius: 6,
          background: "#1f6b4a",
          display: "inline-grid",
          placeItems: "center",
          fontSize: 13,
          fontWeight: 700,
        }}
      >
        编
      </span>
      <span style={{ fontWeight: 600, fontSize: 16 }}>任务编排</span>
    </div>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();

  return (
    <Layout style={{ minHeight: "100vh" }}>
      <Layout.Sider width={220} theme="dark" style={{ background: "#10241c" }}>
        <Brand />
        <Menu
          mode="inline"
          theme="dark"
          style={{ background: "#10241c", borderInlineEnd: 0 }}
          selectedKeys={[selectedKey(pathname)]}
          items={NAV_ITEMS}
          onClick={({ key }) => router.push(key)}
        />
      </Layout.Sider>
      <Layout>
        <Layout.Header
          style={{
            display: "flex",
            alignItems: "center",
            gap: 12,
            padding: "0 16px",
            height: 56,
            lineHeight: "56px",
            borderBottom: "1px solid #e4eee8",
          }}
        >
          <Typography.Text type="secondary">骨架 · 业务未接入</Typography.Text>
          <Button type="link" style={{ marginLeft: "auto" }} onClick={() => router.push("/login")}>
            登录
          </Button>
        </Layout.Header>
        <Layout.Content style={{ padding: 24 }}>{children}</Layout.Content>
      </Layout>
    </Layout>
  );
}

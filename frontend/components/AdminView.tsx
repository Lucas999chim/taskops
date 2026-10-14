"use client";

import { Table, Typography } from "antd";
import type { TableColumnsType } from "antd";
import type { ReactNode } from "react";
import { HealthProbe } from "@/components/HealthProbe";

type RoleRow = {
  key: string;
  role: string;
  note: string;
};

const columns: TableColumnsType<RoleRow> = [
  { title: "角色", dataIndex: "role", width: 160 },
  { title: "说明", dataIndex: "note" },
];

const roles: RoleRow[] = [
  { key: "viewer", role: "viewer", note: "RoleName 之一。鉴权未实现。" },
  { key: "operator", role: "operator", note: "RoleName 之一。鉴权未实现。" },
  { key: "developer", role: "developer", note: "由原来的 editor 改名。不是唯一角色。" },
  { key: "admin", role: "admin", note: "RoleName 之一。不是从 LDAP 读到的。" },
];

export function AdminView() {
  return (
    <>
      <header style={{ marginBottom: 16 }}>
        <Typography.Title
          level={4}
          style={{ margin: 0, fontSize: 20, fontWeight: 600, lineHeight: "28px" }}
        >
          管理
        </Typography.Title>
        <Typography.Paragraph type="secondary" style={{ margin: "6px 0 0" }}>
          四个角色：viewer、operator、developer、admin。鉴权未实现，这里只读展示。
        </Typography.Paragraph>
      </header>
      <Section title="角色">
        <Table<RoleRow>
          size="middle"
          rowKey="key"
          columns={columns}
          dataSource={roles}
          pagination={false}
        />
      </Section>
      <Section title="本地管理员">
        <Typography.Paragraph style={{ margin: 0, padding: 16 }}>
          LOCAL_ADMIN_USERNAME 只记在配置里，不在 RoleName 枚举中，也不在角色表里。登录未实现。
        </Typography.Paragraph>
      </Section>
      <Section title="API">
        <div style={{ padding: 16 }}>
          <HealthProbe />
        </div>
      </Section>
    </>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section style={{ marginBottom: 16 }}>
      <Typography.Title level={5} style={{ margin: "0 0 8px", fontSize: 16, fontWeight: 600 }}>
        {title}
      </Typography.Title>
      <div
        style={{
          background: "#FFFFFF",
          border: "1px solid #E5E7EB",
          borderRadius: 8,
          overflow: "hidden",
        }}
      >
        {children}
      </div>
    </section>
  );
}

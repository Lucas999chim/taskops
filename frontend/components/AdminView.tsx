"use client";

import { Table, Typography } from "antd";
import type { TableColumnsType } from "antd";
import { HealthProbe } from "@/components/HealthProbe";
import { PageHeader } from "@/components/PageHeader";
import { StubNotice } from "@/components/StubNotice";

type RoleRow = {
  key: string;
  role: string;
  note: string;
};

const columns: TableColumnsType<RoleRow> = [
  { title: "角色", dataIndex: "role" },
  { title: "说明", dataIndex: "note" },
];

const roles: RoleRow[] = [
  { key: "viewer", role: "viewer", note: "四个角色之一，鉴权未实现" },
  { key: "operator", role: "operator", note: "四个角色之一，鉴权未实现" },
  { key: "developer", role: "developer", note: "由原来的 editor 改名，不是唯一角色" },
  { key: "admin", role: "admin", note: "四个角色之一，不是从 LDAP 读到的" },
];

export function AdminView() {
  return (
    <>
      <PageHeader
        title="管理"
        description="LDAP + RBAC。四个角色：viewer、operator、developer、admin。另有一个不走 LDAP 的本地管理员。"
      />
      <StubNotice>
        角色固定为这四个，原先的 editor 已改名为 developer。不要增减。本地管理员来自 LOCAL_ADMIN_USERNAME，不在角色映射表里。鉴权未实现。
      </StubNotice>
      <Typography.Title level={5}>角色</Typography.Title>
      <Table<RoleRow>
        columns={columns}
        dataSource={roles}
        pagination={false}
        style={{ marginBottom: 24 }}
      />
      <Typography.Title level={5}>API</Typography.Title>
      <HealthProbe />
    </>
  );
}

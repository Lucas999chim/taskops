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
  { key: "developer", role: "developer", note: "产品方向固定为这一个角色，不从 LDAP 读取" },
];

export function AdminView() {
  return (
    <>
      <PageHeader
        title="管理"
        description="角色固定为 developer。不实现 LDAP，也不实现多角色 RBAC。"
      />
      <StubNotice>登录未接入。LOCAL_ADMIN_USERNAME 是未使用的配置，本页不读取它。</StubNotice>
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

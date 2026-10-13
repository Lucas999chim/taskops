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
  { title: "角色占位名", dataIndex: "role" },
  { title: "说明", dataIndex: "note" },
];

const roles: RoleRow[] = [
  { key: "admin", role: "admin", note: "占位名，不是从 LDAP 读到的" },
  { key: "developer", role: "developer", note: "占位名，数量锁定为四个" },
  { key: "operator", role: "operator", note: "占位名，鉴权未实现" },
  { key: "viewer", role: "viewer", note: "占位名，鉴权未实现" },
];

export function AdminView() {
  return (
    <>
      <PageHeader
        title="管理"
        description="LDAP + RBAC。四个角色，外加一个不走 LDAP 的本地管理员。"
      />
      <StubNotice>
        角色名可以在定稿时修改，但不能增减。本地管理员来自 LOCAL_ADMIN_USERNAME，不在角色映射表里。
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

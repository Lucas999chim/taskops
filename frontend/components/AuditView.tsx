"use client";

import { Table } from "antd";
import type { TableColumnsType } from "antd";
import { PageHeader } from "@/components/PageHeader";
import { StubNotice } from "@/components/StubNotice";

const columns: TableColumnsType = [
  { title: "时间", dataIndex: "createdAt" },
  { title: "操作者", dataIndex: "actor" },
  { title: "动作", dataIndex: "action" },
  { title: "对象", dataIndex: "resource" },
];

export function AuditView() {
  return (
    <>
      <PageHeader title="审计" description="只追加，不允许修改或删除。" />
      <StubNotice>
        审计只追加。触发冲突会写入 trigger_rejected；更新和删除会被拒绝。本页还没读取这些记录。
      </StubNotice>
      <Table
        columns={columns}
        dataSource={[]}
        pagination={false}
        locale={{ emptyText: "还没有审计记录" }}
      />
    </>
  );
}

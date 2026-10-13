"use client";

import { Space, Table } from "antd";
import type { TableColumnsType } from "antd";
import Link from "next/link";
import { PageHeader } from "@/components/PageHeader";
import { StubNotice } from "@/components/StubNotice";

const columns: TableColumnsType = [
  { title: "Run", dataIndex: "id" },
  { title: "任务", dataIndex: "dag" },
  { title: "状态", dataIndex: "status" },
  { title: "触发人", dataIndex: "triggeredBy" },
];

export function RunsView() {
  return (
    <>
      <PageHeader
        title="运行"
        description="生命周期占位：queued → running → success | failed | cancelled。"
      />
      <StubNotice>
        列表还没接接口。运行的创建、状态转移和 Attempt 同步在 API 里；本页只保留入口。
      </StubNotice>
      <Space style={{ marginBottom: 12 }}>
        <Link href="/runs/demo" style={{ color: "#1f6b4a" }}>
          打开运行详情占位
        </Link>
      </Space>
      <Table
        columns={columns}
        dataSource={[]}
        pagination={false}
        locale={{ emptyText: "还没有运行" }}
      />
    </>
  );
}

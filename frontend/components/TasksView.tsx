"use client";

import { Button, Space, Table } from "antd";
import type { TableColumnsType } from "antd";
import Link from "next/link";
import { PageHeader } from "@/components/PageHeader";
import { StubNotice } from "@/components/StubNotice";

const columns: TableColumnsType = [
  { title: "名称", dataIndex: "name" },
  { title: "single_run", dataIndex: "singleRun" },
  { title: "下游输出", dataIndex: "passOutput" },
];

export function TasksView() {
  return (
    <>
      <PageHeader
        title="任务"
        description="Dag 列表占位。某个任务的画布在 /tasks/{id}/design。"
      />
      <StubNotice>
        列表没有接数据库。触发接口在 single_run 冲突时返回 409 和占用信息；pass_output_to_downstream 默认关闭。
      </StubNotice>
      <Space style={{ marginBottom: 12 }} wrap>
        <Button type="primary" disabled>
          新建任务
        </Button>
        <Link href="/tasks/demo/design" style={{ color: "#1f6b4a" }}>
          打开设计画布占位
        </Link>
      </Space>
      <Table
        columns={columns}
        dataSource={[]}
        pagination={false}
        locale={{ emptyText: "还没有任务" }}
      />
    </>
  );
}

"use client";

import { Table, Tabs } from "antd";
import type { TableColumnsType } from "antd";
import { PageHeader } from "@/components/PageHeader";
import { StubNotice } from "@/components/StubNotice";

const sourceColumns: TableColumnsType = [
  { title: "名称", dataIndex: "name" },
  { title: "JDBC URL", dataIndex: "jdbcUrl" },
  { title: "驱动", dataIndex: "driver" },
];

const hostColumns: TableColumnsType = [
  { title: "名称", dataIndex: "name" },
  { title: "主机", dataIndex: "hostname" },
  { title: "端口", dataIndex: "port" },
];

export function ConnectionsView() {
  return (
    <>
      <PageHeader
        title="连接"
        description="JDBC 数据源和 ssh/bash 主机的占位。密码与私钥不会写在这里。"
      />
      <StubNotice>连接还不能保存，也不会做连通性检查。</StubNotice>
      <Tabs
        items={[
          {
            key: "sources",
            label: "数据源",
            children: (
              <Table
                columns={sourceColumns}
                dataSource={[]}
                pagination={false}
                locale={{ emptyText: "还没有数据源" }}
              />
            ),
          },
          {
            key: "hosts",
            label: "主机",
            children: (
              <Table
                columns={hostColumns}
                dataSource={[]}
                pagination={false}
                locale={{ emptyText: "还没有主机" }}
              />
            ),
          },
        ]}
      />
    </>
  );
}

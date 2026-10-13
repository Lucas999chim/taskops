"use client";

import { ReloadOutlined } from "@ant-design/icons";
import { Alert, App, Button, Empty, Input, Space, Table, Tag, Typography } from "antd";
import type { TableColumnsType } from "antd";
import { useState } from "react";

type TaskRow = {
  id: string;
  name: string;
  status: string;
  lastRun: string;
  updatedAt: string;
};

const columns: TableColumnsType<TaskRow> = [
  {
    title: "名称",
    dataIndex: "name",
    render: (name: string, row) => (
      <div>
        <div style={{ color: "#111827", lineHeight: "22px" }}>{name}</div>
        <div style={{ color: "#9CA3AF", fontSize: 12, lineHeight: "20px" }}>{row.id}</div>
      </div>
    ),
  },
  {
    title: "状态",
    dataIndex: "status",
    render: (status: string) => <Tag>{status}</Tag>,
  },
  { title: "最近运行", dataIndex: "lastRun" },
  { title: "更新时间", dataIndex: "updatedAt" },
  {
    title: "操作",
    key: "actions",
    render: () => (
      <Space size={4}>
        <Button type="link" size="small" style={{ paddingInline: 0 }}>
          运行
        </Button>
        <Button type="link" size="small" disabled style={{ paddingInline: 0 }}>
          编辑
        </Button>
      </Space>
    ),
  },
];

export function TasksView() {
  const { message } = App.useApp();
  const [keyword, setKeyword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function refresh() {
    setError(null);
    setLoading(true);
    window.setTimeout(() => setLoading(false), 250);
  }

  return (
    <>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          marginBottom: 16,
        }}
      >
        <Typography.Title
          level={4}
          style={{ margin: 0, fontSize: 20, fontWeight: 600, lineHeight: "28px" }}
        >
          任务
        </Typography.Title>
        <Button type="primary" onClick={() => message.info("即将支持")}>
          新建任务
        </Button>
      </div>
      <Space style={{ marginBottom: 16 }} size={12}>
        <Input.Search
          allowClear
          placeholder="搜索任务"
          style={{ width: 280 }}
          value={keyword}
          onChange={(event) => setKeyword(event.target.value)}
          onSearch={refresh}
        />
        <Button icon={<ReloadOutlined />} onClick={refresh}>
          刷新
        </Button>
      </Space>
      {error ? (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 16 }}
          title="任务列表加载失败"
          description={error}
          action={
            <Button size="small" onClick={refresh}>
              重试
            </Button>
          }
        />
      ) : null}
      <div
        style={{
          background: "#FFFFFF",
          border: "1px solid #E5E7EB",
          borderRadius: 8,
          overflow: "hidden",
        }}
      >
        <Table<TaskRow>
          size="middle"
          rowKey="id"
          columns={columns}
          dataSource={[]}
          loading={loading}
          pagination={false}
          locale={{
            emptyText: (
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={
                  <div>
                    <div style={{ color: "#111827", lineHeight: "22px" }}>还没有任务</div>
                    <div style={{ color: "#6B7280", fontSize: 12, lineHeight: "20px" }}>
                      创建后可在此查看与触发运行
                    </div>
                  </div>
                }
              />
            ),
          }}
        />
      </div>
    </>
  );
}

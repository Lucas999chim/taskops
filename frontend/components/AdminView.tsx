"use client";

import { Forbidden } from "@/components/Forbidden";
import { HealthProbe } from "@/components/HealthProbe";
import { useSession } from "@/components/SessionGate";
import { apiFetch } from "@/lib/api";
import type { RoleName } from "@/lib/session";
import { App, Button, Input, Select, Space, Table, Typography } from "antd";
import type { TableColumnsType } from "antd";
import { useCallback, useEffect, useState, type ReactNode } from "react";

type RoleRow = {
  key: string;
  role: string;
  note: string;
};

type MappingRow = {
  id: number;
  ldap_group: string;
  role: RoleName;
};

const columns: TableColumnsType<RoleRow> = [
  { title: "角色", dataIndex: "role", width: 160 },
  { title: "说明", dataIndex: "note" },
];

const roles: RoleRow[] = [
  { key: "viewer", role: "viewer", note: "只读已发布任务，以及自己的运行、日志和审计。" },
  { key: "operator", role: "operator", note: "可以触发已发布任务，并取消自己的运行。" },
  {
    key: "developer",
    role: "developer",
    note: "由原来的 editor 改名。可以配置 DAG、数据源和主机并发布。不能管理别人的运行。",
  },
  { key: "admin", role: "admin", note: "可以管理角色映射，并取消别人的运行。审计仍然只追加。" },
];

const roleOptions = [
  { value: "viewer", label: "viewer" },
  { value: "operator", label: "operator" },
  { value: "developer", label: "developer" },
  { value: "admin", label: "admin" },
];

export function AdminView() {
  const { me, ready } = useSession();
  if (!ready) return null;
  if (!me || me.role !== "admin") return <Forbidden />;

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
          四个角色：viewer、operator、developer、admin。未映射的 LDAP 组默认拒绝。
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
      <Section title="LDAP 组映射">
        <RoleMappings />
      </Section>
      <Section title="本地管理员">
        <Typography.Paragraph style={{ margin: 0, padding: 16 }}>
          LOCAL_ADMIN_USERNAME 只记在配置里，不在 RoleName
          枚举中，也不在角色表里。密码在第一次启动时写入哈希，之后改环境变量不会重置。界面不能再创建一个本地紧急管理员。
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

function RoleMappings() {
  const { message } = App.useApp();
  const [rows, setRows] = useState<MappingRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [group, setGroup] = useState("");
  const [role, setRole] = useState<RoleName>("viewer");
  const [saving, setSaving] = useState(false);
  const [formKey, setFormKey] = useState(0);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await apiFetch("/role-mappings");
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok || !Array.isArray(body)) {
        setRows([]);
        setError(explain(body, response.status));
        return;
      }
      setRows(
        body.flatMap((item) => {
          if (!item || typeof item !== "object") return [];
          const record = item as Record<string, unknown>;
          if (typeof record.id !== "number" || typeof record.ldap_group !== "string") return [];
          if (
            record.role !== "viewer" &&
            record.role !== "operator" &&
            record.role !== "developer" &&
            record.role !== "admin"
          ) {
            return [];
          }
          return [{ id: record.id, ldap_group: record.ldap_group, role: record.role }];
        }),
      );
    } catch (cause: unknown) {
      setRows([]);
      setError(cause instanceof Error ? cause.message : "请求失败");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void load();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  async function createMapping() {
    const ldapGroup = group.trim();
    if (!ldapGroup) {
      message.error("请填写 LDAP 组");
      return;
    }
    setSaving(true);
    try {
      const response = await apiFetch("/role-mappings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ldap_group: ldapGroup, role }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(response.status === 409 ? "这个 LDAP 组已经有映射" : explain(body, response.status));
        return;
      }
      setGroup("");
      setRole("viewer");
      setFormKey((value) => value + 1);
      message.success("已添加角色映射");
      await load();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "请求失败");
    } finally {
      setSaving(false);
    }
  }

  async function removeMapping(id: number) {
    try {
      const response = await apiFetch(`/role-mappings/${id}`, { method: "DELETE" });
      if (!response.ok && response.status !== 204) {
        const body: unknown = await response.json().catch(() => null);
        message.error(explain(body, response.status));
        return;
      }
      message.success("已删除角色映射");
      await load();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "请求失败");
    }
  }

  const mappingColumns: TableColumnsType<MappingRow> = [
    { title: "LDAP 组", dataIndex: "ldap_group" },
    { title: "角色", dataIndex: "role", width: 160 },
    {
      title: "操作",
      key: "actions",
      width: 100,
      render: (_value: unknown, row) => (
        <Button type="link" danger size="small" style={{ paddingInline: 0 }} onClick={() => void removeMapping(row.id)}>
          删除
        </Button>
      ),
    },
  ];

  return (
    <div style={{ padding: 16 }}>
      <Space key={formKey} style={{ marginBottom: 12 }} wrap>
        <Input
          placeholder="LDAP 组"
          maxLength={512}
          value={group}
          onChange={(event) => setGroup(event.target.value)}
          style={{ width: 280 }}
        />
        <Select<RoleName>
          value={role}
          options={roleOptions}
          onChange={setRole}
          style={{ width: 160 }}
        />
        <Button type="primary" loading={saving} onClick={() => void createMapping()}>
          添加映射
        </Button>
      </Space>
      {error ? (
        <Typography.Paragraph type="danger" style={{ marginBottom: 12 }}>
          {error}
        </Typography.Paragraph>
      ) : null}
      <Table<MappingRow>
        size="middle"
        rowKey="id"
        columns={mappingColumns}
        dataSource={rows}
        loading={loading}
        pagination={false}
        locale={{ emptyText: "还没有 LDAP 组映射" }}
      />
    </div>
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

function explain(body: unknown, status: number): string {
  if (body && typeof body === "object" && "detail" in body && typeof body.detail === "string") {
    return body.detail;
  }
  return `请求失败（${status}）`;
}

"use client";

import { App, Button, Card, Form, Input, Typography } from "antd";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { apiFetch } from "@/lib/api";
import { saveSession } from "@/lib/session";

export function LoginForm() {
  const { message } = App.useApp();
  const router = useRouter();
  const [submitting, setSubmitting] = useState(false);

  async function onFinish(values: { username?: string; password?: string }) {
    const username = values.username?.trim() ?? "";
    const password = values.password ?? "";
    if (!username || !password) {
      message.error("请填写用户名和密码");
      return;
    }
    setSubmitting(true);
    try {
      const response = await apiFetch("/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username, password }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        const detail =
          body && typeof body === "object" && "detail" in body && typeof body.detail === "string"
            ? body.detail
            : "登录失败";
        message.error(detail === "invalid credentials" ? "用户名或密码不正确" : detail === "ldap group is not mapped" ? "这个 LDAP 组没有角色映射" : detail);
        return;
      }
      const token =
        body && typeof body === "object" && "token" in body && typeof body.token === "string"
          ? body.token
          : "";
      if (!token) {
        message.error("登录失败");
        return;
      }
      saveSession(token);
      router.push("/tasks");
      router.refresh();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "登录失败");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      style={{
        minHeight: "100vh",
        display: "grid",
        placeItems: "center",
        padding: 24,
        background: "#F9FAFB",
      }}
    >
      <Card style={{ width: "min(420px, 100%)" }} styles={{ body: { padding: 28 } }}>
        <Typography.Title level={3} style={{ marginTop: 0 }}>
          登录
        </Typography.Title>
        <Typography.Paragraph type="secondary">
          LDAP 用户按组映射到 viewer、operator、developer、admin。未映射的组不能登录。另有一个本地应急管理员。
        </Typography.Paragraph>
        <Form layout="vertical" requiredMark={false} onFinish={(values) => void onFinish(values)}>
          <Form.Item label="用户名" name="username">
            <Input autoComplete="username" placeholder="LDAP 用户或本地管理员" />
          </Form.Item>
          <Form.Item label="密码" name="password">
            <Input.Password autoComplete="current-password" />
          </Form.Item>
          <Button type="primary" htmlType="submit" block loading={submitting}>
            登录
          </Button>
        </Form>
      </Card>
    </div>
  );
}

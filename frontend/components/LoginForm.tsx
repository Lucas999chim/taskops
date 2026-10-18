"use client";

import { App, Button, Card, Form, Input, Typography } from "antd";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { apiFetch } from "@/lib/api";
import { saveSession } from "@/lib/session";

// Keys are the API's login error details. Unknown details are shown as sent.
const DENIAL_MESSAGES = new Map<string, string>([
  ["invalid credentials", "Username or password is incorrect"],
  ["ldap group is not mapped", "This LDAP group has no role mapping"],
  ["ldap user is not whitelisted", "This LDAP user is not on the login whitelist"],
]);

export function LoginForm() {
  const { message } = App.useApp();
  const router = useRouter();
  const [submitting, setSubmitting] = useState(false);

  async function onFinish(values: { username?: string; password?: string }) {
    const username = values.username?.trim() ?? "";
    const password = values.password ?? "";
    if (!username || !password) {
      message.error("Enter a username and password");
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
            : "Sign-in failed";
        message.error(DENIAL_MESSAGES.get(detail) ?? detail);
        return;
      }
      const token =
        body && typeof body === "object" && "token" in body && typeof body.token === "string"
          ? body.token
          : "";
      if (!token) {
        message.error("Sign-in failed");
        return;
      }
      saveSession(token);
      router.push("/tasks");
      router.refresh();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Sign-in failed");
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
          Sign in
        </Typography.Title>
        <Typography.Paragraph type="secondary">
          LDAP users must be on the login whitelist and are mapped by group to viewer, operator, developer, and admin. Unmapped groups cannot sign in. There is also one local break-glass admin.
        </Typography.Paragraph>
        <Form layout="vertical" requiredMark={false} onFinish={(values) => void onFinish(values)}>
          <Form.Item label="Username" name="username">
            <Input autoComplete="username" placeholder="LDAP user or local admin" />
          </Form.Item>
          <Form.Item label="Password" name="password">
            <Input.Password autoComplete="current-password" />
          </Form.Item>
          <Button type="primary" htmlType="submit" block loading={submitting}>
            Sign in
          </Button>
        </Form>
      </Card>
    </div>
  );
}

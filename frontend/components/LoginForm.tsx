"use client";

import { App, Button, Card, Form, Input, Typography, type InputRef } from "antd";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { apiFetch } from "@/lib/api";
import { saveSession } from "@/lib/session";

const DENIAL_MESSAGES = new Map<string, string>([
  ["invalid credentials", "Username or password is incorrect"],
  ["ldap group is not mapped", "This LDAP group has no role mapping"],
  ["ldap user is not whitelisted", "This LDAP user is not on the login whitelist"],
]);

const EMPTY_CREDENTIALS = "Enter a username and password";

export function LoginForm() {
  const { message } = App.useApp();
  const router = useRouter();
  const usernameRef = useRef<InputRef>(null);
  const passwordRef = useRef<InputRef>(null);
  const focusField = useRef<"username" | "password" | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [usernameError, setUsernameError] = useState(false);
  const [passwordError, setPasswordError] = useState(false);
  const [submitAttempt, setSubmitAttempt] = useState(0);

  useEffect(() => {
    if (submitAttempt === 0) return;
    if (focusField.current === "username") usernameRef.current?.focus();
    else if (focusField.current === "password") passwordRef.current?.focus();
  }, [submitAttempt]);

  async function onFinish(values: { username?: string; password?: string }) {
    const username = values.username?.trim() ?? "";
    const password = values.password ?? "";
    const usernameMissing = username === "";
    const passwordMissing = password === "";
    setUsernameError(usernameMissing);
    setPasswordError(passwordMissing);
    if (usernameMissing || passwordMissing) {
      focusField.current = usernameMissing ? "username" : "password";
      setSubmitAttempt((attempt) => attempt + 1);
      message.error(EMPTY_CREDENTIALS);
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
        <Form
          layout="vertical"
          requiredMark={false}
          noValidate
          onValuesChange={(changed: { username?: string; password?: string }) => {
            if ("username" in changed) setUsernameError(false);
            if ("password" in changed) setPasswordError(false);
          }}
          onFinish={(values) => void onFinish(values)}
        >
          <Form.Item
            label="Username"
            name="username"
            validateStatus={usernameError ? "error" : undefined}
            help={usernameError ? EMPTY_CREDENTIALS : undefined}
          >
            <Input
              ref={usernameRef}
              required
              aria-required
              aria-invalid={usernameError}
              autoComplete="username"
              placeholder="LDAP user or local admin"
              onBlur={(event) => {
                if (event.currentTarget.value.trim() === "") setUsernameError(true);
              }}
            />
          </Form.Item>
          <Form.Item
            label="Password"
            name="password"
            validateStatus={passwordError ? "error" : undefined}
            help={passwordError ? EMPTY_CREDENTIALS : undefined}
          >
            <Input.Password
              ref={passwordRef}
              required
              aria-required
              aria-invalid={passwordError}
              autoComplete="current-password"
              onBlur={(event) => {
                if (event.currentTarget.value === "") setPasswordError(true);
              }}
            />
          </Form.Item>
          <Button type="primary" htmlType="submit" block loading={submitting}>
            Sign in
          </Button>
        </Form>
      </Card>
    </div>
  );
}

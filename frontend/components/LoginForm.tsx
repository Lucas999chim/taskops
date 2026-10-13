"use client";

import { App, Button, Card, Form, Input, Typography } from "antd";
import { useRouter } from "next/navigation";

export function LoginForm() {
  const { message } = App.useApp();
  const router = useRouter();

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
          LDAP 和唯一本地管理员都还没接入。角色是 viewer、operator、developer、admin。
        </Typography.Paragraph>
        <Form
          layout="vertical"
          requiredMark={false}
          onFinish={() => {
            message.info("登录尚未接入。身份来源是 LDAP，另有一个本地管理员账号。");
          }}
        >
          <Form.Item label="用户名" name="username">
            <Input autoComplete="username" placeholder="LDAP 用户或本地管理员" />
          </Form.Item>
          <Form.Item label="密码" name="password">
            <Input.Password autoComplete="current-password" placeholder="不会发到任何接口" />
          </Form.Item>
          <Button type="primary" htmlType="submit" block>
            登录
          </Button>
        </Form>
        <Button type="link" style={{ paddingLeft: 0, marginTop: 8 }} onClick={() => router.push("/tasks")}>
          先看任务列表
        </Button>
      </Card>
    </div>
  );
}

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
        background: "#f4f7f5",
      }}
    >
      <Card style={{ width: "min(420px, 100%)" }} styles={{ body: { padding: 28 } }}>
        <Typography.Title level={3} style={{ marginTop: 0 }}>
          登录
        </Typography.Title>
        <Typography.Paragraph type="secondary">
          角色固定为 developer。登录未实现，提交表单不会签发身份。
        </Typography.Paragraph>
        <Form
          layout="vertical"
          requiredMark={false}
          onFinish={() => {
            message.info("登录未实现。当前产品角色固定为 developer。");
          }}
        >
          <Form.Item label="用户名" name="username">
            <Input autoComplete="username" placeholder="developer" />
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

"use client";

import { Result } from "antd";

export function Forbidden() {
  return <Result status="403" title="403" subTitle="当前角色不能打开这个页面。" />;
}

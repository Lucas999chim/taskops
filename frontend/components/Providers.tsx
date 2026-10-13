"use client";

import { App, ConfigProvider } from "antd";
import zhCN from "antd/locale/zh_CN";
import type { ReactNode } from "react";

export function Providers({ children }: { children: ReactNode }) {
  return (
    <ConfigProvider
      locale={zhCN}
      theme={{
        token: {
          colorPrimary: "#1f6b4a",
          colorInfo: "#1f6b4a",
          borderRadius: 6,
          fontFamily:
            '"Segoe UI", "PingFang SC", "Hiragino Sans GB", "Noto Sans SC", "Microsoft YaHei", sans-serif',
        },
        components: {
          Layout: {
            siderBg: "#10241c",
            headerBg: "#ffffff",
            bodyBg: "#f4f7f5",
          },
          Menu: {
            darkItemBg: "#10241c",
            darkSubMenuItemBg: "#10241c",
            darkItemSelectedBg: "#1f6b4a",
          },
        },
      }}
    >
      <App>{children}</App>
    </ConfigProvider>
  );
}

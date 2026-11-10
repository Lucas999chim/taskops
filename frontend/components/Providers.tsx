"use client";

import { App, ConfigProvider } from "antd";
import enUS from "antd/locale/en_US";
import type { ReactNode } from "react";

const FONT_FAMILY =
  '"Segoe UI", "PingFang SC", "Hiragino Sans GB", "Noto Sans SC", "Microsoft YaHei", sans-serif';
const FONT_FAMILY_CODE =
  'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace';

export function Providers({ children }: { children: ReactNode }) {
  return (
    <ConfigProvider
      locale={enUS}
      theme={{
        token: {
          colorPrimary: "#2563EB",
          colorPrimaryHover: "#3B82F6",
          colorPrimaryActive: "#1D4ED8",
          colorInfo: "#2563EB",
          colorSuccess: "#16A34A",
          colorWarning: "#D97706",
          colorError: "#DC2626",
          colorText: "#111827",
          colorTextSecondary: "#6B7280",
          colorTextTertiary: "#4B5563",
          colorBorder: "#E5E7EB",
          colorBorderSecondary: "#F3F4F6",
          colorBgLayout: "#F9FAFB",
          colorBgContainer: "#FFFFFF",
          colorLink: "#2563EB",
          borderRadius: 8,
          borderRadiusSM: 6,
          fontFamily: FONT_FAMILY,
          fontFamilyCode: FONT_FAMILY_CODE,
          fontSize: 14,
        },
        components: {
          Layout: {
            siderBg: "#FFFFFF",
            headerBg: "#FFFFFF",
            bodyBg: "#F9FAFB",
            headerHeight: 56,
          },
          Menu: {
            itemBg: "#FFFFFF",
            itemColor: "#374151",
            itemHoverBg: "#F3F4F6",
            itemHoverColor: "#111827",
            itemSelectedBg: "#EFF6FF",
            itemSelectedColor: "#2563EB",
            itemBorderRadius: 8,
            itemMarginInline: 8,
            activeBarWidth: 0,
          },
        },
      }}
    >
      {/* Message top is reduced by marginLG (24). 8 lands above the viewport. */}
      <App message={{ top: 48 }}>{children}</App>
    </ConfigProvider>
  );
}

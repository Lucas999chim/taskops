"use client";

import { App, ConfigProvider, theme as antdTheme } from "antd";
import enUS from "antd/locale/en_US";
import type { ReactNode } from "react";

import { useTheme } from "@/components/theme-provider";

const FONT_FAMILY =
  '"Inter", ui-sans-serif, system-ui, -apple-system, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Noto Sans SC", "Microsoft YaHei", sans-serif';
const FONT_FAMILY_CODE =
  '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace';

export function Providers({ children }: { children: ReactNode }) {
  const { resolvedTheme } = useTheme();
  const dark = resolvedTheme === "dark";

  return (
    <ConfigProvider
      locale={enUS}
      theme={{
        algorithm: dark ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm,
        token: {
          colorPrimary: dark ? "#3B82F6" : "#2563EB",
          colorPrimaryHover: dark ? "#60A5FA" : "#3B82F6",
          colorPrimaryActive: dark ? "#2563EB" : "#1D4ED8",
          colorInfo: dark ? "#3B82F6" : "#2563EB",
          colorSuccess: dark ? "#34D399" : "#16A34A",
          colorWarning: dark ? "#FBBF24" : "#D97706",
          colorError: dark ? "#F87171" : "#DC2626",
          colorText: dark ? "#FAFAFA" : "#09090B",
          colorTextSecondary: dark ? "#A1A1AA" : "#52525B",
          colorTextTertiary: dark ? "#71717A" : "#71717A",
          colorTextQuaternary: dark ? "#52525B" : "#A1A1AA",
          colorBorder: dark ? "rgba(255,255,255,0.10)" : "#E4E4E7",
          colorBorderSecondary: dark ? "rgba(255,255,255,0.06)" : "#F4F4F5",
          colorBgLayout: dark ? "#09090B" : "#F8F9FB",
          colorBgContainer: dark ? "#111115" : "#FFFFFF",
          colorBgElevated: dark ? "#18181D" : "#FFFFFF",
          colorFillTertiary: dark ? "rgba(255,255,255,0.04)" : "#F4F4F5",
          colorFillSecondary: dark ? "rgba(255,255,255,0.06)" : "#F4F4F5",
          colorLink: dark ? "#60A5FA" : "#2563EB",
          borderRadius: 8,
          borderRadiusSM: 6,
          fontFamily: FONT_FAMILY,
          fontFamilyCode: FONT_FAMILY_CODE,
          fontSize: 14,
        },
        components: {
          Layout: {
            siderBg: dark ? "#0C0C0F" : "#FFFFFF",
            headerBg: dark ? "#09090B" : "#FFFFFF",
            bodyBg: dark ? "#09090B" : "#F8F9FB",
            headerHeight: 56,
          },
          Menu: {
            itemBg: "transparent",
            itemColor: dark ? "#A1A1AA" : "#52525B",
            itemHoverBg: dark ? "#18181D" : "#F4F4F5",
            itemHoverColor: dark ? "#FAFAFA" : "#09090B",
            itemSelectedBg: dark ? "rgba(59,130,246,0.16)" : "#EFF6FF",
            itemSelectedColor: dark ? "#93C5FD" : "#2563EB",
            itemBorderRadius: 8,
            itemMarginInline: 8,
            activeBarWidth: 0,
          },
          Table: {
            headerBg: dark ? "#18181D" : "#F8F9FB",
            headerColor: dark ? "#A1A1AA" : "#52525B",
            rowHoverBg: dark ? "#18181D" : "#F8F9FB",
            borderColor: dark ? "rgba(255,255,255,0.08)" : "#E4E4E7",
          },
          Card: {
            colorBgContainer: dark ? "#111115" : "#FFFFFF",
          },
          Modal: {
            contentBg: dark ? "#111115" : "#FFFFFF",
            headerBg: dark ? "#111115" : "#FFFFFF",
          },
          Tabs: {
            itemColor: dark ? "#A1A1AA" : "#52525B",
            itemSelectedColor: dark ? "#FAFAFA" : "#09090B",
            inkBarColor: dark ? "#3B82F6" : "#2563EB",
          },
        },
      }}
    >
      {/* Message top is reduced by marginLG (24). 8 lands above the viewport. */}
      <App message={{ top: 48 }}>{children}</App>
    </ConfigProvider>
  );
}

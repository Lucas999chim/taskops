import type { Metadata } from "next";
import { AntdRegistry } from "@ant-design/nextjs-registry";
import { Providers } from "@/components/Providers";
import { THEME_BOOTSTRAP, ThemeProvider } from "@/components/theme-provider";
import "./globals.css";

export const metadata: Metadata = {
  title: {
    default: "Task Orchestrator",
    template: "%s · Task Orchestrator",
  },
  description:
    "Visual workflow orchestrator for building, scheduling, and observing task runs.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body>
        <script dangerouslySetInnerHTML={{ __html: THEME_BOOTSTRAP }} />
        <ThemeProvider>
          <AntdRegistry>
            <Providers>{children}</Providers>
          </AntdRegistry>
        </ThemeProvider>
      </body>
    </html>
  );
}

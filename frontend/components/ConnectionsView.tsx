"use client";

import { Forbidden } from "@/components/Forbidden";
import { PageHeader } from "@/components/PageHeader";
import { Button, Space, Tabs } from "@/components/ui/kit";
import { RefreshCw } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { ConnectionFormDrawer } from "@/components/connections/ConnectionFormDrawer";
import {
  HostsPanel,
  HttpPanel,
  SmtpPanel,
  SourcesPanel,
} from "@/components/connections/ConnectionTabPanels";
import {
  CONNECTION_TABS,
  type ConnectionTab,
} from "@/components/connections/connectionTypes";
import { useConnectionsController } from "@/components/connections/useConnectionsController";

export function ConnectionsView() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const requestedTab = searchParams.get("tab");
  const tab: ConnectionTab = CONNECTION_TABS.includes(
    requestedTab as (typeof CONNECTION_TABS)[number],
  )
    ? (requestedTab as ConnectionTab)
    : "sources";
  const controller = useConnectionsController();

  if (controller.ready && !controller.allowed) return <Forbidden />;

  return (
    <>
      <PageHeader
        title="Connections"
        description="JDBC data sources, SSH hosts, HTTP connections, and SMTP connections. Passwords and private keys are stored when you save a connection and are not shown again. Use Extra for timeout, SSL, and proxy on data sources and hosts."
        extra={
          <Space size={12}>
            <Button icon={<RefreshCw />} onClick={() => controller.refreshActive(tab)}>
              Refresh
            </Button>
          </Space>
        }
      />
      <Tabs
        activeKey={tab}
        onChange={(key) => {
          if (key === "sources" || key === "hosts" || key === "http" || key === "smtp") {
            router.replace(`/connections?tab=${key}`, { scroll: false });
          }
        }}
        items={[
          {
            key: "sources",
            label: "Data sources",
            children: <SourcesPanel controller={controller} />,
          },
          {
            key: "hosts",
            label: "Hosts",
            children: <HostsPanel controller={controller} />,
          },
          {
            key: "http",
            label: "HTTP connections",
            children: <HttpPanel controller={controller} />,
          },
          {
            key: "smtp",
            label: "SMTP",
            children: <SmtpPanel controller={controller} />,
          },
        ]}
      />
      <ConnectionFormDrawer controller={controller} />
    </>
  );
}

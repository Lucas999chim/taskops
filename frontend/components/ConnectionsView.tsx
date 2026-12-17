"use client";

import { Forbidden } from "@/components/Forbidden";
import { PageHeader } from "@/components/PageHeader";
import { Button, Space, Tabs } from "@/components/ui/kit";
import { RefreshCw } from "lucide-react";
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
import { useTabQuery } from "@/lib/useTabQuery";

export function ConnectionsView() {
  const [tab, selectTab] = useTabQuery<ConnectionTab>(CONNECTION_TABS, "sources");
  const controller = useConnectionsController();

  if (!controller.ready) return null;
  if (!controller.allowed) return <Forbidden />;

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
        keepMounted
        activeKey={tab}
        onChange={(key) => selectTab(key as ConnectionTab)}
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

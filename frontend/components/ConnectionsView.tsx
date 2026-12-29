"use client";

import { RefreshCw } from "lucide-react";

import { Forbidden } from "@/components/Forbidden";
import { PageHeader } from "@/components/PageHeader";
import { Button, Space } from "@/components/ui/kit";
import { ConnectionFormDrawer } from "@/components/connections/ConnectionFormDrawer";
import { UnifiedConnectionsPanel } from "@/components/connections/ConnectionTabPanels";
import { useConnectionsController } from "@/components/connections/useConnectionsController";

export function ConnectionsView() {
  const controller = useConnectionsController();

  if (!controller.ready) return null;
  if (!controller.allowed) return <Forbidden />;

  return (
    <>
      <PageHeader
        title="Connections"
        extra={
          <Space size={12}>
            <Button icon={<RefreshCw />} onClick={() => controller.refreshAll()}>
              Refresh
            </Button>
          </Space>
        }
      />
      <UnifiedConnectionsPanel controller={controller} />
      <ConnectionFormDrawer controller={controller} />
    </>
  );
}

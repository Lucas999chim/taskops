"use client";

import { RefreshCw } from "lucide-react";

import { Forbidden } from "@/components/Forbidden";
import { PageHeader } from "@/components/PageHeader";
import { Button, Space } from "@/components/ui/kit";
import { ConnectionFormDrawer } from "@/components/connections/ConnectionFormDrawer";
import { UnifiedConnectionsPanel } from "@/components/connections/ConnectionTabPanels";
import {
  CONNECTION_FILTERS,
  CONNECTION_FILTER_ALIASES,
  type ConnectionFilter,
} from "@/components/connections/connectionTypes";
import { useConnectionsController } from "@/components/connections/useConnectionsController";
import { useTabQuery } from "@/lib/useTabQuery";

export function ConnectionsView() {
  const [filter, selectFilter] = useTabQuery<ConnectionFilter>(
    CONNECTION_FILTERS,
    "all",
    CONNECTION_FILTER_ALIASES,
  );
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
      <UnifiedConnectionsPanel
        controller={controller}
        filter={filter}
        onFilterChange={selectFilter}
      />
      <ConnectionFormDrawer controller={controller} />
    </>
  );
}

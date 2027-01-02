"use client";

import { Button, Dropdown, Popconfirm, Select, Tag } from "@/components/ui/kit";
import type { MenuProps } from "@/components/ui/kit";
import { ChevronDown, PlayCircle, Settings } from "lucide-react";
import { PageHeader } from "@/components/PageHeader";
import { versionOptionLabel } from "@/lib/activeVersion";
import {
  CANVAS_VERSION,
  designDescription,
  type VersionChoice,
  type VersionRow,
} from "./designHelpers";

export function DesignToolbar({
  embedded,
  taskName,
  loading,
  version,
  hasError,
  dirty,
  versionChoice,
  versions,
  readOnly,
  savingDraft,
  archiveTarget,
  canPublish,
  canTriggerTask,
  archivingId,
  debugging,
  drying,
  triggering,
  archivedView,
  publishing,
  activeLive,
  onSelectDraft,
  onSelectVersion,
  onSaveDraft,
  onArchiveVersion,
  onOpenSettings,
  onDebugRun,
  onDryRun,
  onRunPublished,
  onOpenPublishModal,
}: {
  embedded: boolean;
  taskName: string;
  loading: boolean;
  version: number | null;
  hasError: boolean;
  dirty: boolean;
  versionChoice: VersionChoice;
  versions: VersionRow[];
  readOnly: boolean;
  savingDraft: boolean;
  archiveTarget: VersionRow | null;
  canPublish: boolean;
  canTriggerTask: boolean;
  archivingId: number | null;
  debugging: boolean;
  drying: boolean;
  triggering: boolean;
  archivedView: boolean;
  publishing: boolean;
  activeLive: VersionRow | null;
  onSelectDraft: () => void;
  onSelectVersion: (row: VersionRow) => void;
  onSaveDraft: () => void;
  onArchiveVersion: (row: VersionRow) => Promise<void>;
  onOpenSettings: () => void;
  onDebugRun: () => void;
  onDryRun: () => void;
  onRunPublished: (row: VersionRow | null) => void;
  onOpenPublishModal: () => void;
}) {
  const runMenuItems: MenuProps["items"] = [
    {
      key: "test-draft",
      label: "Test Draft (unsaved)",
      description: archivedView
        ? "Archived versions are read-only"
        : versionChoice !== CANVAS_VERSION
          ? "Switch back to Draft to test the draft"
          : undefined,
      disabled: archivedView || versionChoice !== CANVAS_VERSION,
      onClick: onDebugRun,
    },
    {
      key: "dry-run",
      label: "Dry Run (no-op)",
      description: archivedView ? "Archived versions are read-only" : undefined,
      disabled: archivedView,
      onClick: onDryRun,
    },
    { type: "divider" },
    ...(canTriggerTask
      ? [
          {
            key: "run-published",
            label: activeLive ? `Run Published v${activeLive.version}` : "Run Published (none yet)",
            description: archivedView
              ? "Archived versions cannot be run"
              : !activeLive
                ? "Publish a version first"
                : dirty
                  ? "Save or publish unsaved edits first"
                  : undefined,
            disabled: !activeLive || dirty || archivedView,
            onClick: () => onRunPublished(activeLive),
          },
        ]
      : []),
  ];

  return (
    <PageHeader
      className={embedded ? "design-page-header design-page-header--embedded" : "design-page-header"}
      title={taskName || "Design"}
      tags={<Tag>Design</Tag>}
      description={designDescription(loading, version, hasError, dirty)}
      extra={
        <div className="design-toolbar">
          <span className="design-target-label">Version</span>
          <div className="design-version-select">
            <Select<VersionChoice>
              aria-label="Version"
              loading={loading}
              style={{ width: "100%" }}
              value={versionChoice}
              onChange={(value) => {
                if (value === CANVAS_VERSION) {
                  onSelectDraft();
                  return;
                }
                if (dirty) return;
                const row = versions.find((item) => item.id === value);
                if (!row) return;
                onSelectVersion(row);
              }}
              options={[
                { value: CANVAS_VERSION, label: "Draft (editable)" },
                ...versions.map((row) => ({
                  value: row.id,
                  label: versionOptionLabel(row),
                  disabled: dirty,
                  description: dirty ? "Save or publish draft to switch versions" : undefined,
                })),
              ]}
            />
          </div>
          {dirty ? <Tag color="orange">Unsaved</Tag> : null}
          {!readOnly ? (
            <Button loading={savingDraft} onClick={onSaveDraft}>
              Save draft
            </Button>
          ) : null}
          {archiveTarget && canPublish ? (
            <Popconfirm
              title={`Archive v${archiveTarget.version}`}
              description="After archive, this version stays in the list as read-only and cannot be selected to run. Existing runs can still be viewed, and archive cannot be undone."
              okText="Archive"
              cancelText="Cancel"
              okButtonProps={{ danger: true }}
              onConfirm={() => onArchiveVersion(archiveTarget)}
            >
              <Button danger loading={archivingId === archiveTarget.id}>
                Archive
              </Button>
            </Popconfirm>
          ) : null}
          <Button
            aria-label="Task settings"
            icon={<Settings />}
            disabled={loading}
            onClick={onOpenSettings}
          >
            Settings
          </Button>
          <Dropdown menu={{ items: runMenuItems }} trigger={["click"]}>
            <Button
              aria-label="Run options"
              icon={<PlayCircle />}
              loading={debugging || drying || triggering}
            >
              Run <ChevronDown />
            </Button>
          </Dropdown>
          {!archivedView && canPublish ? (
            <Button type="primary" loading={publishing} onClick={onOpenPublishModal}>
              Publish version
            </Button>
          ) : null}
        </div>
      }
    />
  );
}

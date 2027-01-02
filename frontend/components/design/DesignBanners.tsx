"use client";

import { Alert, Button, Space } from "@/components/ui/kit";
import { DesignLeaseBanner, type useDesignLease } from "@/components/DesignLease";
import type { PublishNotice, VersionRow } from "./designHelpers";

export function DesignBanners({
  lease,
  viewingRow,
  canPublish,
  activatingId,
  onBackToDraft,
  onActivateVersion,
  onRestoreVersionToDraft,
  publishNotice,
  dirty,
  noticeIsActive,
  publishedNoticeRow,
  canTriggerTask,
  triggering,
  onDismissPublishNotice,
  onRunPublished,
  onOpenTask,
  error,
  onRetryLoad,
}: {
  lease: ReturnType<typeof useDesignLease>;
  viewingRow: VersionRow | null;
  canPublish: boolean;
  activatingId: number | null;
  onBackToDraft: () => void;
  onActivateVersion: (row: VersionRow) => void;
  onRestoreVersionToDraft: (row: VersionRow) => void;
  publishNotice: PublishNotice | null | false;
  dirty: boolean;
  noticeIsActive: boolean;
  publishedNoticeRow: VersionRow | null;
  canTriggerTask: boolean;
  triggering: boolean;
  onDismissPublishNotice: () => void;
  onRunPublished: (row: VersionRow | null) => void;
  onOpenTask: () => void;
  error: string | null;
  onRetryLoad: () => void;
}) {
  return (
    <>
      <DesignLeaseBanner lease={lease} />
      {viewingRow ? (
        <Alert
          type="warning"
          showIcon
          className="read-only-banner"
          style={{ marginBottom: 12 }}
          title={`Viewing v${viewingRow.version}${viewingRow.archived ? " (archived)" : ""} (Read-only)`}
          description={
            viewingRow.archived
              ? "This version is archived. The canvas is locked. Go back to the draft to keep editing."
              : "This is a published snapshot. The canvas is locked. Go back to the draft to keep editing."
          }
          action={
            <Space>
              <Button size="small" onClick={onBackToDraft}>
                Back to Draft
              </Button>
              {!viewingRow.archived && viewingRow.is_active !== true && canPublish ? (
                <Button
                  size="small"
                  type="primary"
                  loading={activatingId === viewingRow.id}
                  disabled={activatingId !== null}
                  onClick={() => onActivateVersion(viewingRow)}
                >
                  Set as active version
                </Button>
              ) : null}
              <Button
                size="small"
                type="primary"
                disabled={!lease.editable}
                onClick={() => onRestoreVersionToDraft(viewingRow)}
              >
                Restore to Draft
              </Button>
            </Space>
          }
        />
      ) : null}
      {publishNotice !== false && !dirty ? (
        <Alert
          type="success"
          showIcon
          closable={{ onClose: onDismissPublishNotice }}
          style={{ marginBottom: 12 }}
          title={
            publishNotice === null
              ? "Version published"
              : `Published v${publishNotice.version}`
          }
          description={
            noticeIsActive
              ? "The task now runs this snapshot. Save any further draft edits separately."
              : `Published v${publishNotice && publishNotice !== null ? publishNotice.version : ""} without changing the active version.`
          }
          action={
            <Space>
              {canTriggerTask ? (
                <Button
                  size="small"
                  type="primary"
                  disabled={publishedNoticeRow === null || triggering}
                  onClick={() => onRunPublished(publishedNoticeRow)}
                >
                  {publishNotice === null
                    ? "Run now"
                    : `Run v${publishNotice.version} now`}
                </Button>
              ) : null}
              <Button size="small" onClick={onOpenTask}>
                Open task
              </Button>
            </Space>
          }
        />
      ) : null}
      {error ? (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 12 }}
          title="Could not load the canvas"
          description={error}
          action={
            <Button size="small" onClick={onRetryLoad}>
              Retry
            </Button>
          }
        />
      ) : null}
    </>
  );
}

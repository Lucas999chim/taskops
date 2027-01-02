"use client";

import { Checkbox, Modal } from "@/components/ui/kit";
import type { VersionRow } from "./designHelpers";

export function DesignPublishModal({
  open,
  nextPublishNumber,
  activeLive,
  firstPublish,
  publishSetActive,
  publishing,
  onSetActiveChange,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  nextPublishNumber: number;
  activeLive: VersionRow | null;
  firstPublish: boolean;
  publishSetActive: boolean;
  publishing: boolean;
  onSetActiveChange: (checked: boolean) => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Modal
      title={`Publish v${nextPublishNumber}`}
      open={open}
      onCancel={onCancel}
      okText={`Publish v${nextPublishNumber}`}
      cancelText="Cancel"
      confirmLoading={publishing}
      cancelButtonProps={{ disabled: publishing }}
      onOk={onConfirm}
    >
      <div className="flex flex-col gap-3">
        <p className="m-0 text-sm text-foreground">
          {activeLive
            ? `v${activeLive.version} is the current active version. Schedules and runners execute the active version.`
            : "No active version yet. The first published version becomes active automatically."}
        </p>
        <Checkbox
          checked={firstPublish ? true : publishSetActive}
          disabled={firstPublish || publishing}
          onChange={(event) => onSetActiveChange(event.target.checked)}
        >
          Set as active version (used by schedules and runners)
        </Checkbox>
        {!firstPublish ? (
          <p className="m-0 text-xs text-fg-muted">
            Uncheck to publish v{nextPublishNumber} without changing the active version v
            {activeLive?.version}.
          </p>
        ) : null}
      </div>
    </Modal>
  );
}

"use client";

import { KeyRound } from "lucide-react";
import { FailureAlertsSettings } from "@/components/FailureAlertsSettings";
import { ScheduleSettings } from "@/components/ScheduleSettings";
import { Alert, Button, Drawer, Input, InputNumber, Modal, Select, Tabs, Tag } from "@/components/ui/kit";
import { designFolderHint, designFolderOptions } from "@/lib/editorAccess";
import type { TaskPermission } from "@/lib/session";
import type {
  FolderOption,
  PendingSettingsAction,
  SettingsTab,
  VersionRow,
} from "./designHelpers";

export function DesignTaskSettingsModal({
  dagId,
  embedded,
  open,
  tab,
  onTabChange,
  onClose,
  onSave,
  savingSettings,
  loading,
  permissions,
  onManageAccess,
  taskName,
  onTaskNameChange,
  taskDescription,
  onTaskDescriptionChange,
  folderId,
  onFolderIdChange,
  folders,
  isAdmin,
  concurrency,
  onConcurrencyChange,
  generalSettingsDirty,
  scheduleDirty,
  onScheduleDirtyChange,
  alertsDirty,
  onAlertsDirtyChange,
  activeLive,
  allowed,
  onTaskUpdated,
  pendingSettingsAction,
  onCancelDiscard,
  onConfirmDiscard,
}: {
  dagId: string;
  embedded: boolean;
  open: boolean;
  tab: SettingsTab;
  onTabChange: (next: SettingsTab) => void;
  onClose: () => void;
  onSave: () => void;
  savingSettings: boolean;
  loading: boolean;
  permissions: TaskPermission[] | null;
  onManageAccess: () => void;
  taskName: string;
  onTaskNameChange: (value: string) => void;
  taskDescription: string;
  onTaskDescriptionChange: (value: string) => void;
  folderId: number | null;
  onFolderIdChange: (value: number | null) => void;
  folders: FolderOption[];
  isAdmin: boolean;
  concurrency: number;
  onConcurrencyChange: (value: number) => void;
  generalSettingsDirty: boolean;
  scheduleDirty: boolean;
  onScheduleDirtyChange: (dirty: boolean) => void;
  alertsDirty: boolean;
  onAlertsDirtyChange: (dirty: boolean) => void;
  activeLive: VersionRow | null;
  allowed: boolean;
  onTaskUpdated?: () => void;
  pendingSettingsAction: PendingSettingsAction | null;
  onCancelDiscard: () => void;
  onConfirmDiscard: () => void;
}) {
  const folderSelection = designFolderOptions(folders, folderId, isAdmin);

  return (
    <>
      <Drawer
        title="Task settings"
        open={open}
        onClose={onClose}
        width={480}
        footer={
          tab === "general" ? (
            <div className="settings-drawer__footer">
              <Button onClick={onClose}>Cancel</Button>
              <Button type="primary" loading={savingSettings} onClick={onSave}>
                Save settings
              </Button>
            </div>
          ) : (
            <div className="settings-drawer__footer">
              <Button onClick={onClose}>Cancel</Button>
            </div>
          )
        }
      >
        <div className="settings-drawer">
          <Tabs
            activeKey={tab}
            onChange={(key) => onTabChange(key as SettingsTab)}
            items={[
              {
                key: "general",
                label: (
                  <span className="inline-flex items-center gap-1.5">
                    General
                    {generalSettingsDirty ? <Tag color="orange">Unsaved</Tag> : null}
                  </span>
                ),
                children: (
                  <div className="settings-drawer">
                    {!embedded && permissions?.includes("task.manage_access") ? (
                      <Button icon={<KeyRound />} onClick={onManageAccess}>
                        Manage task access
                      </Button>
                    ) : null}
                    <label className="inspector-field">
                      <span className="inspector-label">Task name</span>
                      <Input
                        value={taskName}
                        onChange={(event) => onTaskNameChange(event.target.value)}
                      />
                    </label>
                    <label className="inspector-field">
                      <span className="inspector-label">Description</span>
                      <Input.TextArea
                        value={taskDescription}
                        autoSize={{ minRows: 2, maxRows: 5 }}
                        onChange={(event) => onTaskDescriptionChange(event.target.value)}
                      />
                    </label>
                    <label className="inspector-field">
                      <span className="inspector-label">Folder</span>
                      <Select<string>
                        aria-label="Folder"
                        loading={loading}
                        style={{ width: "100%" }}
                        value={folderId === null ? "" : String(folderId)}
                        onChange={(value) =>
                          onFolderIdChange(
                            value === undefined || value === "" ? null : Number(value),
                          )
                        }
                        options={folderSelection.options}
                      />
                      <span className="inspector-hint">{designFolderHint(folderSelection)}</span>
                    </label>
                    <label className="inspector-field">
                      <span className="inspector-label">Concurrency</span>
                      <InputNumber
                        min={1}
                        precision={0}
                        value={concurrency}
                        onChange={(value) =>
                          onConcurrencyChange(typeof value === "number" ? value : 1)
                        }
                        style={{ width: "100%" }}
                      />
                      <span className="inspector-hint">
                        Maximum simultaneous formal runs. Debug, dry runs, and single-node tests
                        do not count.
                      </span>
                    </label>
                  </div>
                ),
              },
              {
                key: "schedule",
                label: (
                  <span className="inline-flex items-center gap-1.5">
                    Schedule
                    {scheduleDirty ? <Tag color="orange">Unsaved</Tag> : null}
                  </span>
                ),
                children: activeLive ? (
                  <ScheduleSettings
                    taskId={dagId}
                    published
                    allowConfigure
                    onDirtyChange={onScheduleDirtyChange}
                  />
                ) : (
                  <Alert
                    type="info"
                    showIcon
                    title="Schedule needs a published version"
                    description="Publish a version first, then the schedule becomes available here and on the task page."
                  />
                ),
              },
              {
                key: "alerts",
                label: (
                  <span className="inline-flex items-center gap-1.5">
                    Failure Alerts
                    {alertsDirty ? <Tag color="orange">Unsaved</Tag> : null}
                  </span>
                ),
                children: (
                  <FailureAlertsSettings
                    taskId={dagId}
                    allowConfigure={allowed}
                    onDirtyChange={onAlertsDirtyChange}
                    onSaved={() => onTaskUpdated?.()}
                  />
                ),
              },
            ]}
          />
        </div>
      </Drawer>

      <Modal
        title="Discard unsaved changes?"
        open={pendingSettingsAction !== null}
        onCancel={onCancelDiscard}
        okText="Discard changes"
        cancelText="Keep editing"
        okButtonProps={{ danger: true }}
        onOk={onConfirmDiscard}
      >
        {pendingSettingsAction?.from === "schedule"
          ? "The schedule has unsaved changes. Switching tabs or closing settings will discard them."
          : pendingSettingsAction?.from === "alerts"
            ? "Failure alert settings have unsaved changes. Switching tabs or closing settings will discard them."
            : "Task settings have unsaved changes. Switching tabs or closing settings will discard them."}
      </Modal>
    </>
  );
}

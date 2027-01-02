"use client";

import { useCallback, useEffect, useState } from "react";
import type { App } from "@/components/ui/kit";
import { apiFetch } from "@/lib/api";
import {
  explain,
  parseSavedTaskSettings,
  type FolderOption,
  type PendingSettingsAction,
  type SettingsBaseline,
  type SettingsTab,
} from "./designHelpers";

export function useDesignSettings({
  dagId,
  message,
  onTaskUpdated,
  onOpenAccess,
}: {
  dagId: string;
  message: ReturnType<typeof App.useApp>["message"];
  onTaskUpdated?: () => void;
  onOpenAccess: () => void;
}) {
  const [taskName, setTaskName] = useState("");
  const [taskDescription, setTaskDescription] = useState("");
  const [concurrency, setConcurrency] = useState(1);
  const [folderId, setFolderId] = useState<number | null>(null);
  const [folders, setFolders] = useState<FolderOption[]>([]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("general");
  const [settingsBaseline, setSettingsBaseline] = useState<SettingsBaseline>({
    name: "",
    description: "",
    concurrency: 1,
    folderId: null,
  });
  const [scheduleDirty, setScheduleDirty] = useState(false);
  const [alertsDirty, setAlertsDirty] = useState(false);
  const [pendingSettingsAction, setPendingSettingsAction] = useState<PendingSettingsAction | null>(
    null,
  );
  const [savingSettings, setSavingSettings] = useState(false);

  const generalSettingsDirty =
    taskName !== settingsBaseline.name ||
    taskDescription !== settingsBaseline.description ||
    concurrency !== settingsBaseline.concurrency ||
    folderId !== settingsBaseline.folderId;

  // Deep links (#schedule, #failure-alerts) open the matching Task settings
  // tab. Hydration keeps the server's false state, so read the hash once the
  // page is interactive and follow later hash changes from the task menu.
  useEffect(() => {
    const openFromHash = () => {
      if (window.location.hash === "#schedule") {
        setSettingsTab("schedule");
        setSettingsOpen(true);
      } else if (window.location.hash === "#failure-alerts") {
        setSettingsTab("alerts");
        setSettingsOpen(true);
      }
    };
    openFromHash();
    window.addEventListener("hashchange", openFromHash);
    return () => window.removeEventListener("hashchange", openFromHash);
  }, []);

  const applyLoadedTaskSettings = useCallback((loaded: SettingsBaseline) => {
    setTaskName(loaded.name);
    setTaskDescription(loaded.description);
    setConcurrency(loaded.concurrency);
    setFolderId(loaded.folderId);
    setSettingsBaseline(loaded);
  }, []);

  const applyFolders = useCallback((folderBody: unknown) => {
    if (!Array.isArray(folderBody)) return;
    setFolders(
      folderBody
        .filter(
          (row): row is { id: number; name: string; can_create_task?: boolean } =>
            Boolean(row) &&
            typeof (row as { id?: unknown }).id === "number" &&
            typeof (row as { name?: unknown }).name === "string",
        )
        .map((row) => ({
          id: row.id,
          name: row.name,
          can_create_task: (row as { can_create_task?: unknown }).can_create_task === true,
        })),
    );
  }, []);

  const settingsTabDirty = (tab: SettingsTab): boolean => {
    if (tab === "general") return generalSettingsDirty;
    if (tab === "schedule") return scheduleDirty;
    return alertsDirty;
  };

  const openSettings = () => {
    setSettingsTab("general");
    setScheduleDirty(false);
    setAlertsDirty(false);
    setPendingSettingsAction(null);
    setSettingsOpen(true);
  };

  const resetGeneralSettings = () => {
    setTaskName(settingsBaseline.name);
    setTaskDescription(settingsBaseline.description);
    setConcurrency(settingsBaseline.concurrency);
    setFolderId(settingsBaseline.folderId);
  };

  const closeSettings = () => {
    setSettingsOpen(false);
    setPendingSettingsAction(null);
    setScheduleDirty(false);
    setAlertsDirty(false);
  };

  const requestCloseSettings = () => {
    if (settingsTabDirty(settingsTab)) {
      setPendingSettingsAction({ kind: "close", from: settingsTab });
      return;
    }
    closeSettings();
  };

  const requestSettingsTab = (next: SettingsTab) => {
    if (next === settingsTab) return;
    if (settingsTabDirty(settingsTab)) {
      setPendingSettingsAction({ kind: "switch", from: settingsTab, tab: next });
      return;
    }
    if (next !== "schedule") setScheduleDirty(false);
    if (next !== "alerts") setAlertsDirty(false);
    setSettingsTab(next);
  };

  const requestManageAccess = () => {
    if (settingsTabDirty(settingsTab)) {
      setPendingSettingsAction({ kind: "access", from: settingsTab });
      return;
    }
    setSettingsOpen(false);
    setScheduleDirty(false);
    setAlertsDirty(false);
    onOpenAccess();
  };

  const confirmDiscardSettings = () => {
    const action = pendingSettingsAction;
    if (!action) return;
    setPendingSettingsAction(null);
    if (action.from === "general") resetGeneralSettings();
    else if (action.from === "schedule") setScheduleDirty(false);
    else setAlertsDirty(false);
    if (action.kind === "close") {
      closeSettings();
      return;
    }
    if (action.kind === "access") {
      closeSettings();
      onOpenAccess();
      return;
    }
    if (action.tab !== "schedule") setScheduleDirty(false);
    if (action.tab !== "alerts") setAlertsDirty(false);
    setSettingsTab(action.tab);
  };

  const saveTaskSettings = async () => {
    if (!Number.isInteger(concurrency) || concurrency < 1) {
      message.error("Concurrency must be a whole number of at least 1");
      return;
    }
    setSavingSettings(true);
    try {
      const response = await apiFetch(`/dags/${dagId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: taskName.trim() || undefined,
          description: taskDescription.trim() || null,
          concurrency,
          folder_id: folderId,
        }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        message.error(explain(body, response.status));
        return;
      }
      const saved = parseSavedTaskSettings(body, {
        name: taskName.trim() || settingsBaseline.name,
        description: taskDescription.trim(),
        concurrency,
        folderId,
      });
      setTaskName(saved.name);
      setTaskDescription(saved.description);
      setConcurrency(saved.concurrency);
      setFolderId(saved.folderId);
      setSettingsBaseline(saved);
      closeSettings();
      message.success("Task settings saved");
      onTaskUpdated?.();
    } catch (cause: unknown) {
      message.error(cause instanceof Error ? cause.message : "Request failed");
    } finally {
      setSavingSettings(false);
    }
  };

  return {
    taskName,
    taskDescription,
    concurrency,
    folderId,
    folders,
    settingsOpen,
    settingsTab,
    generalSettingsDirty,
    scheduleDirty,
    alertsDirty,
    pendingSettingsAction,
    savingSettings,
    setTaskName,
    setTaskDescription,
    setConcurrency,
    setFolderId,
    setScheduleDirty,
    setAlertsDirty,
    setPendingSettingsAction,
    applyLoadedTaskSettings,
    applyFolders,
    openSettings,
    requestCloseSettings,
    requestSettingsTab,
    requestManageAccess,
    confirmDiscardSettings,
    saveTaskSettings,
  };
}

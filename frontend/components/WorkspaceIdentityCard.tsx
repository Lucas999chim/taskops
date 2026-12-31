"use client";

import { useState } from "react";

import { BrandMark } from "@/components/BrandMark";
import { App, Button, Input, Typography } from "@/components/ui/kit";
import { Label } from "@/components/ui/label";
import { apiFetch } from "@/lib/api";
import { cn } from "@/lib/utils";
import {
  DEFAULT_WORKSPACE_NAME,
  DEFAULT_WORKSPACE_TAGLINE,
  WORKSPACE_NAME_MAX_LENGTH,
  WORKSPACE_TAGLINE_MAX_LENGTH,
  announceAppearance,
  cleanWorkspaceText,
  resolveWorkspaceName,
  resolveWorkspaceTagline,
} from "@/lib/appearance";
import { useBrandIconVersion } from "@/lib/brandIcon";
import { useSystemEnv } from "@/lib/envBadge";

function explain(body: unknown, status: number): string {
  if (body && typeof body === "object" && "detail" in body) {
    const detail = (body as { detail?: unknown }).detail;
    if (typeof detail === "string" && detail.trim() !== "") return detail;
  }
  return `Request failed (${status})`;
}

export function WorkspaceIdentityCard({ embedded = false }: { embedded?: boolean } = {}) {
  const { message } = App.useApp();
  const env = useSystemEnv();
  const iconVersion = useBrandIconVersion(env?.brand_icon_version ?? null);
  const serverName = resolveWorkspaceName(env?.workspace_name);
  const serverTagline =
    env && "workspace_tagline" in env
      ? resolveWorkspaceTagline(env.workspace_tagline)
      : DEFAULT_WORKSPACE_TAGLINE;

  const [draft, setDraft] = useState({
    sourceName: serverName,
    sourceTagline: serverTagline,
    name: serverName,
    tagline: serverTagline,
  });
  if (draft.sourceName !== serverName || draft.sourceTagline !== serverTagline) {
    setDraft({
      sourceName: serverName,
      sourceTagline: serverTagline,
      name: serverName,
      tagline: serverTagline,
    });
  }
  const name = draft.sourceName === serverName ? draft.name : serverName;
  const tagline = draft.sourceTagline === serverTagline ? draft.tagline : serverTagline;
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const busy = saving || resetting;
  const cleanedName = cleanWorkspaceText(name, WORKSPACE_NAME_MAX_LENGTH);
  const cleanedTagline = cleanWorkspaceText(tagline, WORKSPACE_TAGLINE_MAX_LENGTH);
  const dirty = cleanedName !== serverName || cleanedTagline !== serverTagline;
  const isDefault =
    serverName === DEFAULT_WORKSPACE_NAME &&
    serverTagline === DEFAULT_WORKSPACE_TAGLINE &&
    !dirty;

  async function save(nextName: string, nextTagline: string, isReset: boolean) {
    if (busy) return;
    const payloadName = cleanWorkspaceText(nextName, WORKSPACE_NAME_MAX_LENGTH);
    const payloadTagline = cleanWorkspaceText(nextTagline, WORKSPACE_TAGLINE_MAX_LENGTH);
    if (!payloadName) {
      setError("Workspace name is required.");
      return;
    }
    if (isReset) setResetting(true);
    else setSaving(true);
    setError(null);
    try {
      const response = await apiFetch("/admin/settings/appearance", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workspace_name: payloadName,
          workspace_tagline: payloadTagline,
        }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        const detail = explain(body, response.status);
        setError(detail);
        message.error(detail);
        return;
      }
      const record = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
      const saved = {
        workspace_name: resolveWorkspaceName(record.workspace_name ?? payloadName),
        workspace_tagline:
          "workspace_tagline" in record
            ? resolveWorkspaceTagline(record.workspace_tagline)
            : payloadTagline,
      };
      setDraft({
        sourceName: serverName,
        sourceTagline: serverTagline,
        name: saved.workspace_name,
        tagline: saved.workspace_tagline,
      });
      announceAppearance(saved);
      message.success(isReset ? "Workspace identity reset to defaults" : "Workspace identity saved");
    } catch (cause: unknown) {
      const detail = cause instanceof Error ? cause.message : "Request failed";
      setError(detail);
      message.error(detail);
    } finally {
      setSaving(false);
      setResetting(false);
    }
  }

  const previewName = cleanedName || DEFAULT_WORKSPACE_NAME;
  const previewTagline = cleanedTagline;

  return (
    <section
      data-testid="workspace-identity-card"
      className={cn(
        "p-4",
        embedded
          ? "border-t border-border first:border-t-0"
          : "rounded-lg border border-border bg-card",
      )}
    >
      <div className="min-w-0 max-w-2xl">
        <Typography.Title level={5} className="m-0 text-base">
          Workspace Identity
        </Typography.Title>
        <Typography.Paragraph type="secondary" className="mt-1 mb-0 text-sm">
          Customize the workspace name and tagline shown in the header, sign-in page, and browser
          tab title. Changes apply immediately for all users.
        </Typography.Paragraph>
      </div>

      <div className="mt-4 grid gap-6 lg:grid-cols-[minmax(0,1fr)_280px]">
        <form
          className="flex max-w-xl flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            void save(name, tagline, false);
          }}
        >
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor="workspace-name">Workspace name</Label>
              <span className="text-[11px] tabular-nums text-fg-muted">
                {name.length} / {WORKSPACE_NAME_MAX_LENGTH}
              </span>
            </div>
            <Input
              id="workspace-name"
              data-testid="workspace-name-input"
              maxLength={WORKSPACE_NAME_MAX_LENGTH}
              disabled={busy}
              value={name}
              placeholder={DEFAULT_WORKSPACE_NAME}
              onChange={(event) => {
                setDraft((current) => ({ ...current, name: event.target.value }));
                setError(null);
              }}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor="workspace-tagline">Tagline</Label>
              <span className="text-[11px] tabular-nums text-fg-muted">
                {tagline.length} / {WORKSPACE_TAGLINE_MAX_LENGTH}
              </span>
            </div>
            <Input
              id="workspace-tagline"
              data-testid="workspace-tagline-input"
              maxLength={WORKSPACE_TAGLINE_MAX_LENGTH}
              disabled={busy}
              value={tagline}
              placeholder={DEFAULT_WORKSPACE_TAGLINE}
              onChange={(event) => {
                setDraft((current) => ({ ...current, tagline: event.target.value }));
                setError(null);
              }}
            />
          </div>

          {error ? (
            <div role="alert" className="text-xs text-destructive">
              {error}
            </div>
          ) : null}

          <div className="flex flex-wrap items-center gap-2">
            <Button
              data-testid="workspace-identity-save"
              type="primary"
              htmlType="submit"
              loading={saving}
              disabled={!dirty || !cleanedName || busy}
            >
              Save changes
            </Button>
            <Button
              data-testid="workspace-identity-reset"
              loading={resetting}
              disabled={isDefault || busy}
              onClick={() => void save(DEFAULT_WORKSPACE_NAME, DEFAULT_WORKSPACE_TAGLINE, true)}
            >
              Reset to defaults
            </Button>
          </div>
        </form>

        <div className="flex flex-col gap-2">
          <span className="text-xs font-medium text-fg-secondary">Live preview</span>
          <div
            data-testid="workspace-identity-preview"
            className="flex items-center gap-2.5 rounded-lg border border-border bg-surface-2 px-3 py-2.5"
          >
            <BrandMark version={iconVersion} alt={previewName} className="size-8 rounded-lg" />
            <div className="min-w-0">
              <div className="truncate text-sm font-semibold leading-5 text-foreground">
                {previewName}
              </div>
              {previewTagline ? (
                <div className="truncate text-xs leading-4 text-fg-muted">
                  {previewTagline}
                </div>
              ) : null}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

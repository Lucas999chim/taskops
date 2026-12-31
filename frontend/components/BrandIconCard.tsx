"use client";

import { useState } from "react";

import { BrandMark } from "@/components/BrandMark";
import { App, Button, Typography } from "@/components/ui/kit";
import { Label } from "@/components/ui/label";
import { apiFetch } from "@/lib/api";
import { cn } from "@/lib/utils";
import { resolveWorkspaceName } from "@/lib/appearance";
import {
  announceBrandIconVersion,
  readBrandIconVersion,
  useBrandIconVersion,
} from "@/lib/brandIcon";
import { useSystemEnv } from "@/lib/envBadge";

export const MAX_BRAND_ICON_BYTES = 5 * 1024 * 1024;
export const BRAND_ICON_ACCEPT = ".png,.webp,.jpg,.jpeg,.ico";

function explain(body: unknown, status: number): string {
  if (body && typeof body === "object" && "detail" in body) {
    const detail = (body as { detail?: unknown }).detail;
    if (typeof detail === "string" && detail.trim() !== "") return detail;
  }
  return `Request failed (${status})`;
}

export function BrandIconCard({ embedded = false }: { embedded?: boolean } = {}) {
  const { message } = App.useApp();
  const env = useSystemEnv();
  const currentVersion = useBrandIconVersion(env?.brand_icon_version ?? null);
  const workspaceName = resolveWorkspaceName(env?.workspace_name);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [inputNonce, setInputNonce] = useState(0);
  const [uploading, setUploading] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const busy = uploading || resetting;

  function chooseFile(file: File | null, input: HTMLInputElement) {
    setError(null);
    if (!file) {
      setSelectedFile(null);
      return;
    }
    if (file.size === 0) {
      setSelectedFile(null);
      input.value = "";
      setError("Choose a non-empty PNG, WebP, JPEG, or ICO image.");
      return;
    }
    if (file.size > MAX_BRAND_ICON_BYTES) {
      setSelectedFile(null);
      input.value = "";
      setError("Brand icon must be 5 MB or smaller.");
      return;
    }
    setSelectedFile(file);
  }

  async function upload() {
    if (!selectedFile || busy) return;
    setUploading(true);
    setError(null);
    try {
      const form = new FormData();
      form.append("file", selectedFile, selectedFile.name);
      const response = await apiFetch("/admin/settings/brand-icon", {
        method: "PUT",
        body: form,
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        const detail = explain(body, response.status);
        setError(detail);
        message.error(detail);
        return;
      }
      const version = readBrandIconVersion(body);
      const accepted =
        body !== null &&
        typeof body === "object" &&
        (body as Record<string, unknown>).has_custom_icon === true &&
        version !== null;
      if (!accepted) {
        const detail = "The server returned an unexpected brand icon response";
        setError(detail);
        message.error(detail);
        return;
      }
      announceBrandIconVersion(version);
      setSelectedFile(null);
      setInputNonce((value) => value + 1);
      message.success("Brand icon updated");
    } catch (cause: unknown) {
      const detail = cause instanceof Error ? cause.message : "Request failed";
      setError(detail);
      message.error(detail);
    } finally {
      setUploading(false);
    }
  }

  async function reset() {
    if (!currentVersion || busy) return;
    setResetting(true);
    setError(null);
    try {
      const response = await apiFetch("/admin/settings/brand-icon", {
        method: "DELETE",
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        const detail = explain(body, response.status);
        setError(detail);
        message.error(detail);
        return;
      }
      const resetOk =
        body !== null &&
        typeof body === "object" &&
        (body as Record<string, unknown>).has_custom_icon === false &&
        (body as Record<string, unknown>).version === null;
      if (!resetOk) {
        const detail = "The server returned an unexpected brand icon response";
        setError(detail);
        message.error(detail);
        return;
      }
      announceBrandIconVersion(null);
      message.success("Brand icon reset");
    } catch (cause: unknown) {
      const detail = cause instanceof Error ? cause.message : "Request failed";
      setError(detail);
      message.error(detail);
    } finally {
      setResetting(false);
    }
  }

  return (
    <section
      data-testid="brand-icon-card"
      className={cn(
        "p-4",
        embedded
          ? "border-t border-border first:border-t-0"
          : "rounded-lg border border-border bg-card",
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 max-w-2xl">
          <Typography.Title level={3} className="m-0 text-base">
            Logo & Favicon
          </Typography.Title>
          <Typography.Paragraph type="secondary" className="mt-1 mb-0 text-sm">
            Upload a custom raster icon to replace the default TO mark in the navigation header,
            sign-in screen, and browser favicon. It applies immediately on every replica and
            survives restarts.
          </Typography.Paragraph>
        </div>
        <span
          data-testid="brand-icon-status"
          className={
            currentVersion
              ? "inline-flex h-5 shrink-0 items-center rounded-full border border-emerald-300 bg-emerald-50 px-2 text-[11px] font-semibold text-emerald-800 dark:border-emerald-500/40 dark:bg-emerald-500/10 dark:text-emerald-300"
              : "inline-flex h-5 shrink-0 items-center rounded-full border border-border bg-surface-2 px-2 text-[11px] font-semibold text-fg-secondary"
          }
        >
          {currentVersion ? "Custom icon active" : "Default TO mark active"}
        </span>
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-4">
        <div
          data-testid="brand-icon-preview"
          className="flex size-20 shrink-0 items-center justify-center rounded-xl border border-border bg-surface-2 p-3"
        >
          <BrandMark
            version={currentVersion}
            alt={workspaceName}
            testId="brand-icon-preview-mark"
            className="size-12 rounded-xl"
            textClassName="text-sm"
          />
        </div>
        <div className="min-w-0 text-xs leading-5 text-fg-secondary">
          <div className="font-medium text-foreground">
            {currentVersion ? "Custom icon preview" : "Default TO mark preview"}
          </div>
          <div>
            {currentVersion
              ? `Version ${currentVersion}. The preview, header, login screen, and favicon use this icon.`
              : "No custom icon is stored. Uploading one updates the preview and all brand surfaces."}
          </div>
        </div>
      </div>

      <div className="mt-4 flex max-w-xl flex-col gap-1.5">
        <Label htmlFor="brand-icon-file">Brand icon file</Label>
        <input
          key={inputNonce}
          id="brand-icon-file"
          data-testid="brand-icon-file"
          type="file"
          accept={BRAND_ICON_ACCEPT}
          disabled={busy}
          onChange={(event) =>
            chooseFile(event.target.files?.[0] ?? null, event.currentTarget)
          }
          className="block w-full cursor-pointer rounded-md border border-border bg-surface px-2.5 py-1.5 text-xs text-fg-secondary outline-none file:mr-3 file:cursor-pointer file:rounded file:border-0 file:bg-surface-2 file:px-2.5 file:py-1 file:text-xs file:font-medium file:text-foreground hover:border-fg-muted focus-visible:ring-2 focus-visible:ring-ring/60 disabled:cursor-not-allowed disabled:opacity-50"
        />
        <span className="text-[11px] leading-4 text-fg-muted">
          PNG, WebP, JPEG, or ICO only, up to 5 MB. Larger images are automatically resized and
          optimized for sidebar and favicon use. SVG, HTML, and other file types are rejected.
        </span>
      </div>

      {selectedFile ? (
        <div className="mt-2 text-xs text-fg-secondary" data-testid="brand-icon-selected-file">
          Selected: {selectedFile.name} ({(selectedFile.size / 1024).toFixed(1)} KB)
        </div>
      ) : null}

      {error ? (
        <div role="alert" className="mt-2 text-xs text-destructive">
          {error}
        </div>
      ) : null}

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <Button
          data-testid="brand-icon-upload"
          type="primary"
          loading={uploading}
          disabled={!selectedFile || busy}
          onClick={() => void upload()}
        >
          Upload
        </Button>
        <Button
          data-testid="brand-icon-reset"
          loading={resetting}
          disabled={!currentVersion || busy}
          onClick={() => void reset()}
        >
          Reset to default
        </Button>
      </div>
    </section>
  );
}

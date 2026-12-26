"use client";

import { Input, Select } from "@/components/ui/kit";
import {
  Block,
  Field,
  FieldGrid,
  Fields,
  InlineToggleField,
} from "@/components/operators/OperatorFieldPrimitives";
import type {
  FileCompressAction,
  FileCompressFormat,
  OperatorConfig,
} from "@/lib/dagDefinition";

export function FileCompressFields({
  config,
  patch,
  readOnly = false,
}: {
  config: OperatorConfig;
  patch: (partial: OperatorConfig) => void;
  readOnly?: boolean;
}) {
  const action: FileCompressAction = config.action === "extract" ? "extract" : "compress";
  const format: FileCompressFormat = config.format === "gzip" ? "gzip" : "zip";
  const overwrite = config.overwrite !== false;
  const allowDownload = config.allow_download !== false;
  return (
    <>
      <Block
        key="archive-paths"
        title="Archive & Paths"
        summary={`${action === "extract" ? "Extract" : "Compress"} · ${format.toUpperCase()}`}
        fieldNames={["action", "format", "source_paths", "output_path"]}
      >
        <Fields readOnly={readOnly}>
          <FieldGrid>
            <Field
              label="Action"
              fieldName="action"
              hint="Compress packs source files into one archive; Extract unpacks an archive into the run file folder."
            >
              <Select<FileCompressAction>
                style={{ width: "100%" }}
                value={action}
                options={[
                  { value: "compress", label: "Compress" },
                  { value: "extract", label: "Extract" },
                ]}
                onChange={(value) => patch({ action: value })}
              />
            </Field>
            <Field
              label="Format"
              fieldName="format"
              hint="ZIP or GZIP using Python's standard library. Password-protected, RAR, and 7z archives are not supported."
            >
              <Select<FileCompressFormat>
                style={{ width: "100%" }}
                value={format}
                options={[
                  { value: "zip", label: "ZIP" },
                  { value: "gzip", label: "GZIP" },
                ]}
                onChange={(value) => patch({ format: value })}
              />
            </Field>
          </FieldGrid>
          {action === "compress" ? (
            <Field
              label="Source paths"
              fieldName="source_paths"
              required
              templateable
              hint="Relative paths or glob patterns inside the run file folder, one per line or comma-separated, for example exports/*.xlsx. Supports templates."
            >
              <Input.TextArea
                rows={2}
                spellCheck={false}
                value={config.source_paths ?? ""}
                placeholder={"exports/*.xlsx\nreports/summary.csv"}
                onChange={(event) => patch({ source_paths: event.target.value })}
              />
            </Field>
          ) : (
            <Field
              label="Archive path"
              fieldName="source_paths"
              required
              templateable
              hint="One archive path inside the run file folder, such as archives/bundle.zip or {{ xcom.export.output_path }}. Supports templates."
            >
              <Input
                value={config.source_paths ?? ""}
                placeholder="archives/bundle.zip or {{ xcom.pack.output_path }}"
                onChange={(event) => patch({ source_paths: event.target.value })}
              />
            </Field>
          )}
          <Field
            label="Output path"
            fieldName="output_path"
            required
            templateable
            hint={
              action === "compress"
                ? "Target archive file inside the run file folder, for example archives/bundle.zip. Parent folders are created."
                : format === "gzip"
                  ? "Target file or folder (end with /) inside the run file folder. A folder derives the file name from the archive."
                  : "Destination folder inside the run file folder, for example unpacked/reports."
            }
          >
            <Input
              value={config.output_path ?? ""}
              placeholder={
                action === "compress"
                  ? "archives/bundle.zip"
                  : format === "gzip"
                    ? "restored/report.csv"
                    : "unpacked/"
              }
              onChange={(event) => patch({ output_path: event.target.value })}
            />
          </Field>
        </Fields>
      </Block>
      <Block
        key="archive-options"
        title="Options"
        summary={
          [overwrite ? "Overwrite" : "Fail if exists", allowDownload ? null : "Hidden"]
            .filter(Boolean)
            .join(" · ")
        }
        fieldNames={["overwrite", "allow_download"]}
      >
        <Fields readOnly={readOnly}>
          <InlineToggleField
            label="Overwrite existing files"
            fieldName="overwrite"
            checked={overwrite}
            onChange={(checked) => patch({ overwrite: checked })}
            hint="When off, the node fails if the output archive or any extracted file already exists."
          />
          <InlineToggleField
            label="Allow download"
            fieldName="allow_download"
            checked={allowDownload}
            onChange={(checked) => patch({ allow_download: checked })}
            hint="When off, downstream nodes can still read this file, but it is hidden from Run Artifacts and downloads."
          />
        </Fields>
      </Block>
    </>
  );
}

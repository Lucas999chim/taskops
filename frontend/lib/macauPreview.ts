export type MacauRun = {
  readonly text: string;
};

export type MacauPreview = {
  readonly runs: readonly MacauRun[];
  readonly more: boolean;
};

export function readMacauPreview(body: unknown): MacauPreview | null {
  if (!body || typeof body !== "object" || !("macau_preview" in body)) return null;
  const preview = (body as { macau_preview: unknown }).macau_preview;
  if (!preview || typeof preview !== "object") return null;
  const record = preview as { runs?: unknown; more?: unknown };
  if (!Array.isArray(record.runs) || typeof record.more !== "boolean") return null;
  const runs: MacauRun[] = [];
  for (const entry of record.runs) {
    if (typeof entry !== "string" || entry === "") return null;
    runs.push({ text: entry });
  }
  return { runs, more: record.more };
}

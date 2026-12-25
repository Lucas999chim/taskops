"use client";

import { Check, ChevronDown, Copy } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState, type ReactNode, type Ref } from "react";

import { GuideCodeBlock } from "@/components/GuideCodeBlock";
import { copyText } from "@/lib/clipboard";
import {
  ADVANCED_SETTINGS_GUIDE,
  PLACEHOLDERS_GUIDE,
  TRIGGER_RULES_GUIDE,
  globalGuideSection,
  type GuideSectionId,
  type GuideTopic,
  type OperatorGuideEntry,
} from "@/lib/operatorGuide";

const KIND_LABEL: Record<OperatorGuideEntry["kind"], string> = {
  standard: "Standard",
  branch: "Branch",
  sensor: "Sensor",
  control: "Control",
};

function SectionTitle({ children }: { children: ReactNode }) {
  return (
    <h3 className="text-xs font-semibold uppercase tracking-wide text-fg-muted">{children}</h3>
  );
}

function BulletList({ items }: { items: readonly string[] }) {
  return (
    <ul className="flex list-disc flex-col gap-1 pl-4 text-xs leading-5 text-fg-secondary marker:text-fg-muted">
      {items.map((item, index) => (
        <li key={index} className="break-words">
          {item}
        </li>
      ))}
    </ul>
  );
}

function XComCopyRow({ keyName, meaning }: { keyName: string; meaning: string }) {
  const isDynamic = keyName.startsWith("<") && keyName.endsWith(">");
  const snippet = isDynamic ? `{{ xcom.<node>.<key> }}` : `{{ xcom.<node>.${keyName} }}`;
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    };
  }, []);

  async function handleCopy() {
    const ok = await copyText(snippet);
    if (!ok) return;
    setCopied(true);
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 1500);
  }

  return (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-surface px-2.5 py-1.5">
      <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <code className="max-w-full break-all font-mono text-[11px] font-medium text-foreground">
          {snippet}
        </code>
        <span className="break-words text-[11px] text-fg-muted">{meaning}</span>
      </div>
      <button
        type="button"
        onClick={() => void handleCopy()}
        aria-label={`Copy ${snippet}`}
        data-testid={`guide-xcom-copy-${keyName}`}
        className="inline-flex h-6 shrink-0 items-center gap-1 rounded border border-border bg-surface-2/70 px-1.5 text-[10px] font-medium text-fg-secondary outline-none transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
      >
        {copied ? (
          <Check className="size-3 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
        ) : (
          <Copy className="size-3" aria-hidden="true" />
        )}
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

export function GuideTopics({ topics }: { topics: readonly GuideTopic[] }) {
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {topics.map((topic) => (
        <article
          key={topic.title}
          className="flex min-w-0 flex-col gap-1.5 rounded-lg border border-border bg-surface/60 p-3"
        >
          <h4 className="text-xs font-semibold text-foreground">{topic.title}</h4>
          <p className="break-words text-xs leading-5 text-fg-secondary">{topic.body}</p>
          {topic.bullets && topic.bullets.length > 0 ? <BulletList items={topic.bullets} /> : null}
          {topic.example ? <GuideCodeBlock example={topic.example} compact /> : null}
        </article>
      ))}
    </div>
  );
}

function Card({
  title,
  children,
  sectionRef,
  testId,
  tabIndex,
}: {
  title: string;
  children: ReactNode;
  sectionRef?: Ref<HTMLElement>;
  testId?: string;
  tabIndex?: number;
}) {
  return (
    <section
      ref={sectionRef}
      data-testid={testId}
      tabIndex={tabIndex}
      className="flex min-w-0 scroll-mt-3 flex-col gap-2 rounded-lg border border-border bg-surface-2/40 p-3 outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
    >
      <SectionTitle>{title}</SectionTitle>
      {children}
    </section>
  );
}

function Badge({
  children,
  tone = "neutral",
}: {
  children: ReactNode;
  tone?: "neutral" | "ok" | "off";
}) {
  return (
    <span
      className={
        tone === "ok"
          ? "inline-flex items-center rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300"
          : tone === "off"
            ? "inline-flex items-center rounded-full border border-border bg-surface-2 px-2 py-0.5 text-[10px] font-semibold text-fg-muted"
            : "inline-flex items-center rounded-full border border-border bg-surface px-2 py-0.5 text-[10px] font-semibold text-fg-secondary"
      }
    >
      {children}
    </span>
  );
}

export function OperatorGuideBody({
  entry,
  compact = false,
  xcomSectionRef,
}: {
  entry: OperatorGuideEntry;
  compact?: boolean;
  xcomSectionRef?: Ref<HTMLElement>;
}) {
  const hasOutputs = entry.xcom.outputs && entry.xcom.outputs.length > 0;

  return (
    <div className="flex min-w-0 flex-col gap-3.5" data-testid="operator-guide-body">
      {/* 1. One-sentence summary + compact badges & templateable fields */}
      <div className="flex min-w-0 flex-col gap-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          {entry.builtin ? <Badge>Built-in</Badge> : <Badge>Custom plugin</Badge>}
          <Badge>{KIND_LABEL[entry.kind]}</Badge>
          {entry.xcom.supported ? (
            <Badge tone="ok">XCom capable</Badge>
          ) : (
            <Badge tone="off">No XCom</Badge>
          )}
        </div>
        {!entry.builtin ? (
          <p className="text-[11px] text-fg-muted">
            Operator id{" "}
            <code className="break-all rounded bg-surface-2 px-1 py-0.5 font-mono">{entry.id}</code>
          </p>
        ) : null}
        <p className="break-words text-sm leading-5 text-foreground">{entry.summary}</p>
        {entry.templateFields.length > 0 ? (
          <div className="flex min-w-0 flex-wrap items-center gap-1 pt-0.5">
            <span className="text-[10px] font-medium uppercase tracking-wide text-fg-muted">
              Templated:
            </span>
            {entry.templateFields.map((field) => (
              <code
                key={field}
                className="max-w-full break-all rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[10px] text-fg-secondary"
              >
                {field}
              </code>
            ))}
          </div>
        ) : null}
      </div>

      {/* 2. Quick Example(s) moved near the top for 5-second scanning */}
      {entry.examples.length > 0 ? (
        <section
          className="flex min-w-0 flex-col gap-2"
          data-testid="guide-quick-examples"
        >
          <SectionTitle>{entry.examples.length === 1 ? "Quick example" : "Quick examples"}</SectionTitle>
          <div className="flex min-w-0 flex-col gap-2">
            {entry.examples.map((example) => (
              <GuideCodeBlock key={example.title} example={example} compact={compact} />
            ))}
          </div>
        </section>
      ) : null}

      {/* 3. Compact Parameters list */}
      <section className="flex min-w-0 flex-col gap-1.5" data-testid="guide-parameters-section">
        <SectionTitle>Parameters</SectionTitle>
        {entry.params.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border px-3 py-2 text-xs text-fg-muted">
            {entry.builtin
              ? "No Config parameters."
              : "No parameters available while this plugin is not loaded."}
          </p>
        ) : (
          <dl className="flex min-w-0 flex-col divide-y divide-border/70 rounded-lg border border-border bg-surface/60">
            {entry.params.map((param) => (
              <div
                key={param.name}
                className="flex min-w-0 flex-col gap-0.5 px-3 py-2"
                data-testid={`guide-param-${param.name}`}
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <code className="break-all font-mono text-[11px] font-semibold text-foreground">
                    {param.name}
                  </code>
                  {param.label && param.label !== param.name ? (
                    <span className="text-[11px] text-fg-muted">{param.label}</span>
                  ) : null}
                  {param.type ? <Badge>{param.type}</Badge> : null}
                  {param.required ? <Badge tone="ok">required</Badge> : null}
                </div>
                <dd className="break-words text-xs leading-5 text-fg-secondary">{param.summary}</dd>
                {param.details && param.details.length > 0 ? (
                  <p className="break-words text-[11px] leading-4 text-fg-muted">
                    {param.details.join(" · ")}
                  </p>
                ) : null}
              </div>
            ))}
          </dl>
        )}
      </section>

      {/* 4. XCom Outputs */}
      <Card
        title={`XCom outputs for ${entry.label}`}
        testId="guide-xcom-section"
        sectionRef={xcomSectionRef}
        tabIndex={-1}
      >
        <div className="flex flex-wrap items-center gap-1.5">
          {entry.xcom.supported ? (
            <Badge tone="ok">Share output (XCom) available</Badge>
          ) : (
            <Badge tone="off">No XCom output</Badge>
          )}
          <span className="break-words text-xs text-fg-secondary">{entry.xcom.note}</span>
        </div>
        {hasOutputs ? (
          <div className="flex min-w-0 flex-col gap-1.5">
            {entry.xcom.outputs!.map((output) => (
              <XComCopyRow key={output.key} keyName={output.key} meaning={output.meaning} />
            ))}
          </div>
        ) : entry.xcom.keys.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {entry.xcom.keys.map((key) => (
              <code
                key={key}
                className="max-w-full break-all rounded bg-surface px-1.5 py-0.5 font-mono text-[11px] text-fg-secondary"
              >
                {key}
              </code>
            ))}
          </div>
        ) : null}
      </Card>

      {/* 5. Collapsible Notes & limits (collapsed by default) */}
      {entry.rules.length > 0 ? (
        <details
          className="group min-w-0 rounded-lg border border-border bg-surface/60"
          data-testid="guide-notes-limits"
        >
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3 py-2 text-xs font-semibold text-fg-secondary outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 [&::-webkit-details-marker]:hidden">
            <span>Notes &amp; limits</span>
            <ChevronDown
              className="size-3.5 shrink-0 text-fg-muted transition-transform duration-150 group-open:rotate-180"
              aria-hidden="true"
            />
          </summary>
          <div className="flex min-w-0 flex-col gap-3 border-t border-border px-3 py-2.5">
            {entry.rules.map((topic) => (
              <div key={topic.title} className="flex min-w-0 flex-col gap-1">
                <h4 className="text-xs font-semibold text-foreground">{topic.title}</h4>
                <p className="break-words text-xs leading-5 text-fg-secondary">{topic.body}</p>
                {topic.bullets && topic.bullets.length > 0 ? (
                  <BulletList items={topic.bullets} />
                ) : null}
                {topic.example ? <GuideCodeBlock example={topic.example} compact /> : null}
              </div>
            ))}
          </div>
        </details>
      ) : null}
    </div>
  );
}

export function OperatorAdvancedNotes({ entry }: { entry: OperatorGuideEntry }) {
  return (
    <div
      className="flex min-w-0 flex-col gap-1.5 rounded-lg border border-blue-500/25 bg-blue-500/5 p-3"
      data-testid="guide-operator-advanced-notes"
    >
      <h3 className="text-xs font-semibold text-foreground">For {entry.label}</h3>
      {entry.builtin ? (
        <p className="text-[11px] text-fg-muted">
          {KIND_LABEL[entry.kind]} node ·{" "}
          {entry.xcom.supported ? "Share output (XCom) available" : "No XCom switch"}
        </p>
      ) : null}
      <BulletList items={entry.advancedNotes} />
    </div>
  );
}

export function OperatorPlaceholderNote({ entry }: { entry: OperatorGuideEntry }) {
  return (
    <div
      className="flex min-w-0 flex-col gap-1.5 rounded-lg border border-blue-500/25 bg-blue-500/5 p-3"
      data-testid="guide-operator-placeholder-notes"
    >
      <h3 className="text-xs font-semibold text-foreground">For {entry.label}</h3>
      <p className="text-xs leading-5 text-fg-secondary">
        {entry.templateFields.length > 0 ? (
          <>
            Templated fields:{" "}
            {entry.templateFields.map((field, index) => (
              <span key={field}>
                {index > 0 ? ", " : ""}
                <code className="rounded bg-surface-2 px-1 py-0.5 font-mono text-[11px]">
                  {field}
                </code>
              </span>
            ))}
            .
          </>
        ) : (
          "No config fields expand {{ ... }} placeholders."
        )}{" "}
        {entry.xcom.supported
          ? entry.xcom.keys.length > 0
            ? `Outputs: ${entry.xcom.keys.join(", ")}.`
            : "Share output (XCom) switch is shown, but this node publishes no keys."
          : "Publishes no XCom output."}
      </p>
    </div>
  );
}

export function AdvancedGuideBody({
  entry,
  showOperatorNotes = true,
}: {
  entry?: OperatorGuideEntry | null;
  showOperatorNotes?: boolean;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-3.5">
      {showOperatorNotes && entry ? <OperatorAdvancedNotes entry={entry} /> : null}
      <Card title="Where each setting applies">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[30rem] border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-border text-[10px] uppercase tracking-wide text-fg-muted">
                <th className="py-1.5 pr-3 font-medium">Setting</th>
                <th className="py-1.5 font-medium">Applies to</th>
              </tr>
            </thead>
            <tbody>
              {ADVANCED_SETTINGS_GUIDE.operatorMatrix.map((row) => (
                <tr key={row.setting} className="border-b border-border/60 last:border-b-0">
                  <td className="w-44 py-2 pr-3 align-top font-medium text-foreground">
                    {row.setting}
                  </td>
                  <td className="py-2 align-top leading-5 text-fg-secondary">{row.behavior}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
      <GuideTopics topics={ADVANCED_SETTINGS_GUIDE.topics} />
    </div>
  );
}

export function PlaceholdersBody() {
  return (
    <div className="flex min-w-0 flex-col gap-3.5" data-testid="guide-placeholders-body">
      <Card title="Placeholder syntax">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[34rem] border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-border text-[10px] uppercase tracking-wide text-fg-muted">
                <th className="py-1.5 pr-3 font-medium">Syntax</th>
                <th className="py-1.5 pr-3 font-medium">Source</th>
                <th className="py-1.5 font-medium">Format / quoting</th>
              </tr>
            </thead>
            <tbody>
              {PLACEHOLDERS_GUIDE.syntaxRows.map((row) => (
                <tr key={row.syntax} className="border-b border-border/60 last:border-b-0">
                  <td className="py-1.5 pr-3 align-top">
                    <code className="whitespace-nowrap rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                      {row.syntax}
                    </code>
                  </td>
                  <td className="py-1.5 pr-3 align-top leading-5 text-fg-secondary">{row.scope}</td>
                  <td className="py-1.5 align-top leading-5 text-fg-secondary">{row.valueType}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Card title="Where placeholders expand">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[28rem] border-collapse text-left text-xs">
            <tbody>
              {PLACEHOLDERS_GUIDE.availability.map((row) => (
                <tr key={row.scope} className="border-b border-border/60 last:border-b-0">
                  <td className="w-48 py-1.5 pr-3 align-top font-medium text-foreground">
                    {row.scope}
                  </td>
                  <td className="py-1.5 align-top leading-5 text-fg-secondary">{row.fields}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <GuideTopics topics={PLACEHOLDERS_GUIDE.topics} />
    </div>
  );
}

export function TriggerRulesBody() {
  return (
    <div className="flex min-w-0 flex-col gap-3.5" data-testid="guide-trigger-rules-body">
      <div className="flex min-w-0 flex-col gap-2">
        <SectionTitle>Trigger rules comparison</SectionTitle>
        <div className="overflow-x-auto rounded-lg border border-border bg-surface-2/30 px-3">
          <table className="w-full min-w-[38rem] border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-border text-[10px] uppercase tracking-wide text-fg-muted">
                <th className="py-2 pr-3 font-medium">Rule</th>
                <th className="py-2 pr-3 font-medium">When to use</th>
                <th className="py-2 pr-3 font-medium">Runs when</th>
                <th className="py-2 font-medium">Skips when</th>
              </tr>
            </thead>
            <tbody>
              {TRIGGER_RULES_GUIDE.rules.map((row) => (
                <tr key={row.rule} className="border-b border-border/60 last:border-b-0">
                  <td className="w-52 py-2 pr-3 align-top">
                    <code className="break-all rounded bg-surface-2 px-1 py-0.5 font-mono text-[11px] text-foreground">
                      {row.rule}
                    </code>
                    <span className="mt-0.5 block text-[11px] text-fg-muted">{row.label}</span>
                  </td>
                  <td className="py-2 pr-3 align-top leading-5 text-fg-secondary">
                    {row.whenToUse}
                  </td>
                  <td className="py-2 pr-3 align-top leading-5 text-fg-secondary">
                    {row.whenItRuns}
                  </td>
                  <td className="py-2 align-top leading-5 text-fg-secondary">{row.whenItSkips}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <GuideTopics topics={TRIGGER_RULES_GUIDE.topics} />
    </div>
  );
}

export function PlaceholdersRulesBody({
  entry,
  showOperatorNote = true,
}: {
  entry?: OperatorGuideEntry | null;
  showOperatorNote?: boolean;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {showOperatorNote && entry ? <OperatorPlaceholderNote entry={entry} /> : null}
      <PlaceholdersBody />
      <TriggerRulesBody />
    </div>
  );
}

function GlobalSectionBody({ sectionId }: { sectionId: GuideSectionId }) {
  switch (sectionId) {
    case "advanced":
      return <AdvancedGuideBody showOperatorNotes={false} />;
    case "placeholders":
      return <PlaceholdersBody />;
    case "trigger-rules":
      return <TriggerRulesBody />;
  }
}

export function GlobalSectionBlock({ sectionId }: { sectionId: GuideSectionId }) {
  const section = globalGuideSection(sectionId);
  return (
    <section
      id={section.anchor}
      className="flex min-w-0 scroll-mt-24 flex-col gap-3 rounded-xl border border-border bg-surface p-4 md:p-5"
      data-testid={`guide-section-${section.id}`}
    >
      <div className="flex flex-col gap-0.5">
        <h2 className="text-lg font-semibold tracking-tight text-foreground">{section.title}</h2>
        <p className="text-xs leading-5 text-fg-muted">{section.summary}</p>
      </div>
      <GlobalSectionBody sectionId={sectionId} />
    </section>
  );
}

export function DrawerFullGuideLink({ operator }: { operator: string | null }) {
  const href = operator
    ? `/operator-guide?operator=${encodeURIComponent(operator)}`
    : "/operator-guide";
  return (
    <Link
      href={href}
      className="inline-flex items-center gap-1 text-xs font-medium text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/60"
    >
      Open full guide
    </Link>
  );
}

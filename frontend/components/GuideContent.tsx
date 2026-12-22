"use client";

import Link from "next/link";
import type { ReactNode, Ref } from "react";

import { GuideCodeBlock } from "@/components/GuideCodeBlock";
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
    <h3 className="text-sm font-semibold tracking-tight text-foreground">{children}</h3>
  );
}

function BulletList({ items }: { items: readonly string[] }) {
  return (
    <ul className="flex list-disc flex-col gap-1.5 pl-5 text-xs leading-5 text-fg-secondary marker:text-fg-muted">
      {items.map((item, index) => (
        <li key={index} className="break-words">
          {item}
        </li>
      ))}
    </ul>
  );
}

export function GuideTopics({ topics }: { topics: readonly GuideTopic[] }) {
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {topics.map((topic) => (
        <article
          key={topic.title}
          className="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-surface/60 p-3"
        >
          <SectionTitle>{topic.title}</SectionTitle>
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

function Badge({ children, tone = "neutral" }: { children: ReactNode; tone?: "neutral" | "ok" | "off" }) {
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
  return (
    <div className="flex min-w-0 flex-col gap-4" data-testid="operator-guide-body">
      <div className="flex min-w-0 flex-col gap-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          {entry.builtin ? <Badge>Built-in</Badge> : <Badge>Custom plugin</Badge>}
          <Badge>{KIND_LABEL[entry.kind]}</Badge>
          {entry.xcom.supported ? <Badge tone="ok">XCom capable</Badge> : <Badge tone="off">No XCom</Badge>}
        </div>
        {!entry.builtin ? (
          <p className="text-[11px] text-fg-muted">
            Operator id <code className="rounded bg-surface-2 px-1 py-0.5 font-mono">{entry.id}</code>
          </p>
        ) : null}
        <p className="break-words text-sm leading-6 text-fg-secondary">{entry.summary}</p>
      </div>

      <section className="flex min-w-0 flex-col gap-2">
        <SectionTitle>Parameters</SectionTitle>
        {entry.params.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border px-3 py-2.5 text-xs text-fg-muted">
            {entry.builtin
              ? "This node has no Config parameters."
              : "No parameters are available while this plugin is not loaded."}
          </p>
        ) : (
          <dl className="flex min-w-0 flex-col gap-2.5">
            {entry.params.map((param) => (
              <div
                key={param.name}
                className="flex min-w-0 flex-col gap-1 rounded-lg border border-border bg-surface/60 px-3 py-2.5"
                data-testid={`guide-param-${param.name}`}
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <code className="break-all rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-foreground">
                    {param.name}
                  </code>
                  {param.label && param.label !== param.name ? (
                    <span className="text-[11px] text-fg-muted">{param.label}</span>
                  ) : null}
                  {param.type ? <Badge>{param.type}</Badge> : null}
                  {param.required ? <Badge tone="ok">required</Badge> : null}
                </div>
                <dd className="break-words text-xs leading-5 text-fg-secondary">{param.summary}</dd>
                {param.details && param.details.length > 0 ? <BulletList items={param.details} /> : null}
              </div>
            ))}
          </dl>
        )}
      </section>

      <section className="flex min-w-0 flex-col gap-2">
        <SectionTitle>Template fields</SectionTitle>
        {entry.templateFields.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {entry.templateFields.map((field) => (
              <code
                key={field}
                className="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[11px] text-fg-secondary"
              >
                {field}
              </code>
            ))}
          </div>
        ) : (
          <p className="text-xs text-fg-muted">No config fields accept {"{{ ... }}"} placeholders.</p>
        )}
      </section>

      {entry.examples.length > 0 ? (
        <section className="flex min-w-0 flex-col gap-2">
          <SectionTitle>Examples</SectionTitle>
          <div className="flex min-w-0 flex-col gap-2.5">
            {entry.examples.map((example) => (
              <GuideCodeBlock key={example.title} example={example} compact={compact} />
            ))}
          </div>
        </section>
      ) : null}

      {entry.rules.length > 0 ? (
        <section className="flex min-w-0 flex-col gap-2">
          <SectionTitle>Usage rules & pitfalls</SectionTitle>
          <GuideTopics topics={entry.rules} />
        </section>
      ) : null}

      <Card
        title={`XCom output for ${entry.label}`}
        testId="guide-xcom-section"
        sectionRef={xcomSectionRef}
        tabIndex={-1}
      >
        <div className="flex flex-wrap items-center gap-1.5">
          {entry.xcom.supported ? (
            <Badge tone="ok">Share output switch available</Badge>
          ) : (
            <Badge tone="off">Share output switch hidden</Badge>
          )}
        </div>
        <p className="break-words text-xs leading-5 text-fg-secondary">{entry.xcom.note}</p>
        {entry.xcom.keys.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {entry.xcom.keys.map((key) => (
              <code
                key={key}
                className="break-all rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[11px] text-fg-secondary"
              >
                {key}
              </code>
            ))}
          </div>
        ) : null}
      </Card>
    </div>
  );
}

export function OperatorAdvancedNotes({ entry }: { entry: OperatorGuideEntry }) {
  return (
    <div
      className="flex min-w-0 flex-col gap-2 rounded-lg border border-blue-500/25 bg-blue-500/5 p-3"
      data-testid="guide-operator-advanced-notes"
    >
      <SectionTitle>For {entry.label}</SectionTitle>
      {entry.builtin ? (
        <p className="text-xs text-fg-muted">
          {KIND_LABEL[entry.kind]} node · {entry.xcom.supported ? "XCom switch available" : "no XCom switch"}
        </p>
      ) : null}
      <BulletList items={entry.advancedNotes} />
    </div>
  );
}

export function OperatorPlaceholderNote({ entry }: { entry: OperatorGuideEntry }) {
  return (
    <div
      className="flex min-w-0 flex-col gap-2 rounded-lg border border-blue-500/25 bg-blue-500/5 p-3"
      data-testid="guide-operator-placeholder-notes"
    >
      <SectionTitle>For {entry.label}</SectionTitle>
      <p className="text-xs leading-5 text-fg-secondary">
        {entry.templateFields.length > 0 ? (
          <>
            Templated fields:{" "}
            {entry.templateFields.map((field, index) => (
              <span key={field}>
                {index > 0 ? ", " : ""}
                <code className="rounded bg-surface-2 px-1 py-0.5 font-mono text-[11px]">{field}</code>
              </span>
            ))}
            .
          </>
        ) : (
          "This operator's config fields are not passed through the template engine."
        )}{" "}
        {entry.xcom.supported
          ? entry.xcom.keys.length > 0
            ? `Downstream nodes can read keys published by this node: ${entry.xcom.keys.join(", ")}.`
            : "The XCom switch is available, but this operator publishes no keys on its own."
          : "This operator publishes no XCom output."}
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
    <div className="flex min-w-0 flex-col gap-4">
      {showOperatorNotes && entry ? <OperatorAdvancedNotes entry={entry} /> : null}
      <GuideTopics topics={ADVANCED_SETTINGS_GUIDE.topics} />
      <Card title="Which operators show which Advanced settings">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[34rem] border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-border text-[11px] uppercase tracking-wide text-fg-muted">
                <th className="py-2 pr-3 font-medium">Setting</th>
                <th className="py-2 font-medium">Behavior</th>
              </tr>
            </thead>
            <tbody>
              {ADVANCED_SETTINGS_GUIDE.operatorMatrix.map((row) => (
                <tr key={row.setting} className="border-b border-border/60 last:border-b-0">
                  <td className="w-44 py-2 pr-3 align-top font-medium text-foreground">{row.setting}</td>
                  <td className="py-2 align-top leading-5 text-fg-secondary">{row.behavior}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}

export function PlaceholdersBody() {
  return (
    <div className="flex min-w-0 flex-col gap-4" data-testid="guide-placeholders-body">
      <Card title="Placeholder syntax">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[34rem] border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-border text-[11px] uppercase tracking-wide text-fg-muted">
                <th className="py-2 pr-3 font-medium">Syntax</th>
                <th className="py-2 pr-3 font-medium">Scope</th>
                <th className="py-2 font-medium">Value & quoting</th>
              </tr>
            </thead>
            <tbody>
              {PLACEHOLDERS_GUIDE.syntaxRows.map((row) => (
                <tr key={row.syntax} className="border-b border-border/60 last:border-b-0">
                  <td className="py-2 pr-3 align-top">
                    <code className="whitespace-nowrap rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                      {row.syntax}
                    </code>
                  </td>
                  <td className="py-2 pr-3 align-top leading-5 text-fg-secondary">{row.scope}</td>
                  <td className="py-2 align-top leading-5 text-fg-secondary">{row.valueType}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Card title="Where placeholders expand">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[30rem] border-collapse text-left text-xs">
            <tbody>
              {PLACEHOLDERS_GUIDE.availability.map((row) => (
                <tr key={row.scope} className="border-b border-border/60 last:border-b-0">
                  <td className="w-48 py-2 pr-3 align-top font-medium text-foreground">{row.scope}</td>
                  <td className="py-2 align-top leading-5 text-fg-secondary">{row.fields}</td>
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
    <div className="flex min-w-0 flex-col gap-4" data-testid="guide-trigger-rules-body">
      <div className="flex min-w-0 flex-col gap-2">
        <SectionTitle>Trigger rules comparison</SectionTitle>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[40rem] border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-border text-[11px] uppercase tracking-wide text-fg-muted">
                <th className="py-2 pr-3 font-medium">Rule</th>
                <th className="py-2 pr-3 font-medium">Runs when</th>
                <th className="py-2 font-medium">Skips / cancels when</th>
              </tr>
            </thead>
            <tbody>
              {TRIGGER_RULES_GUIDE.rules.map((row) => (
                <tr key={row.rule} className="border-b border-border/60 last:border-b-0">
                  <td className="w-56 py-2 pr-3 align-top">
                    <code className="break-all rounded bg-surface-2 px-1 py-0.5 font-mono text-[11px] text-foreground">
                      {row.rule}
                    </code>
                    <span className="mt-1 block text-[11px] text-fg-muted">{row.label}</span>
                  </td>
                  <td className="py-2 pr-3 align-top leading-5 text-fg-secondary">{row.whenItRuns}</td>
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
    <div className="flex min-w-0 flex-col gap-5">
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
      <div className="flex flex-col gap-1">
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

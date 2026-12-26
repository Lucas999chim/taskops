"use client";

import { CalendarDays, ChevronLeft, ChevronRight } from "lucide-react";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";

import {
  defaultTime,
  englishDate,
  englishDateTime,
  englishDayLabel,
  englishMonth,
  localDateTimeValue,
  monthCells,
  pad2,
  parseLocalDateTime,
  parseYmd,
  shiftMonth,
  todayLocalYmd,
  WEEKDAYS,
} from "@/lib/calendarPicker";
import { cn } from "@/lib/utils";

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

const YEARS = Array.from({ length: 132 }, (_value, index) => 1970 + index);

function triggerClass(className?: string): string {
  return cn(
    "inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-surface px-2 text-xs text-foreground outline-none transition-colors hover:bg-surface-2 focus-visible:ring-2 focus-visible:ring-ring/60 disabled:cursor-not-allowed disabled:opacity-60",
    className,
  );
}

function SelectBox({
  label,
  value,
  onChange,
  children,
}: {
  label: string;
  value: number;
  onChange: (value: number) => void;
  children: React.ReactNode;
}) {
  return (
    <select
      aria-label={label}
      value={value}
      onChange={(event) => onChange(Number.parseInt(event.target.value, 10))}
      className="h-7 rounded-md border border-border bg-surface px-1.5 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
    >
      {children}
    </select>
  );
}

function CalendarBody({
  viewYear,
  viewMonth,
  selected,
  min,
  max,
  onViewChange,
  onPick,
}: {
  viewYear: number;
  viewMonth: number;
  selected: string;
  min?: string;
  max?: string;
  onViewChange: (next: { year: number; month: number }) => void;
  onPick: (ymd: string) => void;
}) {
  const cells = useMemo(() => monthCells(viewYear, viewMonth), [viewYear, viewMonth]);
  const today = todayLocalYmd();
  const shift = (delta: number) => onViewChange(shiftMonth(viewYear, viewMonth, delta));

  return (
    <>
      <div className="mb-2 flex items-center justify-between gap-1">
        <button
          type="button"
          aria-label="Previous month"
          onClick={() => shift(-1)}
          className="grid size-7 place-items-center rounded-md text-fg-muted outline-none hover:bg-surface-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
        >
          <ChevronLeft className="size-4" aria-hidden="true" />
        </button>
        <div className="flex items-center gap-1">
          <select
            aria-label="Month"
            value={viewMonth}
            onChange={(event) =>
              onViewChange({ year: viewYear, month: Number.parseInt(event.target.value, 10) })
            }
            className="h-7 rounded-md border border-border bg-surface px-1 text-xs font-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
          >
            {MONTHS.map((label, index) => (
              <option key={label} value={index + 1}>
                {label}
              </option>
            ))}
          </select>
          <select
            aria-label="Year"
            value={viewYear}
            onChange={(event) =>
              onViewChange({ year: Number.parseInt(event.target.value, 10), month: viewMonth })
            }
            className="h-7 rounded-md border border-border bg-surface px-1 text-xs font-medium tabular-nums text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
          >
            {YEARS.map((year) => (
              <option key={year} value={year}>
                {year}
              </option>
            ))}
          </select>
        </div>
        <button
          type="button"
          aria-label="Next month"
          onClick={() => shift(1)}
          className="grid size-7 place-items-center rounded-md text-fg-muted outline-none hover:bg-surface-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
        >
          <ChevronRight className="size-4" aria-hidden="true" />
        </button>
      </div>

      <div className="grid grid-cols-7 gap-0.5 text-center text-[10px] font-medium uppercase tracking-wide text-fg-muted">
        {WEEKDAYS.map((label) => (
          <span key={label} className="py-1">
            {label}
          </span>
        ))}
      </div>
      <div className="grid grid-cols-7 gap-0.5">
        {cells.map((cell) => {
          const disabled =
            (min !== undefined && min !== "" && cell.ymd < min) ||
            (max !== undefined && max !== "" && cell.ymd > max);
          const selectedDay = cell.ymd === selected;
          return (
            <button
              key={cell.ymd}
              type="button"
              aria-label={englishDayLabel(cell.ymd)}
              aria-pressed={selectedDay}
              disabled={disabled}
              onClick={() => onPick(cell.ymd)}
              className={cn(
                "grid size-8 place-items-center rounded-md text-xs tabular-nums outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/60",
                !cell.inMonth && "text-fg-muted/50",
                cell.inMonth && !selectedDay && "text-foreground hover:bg-surface-2",
                cell.ymd === today && !selectedDay && "ring-1 ring-inset ring-primary/40",
                selectedDay && "bg-primary text-primary-foreground hover:bg-primary",
                disabled && "cursor-not-allowed opacity-30 hover:bg-transparent",
              )}
            >
              {cell.day}
            </button>
          );
        })}
      </div>

      <div className="mt-2 flex items-center justify-between border-t border-border pt-2">
        <span className="text-[11px] text-fg-muted">{`${englishMonth(viewYear, viewMonth)}`}</span>
        <button
          type="button"
          onClick={() => onPick(today)}
          className="rounded px-1.5 py-0.5 text-[11px] font-medium text-primary hover:underline"
        >
          Today
        </button>
      </div>
    </>
  );
}

function useOutsideClose(
  open: boolean,
  rootRef: RefObject<HTMLDivElement | null>,
  popRef: RefObject<HTMLDivElement | null>,
  close: () => void,
) {
  useEffect(() => {
    if (!open) return;
    function onDown(event: MouseEvent) {
      const target = event.target as Node;
      if (rootRef.current?.contains(target) || popRef.current?.contains(target)) return;
      close();
    }
    function onEscape(event: globalThis.KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      close();
    }
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onEscape, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onEscape, true);
    };
  }, [close, open, popRef, rootRef]);
}

function useAnchoredRect(
  open: boolean,
  triggerRef: RefObject<HTMLElement | null>,
): DOMRect | null {
  const [rect, setRect] = useState<DOMRect | null>(null);
  useEffect(() => {
    if (!open) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setRect(null);
      return;
    }
    function update() {
      setRect(triggerRef.current?.getBoundingClientRect() ?? null);
    }
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [open, triggerRef]);
  return rect;
}

function popoverStyle(rect: DOMRect, width = 280): CSSProperties {
  const above = window.innerHeight - rect.bottom < 430 && rect.top > 430;
  return {
    position: "fixed",
    left: Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)),
    top: above ? rect.top - 4 : rect.bottom + 4,
    transform: above ? "translateY(-100%)" : undefined,
    width,
    zIndex: 1000,
  };
}

export function DatePicker({
  ariaLabel,
  value,
  onChange,
  min,
  max,
  placeholder = "Select date",
  className,
  disabled = false,
}: {
  ariaLabel: string;
  value: string;
  onChange: (value: string) => void;
  min?: string;
  max?: string;
  placeholder?: string;
  className?: string;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const seeded = parseYmd(value) ?? parseYmd(todayLocalYmd());
  const [view, setView] = useState({
    year: seeded?.year ?? 2026,
    month: seeded?.month ?? 1,
  });
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const rect = useAnchoredRect(open, triggerRef);
  const close = () => setOpen(false);
  useOutsideClose(open, rootRef, popRef, close);

  function openPanel() {
    const parts = parseYmd(value) ?? parseYmd(todayLocalYmd());
    if (parts) setView({ year: parts.year, month: parts.month });
    setOpen((current) => !current);
  }

  return (
    <div ref={rootRef} className="relative inline-block">
      <button
        ref={triggerRef}
        type="button"
        aria-label={ariaLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={disabled}
        onClick={openPanel}
        className={cn(triggerClass(className), !value && "text-fg-muted")}
      >
        <CalendarDays className="size-3.5 shrink-0 text-fg-muted" aria-hidden="true" />
        <span className="tabular-nums">{value ? englishDate(value) : placeholder}</span>
      </button>
      {open && rect
        ? createPortal(
            <div
              ref={popRef}
              role="dialog"
              aria-label="Choose date"
              style={popoverStyle(rect)}
              className="rounded-xl border border-border bg-popover p-3 text-popover-foreground shadow-xl"
            >
              <CalendarBody
                viewYear={view.year}
                viewMonth={view.month}
                selected={value}
                min={min}
                max={max}
                onViewChange={setView}
                onPick={(ymd) => {
                  onChange(ymd);
                  setOpen(false);
                }}
              />
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}

export function DateTimePicker({
  ariaLabel,
  value,
  onChange,
  className,
  disabled = false,
}: {
  ariaLabel: string;
  value: string;
  onChange: (value: string) => void;
  className?: string;
  disabled?: boolean;
}) {
  const parsed = parseLocalDateTime(value);
  const [open, setOpen] = useState(false);
  const [draftDate, setDraftDate] = useState(parsed?.date ?? todayLocalYmd());
  const [draftHour, setDraftHour] = useState(parsed?.hour ?? defaultTime().hour);
  const [draftMinute, setDraftMinute] = useState(parsed?.minute ?? 0);
  const seeded = parseYmd(draftDate) ?? parseYmd(todayLocalYmd());
  const [view, setView] = useState({
    year: seeded?.year ?? 2026,
    month: seeded?.month ?? 1,
  });
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const rect = useAnchoredRect(open, triggerRef);
  const close = () => setOpen(false);
  useOutsideClose(open, rootRef, popRef, close);

  function openPanel() {
    const next = parseLocalDateTime(value);
    const date = next?.date ?? todayLocalYmd();
    const time = next ? { hour: next.hour, minute: next.minute } : defaultTime();
    setDraftDate(date);
    setDraftHour(time.hour);
    setDraftMinute(time.minute);
    const parts = parseYmd(date);
    if (parts) setView({ year: parts.year, month: parts.month });
    setOpen((current) => !current);
  }

  function apply() {
    onChange(localDateTimeValue(draftDate, draftHour, draftMinute));
    setOpen(false);
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Enter") {
      event.preventDefault();
      apply();
    }
  }

  return (
    <div ref={rootRef} className="relative inline-block">
      <button
        ref={triggerRef}
        type="button"
        aria-label={ariaLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={disabled}
        onClick={openPanel}
        className={cn(triggerClass(cn("w-[11.5rem] justify-start", className)), !value && "text-fg-muted")}
      >
        <CalendarDays className="size-3.5 shrink-0 text-fg-muted" aria-hidden="true" />
        <span className="truncate tabular-nums">
          {parsed ? englishDateTime(parsed.date, parsed.hour, parsed.minute) : "Select date & time"}
        </span>
      </button>
      {open && rect ? createPortal(
        <div
          ref={popRef}
          role="dialog"
          aria-label="Choose date and time"
          onKeyDown={onKeyDown}
          style={popoverStyle(rect)}
          className="rounded-xl border border-border bg-popover p-3 text-popover-foreground shadow-xl"
        >
          <CalendarBody
            viewYear={view.year}
            viewMonth={view.month}
            selected={draftDate}
            onViewChange={setView}
            onPick={(ymd) => {
              setDraftDate(ymd);
              const parts = parseYmd(ymd);
              if (parts) setView({ year: parts.year, month: parts.month });
            }}
          />
          <div className="mt-2 flex items-center gap-2 border-t border-border pt-2">
            <span className="text-[11px] text-fg-muted">Time</span>
            <SelectBox
              label="Hour"
              value={draftHour}
              onChange={(hour) => setDraftHour(hour)}
            >
              {Array.from({ length: 24 }, (_value, hour) => (
                <option key={hour} value={hour}>
                  {pad2(hour)}
                </option>
              ))}
            </SelectBox>
            <span className="text-xs text-fg-muted">:</span>
            <SelectBox
              label="Minute"
              value={draftMinute}
              onChange={(minute) => setDraftMinute(minute)}
            >
              {Array.from({ length: 60 }, (_value, minute) => (
                <option key={minute} value={minute}>
                  {pad2(minute)}
                </option>
              ))}
            </SelectBox>
            <div className="ml-auto flex items-center gap-1">
              <button
                type="button"
                onClick={close}
                className="h-7 rounded-md px-2 text-xs text-fg-secondary hover:bg-surface-2"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={apply}
                className="h-7 rounded-md bg-primary px-2.5 text-xs font-medium text-primary-foreground hover:bg-primary/90"
              >
                Apply
              </button>
            </div>
          </div>
        </div>,
        document.body,
      ) : null}
    </div>
  );
}

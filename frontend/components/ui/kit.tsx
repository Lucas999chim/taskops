"use client";

/**
 * Lightweight, Tailwind + Radix based UI kit.
 *
 * Phase 3 replaced the Ant Design component layer with this module. The public
 * names intentionally mirror the small part of the previous API that the
 * console already used, so feature code stays focused on behaviour instead of
 * restyling every primitive.
 */

import * as DialogPrimitive from "@radix-ui/react-dialog";
import * as DropdownMenuPrimitive from "@radix-ui/react-dropdown-menu";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Eye,
  EyeOff,
  Info,
  Loader2,
  Search,
  X,
  XCircle,
} from "lucide-react";
import Link from "next/link";
import {
  Children,
  cloneElement,
  createContext,
  isValidElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ChangeEvent,
  type CSSProperties,
  type InputHTMLAttributes,
  type ReactElement,
  type ReactNode,
  type TextareaHTMLAttributes,
} from "react";

import { cn } from "@/lib/utils";

/* ------------------------------------------------------------------ */
/* Buttons                                                             */
/* ------------------------------------------------------------------ */

type ButtonType = "primary" | "default" | "link" | "text" | "dashed";
type ButtonSize = "small" | "middle" | "large";

export type ButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "type"> & {
  type?: ButtonType;
  htmlType?: "button" | "submit" | "reset";
  danger?: boolean;
  ghost?: boolean;
  loading?: boolean;
  block?: boolean;
  size?: ButtonSize;
  icon?: ReactNode;
  shape?: "default" | "circle" | "round";
};

export function Button({
  type = "default",
  danger = false,
  ghost = false,
  loading = false,
  block = false,
  size = "middle",
  icon,
  shape = "default",
  className,
  children,
  disabled,
  htmlType,
  ...props
}: ButtonProps) {
  const sizeClass =
    size === "small" ? "h-8 px-3 text-xs" : size === "large" ? "h-10 px-5 text-sm" : "h-9 px-4 text-sm";
  const base =
    "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md font-medium outline-none transition-[color,background-color,border-color,box-shadow] duration-150 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-4 [&_svg]:shrink-0";
  const tone = danger
    ? type === "link" || type === "text"
      ? "text-destructive hover:bg-destructive/10"
      : "border border-destructive/40 bg-destructive text-destructive-foreground shadow-sm hover:bg-destructive/90"
    : type === "primary"
      ? "bg-primary text-primary-foreground shadow-sm hover:bg-primary/90"
      : type === "link"
        ? "text-primary hover:underline"
        : type === "text"
          ? "text-fg-secondary hover:bg-surface-2 hover:text-foreground"
          : type === "dashed"
            ? "border border-dashed border-border bg-transparent text-foreground hover:bg-surface-2"
            : "border border-border bg-surface text-foreground shadow-sm hover:bg-surface-2";
  return (
    <button
      type={htmlType ?? "button"}
      className={cn(
        base,
        sizeClass,
        tone,
        ghost && "bg-transparent shadow-none",
        block && "w-full",
        shape === "circle" && "rounded-full p-0",
        shape === "round" && "rounded-full",
        className,
      )}
      disabled={disabled || loading}
      {...props}
    >
      {loading ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : icon}
      {children}
    </button>
  );
}

/* ------------------------------------------------------------------ */
/* Typography                                                          */
/* ------------------------------------------------------------------ */

type TextTone = "secondary" | "danger" | "warning" | "success";

function toneClass(type?: TextTone) {
  switch (type) {
    case "secondary":
      return "text-fg-muted";
    case "danger":
      return "text-destructive";
    case "warning":
      return "text-amber-600 dark:text-amber-400";
    case "success":
      return "text-emerald-600 dark:text-emerald-400";
    default:
      return "";
  }
}

type TextProps = React.HTMLAttributes<HTMLSpanElement> & {
  type?: TextTone;
  strong?: boolean;
  code?: boolean;
  italic?: boolean;
  delete?: boolean;
  underline?: boolean;
  disabled?: boolean;
};

function Text({ type, strong, code, italic, delete: deleted, underline, className, ...props }: TextProps) {
  const content = code ? <code className="rounded bg-surface-2 px-1.5 py-0.5 text-[0.85em]">{props.children}</code> : props.children;
  if (deleted) {
    return (
      <span className={cn("line-through", toneClass(type), className)} {...props}>
        {content}
      </span>
    );
  }
  return (
    <span
      {...props}
      className={cn(
        toneClass(type),
        strong && "font-semibold text-foreground",
        italic && "italic",
        underline && "underline underline-offset-2",
        className,
      )}
    >
      {content}
    </span>
  );
}

function Title({
  level = 1,
  className,
  ...props
}: React.HTMLAttributes<HTMLHeadingElement> & { level?: 1 | 2 | 3 | 4 | 5 }) {
  const Tag = (`h${level}` as "h1" | "h2" | "h3" | "h4" | "h5");
  const sizes: Record<number, string> = {
    1: "text-3xl font-bold",
    2: "text-2xl font-semibold",
    3: "text-xl font-semibold",
    4: "text-lg font-semibold",
    5: "text-base font-semibold",
  };
  return <Tag className={cn("tracking-tight text-foreground", sizes[level], className)} {...props} />;
}

function Paragraph({
  type,
  className,
  ...props
}: React.HTMLAttributes<HTMLParagraphElement> & { type?: TextTone }) {
  return <p className={cn("text-sm leading-6", type ? toneClass(type) : "text-foreground", className)} {...props} />;
}

export const Typography = { Text, Title, Paragraph };

/* ------------------------------------------------------------------ */
/* Inputs                                                              */
/* ------------------------------------------------------------------ */

const fieldClass =
  "flex h-9 w-full min-w-0 rounded-md border border-border bg-surface px-3 py-1 text-sm text-foreground shadow-sm outline-none transition-[color,box-shadow,border-color] duration-150 placeholder:text-fg-muted focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-50";

type InputProps = InputHTMLAttributes<HTMLInputElement> & {
  status?: "error" | "warning";
  allowClear?: boolean;
  prefix?: ReactNode;
  addonBefore?: ReactNode;
  onPressEnter?: (event: React.KeyboardEvent<HTMLInputElement>) => void;
};

function InputBase({ className, status, onPressEnter, onKeyDown, ...props }: InputProps) {
  return (
    <input
      className={cn(
        fieldClass,
        status === "error" && "border-destructive/60 focus-visible:ring-destructive/30",
        className,
      )}
      onKeyDown={(event) => {
        onKeyDown?.(event);
        if (event.key === "Enter") onPressEnter?.(event);
      }}
      {...props}
    />
  );
}

function TextArea({
  className,
  status,
  autoSize,
  ...props
}: TextareaHTMLAttributes<HTMLTextAreaElement> & {
  status?: "error" | "warning";
  autoSize?: { minRows?: number; maxRows?: number } | boolean;
}) {
  const rows = autoSize && typeof autoSize === "object" ? autoSize.minRows ?? 3 : 4;
  return (
    <textarea
      rows={rows}
      className={cn(
        fieldClass,
        "h-auto resize-y py-2 leading-5",
        status === "error" && "border-destructive/60",
        className,
      )}
      {...props}
    />
  );
}

function PasswordInput({
  className,
  visibilityToggle,
  ...props
}: Omit<InputProps, "type"> & { visibilityToggle?: boolean }) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="relative">
      <input
        type={visible ? "text" : "password"}
        className={cn(fieldClass, "pr-9", className)}
        {...props}
      />
      {visibilityToggle === false ? null : (
        <button
          type="button"
          aria-label={visible ? "Hide password" : "Show password"}
          className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-1 text-fg-muted hover:text-foreground"
          onClick={() => setVisible((value) => !value)}
        >
          {visible ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
        </button>
      )}
    </div>
  );
}

export const Input = Object.assign(InputBase, {
  TextArea,
  Password: PasswordInput,
});

type InputNumberProps<T extends number = number> = {
  value?: T | null;
  onChange?: (value: T | null) => void;
  min?: number;
  max?: number;
  precision?: number;
  step?: number;
  placeholder?: string;
  disabled?: boolean;
  style?: CSSProperties;
  className?: string;
  id?: string;
  "aria-label"?: string;
};

export function InputNumber<T extends number = number>({
  value,
  onChange,
  min,
  max,
  precision,
  step,
  className,
  ...props
}: InputNumberProps<T>): React.ReactElement {
  return (
    <input
      type="number"
      inputMode="numeric"
      className={cn(fieldClass, className)}
      value={value ?? ""}
      min={min}
      max={max}
      step={step ?? (precision === 0 ? 1 : "any")}
      onChange={(event) => {
        const raw = event.target.value;
        if (raw === "") {
          onChange?.(null);
          return;
        }
        const parsed = precision === 0 ? Number.parseInt(raw, 10) : Number(raw);
        onChange?.(Number.isFinite(parsed) ? (parsed as T) : null);
      }}
      {...props}
    />
  );
}

/* ------------------------------------------------------------------ */
/* Select                                                              */
/* ------------------------------------------------------------------ */

export type SelectOption<T = string> = {
  value: T;
  label: ReactNode;
  disabled?: boolean;
};

type SelectProps<T = string> = {
  value?: T | T[] | null;
  defaultValue?: T | T[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onChange?: (value: any) => void;
  options?: ReadonlyArray<SelectOption<T>>;
  placeholder?: string;
  disabled?: boolean;
  allowClear?: boolean;
  showSearch?: boolean;
  mode?: "multiple" | "tags";
  style?: CSSProperties;
  className?: string;
  id?: string;
  "aria-label"?: string;
  optionFilterProp?: string;
  size?: "small" | "middle" | "large";
};

export function Select<T extends string | number = string>({
  value,
  defaultValue,
  onChange,
  options = [],
  placeholder,
  disabled,
  allowClear,
  mode,
  className,
  style,
  id,
  showSearch,
  "aria-label": ariaLabel,
}: SelectProps<T>) {
  const multi = mode === "multiple" || mode === "tags";
  const [inner, setInner] = useState<T[]>(() => {
    if (Array.isArray(defaultValue)) return defaultValue;
    return defaultValue === undefined || defaultValue === null ? [] : [defaultValue];
  });
  if (!multi) {
    const raw = Array.isArray(value) ? value[0] : value;
    const fallback = Array.isArray(defaultValue) ? defaultValue[0] : defaultValue;
    const firstValue = options.find((option) => String(option.value) !== "")?.value;
    const current = raw ?? fallback ?? firstValue;
    if (showSearch) {
      return (
        <SearchSelect
          id={id}
          ariaLabel={ariaLabel}
          className={className}
          style={style}
          value={current}
          options={options}
          placeholder={placeholder}
          disabled={disabled}
          allowClear={allowClear}
          onChange={(next) => (onChange as ((value: T | undefined) => void) | undefined)?.(next)}
        />
      );
    }
    return (
      <div className="relative">
        <select
          id={id}
          aria-label={ariaLabel}
          className={cn(fieldClass, "appearance-none pr-9", className)}
          style={style}
          value={current === undefined || current === null ? "" : String(current)}
          disabled={disabled}
          onChange={(event) => {
            const raw = event.target.value;
            if (raw === "") {
              setInner([]);
              (onChange as ((value: unknown) => void) | undefined)?.(undefined);
              return;
            }
            const match = options.find((option) => String(option.value) === raw);
            const next = (match ? match.value : raw) as T;
            (onChange as ((value: T) => void) | undefined)?.(next);
          }}
        >
          {options.some((option) => String(option.value) === "") ? null : allowClear ||
            current === undefined ||
            current === null ? (
            <option value="">{placeholder ?? "Select"}</option>
          ) : null}
          {options.map((option) => (
            <option key={String(option.value)} value={String(option.value)} disabled={option.disabled}>
              {typeof option.label === "string" ? option.label : String(option.value)}
            </option>
          ))}
        </select>
        <ChevronDown className="pointer-events-none absolute top-1/2 right-3 size-4 -translate-y-1/2 text-fg-muted" />
      </div>
    );
  }

  function update(next: T[]) {
    if (!Array.isArray(value)) setInner(next);
    (onChange as ((value: T[]) => void) | undefined)?.(next);
  }

  return (
    <MultiSelect
      value={Array.isArray(value) ? value : inner}
      options={options}
      placeholder={placeholder}
      disabled={disabled}
      tags={mode === "tags"}
      className={className}
      style={style}
      id={id}
      ariaLabel={ariaLabel}
      onChange={update}
      allowClear={allowClear}
    />
  );
}

function SearchSelect<T extends string | number>({
  id,
  ariaLabel,
  className,
  style,
  value,
  options,
  placeholder,
  disabled,
  allowClear,
  onChange,
}: {
  id?: string;
  ariaLabel?: string;
  className?: string;
  style?: CSSProperties;
  value: T | undefined;
  options: ReadonlyArray<SelectOption<T>>;
  placeholder?: string;
  disabled?: boolean;
  allowClear?: boolean;
  onChange: (value: T | undefined) => void;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const containerRef = useRef<HTMLDivElement>(null);
  const selected = options.find((option) => String(option.value) === String(value));
  const needle = draft.trim().toLowerCase();
  const visible = options.filter((option) => {
    if (String(option.value) === "") return false;
    if (!needle) return true;
    return `${String(option.value)} ${typeof option.label === "string" ? option.label : ""}`
      .toLowerCase()
      .includes(needle);
  });

  useEffect(() => {
    function onDown(event: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
        setDraft("");
      }
    }
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, []);

  function choose(next: T | undefined) {
    onChange(next);
    setOpen(false);
    setDraft("");
  }

  return (
    <div ref={containerRef} className={cn("relative", className)} style={style}>
      <div
        className={cn(
          fieldClass,
          "cursor-text items-center gap-2 pr-9",
          disabled && "cursor-not-allowed opacity-50",
        )}
        onClick={() => {
          if (!disabled) setOpen(true);
        }}
      >
        <input
          id={id}
          aria-label={ariaLabel}
          className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-fg-muted"
          placeholder={selected ? undefined : placeholder ?? "Select"}
          value={open ? draft : selected && typeof selected.label === "string" ? selected.label : value !== undefined ? String(value) : ""}
          disabled={disabled}
          onFocus={() => setOpen(true)}
          onChange={(event) => {
            setOpen(true);
            setDraft(event.target.value);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              setOpen(false);
              setDraft("");
              return;
            }
            if (event.key === "Enter" && open && visible.length > 0) {
              event.preventDefault();
              choose(visible[0].value);
            }
          }}
        />
        {allowClear && value !== undefined ? (
          <button
            type="button"
            aria-label="Clear selection"
            className="text-fg-muted hover:text-foreground"
            onClick={(event) => {
              event.stopPropagation();
              choose(undefined);
            }}
          >
            <X className="size-3.5" />
          </button>
        ) : null}
        <ChevronDown className="pointer-events-none absolute top-1/2 right-3 size-4 -translate-y-1/2 text-fg-muted" />
      </div>
      {open && !disabled ? (
        <div
          role="listbox"
          className="absolute z-50 mt-1 max-h-60 w-full overflow-auto rounded-md border border-border bg-surface p-1 shadow-lg"
        >
          {visible.length === 0 ? (
            <div className="px-2 py-1.5 text-xs text-fg-muted">No matches</div>
          ) : (
            visible.map((option) => (
              <button
                key={String(option.value)}
                type="button"
                role="option"
                aria-selected={String(option.value) === String(value)}
                disabled={option.disabled}
                className={cn(
                  "block w-full truncate rounded px-2 py-1.5 text-left text-sm outline-none",
                  String(option.value) === String(value)
                    ? "bg-primary/10 text-foreground"
                    : "text-fg-secondary hover:bg-surface-2 hover:text-foreground",
                )}
                onClick={() => choose(option.value)}
              >
                {typeof option.label === "string" ? option.label : String(option.value)}
              </button>
            ))
          )}
        </div>
      ) : null}
    </div>
  );
}

function MultiSelect<T extends string | number>({
  value,
  options,
  placeholder,
  disabled,
  tags,
  className,
  style,
  id,
  ariaLabel,
  onChange,
  allowClear,
}: {
  value: T[];
  options: ReadonlyArray<SelectOption<T>>;
  placeholder?: string;
  disabled?: boolean;
  tags?: boolean;
  className?: string;
  style?: CSSProperties;
  id?: string;
  ariaLabel?: string;
  onChange: (value: T[]) => void;
  allowClear?: boolean;
}) {
  const [draft, setDraft] = useState("");
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const known = useMemo(
    () => options.filter((option) => value.some((item) => String(item) === String(option.value))),
    [options, value],
  );

  useEffect(() => {
    function onDown(event: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, []);

  function add(item: T) {
    if (!value.some((existing) => String(existing) === String(item))) onChange([...value, item]);
  }

  function remove(item: T) {
    onChange(value.filter((existing) => String(existing) !== String(item)));
  }

  function commitDraft() {
    if (!tags || !draft.trim()) return;
    add(draft.trim() as unknown as T);
    setDraft("");
  }

  const shown = tags
    ? value.map((item) => ({ value: item, label: String(item) }))
    : known.length > 0
      ? known
      : value.map((item) => ({ value: item, label: String(item) }));

  return (
    <div ref={containerRef} className={cn("relative", className)} style={style}>
      <div
        className={cn(
          fieldClass,
          "h-auto min-h-9 cursor-text flex-wrap items-center gap-1.5 py-1",
          disabled && "cursor-not-allowed opacity-50",
        )}
        onClick={() => !disabled && setOpen((current) => !current)}
      >
        {shown.map((item) => (
          <span
            key={String(item.value)}
            className="inline-flex max-w-full items-center gap-1 rounded bg-surface-2 px-2 py-0.5 text-xs text-foreground"
          >
            <span className="truncate">{item.label}</span>
            {!disabled ? (
              <button
                type="button"
                aria-label={`Remove ${String(item.label)}`}
                className="text-fg-muted hover:text-foreground"
                onClick={(event) => {
                  event.stopPropagation();
                  remove(item.value);
                }}
              >
                <X className="size-3" />
              </button>
            ) : null}
          </span>
        ))}
        {tags || shown.length === 0 ? (
          <input
            id={id}
            aria-label={ariaLabel}
            className="min-w-[6rem] flex-1 bg-transparent text-sm outline-none placeholder:text-fg-muted"
            placeholder={shown.length === 0 ? placeholder ?? "Select" : ""}
            value={draft}
            disabled={disabled}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === ",") {
                event.preventDefault();
                commitDraft();
              }
              if (event.key === "Backspace" && draft === "" && value.length > 0) {
                remove(value[value.length - 1]);
              }
            }}
            onFocus={() => setOpen(true)}
          />
        ) : null}
        {allowClear && value.length > 0 && !disabled ? (
          <button
            type="button"
            aria-label="Clear selection"
            className="ml-auto text-fg-muted hover:text-foreground"
            onClick={(event) => {
              event.stopPropagation();
              onChange([]);
            }}
          >
            <X className="size-3.5" />
          </button>
        ) : (
          <ChevronDown className="ml-auto size-4 shrink-0 text-fg-muted" />
        )}
      </div>
      {open && !disabled && options.length > 0 ? (
        <div className="absolute z-50 mt-1 max-h-64 w-full overflow-auto rounded-md border border-border bg-popover p-1 shadow-lg">
          {options.map((option) => {
            const active = value.some((item) => String(item) === String(option.value));
            return (
              <button
                key={String(option.value)}
                type="button"
                disabled={option.disabled}
                className={cn(
                  "flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm",
                  active ? "bg-surface-2 text-foreground" : "text-fg-secondary hover:bg-surface-2",
                  option.disabled && "opacity-40",
                )}
                onClick={() => {
                  if (active) remove(option.value);
                  else add(option.value);
                }}
              >
                <span className={cn("flex size-4 items-center justify-center rounded border border-border", active && "border-primary bg-primary text-primary-foreground")}>
                  {active ? <Check className="size-3" /> : null}
                </span>
                <span className="truncate">{option.label}</span>
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Switch / Checkbox                                                   */
/* ------------------------------------------------------------------ */

export function Switch({
  checked = false,
  onChange,
  disabled,
  size,
  "aria-label": ariaLabel,
  id,
  className,
}: {
  checked?: boolean;
  onChange?: (checked: boolean) => void;
  disabled?: boolean;
  size?: "default" | "small";
  "aria-label"?: string;
  id?: string;
  className?: string;
}) {
  const small = size === "small";
  return (
    <button
      type="button"
      role="switch"
      id={id}
      aria-label={ariaLabel}
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange?.(!checked)}
      className={cn(
        "relative inline-flex shrink-0 items-center rounded-full border border-transparent transition-colors focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50",
        small ? "h-4 w-8" : "h-5 w-9",
        checked ? "bg-primary" : "bg-muted-foreground/35",
        className,
      )}
    >
      <span
        className={cn(
          "block rounded-full bg-white shadow-sm transition-transform",
          small ? "size-3" : "size-4",
          checked ? (small ? "translate-x-[18px]" : "translate-x-[18px]") : "translate-x-0.5",
        )}
      />
    </button>
  );
}

type CheckboxProps = Omit<InputHTMLAttributes<HTMLInputElement>, "type"> & {
  children?: ReactNode;
};

function CheckboxBase({ children, className, ...props }: CheckboxProps) {
  return (
    <label className={cn("inline-flex cursor-pointer items-center gap-2 text-sm text-foreground", className)}>
      <input
        type="checkbox"
        className="size-4 shrink-0 rounded border-border accent-primary"
        {...props}
      />
      {children}
    </label>
  );
}

type CheckboxGroupProps = {
  value?: Array<string | number>;
  onChange?: (value: Array<string | number>) => void;
  children: ReactNode;
  style?: CSSProperties;
  className?: string;
  disabled?: boolean;
};

function CheckboxGroup({ value = [], onChange, children, style, className, disabled }: CheckboxGroupProps) {
  const items = Children.map(children, (child) => {
    if (!isValidElement(child)) return child;
    const element = child as ReactElement<{ value?: string | number; checked?: boolean; disabled?: boolean }>;
    const itemValue = element.props.value;
    if (itemValue === undefined) return child;
    return cloneElement(element, {
      checked: value.some((item) => String(item) === String(itemValue)),
      disabled: disabled || element.props.disabled,
      onChange: (event: ChangeEvent<HTMLInputElement>) => {
        const next = event.target.checked
          ? [...value, itemValue]
          : value.filter((item) => String(item) !== String(itemValue));
        onChange?.(next);
      },
    } as Partial<{ checked: boolean; disabled: boolean }>);
  });
  return (
    <div className={cn("flex flex-col gap-2", className)} style={style}>
      {items}
    </div>
  );
}

export const Checkbox = Object.assign(CheckboxBase, { Group: CheckboxGroup });

/* ------------------------------------------------------------------ */
/* Tag / Alert / Empty / Spin / Space                                  */
/* ------------------------------------------------------------------ */

const TAG_TONES: Record<string, string> = {
  default: "border-border bg-surface-2 text-fg-secondary",
  blue: "border-blue-200 bg-blue-50 text-blue-700 dark:border-blue-500/30 dark:bg-blue-500/10 dark:text-blue-300",
  green: "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300",
  orange: "border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300",
  gold: "border-yellow-200 bg-yellow-50 text-yellow-700 dark:border-yellow-500/30 dark:bg-yellow-500/10 dark:text-yellow-300",
  volcano: "border-orange-200 bg-orange-50 text-orange-700 dark:border-orange-500/30 dark:bg-orange-500/10 dark:text-orange-300",
  red: "border-red-200 bg-red-50 text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300",
};

export function Tag({
  color = "default",
  className,
  style,
  title,
  children,
}: {
  color?: string;
  className?: string;
  style?: CSSProperties;
  title?: string;
  children: ReactNode;
}) {
  return (
    <span
      title={title}
      className={cn(
        "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 align-middle text-xs font-medium whitespace-nowrap",
        TAG_TONES[color] ?? "border-border bg-surface-2 text-fg-secondary",
        className,
      )}
      style={style}
    >
      {children}
    </span>
  );
}

const ALERT_TONES = {
  info: {
    box: "border-blue-200 bg-blue-50/80 text-blue-950 dark:border-blue-500/30 dark:bg-blue-500/10 dark:text-blue-100",
    icon: "text-blue-600 dark:text-blue-300",
    Icon: Info,
  },
  success: {
    box: "border-emerald-200 bg-emerald-50/80 text-emerald-950 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-100",
    icon: "text-emerald-600 dark:text-emerald-300",
    Icon: CheckCircle2,
  },
  warning: {
    box: "border-amber-200 bg-amber-50/80 text-amber-950 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-100",
    icon: "text-amber-600 dark:text-amber-300",
    Icon: AlertTriangle,
  },
  error: {
    box: "border-red-200 bg-red-50/80 text-red-950 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-100",
    icon: "text-red-600 dark:text-red-300",
    Icon: XCircle,
  },
} as const;

export function Alert({
  type = "info",
  showIcon = false,
  title,
  message,
  description,
  action,
  style,
  className,
  closable,
}: {
  type?: keyof typeof ALERT_TONES;
  showIcon?: boolean;
  title?: ReactNode;
  message?: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  style?: CSSProperties;
  className?: string;
  closable?: boolean | { onClose?: () => void };
}) {
  const [visible, setVisible] = useState(true);
  const tone = ALERT_TONES[type] ?? ALERT_TONES.info;
  if (!visible) return null;
  const heading = title ?? message;
  return (
    <div
      role="alert"
      className={cn("flex items-start gap-3 rounded-lg border px-4 py-3 text-sm", tone.box, className)}
      style={style}
    >
      {showIcon ? <tone.Icon className={cn("mt-0.5 size-4 shrink-0", tone.icon)} aria-hidden="true" /> : null}
      <div className="min-w-0 flex-1">
        {heading ? <div className="font-medium">{heading}</div> : null}
        {description ? <div className={cn("text-sm opacity-90", heading && "mt-0.5")}>{description}</div> : null}
      </div>
      {action ? <div data-slot="alert-action" className="shrink-0">{action}</div> : null}
      {closable ? (
        <button
          type="button"
          aria-label="Close alert"
          className="shrink-0 rounded p-0.5 opacity-60 hover:opacity-100"
          onClick={() => {
            setVisible(false);
            if (typeof closable === "object") closable.onClose?.();
          }}
        >
          <X className="size-3.5" />
        </button>
      ) : null}
    </div>
  );
}

function Empty({ description, className, image }: { description?: ReactNode; className?: string; image?: unknown }) {
  void image;
  return (
    <div className={cn("flex flex-col items-center justify-center gap-2 px-6 py-10 text-center", className)}>
      <Search className="size-6 text-fg-muted/60" aria-hidden="true" />
      <div className="text-sm text-fg-muted">{description ?? "No data"}</div>
    </div>
  );
}
Empty.PRESENTED_IMAGE_SIMPLE = true;

export { Empty };

export function Spin({ size = "default", className }: { size?: "small" | "default" | "large"; className?: string }) {
  return (
    <Loader2
      aria-label="Loading"
      className={cn(
        "animate-spin text-fg-muted",
        size === "small" ? "size-3.5" : size === "large" ? "size-6" : "size-4",
        className,
      )}
    />
  );
}

export function Space({
  size = 8,
  direction = "horizontal",
  align = "center",
  wrap = false,
  style,
  className,
  children,
}: {
  size?: number | "small" | "middle" | "large";
  direction?: "horizontal" | "vertical";
  align?: CSSProperties["alignItems"];
  wrap?: boolean;
  style?: CSSProperties;
  className?: string;
  children: ReactNode;
}) {
  const gap = typeof size === "number" ? size : size === "small" ? 4 : size === "large" ? 16 : 8;
  return (
    <div
      className={cn(direction === "vertical" ? "flex flex-col" : "flex flex-row", wrap && "flex-wrap", className)}
      style={{ gap, alignItems: align, ...style }}
    >
      {children}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Table                                                               */
/* ------------------------------------------------------------------ */

export type ColumnType<T> = {
  title?: ReactNode;
  dataIndex?: keyof T | string;
  key?: string;
  width?: number | string;
  align?: "left" | "center" | "right";
  ellipsis?: boolean;
  className?: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  render?: (value: any, record: T, index: number) => ReactNode;
};

export type TableColumnsType<T> = ColumnType<T>[];

type TableProps<T> = {
  columns: TableColumnsType<T>;
  dataSource: T[];
  rowKey: keyof T | ((record: T) => string | number);
  pagination?: false | Record<string, unknown>;
  loading?: boolean;
  locale?: { emptyText?: ReactNode };
  size?: "small" | "middle" | "large";
  className?: string;
  onRow?: (record: T, index?: number) => {
    onClick?: (event: React.MouseEvent<HTMLTableRowElement>) => void;
    style?: CSSProperties;
    className?: string;
  };
  scroll?: { x?: number | string; y?: number | string };
};

export function Table<T>({
  columns,
  dataSource,
  rowKey,
  loading = false,
  locale,
  size = "middle",
  className,
  onRow,
  scroll,
}: TableProps<T>) {
  const keyOf = (row: T, index: number) =>
    typeof rowKey === "function"
      ? rowKey(row)
      : String((row as Record<string, unknown>)[String(rowKey)] ?? index);
  const cellPad = size === "small" ? "px-3 py-2" : "px-4 py-3";
  return (
    <div className={cn("relative w-full overflow-x-auto", className)}>
      <table className="w-full border-collapse text-sm" style={scroll?.x ? { minWidth: scroll.x } : undefined}>
        <thead>
          <tr className="border-b border-border bg-surface-2/60">
            {columns.map((column, index) => (
              <th
                key={column.key ?? String(column.dataIndex ?? index)}
                className={cn(
                  "h-10 whitespace-nowrap text-left align-middle text-xs font-medium tracking-wide text-fg-muted uppercase",
                  cellPad,
                  column.className,
                )}
                style={{ width: column.width, textAlign: column.align }}
              >
                {column.title}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {dataSource.length === 0 ? (
            <tr>
              <td colSpan={columns.length} className="border-b border-border">
                {locale?.emptyText ?? <Empty />}
              </td>
            </tr>
          ) : (
            dataSource.map((row, rowIndex) => {
              const rowProps = onRow?.(row, rowIndex);
              return (
                <tr
                  key={keyOf(row, rowIndex)}
                  className={cn(
                    "border-b border-border transition-colors last:border-0 hover:bg-surface-2/60",
                    rowProps?.className,
                  )}
                  style={rowProps?.style}
                  onClick={rowProps?.onClick}
                >
                  {columns.map((column, columnIndex) => {
                    const value =
                      column.dataIndex === undefined
                        ? undefined
                        : (row as Record<string, unknown>)[String(column.dataIndex)];
                    return (
                      <td
                        key={column.key ?? String(column.dataIndex ?? columnIndex)}
                        className={cn("align-middle text-foreground", cellPad, column.className)}
                        style={{ textAlign: column.align }}
                      >
                        {column.ellipsis ? (
                          <span className="block max-w-[28rem] truncate" title={typeof value === "string" ? value : undefined}>
                            {column.render ? column.render(value, row, rowIndex) : (value as ReactNode)}
                          </span>
                        ) : column.render ? (
                          column.render(value, row, rowIndex)
                        ) : (
                          (value as ReactNode)
                        )}
                      </td>
                    );
                  })}
                </tr>
              );
            })
          )}
        </tbody>
      </table>
      {loading ? (
        <div className="absolute inset-0 grid place-items-center bg-background/50 backdrop-blur-[1px]">
          <Loader2 className="size-5 animate-spin text-fg-muted" aria-label="Loading" />
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Tabs / Segmented / Breadcrumb                                       */
/* ------------------------------------------------------------------ */

export type TabItem = { key: string; label: ReactNode; children?: ReactNode; disabled?: boolean };

export function Tabs({
  items,
  activeKey,
  defaultActiveKey,
  onChange,
  className,
}: {
  items: TabItem[];
  activeKey?: string;
  defaultActiveKey?: string;
  onChange?: (key: string) => void;
  className?: string;
}) {
  const [inner, setInner] = useState(defaultActiveKey ?? items[0]?.key ?? "");
  const active = activeKey ?? inner;
  const current = items.find((item) => item.key === active) ?? items[0];
  return (
    <div className={className}>
      <div role="tablist" className="mb-4 flex flex-wrap gap-1 border-b border-border">
        {items.map((item) => {
          const selected = item.key === current?.key;
          return (
            <button
              key={item.key}
              role="tab"
              aria-selected={selected}
              disabled={item.disabled}
              className={cn(
                "-mb-px border-b-2 px-3 py-2 text-sm font-medium transition-colors",
                selected
                  ? "border-primary text-foreground"
                  : "border-transparent text-fg-muted hover:text-foreground",
                item.disabled && "opacity-40",
              )}
              onClick={() => {
                if (!activeKey) setInner(item.key);
                onChange?.(item.key);
              }}
            >
              {item.label}
            </button>
          );
        })}
      </div>
      <div role="tabpanel">{current?.children}</div>
    </div>
  );
}

export function Segmented<T extends string>({
  value,
  onChange,
  options,
  "aria-label": ariaLabel,
  disabled,
  className,
}: {
  value: T;
  onChange?: (value: T) => void;
  options: Array<{ label: ReactNode; value: T; disabled?: boolean }>;
  "aria-label"?: string;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className={cn("inline-flex gap-1 rounded-lg border border-border bg-surface-2 p-1", className)}
    >
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={option.value === value}
          disabled={disabled || option.disabled}
          className={cn(
            "rounded-md px-3 py-1 text-xs font-semibold transition-colors disabled:opacity-40",
            option.value === value
              ? "bg-surface text-foreground shadow-sm"
              : "text-fg-muted hover:text-foreground",
          )}
          onClick={() => onChange?.(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export function Breadcrumb({ items, style }: { items: Array<{ title: ReactNode; href?: string }>; style?: CSSProperties }) {
  return (
    <nav aria-label="Breadcrumb" className="flex flex-wrap items-center gap-1.5 text-sm text-fg-muted" style={style}>
      {items.map((item, index) => (
        <span key={index} className="inline-flex items-center gap-1.5">
          {index > 0 ? <ChevronRight className="size-3.5 text-fg-muted/60" aria-hidden="true" /> : null}
          {item.href ? (
            <Link href={item.href} className="hover:text-foreground">
              {item.title}
            </Link>
          ) : (
            <span className={index === items.length - 1 ? "font-medium text-foreground" : undefined}>
              {item.title}
            </span>
          )}
        </span>
      ))}
    </nav>
  );
}

/* ------------------------------------------------------------------ */
/* Result / Descriptions                                               */
/* ------------------------------------------------------------------ */

export function Result({
  status,
  title,
  subTitle,
}: {
  status?: string;
  title?: ReactNode;
  subTitle?: ReactNode;
}) {
  const danger = String(status ?? "").startsWith("4") || String(status ?? "").startsWith("5");
  return (
    <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-border bg-surface px-6 py-16 text-center">
      <div className={cn("grid size-12 place-items-center rounded-full", danger ? "bg-destructive/10 text-destructive" : "bg-surface-2 text-fg-muted")}>
        <CircleAlert className="size-6" />
      </div>
      <div className="text-2xl font-semibold text-foreground">{title ?? status}</div>
      {subTitle ? <div className="text-sm text-fg-muted">{subTitle}</div> : null}
    </div>
  );
}

export function Descriptions({
  items,
  column = 1,
  title,
  size,
  bordered,
  style,
}: {
  items: Array<{ key?: string | number; label: ReactNode; children: ReactNode }>;
  column?: number | { xs?: number; sm?: number; md?: number; lg?: number; xl?: number };
  title?: ReactNode;
  size?: "small" | "middle" | "large";
  bordered?: boolean;
  style?: CSSProperties;
}) {
  const columns = typeof column === "number" ? column : column.lg ?? column.md ?? column.sm ?? column.xs ?? 1;
  return (
    <div style={style}>
      {title ? <div className="mb-2 text-sm font-semibold text-foreground">{title}</div> : null}
      <dl
        className={cn(
          "grid gap-x-4 gap-y-2",
          columns === 2 && "sm:grid-cols-2",
          columns >= 3 && "sm:grid-cols-2 lg:grid-cols-3",
          size === "small" && "text-xs",
          bordered && "rounded-lg border border-border p-3",
        )}
      >
        {items.map((item, index) => (
          <div key={item.key ?? index} className="flex min-w-0 flex-col gap-0.5">
            <dt className="text-xs text-fg-muted">{item.label}</dt>
            <dd className="min-w-0 text-sm text-foreground">{item.children}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Dialog / Drawer                                                     */
/* ------------------------------------------------------------------ */

type ModalProps = {
  open?: boolean;
  title?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode | null;
  onCancel?: () => void;
  onOk?: () => void | Promise<void>;
  okText?: ReactNode;
  cancelText?: ReactNode;
  confirmLoading?: boolean;
  okButtonProps?: { disabled?: boolean; danger?: boolean };
  cancelButtonProps?: { disabled?: boolean };
  width?: number;
  destroyOnHidden?: boolean;
  closable?: boolean;
  keyboard?: boolean;
  mask?: { closable?: boolean } | boolean;
  className?: string;
};

export function Modal({
  open = false,
  title,
  children,
  footer,
  onCancel,
  onOk,
  okText = "OK",
  cancelText = "Cancel",
  confirmLoading = false,
  okButtonProps,
  cancelButtonProps,
  width = 520,
  destroyOnHidden = false,
  closable = true,
  keyboard = true,
  mask,
}: ModalProps) {
  if (!open && destroyOnHidden) return null;
  const maskClosable = typeof mask === "object" ? mask.closable !== false : mask !== false;
  return (
    <DialogPrimitive.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) onCancel?.();
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/45 backdrop-blur-[1px] data-[state=closed]:animate-out data-[state=open]:animate-in data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />
        <DialogPrimitive.Content
          aria-describedby={undefined}
          className="fixed top-1/2 left-1/2 z-50 flex max-h-[90vh] w-[calc(100vw-2rem)] -translate-x-1/2 -translate-y-1/2 flex-col gap-4 overflow-hidden rounded-xl border border-border bg-popover p-6 text-popover-foreground shadow-xl outline-none data-[state=closed]:animate-out data-[state=open]:animate-in data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0"
          style={{ maxWidth: width }}
          onEscapeKeyDown={(event) => {
            if (!keyboard) event.preventDefault();
          }}
          onInteractOutside={(event) => {
            if (!maskClosable) event.preventDefault();
          }}
        >
          <div className="flex items-start justify-between gap-4">
            {title ? <DialogPrimitive.Title className="text-base font-semibold">{title}</DialogPrimitive.Title> : <span />}
            {closable ? (
              <DialogPrimitive.Close
                aria-label="Close"
                className="rounded p-1 text-fg-muted hover:bg-surface-2 hover:text-foreground"
              >
                <X className="size-4" />
              </DialogPrimitive.Close>
            ) : null}
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
          {footer === null ? null : footer ?? (
            <div className="flex justify-end gap-2">
              <Button onClick={onCancel} disabled={cancelButtonProps?.disabled || confirmLoading}>
                {cancelText}
              </Button>
              <Button
                type="primary"
                danger={okButtonProps?.danger}
                loading={confirmLoading}
                disabled={okButtonProps?.disabled}
                onClick={() => void onOk?.()}
              >
                {okText}
              </Button>
            </div>
          )}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

type DrawerProps = {
  open?: boolean;
  size?: "default" | "large" | number;
  styles?: { body?: CSSProperties; header?: CSSProperties; footer?: CSSProperties };
  title?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  extra?: ReactNode;
  onClose?: () => void;
  width?: number;
  placement?: "right" | "left";
  destroyOnHidden?: boolean;
  closable?: boolean;
};

export function Drawer({
  open = false,
  title,
  children,
  footer,
  extra,
  onClose,
  width = 480,
  placement = "right",
  destroyOnHidden = false,
  closable = true,
  size,
  styles,
}: DrawerProps) {
  if (!open && destroyOnHidden) return null;
  return (
    <DialogPrimitive.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose?.();
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/40 backdrop-blur-[1px] data-[state=closed]:animate-out data-[state=open]:animate-in data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />
        <DialogPrimitive.Content
          aria-describedby={undefined}
          className={cn(
            "fixed top-0 z-50 flex h-full max-w-[100vw] flex-col border-border bg-popover text-popover-foreground shadow-2xl outline-none data-[state=closed]:animate-out data-[state=open]:animate-in data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0",
            placement === "right" ? "right-0 border-l" : "left-0 border-r",
          )}
          style={{ width: typeof size === "number" ? size : size === "large" ? Math.max(width, 640) : width }}
        >
          <div className="flex items-start justify-between gap-3 border-b border-border px-5 py-3.5" style={styles?.header}>
            {title ? <DialogPrimitive.Title className="text-base font-semibold">{title}</DialogPrimitive.Title> : <span />}
            <div className="flex items-center gap-2">
              {extra}
              {closable ? (
                <DialogPrimitive.Close aria-label="Close" className="rounded p-1 text-fg-muted hover:bg-surface-2 hover:text-foreground">
                  <X className="size-4" />
                </DialogPrimitive.Close>
              ) : null}
            </div>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-5" style={styles?.body}>{children}</div>
          {footer ? <div className="border-t border-border px-5 py-3" style={styles?.footer}>{footer}</div> : null}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

/* ------------------------------------------------------------------ */
/* Tooltip / Popover / Popconfirm / Dropdown                           */
/* ------------------------------------------------------------------ */

export function Tooltip({
  title,
  children,
  placement = "top",
}: {
  title?: ReactNode;
  children: ReactNode;
  placement?: "top" | "bottom" | "left" | "right";
}) {
  if (!title) return <>{children}</>;
  return (
    <TooltipPrimitive.Provider delayDuration={180}>
      <TooltipPrimitive.Root>
        <TooltipPrimitive.Trigger asChild>{children}</TooltipPrimitive.Trigger>
        <TooltipPrimitive.Portal>
          <TooltipPrimitive.Content
            side={placement}
            sideOffset={6}
            className="z-[70] max-w-80 rounded-md border border-border bg-popover px-2.5 py-1.5 text-xs text-popover-foreground shadow-md"
          >
            {title}
          </TooltipPrimitive.Content>
        </TooltipPrimitive.Portal>
      </TooltipPrimitive.Root>
    </TooltipPrimitive.Provider>
  );
}

export function Popover({
  content,
  children,
  trigger = "hover",
}: {
  content: ReactNode;
  children: ReactNode;
  trigger?: "hover" | "click";
}) {
  if (trigger === "click") {
    return (
      <DropdownMenuPrimitive.Root>
        <DropdownMenuPrimitive.Trigger asChild>{children}</DropdownMenuPrimitive.Trigger>
        <DropdownMenuPrimitive.Portal>
          <DropdownMenuPrimitive.Content
            sideOffset={6}
            className="z-[70] rounded-lg border border-border bg-popover p-3 text-popover-foreground shadow-xl"
          >
            {content}
          </DropdownMenuPrimitive.Content>
        </DropdownMenuPrimitive.Portal>
      </DropdownMenuPrimitive.Root>
    );
  }
  return (
    <TooltipPrimitive.Provider delayDuration={120}>
      <TooltipPrimitive.Root>
        <TooltipPrimitive.Trigger asChild>{children}</TooltipPrimitive.Trigger>
        <TooltipPrimitive.Portal>
          <TooltipPrimitive.Content
            side="top"
            sideOffset={8}
            className="z-[70] rounded-lg border border-border bg-popover p-3 text-popover-foreground shadow-xl"
          >
            {content}
          </TooltipPrimitive.Content>
        </TooltipPrimitive.Portal>
      </TooltipPrimitive.Root>
    </TooltipPrimitive.Provider>
  );
}

export function Popconfirm({
  title,
  description,
  okText = "OK",
  cancelText = "Cancel",
  okButtonProps,
  onConfirm,
  children,
}: {
  title: ReactNode;
  description?: ReactNode;
  okText?: ReactNode;
  cancelText?: ReactNode;
  okButtonProps?: { danger?: boolean };
  onConfirm?: () => void | Promise<void>;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  return (
    <DropdownMenuPrimitive.Root open={open} onOpenChange={setOpen}>
      <DropdownMenuPrimitive.Trigger asChild>{children}</DropdownMenuPrimitive.Trigger>
      <DropdownMenuPrimitive.Portal>
        <DropdownMenuPrimitive.Content
          side="top"
          sideOffset={6}
          className="z-[70] w-72 rounded-lg border border-border bg-popover p-3 text-popover-foreground shadow-xl"
        >
          <div className="text-sm font-medium">{title}</div>
          {description ? <div className="mt-1 text-xs text-fg-muted">{description}</div> : null}
          <div className="mt-3 flex justify-end gap-2">
            <DropdownMenuPrimitive.Item
              className="inline-flex h-8 items-center rounded-md border border-border px-3 text-xs text-foreground outline-none hover:bg-surface-2"
              onSelect={() => setOpen(false)}
            >
              {cancelText}
            </DropdownMenuPrimitive.Item>
            <DropdownMenuPrimitive.Item
              className={cn(
                "inline-flex h-8 items-center rounded-md px-3 text-xs font-medium text-white outline-none",
                okButtonProps?.danger ? "bg-destructive hover:bg-destructive/90" : "bg-primary hover:bg-primary/90",
              )}
              onSelect={() => {
                if (busy) return;
                setBusy(true);
                Promise.resolve(onConfirm?.()).finally(() => {
                  setBusy(false);
                  setOpen(false);
                });
              }}
            >
              {busy ? <Loader2 className="mr-1 size-3 animate-spin" /> : null}
              {okText}
            </DropdownMenuPrimitive.Item>
          </div>
        </DropdownMenuPrimitive.Content>
      </DropdownMenuPrimitive.Portal>
    </DropdownMenuPrimitive.Root>
  );
}

export type MenuItemType = {
  key?: string;
  label?: ReactNode;
  danger?: boolean;
  disabled?: boolean;
  onClick?: () => void;
  type?: "divider";
};

export type MenuProps = { items: MenuItemType[]; onClick?: (info: { key: string }) => void };

export function Dropdown({
  menu,
  trigger = "hover",
  children,
}: {
  menu: MenuProps;
  trigger?: "hover" | "click" | Array<"hover" | "click">;
  children: ReactNode;
}) {
  void trigger;
  return (
    <DropdownMenuPrimitive.Root>
      <DropdownMenuPrimitive.Trigger asChild>{children}</DropdownMenuPrimitive.Trigger>
      <DropdownMenuPrimitive.Portal>
        <DropdownMenuPrimitive.Content
          sideOffset={6}
          className="z-[70] min-w-52 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
        >
          {menu.items.map((item, index) =>
            item.type === "divider" ? (
              <DropdownMenuPrimitive.Separator key={item.key ?? `divider-${index}`} className="-mx-1 my-1 h-px bg-border" />
            ) : (
              <DropdownMenuPrimitive.Item
                key={item.key ?? `item-${index}`}
                disabled={item.disabled}
                className={cn(
                  "flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm outline-none select-none",
                  item.danger
                    ? "text-destructive focus:bg-destructive/10"
                    : "text-fg-secondary focus:bg-surface-2 focus:text-foreground",
                  item.disabled && "opacity-40",
                )}
                onSelect={() => {
                  if (item.key) menu.onClick?.({ key: item.key });
                  item.onClick?.();
                }}
              >
                {item.label}
              </DropdownMenuPrimitive.Item>
            ),
          )}
        </DropdownMenuPrimitive.Content>
      </DropdownMenuPrimitive.Portal>
    </DropdownMenuPrimitive.Root>
  );
}

/* ------------------------------------------------------------------ */
/* Upload                                                              */
/* ------------------------------------------------------------------ */

export function Upload({
  beforeUpload,
  children,
  maxCount,
  showUploadList,
  accept,
}: {
  beforeUpload?: (file: File) => boolean | void;
  children: ReactNode;
  maxCount?: number;
  showUploadList?: boolean;
  accept?: string;
}) {
  void showUploadList;
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <>
      <span onClick={() => inputRef.current?.click()} className="inline-flex">
        {children}
      </span>
      <input
        ref={inputRef}
        type="file"
        className="hidden"
        accept={accept}
        multiple={(maxCount ?? 1) > 1}
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []);
          for (const file of files.slice(0, maxCount ?? 1)) beforeUpload?.(file);
          event.target.value = "";
        }}
      />
    </>
  );
}

/* ------------------------------------------------------------------ */
/* Toasts + confirm dialogs                                            */
/* ------------------------------------------------------------------ */

type ToastKind = "success" | "error" | "info" | "warning";
type ToastItem = { id: number; kind: ToastKind; content: ReactNode; duration: number };
type MessageConfig = string | { content: ReactNode; duration?: number };

type AppApi = {
  message: {
    success: (content: MessageConfig) => void;
    error: (content: MessageConfig) => void;
    info: (content: MessageConfig) => void;
    warning: (content: MessageConfig) => void;
    loading: (content: MessageConfig) => void;
  };
  modal: {
    confirm: (config: ConfirmConfig) => void;
  };
};

type ConfirmConfig = {
  title: ReactNode;
  content?: ReactNode;
  okText?: ReactNode;
  cancelText?: ReactNode;
  okButtonProps?: { danger?: boolean; disabled?: boolean };
  onOk?: () => void | Promise<void>;
  onCancel?: () => void;
};

const AppContext = createContext<AppApi | null>(null);

let toastSeq = 0;

export function useApp(): AppApi {
  const value = useContext(AppContext);
  if (value) return value;
  const noop = () => undefined;
  return {
    message: { success: noop, error: noop, info: noop, warning: noop, loading: noop },
    modal: { confirm: noop },
  };
}

export const App = Object.assign(
  function App({ children }: { children: ReactNode }) {
    return <UIProvider>{children}</UIProvider>;
  },
  { useApp },
);

export function UIProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [confirmState, setConfirmState] = useState<(ConfirmConfig & { id: number }) | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  const remove = useCallback((id: number) => {
    setToasts((current) => current.filter((toast) => toast.id !== id));
  }, []);

  const push = useCallback(
    (kind: ToastKind, content: MessageConfig) => {
      const config = typeof content === "string" ? { content } : content;
      const id = ++toastSeq;
      const item: ToastItem = {
        id,
        kind,
        content: config.content,
        duration: config.duration ?? (kind === "error" ? 5 : 3.6),
      };
      setToasts((current) => [...current.slice(-4), item]);
    },
    [],
  );

  const api = useMemo<AppApi>(
    () => ({
      message: {
        success: (content) => push("success", content),
        error: (content) => push("error", content),
        info: (content) => push("info", content),
        warning: (content) => push("warning", content),
        loading: (content) => push("info", content),
      },
      modal: {
        confirm: (config) => setConfirmState({ ...config, id: ++toastSeq }),
      },
    }),
    [push],
  );

  return (
    <AppContext.Provider value={api}>
      {children}
      <div className="pointer-events-none fixed top-4 right-4 z-[100] flex w-[min(24rem,calc(100vw-2rem))] flex-col gap-2">
        {toasts.map((toast) => (
          <Toast key={toast.id} toast={toast} onClose={() => remove(toast.id)} />
        ))}
      </div>
      <Modal
        open={confirmState !== null}
        title={confirmState?.title}
        onCancel={() => {
          if (confirmBusy) return;
          confirmState?.onCancel?.();
          setConfirmState(null);
        }}
        okText={confirmState?.okText ?? "OK"}
        cancelText={confirmState?.cancelText ?? "Cancel"}
        confirmLoading={confirmBusy}
        okButtonProps={{ danger: confirmState?.okButtonProps?.danger, disabled: confirmState?.okButtonProps?.disabled }}
        onOk={async () => {
          if (!confirmState) return;
          setConfirmBusy(true);
          try {
            await confirmState.onOk?.();
          } finally {
            setConfirmBusy(false);
            setConfirmState(null);
          }
        }}
      >
        {confirmState?.content ? <div className="text-sm text-fg-secondary">{confirmState.content}</div> : null}
      </Modal>
    </AppContext.Provider>
  );
}

function Toast({ toast, onClose }: { toast: ToastItem; onClose: () => void }) {
  useEffect(() => {
    const timer = window.setTimeout(onClose, Math.max(1, toast.duration) * 1000);
    return () => window.clearTimeout(timer);
  }, [onClose, toast.duration]);
  const tone =
    toast.kind === "success"
      ? "border-emerald-200 bg-emerald-50 text-emerald-900 dark:border-emerald-500/30 dark:bg-emerald-950 dark:text-emerald-100"
      : toast.kind === "error"
        ? "border-red-200 bg-red-50 text-red-900 dark:border-red-500/30 dark:bg-red-950 dark:text-red-100"
        : toast.kind === "warning"
          ? "border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-500/30 dark:bg-amber-950 dark:text-amber-100"
          : "border-border bg-popover text-popover-foreground";
  const Icon = toast.kind === "success" ? CheckCircle2 : toast.kind === "error" ? XCircle : toast.kind === "warning" ? AlertTriangle : Info;
  return (
    <div
      role="status"
      className={cn(
        "pointer-events-auto flex items-start gap-2.5 rounded-lg border px-3.5 py-2.5 text-sm shadow-lg",
        tone,
      )}
    >
      <Icon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
      <div className="min-w-0 flex-1">{toast.content}</div>
      <button type="button" aria-label="Dismiss" className="opacity-60 hover:opacity-100" onClick={onClose}>
        <X className="size-3.5" />
      </button>
    </div>
  );
}


/* ------------------------------------------------------------------ */
/* Theme compatibility                                                 */
/* ------------------------------------------------------------------ */

const TOKENS = {
  colorText: "var(--foreground)",
  colorTextSecondary: "var(--fg-secondary)",
  colorTextTertiary: "var(--fg-muted)",
  colorFillTertiary: "var(--surface-2)",
  colorBorder: "var(--border)",
  colorBorderSecondary: "var(--surface-2)",
  colorInfo: "#2563eb",
  colorInfoBg: "var(--tone-running-bg)",
  colorInfoBorder: "var(--tone-running-border)",
  colorSuccess: "#16a34a",
  colorWarning: "#d97706",
  colorWarningBg: "var(--tone-cancelled-bg)",
  colorWarningBorder: "var(--tone-cancelled-border)",
  colorError: "#dc2626",
  colorErrorBg: "var(--tone-failed-bg)",
  colorErrorBorder: "var(--tone-failed-border)",
  fontFamily: "var(--font-sans)",
  fontFamilyCode: "var(--font-mono)",
};

export const theme = {
  useToken: () => ({ token: TOKENS }),
  defaultAlgorithm: "default",
  darkAlgorithm: "dark",
};

export function ConfigProvider({ children }: { children: ReactNode; [key: string]: unknown }) {
  return <>{children}</>;
}

/* Small helper used by the connections probe tables. */
export type { ToastItem };

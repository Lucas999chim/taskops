"use client";

import { Loader2 } from "lucide-react";
import { useState } from "react";

import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { App } from "@/components/ui/kit";
import { apiFetch } from "@/lib/api";
import {
  explainPasswordChangeError,
  PASSWORD_MIN_LENGTH,
  validatePasswordChange,
  type PasswordChangeField,
} from "@/lib/passwordChange";
import { cn } from "@/lib/utils";

type Touched = Record<PasswordChangeField, boolean>;

const UNTOUCHED: Touched = { current: false, next: false, confirm: false };

function FieldError({ field, text }: { field: PasswordChangeField; text?: string }) {
  if (!text) return null;
  return (
    <p id={`change-password-${field}-error`} role="alert" className="text-xs text-destructive">
      {text}
    </p>
  );
}

export function ChangePasswordDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { message } = App.useApp();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [touched, setTouched] = useState<Touched>(UNTOUCHED);
  const [submitted, setSubmitted] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const errors = validatePasswordChange(current, next, confirm);
  const fieldError = (field: PasswordChangeField) =>
    submitted || touched[field] ? errors[field] : undefined;

  function touch(field: PasswordChangeField) {
    setTouched((state) => (state[field] ? state : { ...state, [field]: true }));
  }

  /** The parent unmounts the dialog when it closes; clear secrets either way. */
  function close() {
    setCurrent("");
    setNext("");
    setConfirm("");
    setTouched(UNTOUCHED);
    setSubmitted(false);
    setFormError(null);
    onOpenChange(false);
  }

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    setSubmitted(true);
    setFormError(null);
    if (Object.keys(errors).length > 0) return;
    setSubmitting(true);
    try {
      const response = await apiFetch("/auth/change-password", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ current_password: current, new_password: next }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        setFormError(explainPasswordChangeError(body, response.status));
        return;
      }
      close();
      message.success("Password changed");
    } catch (cause: unknown) {
      setFormError(cause instanceof Error ? cause.message : "Password change failed.");
    } finally {
      setSubmitting(false);
    }
  }

  function fieldClass(field: PasswordChangeField) {
    return cn(fieldError(field) && "border-destructive focus-visible:border-destructive");
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!submitting && !nextOpen) close();
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Change password</DialogTitle>
          <DialogDescription>
            Enter your current password and choose a new one. Other sessions signed in to this
            account will be signed out.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={onSubmit} noValidate className="flex min-h-0 flex-1 flex-col gap-4">
          <DialogBody className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="change-password-current">Current password</Label>
              <Input
                id="change-password-current"
                name="current-password"
                type="password"
                autoComplete="current-password"
                autoFocus
                value={current}
                aria-invalid={fieldError("current") ? true : undefined}
                aria-describedby={
                  fieldError("current") ? "change-password-current-error" : undefined
                }
                className={fieldClass("current")}
                onChange={(event) => setCurrent(event.target.value)}
                onBlur={() => touch("current")}
              />
              <FieldError field="current" text={fieldError("current")} />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="change-password-new">New password</Label>
              <Input
                id="change-password-new"
                name="new-password"
                type="password"
                autoComplete="new-password"
                value={next}
                aria-invalid={fieldError("next") ? true : undefined}
                aria-describedby={
                  fieldError("next") ? "change-password-next-error" : "change-password-new-hint"
                }
                className={fieldClass("next")}
                onChange={(event) => setNext(event.target.value)}
                onBlur={() => touch("next")}
              />
              <p id="change-password-new-hint" className="text-xs text-fg-muted">
                At least {PASSWORD_MIN_LENGTH} characters, different from your current password.
              </p>
              <FieldError field="next" text={fieldError("next")} />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="change-password-confirm">Confirm new password</Label>
              <Input
                id="change-password-confirm"
                name="confirm-password"
                type="password"
                autoComplete="new-password"
                value={confirm}
                aria-invalid={fieldError("confirm") ? true : undefined}
                aria-describedby={
                  fieldError("confirm") ? "change-password-confirm-error" : undefined
                }
                className={fieldClass("confirm")}
                onChange={(event) => setConfirm(event.target.value)}
                onBlur={() => touch("confirm")}
              />
              <FieldError field="confirm" text={fieldError("confirm")} />
            </div>
            {formError ? (
              <div
                role="alert"
                className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive"
              >
                {formError}
              </div>
            ) : null}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={close} disabled={submitting}>
              Cancel
            </Button>
            <Button type="submit" disabled={submitting}>
              {submitting ? (
                <>
                  <Loader2 className="animate-spin" aria-hidden="true" />
                  Changing…
                </>
              ) : (
                "Change password"
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

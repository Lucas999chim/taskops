/** Client-side rules for the self-service password change dialog. */

// Keep in sync with PASSWORD_MIN_LENGTH / PASSWORD_MAX_LENGTH in the backend.
export const PASSWORD_MIN_LENGTH = 6;
export const PASSWORD_MAX_LENGTH = 256;

export type PasswordChangeField = "current" | "next" | "confirm";
export type PasswordChangeErrors = Partial<Record<PasswordChangeField, string>>;

export function validatePasswordChange(
  current: string,
  next: string,
  confirm: string,
): PasswordChangeErrors {
  const errors: PasswordChangeErrors = {};
  if (current.length === 0) {
    errors.current = "Enter your current password.";
  } else if (current.length > PASSWORD_MAX_LENGTH) {
    errors.current = `Current password must be at most ${PASSWORD_MAX_LENGTH} characters.`;
  }
  if (next.length === 0) {
    errors.next = "Enter a new password.";
  } else if (next.length < PASSWORD_MIN_LENGTH) {
    errors.next = `New password must be at least ${PASSWORD_MIN_LENGTH} characters.`;
  } else if (next.length > PASSWORD_MAX_LENGTH) {
    errors.next = `New password must be at most ${PASSWORD_MAX_LENGTH} characters.`;
  } else if (current.length > 0 && next === current) {
    errors.next = "New password must be different from the current password.";
  }
  if (confirm.length === 0) {
    errors.confirm = "Confirm your new password.";
  } else if (next.length > 0 && confirm !== next) {
    errors.confirm = "New passwords do not match.";
  }
  return errors;
}

/** Turn an API error body into a sentence the dialog can show inline. */
export function explainPasswordChangeError(body: unknown, status: number): string {
  // The password-change rate limiter keeps its own friendly copy even when the
  // backend detail mentions failed login attempts.
  if (status === 429) return "Too many failed attempts. Try again later.";
  if (body && typeof body === "object" && "detail" in body) {
    const detail = (body as { detail: unknown }).detail;
    if (typeof detail === "string" && detail.trim() !== "") return detail;
    if (Array.isArray(detail) && detail.length > 0) {
      const first: unknown = detail[0];
      if (first && typeof first === "object" && "msg" in first) {
        const msg = (first as { msg: unknown }).msg;
        if (typeof msg === "string" && msg.trim() !== "") return msg;
      }
    }
  }
  return `Password change failed (${status}).`;
}

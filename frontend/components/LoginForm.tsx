"use client";

import { Loader2, LockKeyhole, ShieldCheck } from "lucide-react";
import { useRouter } from "next/navigation";
import { useRef, useState, type ReactNode } from "react";

import { BrandMark } from "@/components/BrandMark";
import { EnvBadgeView } from "@/components/EnvBadge";
import { ThemeToggle } from "@/components/theme-toggle";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { apiFetch } from "@/lib/api";
import { useBrandIconVersion } from "@/lib/brandIcon";
import { useSystemEnv } from "@/lib/envBadge";
import { endSessionEnd } from "@/lib/session";
import { cn } from "@/lib/utils";

const DENIAL_MESSAGES = new Map<string, string>([
  ["invalid credentials", "Username or password is incorrect"],
  ["ldap group is not mapped", "This LDAP group has no role mapping"],
  ["ldap user is not whitelisted", "This LDAP user is not on the login whitelist"],
  ["account disabled", "This account is disabled. Ask an administrator to enable it."],
]);

const EMPTY_CREDENTIALS = "Enter a username and password";

export function LoginForm({ badge }: { badge?: ReactNode } = {}) {
  const router = useRouter();
  const env = useSystemEnv();
  const brandIconVersion = useBrandIconVersion(env?.brand_icon_version ?? null);
  const usernameRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [usernameError, setUsernameError] = useState(false);
  const [passwordError, setPasswordError] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    const trimmed = username.trim();
    const usernameMissing = trimmed === "";
    const passwordMissing = password === "";
    setUsernameError(usernameMissing);
    setPasswordError(passwordMissing);
    setFormError(null);
    if (usernameMissing || passwordMissing) {
      setFormError(EMPTY_CREDENTIALS);
      (usernameMissing ? usernameRef : passwordRef).current?.focus();
      return;
    }

    setSubmitting(true);
    try {
      const response = await apiFetch("/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: trimmed, password }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        const detail =
          body && typeof body === "object" && "detail" in body && typeof body.detail === "string"
            ? body.detail
            : "Sign-in failed";
        setFormError(DENIAL_MESSAGES.get(detail) ?? detail);
        return;
      }
      endSessionEnd();
      router.push("/");
      router.refresh();
    } catch (cause: unknown) {
      setFormError(cause instanceof Error ? cause.message : "Sign-in failed");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="relative flex min-h-screen flex-col bg-background text-foreground">
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 bg-[radial-gradient(60rem_32rem_at_50%_-10%,color-mix(in_srgb,var(--primary)_10%,transparent),transparent)]"
      />
      <div className="absolute right-4 top-4 z-10">
        <ThemeToggle />
      </div>

      <main className="relative flex flex-1 items-center justify-center px-4 py-12">
        <div className="w-full max-w-[404px]">
          <div className="mb-7 flex items-center gap-3">
            <BrandMark
              version={brandIconVersion}
              className="size-10 rounded-xl"
              textClassName="text-xs"
            />
            <div>
              <div className="text-sm font-semibold leading-5 text-foreground">TaskOps</div>
              <div className="text-xs leading-4 text-fg-muted">Task control plane</div>
            </div>
            <span className="ml-auto shrink-0">
              {badge ?? <EnvBadgeView env={env} />}
            </span>
          </div>

          <div className="rounded-xl border border-border bg-card p-6 shadow-[0_1px_2px_rgba(9,9,11,0.04),0_12px_32px_-16px_rgba(9,9,11,0.18)] sm:p-7">
            <div className="mb-6">
              <h1 className="text-xl font-semibold tracking-tight">Sign in</h1>
              <p className="mt-1.5 text-sm leading-6 text-fg-muted">
                Sign in with your local account or LDAP directory account. TaskOps access is assigned per task and folder.
              </p>
            </div>

            <form onSubmit={(event) => void onSubmit(event)} noValidate className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="username">Username</Label>
                <Input
                  id="username"
                  ref={usernameRef}
                  required
                  aria-required="true"
                  aria-invalid={usernameError}
                  aria-describedby={usernameError ? "username-error" : undefined}
                  autoComplete="username"
                  placeholder="Username"
                  value={username}
                  onChange={(event) => {
                    setUsername(event.target.value);
                    setUsernameError(false);
                    setFormError(null);
                  }}
                  onBlur={(event) => {
                    if (event.currentTarget.value.trim() === "") setUsernameError(true);
                  }}
                  className={cn(usernameError && "border-destructive focus-visible:border-destructive")}
                />
                {usernameError ? (
                  <p id="username-error" className="text-xs text-destructive">
                    Enter a username
                  </p>
                ) : null}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="password">Password</Label>
                <Input
                  id="password"
                  ref={passwordRef}
                  type="password"
                  required
                  aria-required="true"
                  aria-invalid={passwordError}
                  aria-describedby={passwordError ? "password-error" : undefined}
                  autoComplete="current-password"
                  value={password}
                  onChange={(event) => {
                    setPassword(event.target.value);
                    setPasswordError(false);
                    setFormError(null);
                  }}
                  onBlur={(event) => {
                    if (event.currentTarget.value === "") setPasswordError(true);
                  }}
                  className={cn(passwordError && "border-destructive focus-visible:border-destructive")}
                />
                {passwordError ? (
                  <p id="password-error" className="text-xs text-destructive">
                    Enter a password
                  </p>
                ) : null}
              </div>

              {formError ? (
                <div
                  role="alert"
                  className="rounded-md border border-destructive/30 bg-destructive/8 px-3 py-2 text-sm text-destructive"
                >
                  {formError}
                </div>
              ) : null}

              <Button type="submit" disabled={submitting} className="w-full">
                {submitting ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : null}
                Sign in
              </Button>
            </form>

            <div className="mt-5 flex items-start gap-2 border-t border-border pt-4 text-xs leading-5 text-fg-muted">
              <LockKeyhole className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
              <span>
                Local accounts and mapped LDAP identities can sign in. Ask an administrator for
                TaskOps task access.
              </span>
            </div>
          </div>

          <div className="mt-5 flex items-center justify-center gap-1.5 text-[11px] text-fg-muted">
            <ShieldCheck className="size-3.5" aria-hidden="true" />
            <span>Session cookies are HttpOnly and expire after 12 hours.</span>
          </div>
        </div>
      </main>
    </div>
  );
}

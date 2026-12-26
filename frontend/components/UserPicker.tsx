"use client";

import { useEffect, useId, useState } from "react";

import { Input } from "@/components/ui/input";
import { apiFetch } from "@/lib/api";

type DirectoryRow = { username: string };

/** Searchable known users with free-text fallback for an unseen LDAP name. */
export function UserPicker({
  label,
  value,
  onChange,
  placeholder = "Username",
  width,
  className,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  width?: number;
  className?: string;
}) {
  const listId = useId();
  const [usernames, setUsernames] = useState<string[]>([]);

  useEffect(() => {
    let cancelled = false;
    void apiFetch("/users")
      .then(async (response) => {
        if (!response.ok) return;
        const body: unknown = await response.json().catch(() => null);
        if (!Array.isArray(body)) return;
        const names = body.flatMap((item) => {
          if (!item || typeof item !== "object") return [];
          const row = item as DirectoryRow;
          return typeof row.username === "string" ? [row.username] : [];
        });
        if (!cancelled) setUsernames(names.sort((left, right) => left.localeCompare(right)));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <>
      <Input
        aria-label={label}
        list={listId}
        placeholder={placeholder}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className={className}
        style={width === undefined ? undefined : { width }}
      />
      <datalist id={listId}>
        {usernames.map((username) => (
          <option key={username} value={username} />
        ))}
      </datalist>
    </>
  );
}

"use client";

import Link from "next/link";

export function FollowUp({ lead, href, label }: { lead: string; href: string; label: string }) {
  return (
    <span>
      {`${lead} `}
      <Link href={href} style={{ color: "#2563EB" }}>
        {label}
      </Link>
    </span>
  );
}

import type { Metadata } from "next";
import { EnvBadge } from "@/components/EnvBadge";
import { LoginForm } from "@/components/LoginForm";

export const metadata: Metadata = { title: "Sign in" };

export default function LoginPage() {
  return <LoginForm badge={<EnvBadge />} />;
}

"use client";

import { useEffect, useRef, useState } from "react";

const apiBase = (process.env.NEXT_PUBLIC_API_BASE_URL ?? "http://127.0.0.1:8765").replace(
  /\/+$/,
  "",
);
const SWAGGER_CSS_URL = "https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui.css";
const SWAGGER_BUNDLE_URL =
  "https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui-bundle.js";

type SwaggerUiFactory = {
  (options: Record<string, unknown>): unknown;
  presets: { apis: unknown };
};

declare global {
  interface Window {
    SwaggerUIBundle?: SwaggerUiFactory;
  }
}

function loadStylesheet(href: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (document.querySelector(`link[data-swagger-ui="true"]`)) {
      resolve();
      return;
    }
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = href;
    link.dataset.swaggerUi = "true";
    link.onload = () => resolve();
    link.onerror = () => reject(new Error(`Stylesheet failed: ${href}`));
    document.head.appendChild(link);
  });
}

function loadScript(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(`script[data-swagger-ui="true"]`);
    if (existing) {
      if (existing.dataset.loaded === "true") resolve();
      else {
        existing.addEventListener("load", () => resolve(), { once: true });
        existing.addEventListener("error", () => reject(new Error(`Script failed: ${src}`)), {
          once: true,
        });
      }
      return;
    }
    const script = document.createElement("script");
    script.src = src;
    script.async = true;
    script.dataset.swaggerUi = "true";
    script.onload = () => {
      script.dataset.loaded = "true";
      resolve();
    };
    script.onerror = () => reject(new Error(`Script failed: ${src}`));
    document.body.appendChild(script);
  });
}

export function IntegrationApiReference() {
  const [error, setError] = useState(false);
  const booted = useRef(false);

  useEffect(() => {
    if (booted.current) return;
    booted.current = true;
    let cancelled = false;

    async function boot() {
      await loadStylesheet(SWAGGER_CSS_URL);
      await loadScript(SWAGGER_BUNDLE_URL);
      if (cancelled) return;
      const factory = window.SwaggerUIBundle;
      if (!factory) throw new Error("Swagger UI did not load");
      factory({
        url: `${apiBase}/openapi.json`,
        dom_id: "#swagger-ui",
        deepLinking: true,
        displayRequestDuration: true,
        tryItOutEnabled: true,
        presets: [factory.presets.apis],
        layout: "BaseLayout",
      });
    }

    void boot().catch(() => {
      if (!cancelled) setError(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <main className="min-h-dvh bg-white text-zinc-900">
      <div id="swagger-ui" />
      {error ? (
        <p className="mx-auto max-w-3xl px-5 py-8 text-sm text-red-700">
          The API reference could not be loaded. Check that the API is reachable and reload this
          page.
        </p>
      ) : null}
    </main>
  );
}

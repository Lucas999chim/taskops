"use client";

import { useEffect, useRef } from "react";

type SwaggerUiProps = {
  spec: Record<string, unknown>;
};

/**
 * Renders a locally bundled Swagger UI. The dist assets are imported as a
 * chunk, so the docs page never depends on a CDN and works offline or on an
 * intranet.
 */
export function SwaggerUi({ spec }: SwaggerUiProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let disposed = false;
    let instance: { destroy?: () => void } | null = null;

    void import("swagger-ui-dist")
      .then((module) => {
        if (disposed) return;
        const bundle = module.SwaggerUIBundle ?? module.default;
        host.replaceChildren();
        instance = bundle({
          spec,
          domNode: host,
          deepLinking: false,
          docExpansion: "list",
          defaultModelsExpandDepth: -1,
          displayRequestDuration: true,
          filter: true,
          persistAuthorization: true,
          tryItOutEnabled: true,
          presets: [bundle.presets.apis],
        });
      })
      .catch(() => {
        if (!disposed) host.textContent = "Swagger UI could not be loaded.";
      });

    return () => {
      disposed = true;
      instance?.destroy?.();
      host.replaceChildren();
    };
  }, [spec]);

  return <div ref={hostRef} className="taskops-swagger-ui" />;
}

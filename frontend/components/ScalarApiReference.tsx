"use client";

import { ApiReferenceReact, type AnyApiReferenceConfiguration } from "@scalar/api-reference-react";
import { useMemo } from "react";

import { buildScalarConfiguration } from "@/lib/apiDocsScalar";

import "@scalar/api-reference-react/style.css";

type ScalarApiReferenceProps = {
  spec: Record<string, unknown>;
  dark: boolean;
};

/**
 * Renders the locally bundled Scalar API Reference.
 *
 * The package ships its own JavaScript and CSS inside the Next.js bundle, so
 * the docs page never depends on a CDN or an external font host. Try-it-out
 * requests stay on this origin: the OpenAPI document points at the TaskOps BFF
 * and the request proxy is disabled.
 */
export function ScalarApiReference({ spec, dark }: ScalarApiReferenceProps) {
  const configuration = useMemo(
    () => buildScalarConfiguration(spec, dark),
    [spec, dark],
  );

  return (
    <div
      className={`taskops-api-reference ${dark ? "dark-mode" : "light-mode"}`}
      data-testid="scalar-api-reference"
    >
      <ApiReferenceReact
        configuration={configuration as unknown as AnyApiReferenceConfiguration}
      />
    </div>
  );
}

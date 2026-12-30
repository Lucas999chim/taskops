// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ConnectionLists } from "@/lib/connectionCatalog";
import type { OperatorConfig } from "@/lib/dagDefinition";
import {
  SqlExecuteFields,
  sqlTransactionMode,
  sqlTransactionModePatch,
} from "./SqlOperatorFields";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const EMPTY_CONNECTIONS: ConnectionLists = {
  sources: [{ id: "wh", name: "Warehouse" }],
  hosts: [],
  smtp: [],
  http: [],
  sourcesFailed: false,
  hostsFailed: false,
  smtpFailed: false,
  httpFailed: false,
  sourcesLoading: false,
  hostsLoading: false,
  smtpLoading: false,
  httpLoading: false,
  canManageConnections: false,
};

describe("sqlTransactionMode helpers", () => {
  it("maps legacy booleans bidirectionally with 100% compatibility", () => {
    expect(sqlTransactionMode({})).toBe("single_tx");
    expect(sqlTransactionMode({ allow_multi_statement: false, autocommit: false })).toBe(
      "single_tx",
    );
    expect(sqlTransactionMode({ allow_multi_statement: true })).toBe("multi_tx");
    expect(sqlTransactionMode({ autocommit: true })).toBe("autocommit");

    expect(sqlTransactionModePatch("single_tx")).toEqual({
      allow_multi_statement: undefined,
      autocommit: undefined,
    });
    expect(sqlTransactionModePatch("multi_tx")).toEqual({
      allow_multi_statement: true,
      autocommit: undefined,
    });
    expect(sqlTransactionModePatch("autocommit")).toEqual({
      allow_multi_statement: undefined,
      autocommit: true,
    });
  });
});

describe("SqlExecuteFields", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.body.innerHTML = "";
  });

  function renderSqlExecute(initialConfig: OperatorConfig, initialPass = false) {
    let config = { ...initialConfig };
    let passOutput = initialPass;

    const draw = () => {
      act(() => {
        root.render(
          <SqlExecuteFields
            config={config}
            passOutput={passOutput}
            connections={EMPTY_CONNECTIONS}
            onEnablePassOutput={() => {
              passOutput = true;
              draw();
            }}
            patch={(partial, nextPass) => {
              config = { ...config, ...partial };
              if (nextPass !== undefined) passOutput = nextPass;
              draw();
            }}
          />,
        );
      });
    };

    draw();
    return {
      getState: () => ({ config, passOutput }),
    };
  }

  function pickOption(combobox: HTMLElement, optionText: string) {
    act(() => combobox.click());
    const options = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
    const match = options.find((el) => el.textContent?.trim() === optionText);
    if (!match) {
      throw new Error(
        `Option "${optionText}" not found among: ${options.map((el) => el.textContent).join(", ")}`,
      );
    }
    act(() => match.click());
  }

  it("auto-syncs Share output (XCom) on and off when Publish result toggles", () => {
    const state = renderSqlExecute({ data_source: "wh" }, false);
    const publishBox = container.querySelector<HTMLElement>(
      '[data-field="fetch_mode"] [role="combobox"]',
    )!;

    pickOption(publishBox, "Scalar (first row, first column)");
    expect(state.getState().config.fetch_mode).toBe("scalar");
    expect(state.getState().passOutput).toBe(true);
    expect(container.querySelector('[data-testid="sql-execute-xcom-confirmed"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sql-execute-xcom-hint"]')).toBeNull();

    pickOption(publishBox, "First row (JSON object)");
    expect(state.getState().config.fetch_mode).toBe("first_row");
    expect(state.getState().passOutput).toBe(true);

    pickOption(publishBox, "Do not publish");
    expect(state.getState().config.fetch_mode).toBeUndefined();
    expect(state.getState().passOutput).toBe(false);
    expect(container.querySelector('[data-testid="sql-execute-xcom-confirmed"]')).toBeNull();
  });

  it("enables Share output (XCom) when switching between Scalar and First row with XCom off", () => {
    const state = renderSqlExecute({ data_source: "wh", fetch_mode: "scalar" }, false);
    const publishBox = container.querySelector<HTMLElement>(
      '[data-field="fetch_mode"] [role="combobox"]',
    )!;
    expect(state.getState().passOutput).toBe(false);
    expect(container.querySelector('[data-testid="sql-execute-xcom-hint"]')).not.toBeNull();

    pickOption(publishBox, "First row (JSON object)");
    expect(state.getState().config.fetch_mode).toBe("first_row");
    expect(state.getState().passOutput).toBe(true);
    expect(container.querySelector('[data-testid="sql-execute-xcom-confirmed"]')).not.toBeNull();

    const scalarState = renderSqlExecute({ data_source: "wh", fetch_mode: "first_row" }, false);
    const scalarBox = container.querySelector<HTMLElement>(
      '[data-field="fetch_mode"] [role="combobox"]',
    )!;
    pickOption(scalarBox, "Scalar (first row, first column)");
    expect(scalarState.getState().config.fetch_mode).toBe("scalar");
    expect(scalarState.getState().passOutput).toBe(true);
  });

  it("updates allow_multi_statement and autocommit via the 3-option Transaction mode Select", () => {
    const state = renderSqlExecute({ data_source: "wh" }, false);
    expect(container.querySelectorAll('[role="switch"]')).toHaveLength(0);

    const txBox = container.querySelector<HTMLElement>(
      'input[aria-label="Transaction mode"], [aria-label="Transaction mode"][role="combobox"]',
    )!;

    pickOption(txBox, "Multiple statements (one transaction)");
    expect(state.getState().config.allow_multi_statement).toBe(true);
    expect(state.getState().config.autocommit).toBeUndefined();

    pickOption(txBox, "No transaction / DDL (autocommit)");
    expect(state.getState().config.allow_multi_statement).toBeUndefined();
    expect(state.getState().config.autocommit).toBe(true);

    pickOption(txBox, "Single statement (commit on success)");
    expect(state.getState().config.allow_multi_statement).toBeUndefined();
    expect(state.getState().config.autocommit).toBeUndefined();
  });
});

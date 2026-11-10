"use client";

import { Typography } from "antd";
import { OPERATOR_HELP, passOutputHelp } from "@/lib/operatorHelp";
import type { NodeOperator } from "@/lib/dagDefinition";

export function OperatorHelp({ operator }: { operator: NodeOperator }) {
  const help = OPERATOR_HELP[operator];
  return (
    <div>
      {help.fields ? (
        <Typography.Paragraph type="secondary" style={{ margin: 0 }}>
          {help.fields}
        </Typography.Paragraph>
      ) : null}
      <Typography.Paragraph type="secondary" style={{ margin: help.fields ? "4px 0 0" : 0 }}>
        {help.usage}
      </Typography.Paragraph>
    </div>
  );
}

export function PassOutputHelp({ operator }: { operator: NodeOperator }) {
  const text = passOutputHelp(operator);
  if (!text) return null;
  return (
    <Typography.Paragraph type="secondary" style={{ margin: 0, fontSize: 12 }}>
      {text}
    </Typography.Paragraph>
  );
}

"use client";

import { Typography } from "antd";
import { OPERATOR_HELP } from "@/lib/operatorHelp";
import type { NodeOperator } from "@/lib/dagDefinition";

export function OperatorHelp({ operator }: { operator: NodeOperator }) {
  const help = OPERATOR_HELP[operator];
  return (
    <div>
      <Typography.Paragraph type="secondary" style={{ margin: 0 }}>
        {help.fields}
      </Typography.Paragraph>
      <Typography.Paragraph type="secondary" style={{ margin: "4px 0 0" }}>
        {help.usage}
      </Typography.Paragraph>
    </div>
  );
}

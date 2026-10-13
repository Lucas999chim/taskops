"use client";

import { Alert } from "antd";
import { DesignCanvas } from "@/components/DesignCanvas";
import { PageHeader } from "@/components/PageHeader";

export function DesignView({ dagId }: { dagId: string }) {
  return (
    <>
      <PageHeader
        title={`设计 · ${dagId}`}
        description="React Flow 空画布。允许的算子：sql_execute、ssh、bash、timedelta、python。"
      />
      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 12 }}
        title="节点输出默认不传给下游"
        description="pass_output_to_downstream 默认为 false。拖拽编排和保存版本都还没做。"
      />
      <div className="design-canvas">
        <DesignCanvas />
      </div>
    </>
  );
}

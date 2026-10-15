"use client";

import { PAGE_LIMIT } from "@/lib/pagination";
import { Pagination } from "antd";

export function ListPager({
  page,
  total,
  disabled,
  onChange,
}: {
  page: number;
  total: number;
  disabled: boolean;
  onChange: (page: number) => void;
}) {
  if (total <= 0) return null;
  return (
    <div
      style={{
        display: "flex",
        justifyContent: "flex-end",
        padding: "12px 16px",
        borderTop: "1px solid #E5E7EB",
      }}
    >
      <Pagination
        size="small"
        current={page}
        pageSize={PAGE_LIMIT}
        total={total}
        showSizeChanger={false}
        disabled={disabled}
        onChange={onChange}
        showTotal={(count, range) => `${range[0]}-${range[1]} of ${count}`}
      />
    </div>
  );
}

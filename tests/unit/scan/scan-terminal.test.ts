/**
 * File: tests/unit/scan/scan-terminal.test.ts
 * Purpose: 锁定扫描终态判定——status=SUCCESS/PARTIAL_SUCCESS 但 publishStatus 仍 PENDING 时
 *          不得视为终态（否则前端在 publish 期间提前切回已发布统计，首轮扫描显示「暂无统计数据」）。
 */
import { describe, expect, it } from "vitest";
import {
  isTerminalScanJobStatus,
  resolveTerminalPhaseFromJobStatus,
} from "../../../app/lib/scan-terminal";

describe("isTerminalScanJobStatus", () => {
  it("RUNNING 不是终态", () => {
    expect(isTerminalScanJobStatus("RUNNING", "PENDING")).toBe(false);
    expect(isTerminalScanJobStatus("RUNNING", null)).toBe(false);
  });

  it("SUCCESS/PARTIAL_SUCCESS 且 publish 仍 PENDING 不是终态", () => {
    expect(isTerminalScanJobStatus("SUCCESS", "PENDING")).toBe(false);
    expect(isTerminalScanJobStatus("PARTIAL_SUCCESS", "PENDING")).toBe(false);
  });

  it("SUCCESS/PARTIAL_SUCCESS 且 publish 已收敛才是终态", () => {
    expect(isTerminalScanJobStatus("SUCCESS", "PUBLISHED")).toBe(true);
    expect(isTerminalScanJobStatus("SUCCESS", "NOT_PUBLISHED")).toBe(true);
    expect(isTerminalScanJobStatus("PARTIAL_SUCCESS", "PUBLISHED")).toBe(true);
  });

  it("FAILED 始终是终态", () => {
    expect(isTerminalScanJobStatus("FAILED", "NOT_PUBLISHED")).toBe(true);
    expect(isTerminalScanJobStatus("FAILED", "PENDING")).toBe(true);
  });
});

describe("resolveTerminalPhaseFromJobStatus", () => {
  it("publish 未完成时返回空串（不推导为 done）", () => {
    expect(resolveTerminalPhaseFromJobStatus("SUCCESS", "PENDING")).toBe("");
    expect(resolveTerminalPhaseFromJobStatus("PARTIAL_SUCCESS", "PENDING")).toBe("");
    expect(resolveTerminalPhaseFromJobStatus("RUNNING", "PENDING")).toBe("");
  });

  it("publish 完成后推导为 done", () => {
    expect(resolveTerminalPhaseFromJobStatus("SUCCESS", "PUBLISHED")).toBe("done");
    expect(resolveTerminalPhaseFromJobStatus("PARTIAL_SUCCESS", "PUBLISHED")).toBe("done");
  });

  it("FAILED 推导为 failed", () => {
    expect(resolveTerminalPhaseFromJobStatus("FAILED", "NOT_PUBLISHED")).toBe("failed");
  });
});

import { mkdtempSync, rmSync } from "node:fs";
import { FileStorage } from "../store";
import type { NativeActionReceipt } from "../native-action";
import type { RecordV3 } from "../../types";
import type { UninstallPlan } from "../uninstall-planner";
import { VerifiedUninstallPlanner } from "../uninstall-planner";
import { applyUninstallPlan } from "../removal";
import { join } from "node:path";
import { tmpdir } from "node:os";

const CLI = join(import.meta.dir, "../../../index.ts");

export type Approval = readonly [path: string, action: "remove" | "restore"];

/**
 * A throwaway HOME for cleanup tests. Records are saved to its store, approvals come from the real
 * `tret approve` command, and plans are built and applied by the same code the commands run.
 */
export class CleanupHome {
  readonly path = mkdtempSync(join(tmpdir(), "tret-cleanup-"));
  readonly storage = new FileStorage({ homeDir: this.path });

  /** Saves `record`, approves each listed action and returns the stored record with its approvals. */
  async approved(record: RecordV3, ...approvals: Approval[]): Promise<RecordV3> {
    await this.storage.saveRecord(record);
    for (const [path, action] of approvals) {
      const result = await this.approve(record, path, action);
      if (result.code !== 0) throw new Error(`approval of ${path} failed: ${result.stdout}`);
    }
    return (await this.storage.loadRecords()).find((entry) => entry.id === record.id)!;
  }

  async approve(record: RecordV3, path: string, action: "remove" | "restore"): Promise<{ code: number; stdout: string }> {
    const child = Bun.spawn([process.execPath, CLI, "--json", "approve", record.id, path, `--${action}`, "--yes"], {
      env: { ...process.env, HOME: this.path },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    return { code, stdout };
  }

  async blob(text: string): Promise<string> {
    return (await this.storage.putBlob(new TextEncoder().encode(text))).id;
  }

  plan(record: RecordV3, options: { force?: boolean; otherRecords?: RecordV3[] } = {}): Promise<UninstallPlan> {
    return new VerifiedUninstallPlanner().plan(record, { ...options, home: this.path, getBlob: (id) => this.storage.getBlob(id) });
  }

  /** Applies with an in-memory cursor; `receipts` holds every native checkpoint in order. */
  async apply(plan: UninstallPlan, getBlob = (id: string) => this.storage.getBlob(id)) {
    const receipts: NativeActionReceipt[] = [];
    const result = await applyUninstallPlan(plan, {
      storage: { getBlob },
      nativeCheckpoint: async (_index, receipt) => void receipts.push(receipt),
    });
    return { ...result, receipts };
  }

  dispose(): void {
    rmSync(this.path, { recursive: true, force: true });
  }
}

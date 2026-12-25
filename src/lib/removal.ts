import type { AbsolutePath, RecordV3 } from "../types";
import { type NativeActionReceipt, applyNativeAction } from "./native-action";
import { type OwnedRecord, collapsePathLines } from "./owned-tree";
import type { UninstallAction, UninstallDetectedKind, UninstallPlan } from "./uninstall-planner";
import type { Storage } from "./storage";
import { currentPlatform } from "./platform";
import { nativeRestoreSource } from "./restore-source";

// Verified uninstall (phase 7). The planner decides what is safe to do; this module carries it out.
// Every remove and restore goes through the native action, which re-checks the approved object
// immediately before it runs and is deliberately non-recursive, so a plan can never turn into an
// unverified recursive delete of a shared tree.

/** What happened to one planned path. */
export type ApplianceOutcome =
  | { path: AbsolutePath; outcome: "removed" }
  | { path: AbsolutePath; outcome: "restored" }
  | { path: AbsolutePath; outcome: "skipped"; reason: string }
  /** Read from receipts written by older versions; current plans report these changes as conflicts. */
  | { path: AbsolutePath; outcome: "detected"; kind: UninstallDetectedKind }
  | { path: AbsolutePath; outcome: "conflict"; reason: string }
  | { path: AbsolutePath; outcome: "failed"; reason: string };

/** The result of applying a plan: what changed and what still blocks a clean uninstall. */
export type ApplyUninstallResult = {
  outcomes: ApplianceOutcome[];
  removed: AbsolutePath[];
  restored: AbsolutePath[];
  skipped: AbsolutePath[];
  /** Paths from a `detected` action in an older plan; never affect `incomplete`. */
  detected: AbsolutePath[];
  conflicts: AbsolutePath[];
  failed: AbsolutePath[];
  /** True when actionable conflicts or failures mean the record must be retained for a safe retry. */
  incomplete: boolean;
};

/** Inputs the applier needs; a real caller supplies `storage` so before-images can be read. */
export type ApplyUninstallOptions = {
  /** Reads before-image blobs for restore actions. */
  storage: Pick<Storage, "getBlob">;
  /** Durable barrier before each candidate action and checkpoint after its observed outcome. */
  beforeAction?: (index: number) => Promise<void>;
  afterAction?: (index: number, outcomes: readonly ApplianceOutcome[]) => Promise<void>;
  /** Persists the native action cursor; without it every remove and restore is refused. */
  nativeCheckpoint?: (index: number, receipt: NativeActionReceipt) => Promise<void>;
};

/**
 * Applies a plan one action at a time against the exact object each action's approval names. A path
 * that changed after planning is preserved and recorded as `failed`, even when force allowed a
 * mismatch already present at planning time; so is anything else that throws. An action without an
 * approval or a durable cursor is a conflict. Failed paths stay tracked, so a retry sees only the
 * survivors.
 */
export async function applyUninstallPlan(plan: UninstallPlan, options: ApplyUninstallOptions): Promise<ApplyUninstallResult> {
  const outcomes: ApplianceOutcome[] = [];
  const removed: AbsolutePath[] = [];
  const restored: AbsolutePath[] = [];
  const skipped: AbsolutePath[] = [];
  const detected: AbsolutePath[] = [];
  const conflicts: AbsolutePath[] = [];
  const failed: AbsolutePath[] = [];

  for (const [index, action] of plan.actions.entries()) {
    await options.beforeAction?.(index);
    switch (action.action) {
      case "skip":
        outcomes.push({ path: action.path, outcome: "skipped", reason: action.reason });
        skipped.push(action.path);
        break;

      case "detected":
        // Current plans never hold this action; it stays readable for plans older versions persisted.
        outcomes.push({ path: action.path, outcome: "detected", kind: action.kind });
        detected.push(action.path);
        break;

      case "conflict":
        outcomes.push({ path: action.path, outcome: "conflict", reason: action.reason });
        conflicts.push(action.path);
        break;

      case "remove":
      case "restore":
        await nativeApply(action, index);
        break;
    }
    await options.afterAction?.(index, outcomes);
  }

  return {
    outcomes,
    removed,
    restored,
    skipped,
    detected,
    conflicts,
    failed,
    incomplete: conflicts.length > 0 || failed.length > 0,
  };

  async function nativeApply(action: Extract<UninstallAction, { action: "remove" | "restore" }>, index: number): Promise<void> {
    if (!action.approval || !options.nativeCheckpoint) {
      outcomes.push({ path: action.path, outcome: "conflict", reason: "object approval and a durable native action cursor are required" });
      conflicts.push(action.path);
      return;
    }
    try {
      const source = action.action === "restore" ? await nativeRestoreSource(action, (id) => options.storage.getBlob(id)) : undefined;
      await applyNativeAction({
        approval: action.approval, source,
        checkpoint: (receipt) => options.nativeCheckpoint!(index, receipt),
      });
      if (action.action === "remove") {
        removed.push(action.path);
        outcomes.push({ path: action.path, outcome: "removed" });
      } else {
        restored.push(action.path);
        outcomes.push({ path: action.path, outcome: "restored" });
      }
    } catch (error) {
      failed.push(action.path);
      outcomes.push({ path: action.path, outcome: "failed", reason: message(error) });
    }
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Drops everything a run actually removed or restored, leaving only
 * the entries a retry still needs. Keeping the survivors (rather than the full record) means a
 * restored or removed path is never re-verified on the next run and reported as a false conflict.
 */
export function reduceRecordForRetry(record: RecordV3, result: ApplyUninstallResult): RecordV3 {
  const removed = new Set([...result.removed, ...result.outcomes.filter((outcome) => outcome.outcome === "skipped" && outcome.reason === "absent").map((outcome) => outcome.path)]);
  const restored = new Set(result.restored);
  return {
    ...record,
    executable: removed.has(record.executable) ? "" : record.executable,
    owned: record.owned.filter((entry) => !removed.has(entry.path)),
    mutated: record.mutated.filter((entry) => !restored.has(entry.path)),
    deleted: record.deleted.filter((entry) => !restored.has(entry.path)),
  };
}

/** One-line description of what happened to a planned path; shared by install and uninstall. */
/** Outcome lines; with `collapse`, removals inside fully owned directories fold into one line each. */
export function formatOutcomes(outcomes: readonly ApplianceOutcome[], collapse?: { record: OwnedRecord; hint: string }): string[] {
  const items = outcomes.map((outcome) => ({
    path: outcome.path,
    line: describeOutcome(outcome),
    ...(outcome.outcome === "removed" ? { fold: "removed" } : {}),
  }));
  return collapse ? collapsePathLines(items, collapse.record, collapse.hint) : items.map((item) => item.line);
}

export function describeOutcome(outcome: ApplianceOutcome): string {
  switch (outcome.outcome) {
    case "removed":
      return `removed ${outcome.path}`;
    case "restored":
      return `restored ${outcome.path}`;
    case "skipped":
      return `skipped ${outcome.path} (${outcome.reason})`;
    case "detected":
      return outcome.kind === "deleted"
        ? `detected ${outcome.path} was removed during install (not restored; no before-image was captured)`
        : `detected ${outcome.path} changed during install (not restored; no before-image was captured)`;
    case "conflict":
      return `kept ${outcome.path} (${outcome.reason})`;
    case "failed":
      return `failed ${outcome.path} (${outcome.reason})`;
  }
}

/** True for a folder many programs share. An install never records a new one whole; what it put inside is recorded instead. */
export function isSharedFolder(path: AbsolutePath): boolean {
  const home = Bun.env.HOME;
  if (!home) throw new Error("HOME is not set");
  return isGuarded(path, home);
}

function isGuarded(path: AbsolutePath, home: AbsolutePath): boolean {
  const platform = currentPlatform();
  if (platform.sharedAbsolute.includes(path) || path === home) {
    return true;
  }

  const relative = path.startsWith(`${home}/`) ? path.slice(home.length + 1) : undefined;
  return relative !== undefined && platform.sharedInHome.includes(relative);
}

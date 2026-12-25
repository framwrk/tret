import type { ApplianceOutcome, ApplyUninstallResult } from "./removal";
import { type DurableOperation, blocksStore } from "./operation-log";
import { type FileStorage, RecordRevisionError } from "./store";
import { applyUninstallPlan, reduceRecordForRetry } from "./removal";
import type { RecordV3 } from "../types";
import type { UninstallPlan } from "./uninstall-planner";
import { applyNativeAction } from "./native-action";
import { buildCleanupPlan } from "./cleanup-plan";
import { cleanupClaimChecker } from "./delegated-removal";
import { nativeRestoreSource } from "./restore-source";
import { recordPayload } from "./records-v4";

// One cleanup run: an approved plan goes in, target files change, and the receipt and the active
// record are settled before the outcome comes back. Commands keep consent, refusals and output.
//
// Durable order, for every caller: intent, plan, then per action a cursor before and an outcome
// after, then the record, then the terminal receipt. A run killed anywhere before a failed action
// leaves an `applying` receipt that `resumeCleanup` can finish.

export type CleanupRequest = {
  /** The record as it was planned from; its revision must still be the stored one. */
  record: RecordV3;
  /** Already approved by the user, with every preflight refusal already handled. */
  plan: UninstallPlan;
  /**
   * Present when an installer will replace this record. The completed cleanup then stays open at
   * `applying`, and the caller continues the returned operation with the installer run.
   */
  replacement?: Pick<DurableOperation, "checkpoint" | "execution">;
  /** Receives what the plan did not already announce, before the record and receipt are settled. */
  report?: (outcomes: ApplianceOutcome[]) => void;
};

export type CleanupOutcome = {
  operation: DurableOperation;
  outcomes: ApplianceOutcome[];
} & (
  | { status: "completed" }
  /** Every action finished, but retained effects or capture gaps remain; `operation.reason` says so. */
  | { status: "unresolved" }
  /** Some paths were not cleaned and stay tracked. `advice` names a next step that can work. */
  | { status: "incomplete"; advice: string }
);

/** Whether finishing every planned action would still leave the requested scope unresolved. */
export function leavesScopeUnresolved(plan: UninstallPlan): boolean {
  return plan.scope === "recorded-effects" && (!!plan.coverageGaps?.length || !!plan.retained?.length);
}

/**
 * Applies an approved plan. A change during apply is an `incomplete` outcome with a closed partial
 * receipt; only persistence failures throw, and those leave the last durable checkpoint in place.
 */
export async function runCleanup(storage: FileStorage, request: CleanupRequest): Promise<CleanupOutcome> {
  const { record, plan, replacement } = request;
  const unresolved = leavesScopeUnresolved(plan);
  if (!replacement && plan.actions.length === 0 && !unresolved) {
    const empty = storage.operations.begin("uninstall", [record]);
    await storage.removeRecord(record.id, record.revision);
    const operation = storage.operations.checkpoint(empty, { stage: "completed", reason: "no recorded target actions; historical evidence retained" });
    return { status: "completed", operation, outcomes: [] };
  }

  await storage.prepareCurrentFormat();
  const intent = storage.operations.begin(replacement ? "replace" : "uninstall", [record]);
  const cursor = new ApplicationCursor(storage, storage.operations.checkpoint(intent, {
    ...replacement, stage: "applying", application: { plan, outcomes: [], nextAction: 0 },
  }));
  const result = await applyUninstallPlan(plan, {
    storage,
    beforeAction: async (index) => cursor.save({ nextAction: index }),
    afterAction: async (index, outcomes) => cursor.save({ outcomes: [...outcomes], nextAction: index + 1 }),
    nativeCheckpoint: async (index, receipt) => cursor.saveNative(index, receipt),
  });
  const { outcomes } = result;
  request.report?.(unannounced(plan, outcomes));

  if (result.incomplete) {
    const reduced = await settleRecord(storage, record, reduceRecordForRetry(record, result));
    const operation = storage.operations.checkpoint(cursor.operation, {
      stage: "partial", checkpoint: reduced,
      ...(replacement ? { reason: "previous cleanup is incomplete; replacement installer was not run" } : {}),
    });
    return { status: "incomplete", operation, outcomes, advice: await nextStep(storage, operation, plan) };
  }
  if (replacement) {
    // The replacement's own record takes this one's place; the prior manifest stays in the operation.
    await storage.removeRecord(record.id, record.revision);
    return { status: "completed", operation: cursor.operation, outcomes };
  }
  const reduced = await settleRecord(storage, record, reduceRecordForRetry(record, result), !!plan.retained?.length);
  const operation = storage.operations.checkpoint(cursor.operation, {
    stage: unresolved ? "partial" : "completed",
    checkpoint: reduced,
    ...(unresolved ? { reason: "tracked actions completed; retained effects or capture gaps leave the requested scope unresolved" } : {}),
  });
  return { status: unresolved ? "unresolved" : "completed", operation, outcomes };
}

/**
 * Finishes an interrupted `applying` operation from its cursor and returns the closed receipt. It
 * throws without closing the receipt when the remaining actions no longer match what was approved,
 * and stops at the first action that fails. A replacement's installer is never run.
 */
export async function resumeCleanup(storage: FileStorage, operation: DurableOperation, records: RecordV3[]): Promise<DurableOperation> {
  const application = operation.application;
  if (!application) throw new Error("application recovery requires a saved cleanup plan");
  const { plan } = application;
  const prior = operation.priorRecords.find((record) => record.id === plan.recordId);
  if (!prior) throw new Error("application recovery requires its prior record snapshot");
  if (
    application.outcomes.some(
      (outcome) => outcome.outcome === "failed" || outcome.outcome === "conflict" || outcome.outcome === "detected",
    )
  )
    throw new Error("recorded partial actions require reconciliation and a new approved plan");
  const current = records.find((record) => record.id === prior.id);
  const alreadyReduced = reduceRecordForRetry(prior, resultFrom(application.outcomes));
  if (current && current.revision !== prior.revision && recordPayload(current) !== recordPayload(alreadyReduced))
    throw new RecordRevisionError(prior.id);
  const pending = plan.actions.slice(application.nextAction);
  const shared = cleanupClaimChecker(records, prior, storage.homeDir);
  if (pending.some((action) => shared(action.path)))
    throw new Error("recovery scope overlaps another record's current claim");
  if (!current && pending.some((action) => action.action === "remove" || action.action === "restore"))
    throw new RecordRevisionError(prior.id);

  const cursor = new ApplicationCursor(storage, operation);
  for (const [offset, action] of pending.entries()) {
    const index = application.nextAction + offset;
    let outcome: ApplianceOutcome;
    if (action.action === "skip") outcome = { path: action.path, outcome: "skipped", reason: action.reason };
    else if (action.action === "conflict" || action.action === "detected")
      throw new Error("unresolved preflight actions require a new plan");
    else {
      if (!action.approval) throw new Error("recovery action has no object-bound approval");
      const resume = application.native?.[index];
      if (!resume) {
        const { plan: fresh } = await preflightAgain(storage, operation, plan, current!, records);
        if (!fresh.actions.some((candidate) => candidate.path === action.path && candidate.action === action.action))
          throw new Error(`recovery preflight changed: ${action.path}`);
      }
      let source;
      try {
        source = action.action === "restore" ? await nativeRestoreSource(action, (blob) => storage.getBlob(blob)) : undefined;
      } catch {
        throw new Error("recovery before-image is unavailable");
      }
      await applyNativeAction({
        approval: action.approval, source, resume,
        checkpoint: async (receipt) => cursor.saveNative(index, receipt),
      });
      outcome = { path: action.path, outcome: action.action === "restore" ? "restored" : "removed" };
    }
    cursor.save({ outcomes: [...cursor.application.outcomes, outcome], nextAction: index + 1 });
  }

  const replacing = operation.kind === "replace";
  let reduced = reduceRecordForRetry(prior, resultFrom(cursor.application.outcomes));
  const keep = replacing || !!plan.retained?.length || hasEffects(reduced);
  // The interrupted run may already have saved this record; saving again would undo later approvals.
  const saved = keep && current && recordPayload(current) === recordPayload(reduced);
  if (!saved) reduced = await settleRecord(storage, current, reduced, keep);
  const unresolved = leavesScopeUnresolved(plan);
  return storage.operations.checkpoint(cursor.operation, {
    stage: replacing || unresolved ? "partial" : "completed",
    checkpoint: reduced,
    reason: replacing
      ? "previous cleanup reconciled; replacement installer was not rerun"
      : unresolved
        ? "tracked actions reconciled; retained effects or capture gaps leave the requested scope unresolved"
        : "requested cleanup scope reconciled without repeating completed actions",
  });
}

type Application = NonNullable<DurableOperation["application"]>;

/** The only writer of an application's progress; each save is durable before it returns. */
class ApplicationCursor {
  constructor(private readonly storage: FileStorage, public operation: DurableOperation) {}

  get application(): Application {
    return this.operation.application!;
  }

  save(change: Partial<Application>): void {
    this.operation = this.storage.operations.checkpoint(this.operation, { application: { ...this.application, ...change } });
  }

  saveNative(index: number, receipt: NonNullable<Application["native"]>[string]): void {
    this.save({ native: { ...this.application.native, [index]: receipt }, nextAction: index });
  }
}

/** Saves what is still tracked, or drops the record once nothing is left. Returns what it settled on. */
async function settleRecord(storage: FileStorage, current: RecordV3 | undefined, reduced: RecordV3, keep = false): Promise<RecordV3> {
  if (!keep && !hasEffects(reduced)) {
    if (current) await storage.removeRecord(current.id, current.revision);
    return reduced;
  }
  const next = { ...reduced };
  if (current?.revision === undefined) delete next.revision;
  else next.revision = current.revision;
  await storage.saveRecord(next);
  return next;
}

function hasEffects(record: RecordV3): boolean {
  return record.owned.length + record.mutated.length + record.deleted.length > 0;
}

/** Plans the same scope again from current state, with the options the approved plan was built with. */
function preflightAgain(storage: FileStorage, operation: DurableOperation, plan: UninstallPlan, record: RecordV3, records: RecordV3[]) {
  return buildCleanupPlan(record, records, {
    home: storage.homeDir,
    force: plan.force,
    approvedOnly: plan.scope === "approved-effects",
    retainRuntime: operation.kind !== "replace",
    getBlob: (blob) => storage.getBlob(blob),
  });
}

/** Chooses the advice from the settled state, so a retry is suggested only if its preflight passes now. */
async function nextStep(storage: FileStorage, operation: DurableOperation, plan: UninstallPlan): Promise<string> {
  if (blocksStore(operation))
    return `run tret recover ${operation.id} to see the retained locations, reconcile those files, then run tret recover ${operation.id} --discard --yes before planning cleanup again`;
  if (await retryCanWork(storage, operation, plan))
    return operation.kind === "replace" ? "run the same command again to retry" : "run tret uninstall again to retry";
  return `run tret inspect ${plan.tool} to see what blocks cleanup before planning it again`;
}

async function retryCanWork(storage: FileStorage, operation: DurableOperation, plan: UninstallPlan): Promise<boolean> {
  try {
    const records = await storage.loadRecords();
    const record = records.find((entry) => entry.id === plan.recordId);
    if (!record) return false;
    const { plan: fresh, conflicts, blocked, blockedShell } = await preflightAgain(storage, operation, plan, record, records);
    if (fresh.incomplete || fresh.actions.length === 0) return false;
    if (fresh.requiresSudo && process.getuid?.() !== 0) return false;
    return fresh.scope === "approved-effects" || conflicts.length + blocked.length + blockedShell.length === 0;
  } catch {
    // The run is already settled; an unreadable preflight only means a retry cannot be promised.
    return false;
  }
}

/** Drops outcomes that only repeat what the printed plan already said about a path. */
function unannounced(plan: UninstallPlan, outcomes: ApplianceOutcome[]): ApplianceOutcome[] {
  const passive = ["conflict", "skip", "detected"];
  const announced = new Set(plan.actions.filter((action) => passive.includes(action.action)).map((action) => action.path));
  return outcomes.filter(
    ({ outcome, path }) => !((outcome === "conflict" || outcome === "skipped" || outcome === "detected") && announced.has(path)),
  );
}

/** Rebuilds the applier's result from saved outcomes, which recovery has already checked for failures. */
function resultFrom(outcomes: ApplianceOutcome[]): ApplyUninstallResult {
  const paths = (kind: ApplianceOutcome["outcome"]) => outcomes.filter((entry) => entry.outcome === kind).map((entry) => entry.path);
  return {
    outcomes, removed: paths("removed"), restored: paths("restored"), skipped: paths("skipped"),
    detected: [], conflicts: [], failed: [], incomplete: false,
  };
}

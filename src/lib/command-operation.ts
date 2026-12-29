import { CaptureBudgetError, CaptureLimitError } from "./capture/budget";
import { EXIT_BLOCKED, EXIT_USAGE } from "../constants";
import { FileStorage, RecordRevisionError, RecordsCapacityError, RecordsLockedError } from "./store";
import { RecoveryLimitError, RecoveryRetentionError } from "./recovery-retention";
import { CaptureConsentError } from "./capture/preflight";
import { DamagedOperationError } from "./operation-damage";
import { EXIT_ERROR } from "../constants";
import { OperationLockedError } from "./operation-lease";
import { OperationRecoveryRequiredError } from "./operation-log";
import { fail } from "./failure";

/**
 * Ends the command when `error` is damaged recovery evidence; any other error returns to the caller.
 * Every command that reads receipts refuses here, so the code, message and exit status match.
 */
export function refuseDamagedOperation(error: unknown): void {
  // A failed native action wraps its checkpoint error to add the staging location; keep that message.
  const damage = error instanceof Error && error.cause instanceof DamagedOperationError ? error.cause : error;
  if (!(error instanceof Error) || !(damage instanceof DamagedOperationError)) return;
  if (damage.executionMayHaveStarted)
    fail("operation-damaged-partial", `${error.message}; work may have started, so once that file is reconciled run tret recover to check for an unfinished operation`, EXIT_ERROR);
  fail("operation-damaged", error.message, EXIT_BLOCKED);
}

/** Ends the command for a known store refusal; any other error returns to the caller. */
export function refuseStoreError(error: unknown): void {
  if (error instanceof RecordsCapacityError)
    fail(error.executionMayHaveStarted ? "records-capacity-partial" : "records-capacity", `${error.message}${error.executionMayHaveStarted ? "; work may have started; inspect the retained operation receipt" : ""}`, error.executionMayHaveStarted ? EXIT_ERROR : EXIT_BLOCKED);
  if (error instanceof RecoveryLimitError) fail("recovery-limits", error.message, EXIT_USAGE);
  if (error instanceof RecoveryRetentionError)
    fail(error.executionMayHaveStarted ? "recovery-evidence-partial" : "recovery-retention", `${error.message}${error.executionMayHaveStarted ? "; an operation may have started; its last durable checkpoint is retained" : ""}`, error.executionMayHaveStarted ? EXIT_ERROR : EXIT_BLOCKED);
  if (error instanceof CaptureLimitError) fail("capture-limits", error.message, EXIT_USAGE);
  if (error instanceof CaptureBudgetError) fail("capture-budget", error.message, EXIT_BLOCKED);
  if (error instanceof CaptureConsentError) fail("capture-consent", error.message, EXIT_BLOCKED);
  if (error instanceof OperationLockedError || error instanceof RecordsLockedError)
    fail("operation-locked", error.message, EXIT_BLOCKED);
  if (error instanceof OperationRecoveryRequiredError) fail("operation-recovery-required", error.message, EXIT_BLOCKED);
  if (error instanceof RecordRevisionError) fail("record-changed", error.message, EXIT_BLOCKED);
  refuseDamagedOperation(error);
}

/** Known store refusals are actionable CLI errors, including after a stale preview. */
export async function runStoreOperation<T>(storage: FileStorage, work: () => Promise<T>): Promise<T> {
  try {
    return await storage.withOperation(work);
  } catch (error) {
    refuseStoreError(error);
    throw error;
  }
}

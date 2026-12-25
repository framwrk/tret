import { FileStorage, RecordRevisionError } from "./store";
import { claimedByOthers, sharedClaim } from "./uninstall-planner";
import { recordPayload as payload, withTracedEvidence } from "./records-v4";
import type { DurableOperation } from "./operation-log";
import type { RecordV3 } from "../types";
import { normalizationDetails } from "./capture/diagnostics";
import { normalizeJournal } from "./journal/normalize";
import { resumeCleanup } from "./cleanup-run";
import { traceObservations } from "./capture/trace-observations";

/** Explicit recovery replays filesystem protocol steps, never external code. */
export async function resumeOperation(storage: FileStorage, id: string): Promise<DurableOperation> {
  return storage.withOperation(async () => {
    const operation = storage.operations.claimForRecovery(id);
    const records = await storage.loadRecords();
    const application = operation.stage === "applying" ? operation.application : undefined;
    if (!application) {
      if (operation.stage === "prepared") {
        return storage.operations.checkpoint(operation, {
          stage: "partial",
          reason: "interrupted before execution intent was published",
        });
      }
      const checkpoint = operation.checkpoint;
      if (!checkpoint)
        return storage.operations.checkpoint(operation, {
          stage: "partial",
          reason: "no record checkpoint exists; retained available evidence without executing code",
        });
      const current = records.find((record) => record.id === checkpoint.id);
      const expected = operation.priorRecords.find((record) => record.id === checkpoint.id);
      const pendingTrace =
        operation.kind === "trace" &&
        operation.capture !== undefined &&
        checkpoint.capture.segments.length === expected?.capture.segments.length;
      if (current && payload(current) === payload(checkpoint) && !pendingTrace) {
        return storage.operations.checkpoint(operation, {
          stage: "partial",
          reason: "the record write already committed; recovery did not repeat external execution",
        });
      }
      const replacementRemovedPrior =
        operation.kind === "replace" &&
        operation.application !== undefined &&
        operation.application.nextAction === operation.application.plan.actions.length;
      if (
        operation.kind === "replace" &&
        current &&
        checkpoint.capture.backend === "pending" &&
        current.owned.length + current.mutated.length + current.deleted.length > 0
      )
        throw new RecordRevisionError(checkpoint.id);
      if (current ? current.revision !== expected?.revision : expected !== undefined && !replacementRemovedPrior)
        throw new RecordRevisionError(checkpoint.id);
      let available = checkpoint;
      let normalizedCapture = operation.capture;
      if (operation.capture && (checkpoint.capture.backend === "pending" || operation.kind === "trace")) {
        const effects = normalizeJournal({
          journal: operation.capture,
          caseSensitive: checkpoint.caseSensitive,
          backups: checkpoint.captureSettings?.backups ?? { enabled: false, sizeLimitBytes: 1024 * 1024 },
          availableBeforeImages: new Set(operation.pins),
        });
        const observations = operation.kind === "trace" ? traceObservations(
          operation.priorRecords.find(record => record.id === checkpoint.id) ?? checkpoint, effects, records,
        ) : undefined;
        normalizedCapture = { ...operation.capture, ...(observations ? { observations } : {}), ...normalizationDetails(effects) };
        const segments = pendingTrace
          ? [
              ...checkpoint.capture.segments,
              {
                kind: "trace" as const,
                startedAt: operation.unknownSince ?? operation.startedAt,
                ...(operation.capture.partialReason ? { partialReason: operation.capture.partialReason } : {}),
                ...(operation.capture.resources ? { resources: operation.capture.resources } : {}),
                ...(operation.execution?.roots ? { roots: operation.execution.roots } : {}),
              },
            ]
          : checkpoint.capture.segments;
        const tracked = new Set([...checkpoint.owned, ...checkpoint.mutated, ...checkpoint.deleted].map((entry) => entry.path));
        const claims = operation.kind === "trace" ? claimedByOthers(records, checkpoint.id) : undefined;
        const canMerge = (entry: { path: string }) =>
          !tracked.has(entry.path) && (!claims || !sharedClaim(claims, entry.path, checkpoint.caseSensitive));
        available = {
          ...checkpoint,
          owned: [...checkpoint.owned, ...effects.owned.filter(canMerge)],
          mutated: [...checkpoint.mutated, ...effects.mutated.filter(canMerge)],
          deleted: [...checkpoint.deleted, ...effects.deleted.filter(canMerge)],
          capture: {
            ...checkpoint.capture,
            backend: operation.kind === "trace" ? checkpoint.capture.backend : operation.capture.backend,
            segments: segments.map((segment, index, all) =>
              index === all.length - 1 ? { ...segment, ...(observations ? { observations } : {}), ...normalizationDetails(effects) } : segment,
            ),
          },
        };
      }
      let recovered: RecordV3 = {
        ...available,
        ...(current ? { revision: current.revision } : {}),
        evidence:
          operation.kind === "trace"
            ? (checkpoint.evidence ?? []).map((entry) => ({ ...entry, authority: "none" as const, approval: undefined }))
            : [],
        capture: {
          ...available.capture,
          completeness: "partial",
          segments: available.capture.segments.map((segment, index, all) =>
            index === all.length - 1
              ? {
                  ...segment,
                  ...(operation.capture ? { backend: operation.capture.backend } : {}),
                  ...(operation.execution?.exitCode === undefined ? {} : { exitCode: operation.execution.exitCode }),
                  partialReason: [segment.partialReason, "interrupted operation: only durable checkpoints are available"]
                    .filter(Boolean)
                    .join("; "),
                }
              : segment,
          ),
        },
      };
      if (operation.capture) recovered = withTracedEvidence(recovered, operation.capture, operation.kind === "trace" ? "trace" : "capture");
      if (!current) delete recovered.revision;
      await storage.saveRecord(recovered, operation.kind === "trace" ? "trace" : "capture");
      return storage.operations.checkpoint(operation, {
        stage: "partial",
        checkpoint: recovered,
        ...(normalizedCapture ? { capture: normalizedCapture } : {}),
        reason: "available evidence retained; uncaptured interval remains unknown; installer was not rerun",
      });
    }

    return resumeCleanup(storage, operation, records);
  }, true);
}

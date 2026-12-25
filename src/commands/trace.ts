// `tret trace <tool>` (plan 03 item 2).
//
// Runs one tracked tool inside a bounded observation window and appends what it writes to the
// record as a separate `trace` segment. Tracing is explicit and opt-in: the command asks before
// running the tool, never runs it silently, and only ever adds paths the tool demonstrably wrote.
// A path another record already claims is reported and skipped, so a trace can never take ownership
// away from another tool. The install's own observation window is unchanged; the trace segment
// records this window's coverage next to it.

import type { AbsolutePath, CaptureSegment, DeletedEntry, MutatedEntry, OwnedEntry, RecordV3 } from "../types";
import { CaptureAttachError, prepareObservedRun } from "../lib/observed-run";
import { EXIT_BLOCKED, EXIT_ERROR, EXIT_USAGE } from "../constants";
import { collapseOwned, recordedKindNeedsAttention, summarizeKinds } from "../lib/owned-tree";
import { confirm, log } from "../lib/utilities";
import { emitJson, isJsonMode } from "../lib/json-output";
import { formatTraceObservations, traceObservations } from "../lib/capture/trace-observations";
import { BeforeExecutionError } from "../lib/session";
import type { CaptureBackend } from "../lib/capture/backend";
import { DEFAULT_BACKUP_POLICY } from "../lib/store";
import { FileStorage } from "../lib/store";
import type { NormalizedEffects } from "../lib/capture/normalize";
import type { OtherClaims } from "../lib/claims";
import type { RecordSession } from "../lib/record-session";
import { currentPlatform } from "../lib/platform";
import { fail } from "../lib/failure";
import { installObservationRoots } from "../lib/platform/roots";
import { otherClaims } from "../lib/claims";
import { withRecord } from "../lib/record-session";

/** Why a path the trace saw was not merged into the record. */
export type TraceSkipReason = "already-tracked" | "claimed-by-other";

/** One path the trace observed but did not merge. */
export type TraceSkip = {
  path: AbsolutePath;
  reason: TraceSkipReason;
};

/** The paths a trace merged into a record. */
export type TraceAdded = {
  owned: OwnedEntry[];
  mutated: MutatedEntry[];
  deleted: DeletedEntry[];
};

/** The result of merging one trace's effects into a record. */
export type TraceMergeResult = {
  record: RecordV3;
  added: TraceAdded;
  skipped: TraceSkip[];
};

/**
 * Merges one trace's normalized effects into `record`, without taking ownership of a path another
 * record already claims. A path the record already tracks — as owned, mutated, or deleted — is left
 * as it is: the install's original evidence is more specific than a later trace. A path another
 * record claims is skipped and reported rather than silently added. Pass the same `claims` to
 * `traceObservations` so both agree on every path. No disk state changes here.
 */
export function mergeTraceEffects(
  record: RecordV3,
  effects: NormalizedEffects,
  claims: OtherClaims,
): TraceMergeResult {
  const ownedPaths = new Set(record.owned.map((entry) => entry.path));
  const mutatedPaths = new Set(record.mutated.map((entry) => entry.path));
  const deletedPaths = new Set(record.deleted.map((entry) => entry.path));

  const added: TraceAdded = { owned: [], mutated: [], deleted: [] };
  const skipped: TraceSkip[] = [];

  for (const entry of effects.owned) {
    if (ownedPaths.has(entry.path) || mutatedPaths.has(entry.path) || deletedPaths.has(entry.path)) {
      skipped.push({ path: entry.path, reason: "already-tracked" });
      continue;
    }
    if (claims.has(entry.path)) {
      skipped.push({ path: entry.path, reason: "claimed-by-other" });
      continue;
    }
    ownedPaths.add(entry.path);
    added.owned.push(entry);
  }

  for (const entry of effects.mutated) {
    if (ownedPaths.has(entry.path) || mutatedPaths.has(entry.path) || deletedPaths.has(entry.path)) {
      skipped.push({ path: entry.path, reason: "already-tracked" });
      continue;
    }
    if (claims.has(entry.path)) {
      skipped.push({ path: entry.path, reason: "claimed-by-other" });
      continue;
    }
    mutatedPaths.add(entry.path);
    added.mutated.push(entry);
  }

  for (const entry of effects.deleted) {
    if (ownedPaths.has(entry.path) || mutatedPaths.has(entry.path) || deletedPaths.has(entry.path)) {
      skipped.push({ path: entry.path, reason: "already-tracked" });
      continue;
    }
    if (claims.has(entry.path)) {
      skipped.push({ path: entry.path, reason: "claimed-by-other" });
      continue;
    }
    deletedPaths.add(entry.path);
    added.deleted.push(entry);
  }

  return {
    record: {
      ...record,
      owned: [...record.owned, ...added.owned],
      mutated: [...record.mutated, ...added.mutated],
      deleted: [...record.deleted, ...added.deleted],
    },
    added,
    skipped,
  };
}

/** Seams for tests: the record storage, the bounded session, and both capture backends are replaceable. */
export type TraceOptions = {
  allowWeakerCapture?: boolean;
  storage?: FileStorage;
  /** Runs the observed work; tests replace the real child process. */
  run?: () => Promise<number>;
  /** Absolute roots to observe; defaults to the platform's bounded install roots. */
  roots?: AbsolutePath[];
  /** Clock; injectable so tests can pin the window timestamps. */
  now?: () => number;
  /** The primary capture backend; defaults to the platform's tracer. */
  backend?: CaptureBackend;
  /** The pre-run heuristic fallback; defaults to the platform's labeled scoped-snapshot backend. */
  fallbackBackend?: CaptureBackend;
};

/** The command entry: resolve one record, ask, run the tool in a trace window, and merge what it wrote. */
export async function trace(
  selector: string | undefined,
  yes: boolean,
  options: TraceOptions = {},
): Promise<void> {
  if (!selector || selector.startsWith("--")) {
    fail("trace-usage", "trace requires a tool name or record id: tret trace <tool>", EXIT_USAGE);
  }

  return withRecord("trace", selector, (session) => traceRecord(session, yes, options), { storage: options.storage });
}

async function traceRecord({ storage, records, record }: RecordSession, yes: boolean, options: TraceOptions): Promise<void> {
  if (record.executable === "") {
    fail("trace-executable", `${record.name} has no tracked executable to run`, EXIT_USAGE);
  }

  if (!yes && (isJsonMode() || !process.stdin.isTTY))
    fail("trace-consent", isJsonMode() ? "pass --yes to trace without a prompt in JSON mode" : "there is no terminal to confirm on; pass --yes to trace without a prompt", EXIT_BLOCKED);
  const prepared = await prepareObservedRun({
    kind: "trace", storage, program: options.run ? { run: options.run } : { path: record.executable },
    roots: options.roots ?? installObservationRoots(currentPlatform()), caseSensitive: record.caseSensitive, backups: DEFAULT_BACKUP_POLICY,
    allowWeakerCapture: options.allowWeakerCapture, backend: options.backend, fallbackBackend: options.fallbackBackend, now: options.now,
  });

  // Ask before running the tool. Tracing runs the real program, so it is never silent: JSON mode and
  // non-interactive runs require --yes instead of pretending to have asked.
  if (!yes) {
    const answer = confirm(`run ${record.executable} in an observation window? [y/N]`);
    if (answer === undefined) {
      fail("trace-consent", "could not read a confirmation; pass --yes to run the tool", EXIT_BLOCKED);
    }
    if (!answer) {
      log("aborted; nothing was traced");
      return;
    }
  }

  const observed = await prepared.run(record).catch((error: unknown) => {
    if (error instanceof BeforeExecutionError) fail("trace-before-execution", error.message, EXIT_BLOCKED);
    if (error instanceof CaptureAttachError) fail("trace-capture", error.message);
    throw error;
  });
  const { captureError, coverage, effects } = observed;

  const claims = otherClaims(records, record, storage.homeDir);
  const merged = mergeTraceEffects(record, effects, claims);
  const observations = traceObservations(record, effects, claims);
  const segment: CaptureSegment = { ...observed.segment, observations };
  const updated: RecordV3 = {
    ...merged.record,
    capture: { ...record.capture, ...(captureError !== undefined ? { completeness: record.capture.completeness === "heuristic" ? "heuristic" as const : "partial" as const } : {}), segments: [...(record.capture.segments ?? []), segment] },
  };
  const partial = captureError !== undefined || observed.budgetError !== undefined || observed.exitCode !== 0;
  await observed.save(updated, { stage: partial ? "partial" : "completed", observations });

  if (captureError !== undefined)
    fail("trace-capture-partial", `the tool ran, but capture checkpoint or close failed; retained available evidence: ${message(captureError)}`, EXIT_ERROR);

  if (observed.budgetError)
    fail("trace-capture-partial", `the tool ran, but capture exceeded its budget; retained the unknown segment and recovery receipt: ${observed.budgetError.message}`, EXIT_ERROR);

  const exitCode = observed.exitCode ?? 1;
  if (isJsonMode()) {
    emitJson({
      ok: true,
      command: "trace",
      tool: record.name,
      id: record.id,
      backend: coverage.backend,
      completeness: coverage.completeness,
      events: coverage.events,
      exitCode,
      segment,
      added: {
        owned: merged.added.owned.length,
        mutated: merged.added.mutated.length,
        deleted: merged.added.deleted.length,
      },
      skipped: merged.skipped,
      diagnostics: effects.diagnostics,
      ...(effects.diagnosticsOmitted ? { diagnosticsOmitted: effects.diagnosticsOmitted } : {}),
    });
    return;
  }

  log(`trace ${record.name}`);
  log(`\tobserved ${coverage.backend}: ${describeCoverage(coverage)}`);
  for (const line of formatTraceObservations(observations)) log(`\t${line}`);
  log(`\ttrace window ${segment.startedAt} → ${segment.endedAt ?? segment.startedAt}`);
  if (exitCode !== 0) log(`\tthe tool exited with code ${exitCode}; the trace is still recorded`);

  const addedTotal = merged.added.owned.length + merged.added.mutated.length + merged.added.deleted.length;
  if (addedTotal === 0 && merged.skipped.length === 0 && effects.diagnostics.length === 0 && !effects.diagnosticsOmitted) {
    log("\tno new paths; the record is unchanged");
    return;
  }

  if (merged.added.owned.length > 0) {
    log("\tnew owned paths");
    for (const line of formatAddedOwned(merged.added.owned, merged.record)) log(line);
  }
  if (merged.added.mutated.length > 0) {
    log("\tnew changes");
    for (const entry of merged.added.mutated) log(`\t\t${entry.path} changed`);
  }
  if (merged.added.deleted.length > 0) {
    log("\tnew deletions");
    for (const entry of merged.added.deleted) log(`\t\t${entry.path} removed`);
  }
  if (merged.skipped.length > 0) {
    log("\tskipped");
    for (const skip of merged.skipped) {
      log(
        skip.reason === "claimed-by-other"
          ? `\t\t${skip.path} is claimed by another tracked record; left untouched`
          : `\t\t${skip.path} is already tracked by this record`,
      );
    }
  }
  for (const diagnostic of effects.diagnostics) {
    const paths = diagnostic.paths.length === 0 ? "" : ` (${diagnostic.paths.join(", ")})`;
    log(`\tdiagnostic ${diagnostic.code}: ${diagnostic.message}${paths}`);
  }
  if (effects.diagnosticsOmitted) log(`\t${effects.diagnosticsOmitted} normalization diagnostics omitted by reporting limits`);
  log(`\tmerged ${addedTotal} new path${addedTotal === 1 ? "" : "s"} into ${record.name}`);
}

/** Human lines for the paths a trace added, folding fully owned directories into one line. */
export function formatAddedOwned(added: OwnedEntry[], record: RecordV3): string[] {
  const lines: string[] = [];
  const groups = collapseOwned(added, record, recordedKindNeedsAttention);
  let collapsed = 0;
  let roots = 0;

  for (const group of groups) {
    if (group.kind === "single") {
      lines.push(`\t\t${group.entry.path} (${group.entry.kind})`);
      continue;
    }
    roots++;
    const inside = [...group.members, ...group.attention.map((member) => member.entry)];
    const alreadyTracked = group.rootEntry === undefined;
    const noun = `${inside.length} ${alreadyTracked ? "new " : ""}owned ${inside.length === 1 ? "path" : "paths"} inside`;
    const state = alreadyTracked ? "directory, already tracked" : "directory";
    lines.push(`\t\t${group.root.path} (${state}; ${noun}: ${summarizeKinds(inside)})`);
    for (const member of group.attention) lines.push(`\t\t\t${member.entry.path} (${member.entry.kind})`);
    collapsed += group.members.length;
  }

  if (collapsed > 0) {
    lines.push(
      `\t\t${collapsed} ${collapsed === 1 ? "path" : "paths"} collapsed under ${roots} ${roots === 1 ? "directory" : "directories"}; uninstall still verifies each path; run tret inspect ${record.id} --all to list them`,
    );
  }
  return lines;
}

/** One-line coverage summary without the roots list `formatCoverage` includes. */
function describeCoverage(coverage: { completeness: string; partialReason?: string }): string {
  switch (coverage.completeness) {
    case "complete":
      return "process-tree coverage complete";
    case "partial":
      return `process-tree coverage partial${coverage.partialReason === undefined ? "" : `: ${coverage.partialReason}`}`;
    case "heuristic":
      return `heuristic attribution, no process tree${coverage.partialReason === undefined ? "" : `: ${coverage.partialReason}`}`;
    default:
      return coverage.completeness;
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

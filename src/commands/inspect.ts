// `tret inspect <tool>` (plan 03 item 1).
//
// A read-only health check for one tracked record: what the capture proved, when its observation
// window was open, which paths Tret believes it owns, which of those are still on disk and still
// match the recorded fingerprint, which changes have a before-image and can be restored, and what an
// uninstall would do. Nothing here writes to disk, the records file, or the tool's files: the same
// planner `uninstall` uses runs in preview mode, so the preview cannot diverge from the real plan.

import type { CaptureCompleteness, CaptureSegment, OwnedKind, OwnershipConfidence, Privilege, RecordV3 } from "../types";
import { EXIT_AMBIGUOUS, EXIT_BLOCKED, EXIT_NOT_FOUND, EXIT_USAGE } from "../constants";
import { type PathLine, ROUTINE_CONFLICTS, collapseOwned, collapsePathLines, summarizeKinds } from "../lib/owned-tree";
import { RecoveryLimitError, RecoveryRetentionError } from "../lib/recovery-retention";
import type { UninstallPlanner, UninstallVerification } from "../lib/uninstall-planner";
import { VerifiedUninstallPlanner, inspectPath } from "../lib/uninstall-planner";
import { emitJson, isJsonMode } from "../lib/json-output";
import { formatSelectionCandidates, selectRecord } from "../lib/record-selection";
import { operationMatches, operationSummary } from "../lib/operation-log";
import { FileStorage } from "../lib/store";
import { buildCleanupPlan } from "../lib/cleanup-plan";
import { fail } from "../lib/failure";
import { formatTraceObservations } from "../lib/capture/trace-observations";
import { formatWindow } from "../lib/session";
import { log } from "../lib/utilities";
import { ownershipConfidence } from "../lib/ownership";

/** One owned path and what the on-disk state says about it. */
export type InspectOwned = {
  path: string;
  kind: OwnedKind;
  exists: boolean;
  /** Whether the current bytes still match the installed fingerprint; absent when there is none to compare. */
  matchesInstalled?: boolean;
};

/** One pre-existing path the install changed or removed. */
export type InspectChanged = {
  path: string;
  exists: boolean;
  /** A before-image blob is recorded, so the change can be restored. */
  restorable: boolean;
  /** The current state no longer matches the installed state. */
  changedSinceInstall: boolean;
};

/** One uninstall-plan step in a shape that survives JSON and reads plainly in a terminal. */
export type InspectAction = {
  path: string;
  action: "remove" | "restore" | "skip" | "detected" | "conflict";
  reason?: string;
  kind?: string;
};

/** The complete, structured result of inspecting one record; the JSON document is this object. */
export type InspectReport = {
  id: string;
  name: string;
  source: string;
  url: string;
  installedAt: string;
  executable: string;
  state: "installed" | "partial";
  privilege: Privilege;
  caseSensitive: boolean;
  capture: {
    backend: string;
    completeness: CaptureCompleteness;
    confidence: OwnershipConfidence;
    segments: CaptureSegment[];
  };
  owned: InspectOwned[];
  mutated: InspectChanged[];
  deleted: InspectChanged[];
  actions: InspectAction[];
  coverageGaps: string[];
  manualChecks?: import("../lib/system-scope").ManualCleanup[];
  retained?: { path: string; reason: string }[];
  evidence: RecordV3["evidence"];
  requiresSudo: boolean;
  incomplete: boolean;
  shell: { blocked: string[] };
  delegated: {
    managedBy?: { manager: string; package: string };
    managedInstall?: { kind: string; layout: string; root: string };
    conflicts: string[];
    blocked: string[];
  };
  counts: {
    owned: number;
    mutated: number;
    deleted: number;
    removable: number;
    restorable: number;
  };
};

/** Seams for tests: the path inspector and the planner can both be replaced. */
export type InspectOptions = {
  getBlob?: (id: string) => Promise<Uint8Array | undefined>;
  inspect?: (path: string) => UninstallVerification;
  planner?: UninstallPlanner;
  home?: string | undefined;
  /** Whether the executable is still on disk; defaults to a real filesystem check. */
  executableExists?: (path: string) => boolean;
};

/** The kind each owned path had on disk when its report was built; never part of the JSON shape. */
const observedOwnedKinds = new WeakMap<InspectReport, Map<string, OwnedKind>>();

/** Builds the read-only report for one record; no disk state is changed. */
export async function buildInspectReport(
  record: RecordV3,
  records: RecordV3[],
  options: InspectOptions = {},
): Promise<InspectReport> {
  const inspect = options.inspect ?? ((path: string) => inspectPath(path));
  const home = options.home ?? Bun.env.HOME;
  const { target, plan, conflicts, blocked, blockedShell } = await buildCleanupPlan(record, records, {
    home, planner: options.planner ?? new VerifiedUninstallPlanner(inspect),
    ...(options.getBlob ? { getBlob: options.getBlob } : {}),
  });

  const observedKinds = new Map<string, OwnedKind>();
  const owned: InspectOwned[] = target.record.owned.map((entry) => {
    const verification = inspect(entry.path);
    if (verification.exists) {
      // A present path whose type cannot be verified must still need attention; a missing kind
      // would otherwise look like an unchanged recorded directory.
      observedKinds.set(record.caseSensitive ? entry.path : entry.path.toLowerCase(), verification.kind ?? "unknown");
    }
    const matchesInstalled =
      verification.exists && entry.installedHash !== undefined ? verification.hash === entry.installedHash : undefined;
    return {
      path: entry.path,
      kind: entry.kind,
      exists: verification.exists,
      ...(matchesInstalled === undefined ? {} : { matchesInstalled }),
    };
  });

  const mutated: InspectChanged[] = target.record.mutated.map((entry) => {
    const verification = inspect(entry.path);
    return {
      path: entry.path,
      exists: verification.exists,
      restorable: plan.actions.some((action) => action.path === entry.path && action.action === "restore"),
      changedSinceInstall:
        !verification.exists ||
        (entry.installedHash !== undefined && verification.hash !== entry.installedHash),
    };
  });

  const deleted: InspectChanged[] = target.record.deleted.map((entry) => {
    const verification = inspect(entry.path);
    return {
      path: entry.path,
      exists: verification.exists,
      restorable: plan.actions.some((action) => action.path === entry.path && action.action === "restore"),
      // A path recorded as deleted that exists again was recreated after the install.
      changedSinceInstall: verification.exists,
    };
  });

  const actions: InspectAction[] = plan.actions.map((action) => {
    switch (action.action) {
      case "remove":
        return { path: action.path, action: "remove", kind: action.kind };
      case "restore":
        return { path: action.path, action: "restore", kind: action.kind };
      case "skip":
        return { path: action.path, action: "skip", reason: action.reason };
      case "detected":
        return { path: action.path, action: "detected", kind: action.kind };
      case "conflict":
        return { path: action.path, action: "conflict", reason: action.reason };
    }
  });

  const report: InspectReport = {
    id: record.id,
    name: record.name,
    source: record.source,
    url: record.url,
    installedAt: record.installedAt,
    executable: record.executable,
    state: executableIsPresent(record, options) ? "installed" : "partial",
    privilege: record.privilege,
    caseSensitive: record.caseSensitive,
    capture: {
      backend: record.capture.backend,
      completeness: record.capture.completeness,
      confidence: ownershipConfidence(record.capture.completeness),
      segments: record.capture.segments,
    },
    owned,
    mutated,
    deleted,
    actions,
    coverageGaps: plan.coverageGaps ?? [],
    ...(plan.manualChecks?.length ? { manualChecks: plan.manualChecks } : {}),
    ...(plan.retained?.length ? { retained: plan.retained } : {}),
    evidence: target.record.evidence,
    requiresSudo: plan.requiresSudo,
    incomplete: plan.incomplete || conflicts.length > 0 || blocked.length > 0 || blockedShell.length > 0,
    shell: { blocked: blockedShell },
    delegated: {
      ...(target.managedBy === undefined
        ? {}
        : { managedBy: { manager: target.managedBy.manager, package: target.managedBy.package } }),
      ...(target.managedInstall === undefined
        ? {}
        : {
            managedInstall: {
              kind: target.managedInstall.kind,
              layout: target.managedInstall.layout,
              root: target.managedInstall.root,
            },
          }),
      conflicts,
      blocked,
    },
    counts: {
      owned: owned.length,
      mutated: mutated.length,
      deleted: deleted.length,
      removable: actions.filter((action) => action.action === "remove").length,
      restorable: actions.filter((action) => action.action === "restore").length,
    },
  };
  observedOwnedKinds.set(report, observedKinds);
  return report;
}

/** Renders the report as the human lines `tret inspect` prints. */
export function formatInspect(report: InspectReport, options: { all?: boolean } = {}): string[] {
  const lines: string[] = [];
  lines.push(`record ${report.id}`);
  lines.push(
    `source ${report.source}; installed ${report.installedAt.slice(0, 10)}; executable ${report.executable || "-"} (${report.state})`,
  );
  if (report.url) lines.push(`url ${report.url}`);
  lines.push(`privilege ${report.privilege}; ${report.caseSensitive ? "case-sensitive" : "case-insensitive"} paths`);
  lines.push(
    `capture ${report.capture.backend}, ${describeCompleteness(report.capture.completeness)} (${report.capture.confidence})`,
  );
  for (const segment of report.capture.segments) {
    const reason = segment.partialReason === undefined ? "" : ` (${segment.partialReason})`;
    lines.push(`\tsegment ${segment.kind}: ${formatWindow(segment)}${reason}`);
    if (segment.backend) lines.push(`\t\tbackend ${segment.backend}${segment.captureEngineVersion ? ` (Tret ${segment.captureEngineVersion})` : ""}`);
    if (segment.exitCode !== undefined) lines.push(`\t\tprogram exited ${segment.exitCode}`);
    for (const root of segment.roots ?? []) lines.push(`\t\tobserved root ${root}`);
    for (const root of segment.excludedRoots ?? []) lines.push(`\t\tomitted root entry ${root}`);
    for (const line of formatTraceObservations(segment.observations)) lines.push(`\t\t${line}`);
    for (const diagnostic of segment.normalization?.entries ?? []) {
      lines.push(`\t\t${diagnostic.code}: ${diagnostic.message}${diagnostic.paths.length ? ` (${diagnostic.paths.join(" → ")})` : ""}`);
    }
    if (segment.normalization?.omitted) lines.push(`\t\t${segment.normalization.omitted} normalization diagnostics omitted by reporting limits`);
  }

  lines.push(`tracked ${report.counts.owned} owned, ${report.counts.mutated} mutated, ${report.counts.deleted} deleted`);
  if (report.owned.length > 0) {
    lines.push("owned paths");
    if (options.all) for (const entry of report.owned) lines.push(`\t${describeOwned(entry)}`);
    else for (const line of formatOwnedPaths(report)) lines.push(line);
  }
  if (report.mutated.length > 0 || report.deleted.length > 0) {
    lines.push("changed since install");
    for (const entry of report.mutated) lines.push(`\t${describeChanged(entry, "mutated")}`);
    for (const entry of report.deleted) lines.push(`\t${describeChanged(entry, "deleted")}`);
  }

  const approvals: PathLine[] = [];
  for (const entry of report.evidence ?? []) {
    if (entry.tracedEvent) lines.push(`\tobserved ${entry.tracedEvent.observation} syscall for ${entry.path} (pid ${entry.tracedEvent.pid})`);
    if (entry.authority === "user-approved") {
      const line = `user approved ${entry.approval.action} for ${entry.path}`;
      approvals.push({ path: entry.path, line, ...(entry.approval.action === "remove" ? { fold: "approved" } : {}) });
    }
  }
  const approvalLines = options.all
    ? approvals.map((item) => item.line)
    : collapsePathLines(approvals, report, "add --all to list them");
  for (const line of approvalLines) lines.push(`\t${line}`);

  lines.push("what uninstall would do");
  for (const entry of report.retained ?? []) lines.push(`\tretain ${entry.path} (${entry.reason})`);
  for (const gap of report.coverageGaps) lines.push(`\tcapture gap: ${gap}`);
  if (report.shell.blocked.length > 0) {
    for (const path of report.shell.blocked) lines.push(`\tblocked shell edit: ${path} (no supported edit provenance or before-image; manual reconciliation required)`);
    for (const reason of report.delegated.blocked) lines.push(`\tblocked: ${reason}`);
    lines.push("\tno cleanup actions will be applied");
  } else if (report.actions.length === 0 && report.delegated.managedBy === undefined && report.delegated.managedInstall === undefined) {
    lines.push(`\tnothing tracked to remove for ${report.name}`);
  } else if (report.delegated.blocked.length > 0) {
    for (const reason of report.delegated.blocked) lines.push(`\tblocked: ${reason}`);
    lines.push("\tno cleanup actions will be applied");
  } else {
    for (const line of formatPlanLines(report, options.all ?? false)) lines.push(`\t${line}`);
  }
  if (report.requiresSudo) lines.push("\tsome entries require an administrator to reconcile");
  for (const entry of report.manualChecks ?? []) lines.push(`\tmanually verify ${entry.path} (${entry.reason})`);
  for (const conflict of report.delegated.conflicts) lines.push(`\tdelegated-removal conflict: ${conflict}`);

  return lines;
}

/** The command entry: resolve one record read-only, print its report, and exit without side effects. */
export async function inspect(selector: string | undefined, options: { all?: boolean } = {}): Promise<void> {
  if (!selector || selector.startsWith("--")) {
    fail("inspect-usage", "inspect requires a tool name or record id: tret inspect <tool>", EXIT_USAGE);
  }

  let records: RecordV3[];
  try {
    records = await new FileStorage().loadRecords();
  } catch (error) {
    fail("inspect-records", `could not read the install records: ${message(error)}`);
  }

  const selection = selectRecord(records, selector);
  const receipts = relatedReceipts(selection.ok ? selection.record.id : selector);
  if (!selection.ok) {
    if (selection.reason === "ambiguous") {
      for (const candidate of formatSelectionCandidates(selection)) log(`\t${candidate}`);
      fail("inspect-ambiguous", selection.message, EXIT_AMBIGUOUS);
    }
    if (receipts.length) {
      if (isJsonMode()) emitJson({ ok: true, command: "inspect", tool: { name: selector, state: "receipt-only", receipts: receipts.map(operationSummary) } });
      else {
        log(`recovery evidence for ${selector}; no active record remains`);
        for (const receipt of receipts) log(`\t${receipt.id}: ${receipt.stage}; inspect with tret recover ${receipt.id}`);
      }
      return;
    }
    fail("inspect-not-found", selection.message, EXIT_NOT_FOUND);
  }

  const report = await buildInspectReport(selection.record, records);
  if (isJsonMode()) {
    emitJson({ ok: true, command: "inspect", tool: { ...report, receipts: receipts.map(operationSummary) } });
    return;
  }

  log(`inspect ${report.name}`);
  for (const line of formatInspect(report, options)) log(`\t${line}`);
  for (const receipt of receipts) log(`\treceipt ${receipt.id} (${receipt.stage})`);
}

/**
 * The human plan lines for the report, reusing the uninstall formatter so both read identically.
 * Routine actions inside fully owned directories fold into one line per directory unless `all`.
 */
function formatPlanLines(report: InspectReport, all: boolean): string[] {
  const marker = report.capture.confidence === "observed" ? " (observed, not proven)" : "";
  const items = report.actions.map((action): PathLine => {
    const { path } = action;
    switch (action.action) {
      case "remove":
        return { path, line: `would remove ${path}${marker}`, fold: "would remove" };
      case "restore":
        return { path, line: `would restore ${path}${marker}` };
      case "skip":
        return { path, line: `skip ${path} (${action.reason})`, fold: `skipped (${action.reason})` };
      case "detected":
        return {
          path,
          line: action.kind === "deleted"
            ? `detected ${path} was removed during install (not restored; no before-image was captured)`
            : `detected ${path} changed during install (not restored; no before-image was captured)`,
        };
      case "conflict":
        return {
          path,
          line: `conflict ${path} (${action.reason})`,
          ...(action.reason !== undefined && ROUTINE_CONFLICTS.has(action.reason) ? { fold: action.reason } : {}),
        };
    }
  });
  const lines = all ? items.map((item) => item.line) : collapsePathLines(items, report, "uninstall still verifies each path; add --all to list them");
  if (items.some((item) => item.line.startsWith("would remove") || item.line.startsWith("would restore")) && marker !== "") {
    return ["note: these paths are observed, not proven to belong to this tool", ...lines];
  }
  return lines;
}

function describeOwned(entry: InspectOwned): string {
  if (!entry.exists) return `${entry.path} (${entry.kind}, absent)`;
  if (entry.matchesInstalled === undefined) return `${entry.path} (${entry.kind}, present, no fingerprint to compare)`;
  return `${entry.path} (${entry.kind}, present, fingerprint ${entry.matchesInstalled ? "matches" : "changed"})`;
}

/** Human owned-path lines, folding fully owned directories unless the caller asked for `--all`. */
function formatOwnedPaths(report: InspectReport): string[] {
  const lines: string[] = [];
  const formatting = ownedFormatting(report);
  const groups = collapseOwned(report.owned, report, formatting.needsAttention);
  let collapsed = 0;
  let roots = 0;

  for (const group of groups) {
    if (group.kind === "single") {
      lines.push(`\t${describeOwned(group.entry)}${observedSuffix(formatting, group.entry)}`);
      continue;
    }
    roots++;
    // Paths behind a changed-kind directory are listed on their own, but they are no longer
    // counted as inside the collapsed parent.
    const excluded = group.attention.filter((member) => formatting.underChangedKind(member.entry)).length;
    const inside = [
      ...group.members,
      ...group.attention
        .filter((member) => !formatting.underChangedKind(member.entry))
        .map((member) => member.entry),
    ];
    lines.push(`\t${describeRoot(group.rootEntry ?? group.root, inside, excluded)}`);
    for (const member of group.attention) {
      const conflict = member.conflict === undefined ? "" : `; uninstall conflict: ${member.conflict}`;
      lines.push(`\t\t${describeOwned(member.entry)}${conflict}${observedSuffix(formatting, member.entry)}`);
    }
    collapsed += group.members.length;
  }

  if (collapsed > 0) {
    lines.push(
      `\t${collapsed} ${collapsed === 1 ? "path" : "paths"} collapsed under ${roots} ${roots === 1 ? "directory" : "directories"}; uninstall still verifies each path; add --all to list them`,
    );
  }
  return lines;
}

type OwnedFormatting = {
  needsAttention: (entry: InspectOwned) => { attention: boolean; conflict?: string };
  observedKind: (entry: InspectOwned) => OwnedKind | undefined;
  underChangedKind: (entry: InspectOwned) => boolean;
};

/** Shared human-formatting state: routine conflicts, observed kinds and changed-kind subtrees. */
function ownedFormatting(report: InspectReport): OwnedFormatting {
  // These reasons apply to nearly every path before approval; the plan section already lists them.
  const key = (path: string): string => (report.caseSensitive ? path : path.toLowerCase());
  const conflicts = new Map<string, string>();
  for (const action of report.actions) {
    if (action.action !== "conflict" || action.reason === undefined || ROUTINE_CONFLICTS.has(action.reason)) continue;
    conflicts.set(key(action.path), action.reason);
  }
  const observed = observedOwnedKinds.get(report);
  const changedKinds = new Set<string>();
  for (const entry of report.owned) {
    const observedKind = observed?.get(key(entry.path));
    if (observedKind !== undefined && observedKind !== entry.kind) changedKinds.add(key(entry.path));
  }
  const underChanged = (path: string): boolean => {
    for (let current = key(path); ; ) {
      const slash = current.lastIndexOf("/");
      if (slash <= 0) return false;
      current = current.slice(0, slash);
      if (changedKinds.has(current)) return true;
    }
  };

  return {
    needsAttention(entry) {
      const conflict = conflicts.get(key(entry.path));
      const observedKind = observed?.get(key(entry.path));
      return {
        attention:
          !entry.exists ||
          entry.matchesInstalled === false ||
          entry.kind === "unknown" ||
          (observedKind !== undefined && observedKind !== entry.kind) ||
          underChanged(entry.path) ||
          conflict !== undefined,
        ...(conflict === undefined ? {} : { conflict }),
      };
    },
    observedKind(entry) {
      return observed?.get(key(entry.path));
    },
    underChangedKind(entry) {
      return underChanged(entry.path);
    },
  };
}

function describeRoot(root: InspectOwned, inside: InspectOwned[], excluded = 0): string {
  const count = `${inside.length} owned ${inside.length === 1 ? "path" : "paths"} inside`;
  const more = excluded === 0 ? "" : `; ${excluded} more listed under changed paths`;
  return `${root.path} (directory, present; ${count}: ${summarizeKinds(inside)}; ${fingerprintSummary(inside)}${more})`;
}

/** The recorded kind is followed by what the inspection actually found when the two differ. */
function observedSuffix(formatting: OwnedFormatting, entry: InspectOwned): string {
  const observed = formatting.observedKind(entry);
  return observed === undefined || observed === entry.kind ? "" : `; on disk: ${observed}`;
}

function fingerprintSummary(entries: InspectOwned[]): string {
  const comparable = entries.filter((entry) => entry.matchesInstalled !== undefined);
  const absent = entries.filter((entry) => !entry.exists).length;
  const parts: string[] = [];
  if (comparable.length === 0) {
    parts.push("no fingerprints to compare");
  } else {
    const matches = comparable.filter((entry) => entry.matchesInstalled).length;
    const changed = comparable.filter((entry) => entry.matchesInstalled === false).length;
    parts.push(`${matches} fingerprint${matches === 1 ? " matches" : "s match"}`);
    if (changed > 0) parts.push(`${changed} changed`);
  }
  if (absent > 0) parts.push(`${absent} absent`);
  return parts.join(", ");
}

function describeChanged(entry: InspectChanged, kind: "mutated" | "deleted"): string {
  const state = entry.exists ? "present" : "absent";
  const restore = entry.restorable ? "restorable" : "restoration unavailable";
  return `${entry.path} (${kind}, ${state}, ${restore}${entry.changedSinceInstall ? ", changed since install" : ""})`;
}

function describeCompleteness(completeness: CaptureCompleteness): string {
  switch (completeness) {
    case "complete":
      return "process-tree coverage complete";
    case "partial":
      return "process-tree coverage partial";
    case "heuristic":
      return "heuristic attribution, no process tree";
  }
}

function executableIsPresent(record: RecordV3, options: InspectOptions): boolean {
  if (record.executable === "") return false;
  if (options.executableExists !== undefined) return options.executableExists(record.executable);
  return inspectPath(record.executable).exists;
}

function relatedReceipts(selector: string) {
  try { return new FileStorage().operations.list().filter((operation) => operationMatches(operation, selector)); }
  catch (error) {
    if (error instanceof RecoveryLimitError) fail("inspect-limits", error.message, EXIT_USAGE);
    if (error instanceof RecoveryRetentionError) fail("inspect-retention", error.message, EXIT_BLOCKED);
    throw error;
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

import type { UninstallPlan, UninstallPlanner } from "./uninstall-planner";
import { delegatedRemovalBlocks, delegatedScopes, recordTarget } from "./record-target";
import { findDelegatedRemovalConflicts, formatDelegatedRemovalConflict } from "./delegated-removal";
import type { RecordV3 } from "../types";
import type { Storage } from "./storage";
import { VerifiedUninstallPlanner } from "./uninstall-planner";
import { dirname } from "node:path";
import { manualCleanupChecks } from "./system-scope";
import { unverifiedShellEdits } from "./shellconfig";

export type CleanupPlanOptions = {
  home?: string;
  force?: boolean;
  approvedOnly?: boolean;
  retainRuntime?: boolean;
  getBlob?: Storage["getBlob"];
  planner?: UninstallPlanner;
};

/** One read-only scope/preflight builder for inspect, dry-run, uninstall and replacement. */
export async function buildCleanupPlan(record: RecordV3, records: RecordV3[], options: CleanupPlanOptions = {}) {
  const home = options.home ?? process.env.HOME;
  const target = recordTarget(record, home);
  const conflicts = findDelegatedRemovalConflicts(delegatedScopes(target, home), records, record, home).map(
    formatDelegatedRemovalConflict,
  );
  const blocked = delegatedRemovalBlocks(target);
  const runtime = new Set(record.evidence?.filter((entry) => entry.origin === "trace").map((entry) => entry.path));
  for (const segment of record.capture.segments)
    for (const entry of segment.observations?.entries ?? [])
      if (entry.disposition === "new-candidate") runtime.add(entry.path);
  const scoped = { ...target.record };
  const runtimeRetained = [];
  if (!options.approvedOnly && options.retainRuntime !== false) {
    const containers = new Set<string>();
    for (const section of ["owned", "mutated", "deleted"] as const) {
      for (const { path } of scoped[section])
        if (runtime.has(path)) runtimeRetained.push({ path, reason: "runtime-observation" });
    }
    for (const { path } of runtimeRetained) {
      let parent = dirname(path);
      while (!containers.has(parent)) {
        containers.add(parent);
        const next = dirname(parent);
        if (next === parent) break;
        parent = next;
      }
    }
    scoped.owned = scoped.owned.filter((entry) => {
      if (runtime.has(entry.path)) return false;
      if (entry.kind !== "directory" || !containers.has(entry.path)) return true;
      runtimeRetained.push({ path: entry.path, reason: "runtime-container" });
      return false;
    });
    scoped.mutated = scoped.mutated.filter((entry) => !runtime.has(entry.path));
    scoped.deleted = scoped.deleted.filter((entry) => !runtime.has(entry.path));
  }
  const blockedShell = unverifiedShellEdits(scoped, undefined, home);
  const fullPlan = await (options.planner ?? new VerifiedUninstallPlanner()).plan(scoped, {
    otherRecords: records,
    home,
    force: options.force,
    ...(options.getBlob ? { getBlob: options.getBlob } : {}),
  });
  const approvedPaths = new Set(
    target.record.evidence?.filter((entry) => entry.authority === "user-approved").map((entry) => entry.path),
  );
  const retained = options.approvedOnly
    ? fullPlan.actions
        .filter((action) => !approvedPaths.has(action.path))
        .map((action) => ({
          path: action.path,
          reason: action.action === "conflict" || action.action === "skip" ? action.reason : "outside-approved-scope",
        }))
    : runtimeRetained;
  if (options.approvedOnly)
    for (const path of delegatedScopes(target, home)) retained.push({ path, reason: "unverified-managed-scope" });
  const globallyBlocked = !options.approvedOnly && (conflicts.length > 0 || blocked.length > 0 || blockedShell.length > 0);
  const selected = options.approvedOnly
    ? fullPlan.actions.filter((action) => approvedPaths.has(action.path))
    : fullPlan.actions;
  const actions = globallyBlocked
    ? selected.map((action) =>
        action.action === "remove" || action.action === "restore"
          ? { action: "conflict" as const, path: action.path, reason: "scope-unverified" as const }
          : action,
      )
    : selected;
  const coverageGaps = new Set<string>();
  if (record.capture.completeness !== "complete") coverageGaps.add(`capture coverage: ${record.capture.completeness}`);
  for (const segment of record.capture.segments) {
    if (!segment.endedAt) coverageGaps.add(`${segment.kind} observation window did not close`);
    if (segment.partialReason) coverageGaps.add(segment.partialReason);
    for (const loss of segment.resources?.losses ?? []) coverageGaps.add(loss);
    for (const entry of segment.normalization?.entries ?? []) {
      if (entry.code === "coverage" || entry.code === "unsupported") coverageGaps.add(entry.message);
    }
    if (segment.normalization?.omitted) coverageGaps.add("some normalization diagnostics were omitted");
  }
  const manualChecks = manualCleanupChecks(
    [...record.owned, ...record.mutated, ...record.deleted].map(({ path }) => path),
    home, record.privilege === "root",
  );
  if (manualChecks.some(({ reason }) => reason === "service-state-unknown"))
    coverageGaps.add("service definitions were observed; active service state requires manual verification");
  const plan: UninstallPlan = {
    coverageGaps: [...coverageGaps],
    ...fullPlan,
    ...(manualChecks.length ? { manualChecks } : {}),
    actions,
    retained,
    scope: options.approvedOnly ? "approved-effects" : "recorded-effects",
    incomplete: globallyBlocked || actions.some((action) => action.action === "conflict"),
    requiresSudo:
      !globallyBlocked &&
      fullPlan.requiresSudo &&
      actions.some((action) => action.action === "remove" || action.action === "restore"),
  };
  return { target, plan, fullPlan, conflicts, blocked, blockedShell };
}

import { type CleanupSnapshot, cleanupSnapshot, protectedCleanupPath } from "../lib/cleanup-authority";
import { EXIT_AMBIGUOUS, EXIT_BLOCKED, EXIT_NOT_FOUND, EXIT_USAGE } from "../constants";
import { candidateEffects, observedRecord } from "../lib/records-v4";
import { confirm, log } from "../lib/utilities";
import { deletedRestoreSource, describeRestoreSource, mutatedRestoreSource, ownerAccessible } from "../lib/restore-source";
import { emitJson, isJsonMode } from "../lib/json-output";
import { formatSelectionCandidates, selectRecord } from "../lib/record-selection";
import { FileStorage } from "../lib/store";
import type { RecordV3 } from "../types";
import { cleanupClaimChecker } from "../lib/delegated-removal";
import { fail } from "../lib/failure";
import { recordTarget } from "../lib/record-target";
import { resolve } from "node:path";
import { runStoreOperation } from "../lib/command-operation";
import { summarizeKinds } from "../lib/owned-tree";

/** One explicit action on one current object; execution consent never supplies this decision. */
export async function approve(
  selector: string | undefined,
  rawPath: string | undefined,
  action: "remove" | "restore" | "revoke",
  yes: boolean,
): Promise<void> {
  if (!selector || !rawPath || rawPath.includes("\0") || rawPath.split("/").includes(".."))
    fail("approve-usage", "approve requires a tool and one path without parent traversal", EXIT_USAGE);
  if (!yes && (isJsonMode() || !process.stdin.isTTY))
    fail(
      "approve-consent",
      "pass --yes to approve this exact cleanup action without an interactive confirmation",
      EXIT_BLOCKED,
    );
  const storage = new FileStorage();
  if (!storage.inOperation) return runStoreOperation(storage, () => approve(selector, rawPath, action, yes));
  const records = await storage.loadRecords();
  const selection = selectRecord(records, selector);
  if (!selection.ok) {
    if (selection.reason === "ambiguous") {
      for (const candidate of formatSelectionCandidates(selection)) log(`\t${candidate}`);
      fail("approve-ambiguous", selection.message, EXIT_AMBIGUOUS);
    }
    fail("approve-not-found", selection.message, EXIT_NOT_FOUND);
  }
  let record = selection.record;
  const path = resolve(rawPath);
  const candidates = candidateEffects(record).filter(
    (candidate) =>
      candidate.path === path &&
      (action === "revoke" || (action === "remove" ? candidate.section === "owned" : candidate.section !== "owned")),
  );
  if (candidates.length !== 1)
    fail(
      "approve-path",
      "the path must identify exactly one recorded candidate for this action; inspect the record first",
      EXIT_BLOCKED,
    );
  if (action === "revoke") {
    const candidate = candidates[0]!;
    // Revoking an owned directory also withdraws every approval recorded inside it.
    const revoked = new Set([candidate.id]);
    if (candidate.section === "owned") {
      const inside = new Set(ownedDescendants(record, path).map((entry) => entry.path));
      for (const effect of candidateEffects(record)) if (effect.section === "owned" && inside.has(effect.path)) revoked.add(effect.id);
    }
    const evidence = record.evidence!.map((entry) =>
      revoked.has(entry.id)
        ? {
            id: entry.id,
            path: entry.path,
            section: entry.section,
            origin: entry.origin,
            attribution: entry.attribution,
            beforeImage: entry.beforeImage,
            authority: "none" as const,
          }
        : entry,
    );
    const saved = await storage.saveRecord({ ...record, evidence });
    if (isJsonMode())
      emitJson({
        ok: true,
        command: "approve",
        tool: record.name,
        id: record.id,
        revision: saved.revision,
        path,
        action,
        authority: "none",
      });
    else {
      const inside = revoked.size - 1;
      const more = inside === 0 ? "" : ` and ${inside} owned ${inside === 1 ? "path" : "paths"} inside`;
      log(`revoked cleanup approval for ${record.name}: ${path}${more}; target files were unchanged`);
    }
    return;
  }
  // Adoption can change a candidate's id, so an earlier trace origin is carried over by path.
  const traced = new Set(
    candidateEffects(record)
      .filter((effect) => record.evidence?.find((entry) => entry.id === effect.id)?.origin === "trace")
      .map((effect) => effectKey(effect.section === "owned", effect.path)),
  );
  const scopedPaths = scopedCandidatePaths(record);
  const isShared = cleanupClaimChecker(records, record);
  const checked = checkCurrent(isShared, scopedPaths, path);
  if (!checked.ok) fail(checked.code, checked.message, EXIT_BLOCKED);
  const current = checked.current;
  const selected = candidates[0]!;
  const mutation = record.mutated.find((entry) => entry.path === path);
  // Approving removal of an owned directory approves every owned path recorded inside it. Each one
  // is still bound to its own current object, so uninstall verifies it before removal, and the
  // directory itself is removed only once nothing unrecorded is left in it.
  const approved = new Map<string, CleanupSnapshot>();
  let absentInside = 0;
  if (action === "remove") {
    const removal = checkRemoval(record, path, current);
    if (!removal.ok) fail(removal.code, removal.message, EXIT_BLOCKED);
    approved.set(path, current);
    const blockers: string[] = [];
    for (const entry of ownedDescendants(record, path)) {
      const inner = checkCurrent(isShared, scopedPaths, entry.path);
      if (!inner.ok) {
        blockers.push(inner.message.startsWith(entry.path) ? inner.message : `${entry.path}: ${inner.message}`);
        continue;
      }
      if (!inner.current.node) {
        absentInside++;
        continue;
      }
      const innerRemoval = checkRemoval(record, entry.path, inner.current);
      if (!innerRemoval.ok) blockers.push(`${entry.path}: ${innerRemoval.message}`);
      else approved.set(entry.path, inner.current);
    }
    if (blockers.length)
      fail(
        "approve-descendant",
        `${blockers.length} owned ${blockers.length === 1 ? "path" : "paths"} inside ${path} cannot be approved; nothing was approved:\n\t${blockers.join("\n\t")}`,
        EXIT_BLOCKED,
      );
  }
  if (action === "restore") {
    if (selected.section === "mutated" && !current.node)
      fail("approve-absent", "the recorded mutation is now absent; manual reconciliation is required", EXIT_BLOCKED);
    if (selected.section === "deleted" && current.node)
      fail("approve-reappeared", "the deleted path is occupied; its current object was preserved", EXIT_BLOCKED);
    if (
      selected.section === "mutated" &&
      mutation &&
      (mutation.installedKind === "symlink"
        ? current.node?.kind !== "symlink" || mutation.installedLinkTarget !== current.linkTarget
        : mutation.installedKind === "directory"
          ? current.node?.kind !== "directory"
          : mutation.installedHash !== undefined && mutation.installedHash !== current.hash)
    )
      fail(
        "approve-modified",
        "the current object differs from its recorded fingerprint; existing evidence was preserved",
        EXIT_BLOCKED,
      );
  }
  if (action === "remove") {
    record = observedRecord(
      {
        ...record,
        owned: record.owned.map((entry) => {
          const snapshot = approved.get(entry.path);
          return snapshot && needsAdoption(entry) ? adoptedEntry(entry, snapshot) : entry;
        }),
      },
      record.revision!,
      "adoption",
      true,
    );
  }
  if (action === "restore") {
    const deletion = record.deleted.find((entry) => entry.path === path);
    const entry = selected.section === "mutated" ? mutation! : deletion!;
    const source = selected.section === "mutated" ? mutatedRestoreSource(mutation!) : deletedRestoreSource(deletion!);
    if (!source || (entry.mode !== undefined && (entry.mode & 0o7000) !== 0))
      fail("approve-restore", "a supported before-state and ordinary permission bits are required", EXIT_BLOCKED);
    let size = 0;
    if (source.kind === "file") {
      let bytes;
      try {
        bytes = await storage.getBlob(source.blob);
      } catch {
        fail("approve-blob", "the required before-image failed integrity verification", EXIT_BLOCKED);
      }
      if (!bytes || (entry.beforeHash !== undefined && entry.beforeHash !== source.blob))
        fail("approve-blob", "the required before-image is missing or inconsistent", EXIT_BLOCKED);
      size = bytes.byteLength;
    }
    // A directory is never replaced by restoration; only its mode changes in place. A mode restore
    // keeps the same object, so its current kind must be the recorded one.
    if (
      current.node &&
      (source.kind === "mode"
        ? current.node.kind !== (mutation?.kind === "directory" ? "directory" : "file")
        : current.node.kind !== "file" && (current.node.kind !== "symlink" || mutation?.installedKind !== "symlink"))
    )
      fail("approve-type", "restoring this node type requires manual reconciliation", EXIT_BLOCKED);
    // Verification reads the object, so a mode its owner cannot read could never be confirmed.
    if (source.kind === "mode" && current.node && !ownerAccessible(current.node.kind, current.node.mode))
      fail("approve-type", "the current mode denies its owner the access verification needs; reconcile manually", EXIT_BLOCKED);
    if (source.kind === "mode" && current.node?.kind === "file" && mutation?.installedHash !== current.hash)
      fail("approve-modified", "the current file differs from its recorded fingerprint; existing evidence was preserved", EXIT_BLOCKED);
    if (selected.section === "mutated" && mutation?.installedKind === undefined && mutation?.installedHash === undefined) {
      record = observedRecord(
        {
          ...record,
          mutated: record.mutated.map((entry) => (entry.path === path ? { ...entry, installedHash: current.hash } : entry)),
        },
        record.revision!,
        "adoption",
        true,
      );
    }
    log(`restore ${path} from ${describeRestoreSource(source)}${source.kind === "file" ? ` (${size} bytes)` : ""}`);
  } else {
    log(`remove the exact current ${current.node!.kind} at ${path}`);
    const inside = [...approved.keys()].filter((entry) => entry !== path);
    if (inside.length) {
      const kinds = summarizeKinds(inside.map((entry) => ({ kind: kindOf(approved.get(entry)!) })));
      log(`\tand each of the ${inside.length} owned ${inside.length === 1 ? "path" : "paths"} inside it (${kinds}); every path is still verified before removal`);
    }
    if (absentInside) log(`\t${absentInside} owned ${absentInside === 1 ? "path" : "paths"} inside are already absent`);
  }
  log("this is user-authorized cleanup; it does not prove installer ownership or historical reversal");
  if (!yes && !confirm("approve this action on this object? [y/N]"))
    fail("approve-consent", "cleanup approval was declined", EXIT_BLOCKED);
  const approvedAt = new Date().toISOString();
  const decisions = new Map<string, CleanupSnapshot>();
  for (const entry of candidateEffects(record)) {
    if (action === "remove" ? entry.section !== "owned" : entry.section === "owned") continue;
    if (action === "remove" ? approved.has(entry.path) : entry.path === path) decisions.set(entry.id, approved.get(entry.path) ?? current);
  }
  const evidence = record.evidence!.map((entry) => {
    const snapshot = decisions.get(entry.id);
    if (!snapshot) return entry;
    return {
      ...entry,
      ...(traced.has(effectKey(entry.section === "owned", entry.path)) ? { origin: "trace" as const } : {}),
      authority: "user-approved" as const,
      approval: { action, approvedAt, current: snapshot },
    };
  });
  const saved = await storage.saveRecord({ ...record, evidence });
  if (isJsonMode())
    emitJson({
      ok: true,
      command: "approve",
      tool: record.name,
      id: record.id,
      revision: saved.revision,
      path,
      action,
      authority: "user-approved",
      ...(action === "remove" ? { inside: approved.size - 1 } : {}),
    });
  else log(`approved ${action} for ${record.name}: ${path}${approved.size > 1 ? ` and ${approved.size - 1} owned ${approved.size === 2 ? "path" : "paths"} inside` : ""}`);
}

function effectKey(owned: boolean, path: string): string {
  return `${owned ? "owned" : "changed"}\0${path}`;
}

type Check<T> = ({ ok: true } & T) | { ok: false; code: string; message: string };

function scopedCandidatePaths(record: RecordV3): Set<string> {
  const scoped = recordTarget(record).record;
  return new Set([...scoped.owned, ...scoped.mutated, ...scoped.deleted].map((entry) => entry.path));
}

/** The policy and object checks every approved path passes, whatever its action. */
function checkCurrent(isShared: (path: string) => boolean, scopedPaths: Set<string>, path: string): Check<{ current: CleanupSnapshot }> {
  if (!scopedPaths.has(path))
    return { ok: false, code: "approve-scope", message: "this candidate is inside an unverified managed payload; manual reconciliation is required" };
  const protectedReason = protectedCleanupPath(path);
  if (protectedReason) return { ok: false, code: "approve-protected", message: `${path}: ${protectedReason}` };
  if (isShared(path))
    return { ok: false, code: "approve-shared", message: `${path} overlaps another record's claim or managed scope; resolve shared claims first` };
  try {
    return { ok: true, current: cleanupSnapshot(path) };
  } catch (error) {
    return { ok: false, code: "approve-unverifiable", message: error instanceof Error ? error.message : String(error) };
  }
}

/** A removal approval needs a present object of the recorded type. */
function checkRemoval(record: RecordV3, path: string, current: CleanupSnapshot): Check<object> {
  if (!current.node)
    return { ok: false, code: "approve-absent", message: "the candidate is already absent; there is no current object to approve" };
  const owned = record.owned.find((entry) => entry.path === path);
  if (owned && owned.kind !== "unknown" && owned.kind !== current.node.kind)
    return { ok: false, code: "approve-type", message: "the current node type differs from the recorded candidate; manual reconciliation is required" };
  return { ok: true };
}

/** Owned paths strictly inside an owned directory; empty for any other candidate. */
function ownedDescendants(record: RecordV3, path: string): RecordV3["owned"] {
  const key = (value: string) => (record.caseSensitive ? value : value.toLowerCase());
  const root = record.owned.find((entry) => entry.path === path);
  if (root?.kind !== "directory") return [];
  const prefix = key(path.endsWith("/") ? path : `${path}/`);
  return record.owned.filter((entry) => key(entry.path).startsWith(prefix));
}

function needsAdoption(entry: RecordV3["owned"][number]): boolean {
  return (
    entry.kind === "unknown" ||
    (entry.kind === "file" && !entry.installedHash) ||
    (entry.kind === "symlink" && entry.linkTarget === undefined)
  );
}

/** Fills a missing kind, fingerprint or link target from the object the user just approved. */
function adoptedEntry(entry: RecordV3["owned"][number], current: CleanupSnapshot): RecordV3["owned"][number] {
  return {
    path: entry.path,
    kind: kindOf(current),
    ...(entry.installedHash !== undefined
      ? { installedHash: entry.installedHash }
      : current.hash
        ? { installedHash: current.hash }
        : {}),
    ...(entry.linkTarget !== undefined
      ? { linkTarget: entry.linkTarget }
      : current.linkTarget !== undefined
        ? { linkTarget: current.linkTarget }
        : {}),
  };
}

function kindOf(current: CleanupSnapshot): RecordV3["owned"][number]["kind"] {
  const kind = current.node!.kind;
  return kind === "unsupported" ? "unknown" : kind;
}

// `tret unclaim <tool> <path>` (D4).
//
// Shared ownership is never resolved by guessing: two records may claim one path, and uninstall
// keeps it until the user says which record should stop claiming it. This command is that explicit
// step. It changes no file on disk and never moves a claim; it only drops the selected record's
// claim so the remaining record is the sole owner and a normal, non-forced uninstall becomes
// possible. It refuses when the path is not claimed, or when the selected record is the only
// claimant, because that would stop tracking a path rather than resolve a conflict.

import { EXIT_BLOCKED, EXIT_NOT_FOUND, EXIT_USAGE } from "../constants";
import { emitJson, isJsonMode } from "../lib/json-output";
import type { RecordSession } from "../lib/record-session";
import { collectUnreferencedBlobs } from "../lib/store";
import { fail } from "../lib/failure";
import { log } from "../lib/utilities";
import { resolve } from "node:path";
import { unclaimSharedPath } from "../lib/uninstall-planner";
import { withRecord } from "../lib/record-session";

/** Drops one record's claim on a shared path without touching disk or the other record. */
export async function unclaim(selector: string | undefined, rawPath: string | undefined): Promise<void> {
  if (!selector || selector.startsWith("--") || !rawPath || rawPath.startsWith("--")) {
    fail("unclaim-usage", "unclaim requires a tool name or record id and a path: tret unclaim <tool> <path>", EXIT_USAGE);
  }

  return withRecord("unclaim", selector, (session) => unclaimRecord(session, rawPath));
}

async function unclaimRecord({ storage, records, record }: RecordSession, rawPath: string): Promise<void> {
  const path = resolve(rawPath);
  const result = unclaimSharedPath(record, path, records);

  if (!result.ok) {
    if (result.reason === "not-claimed") {
      fail("unclaim-not-claimed", `${record.name} does not claim ${path}; nothing was changed`, EXIT_NOT_FOUND);
    }
    fail(
      "unclaim-not-shared",
      `${record.name} is the only record claiming ${path}; nothing was changed (use tret forget to stop tracking the tool)`,
      EXIT_BLOCKED,
    );
  }

  await storage.saveRecord(result.record);
  // Dropping a claim can leave a record without its last reference to a before-image; sweep after
  // the save, best-effort, so this successful unclaim is never reported as failed for cleanup.
  await collectUnreferencedBlobs();

  if (isJsonMode()) {
    emitJson({
      ok: true,
      command: "unclaim",
      tool: record.name,
      id: record.id,
      path,
      removed: result.removed,
      remaining: result.remaining,
    });
    return;
  }

  log(`unclaimed ${path} from ${record.name}`);
  for (const section of result.removed) log(`\tremoved the ${section} claim`);
  for (const owner of result.remaining) log(`\tstill claimed by ${owner.name} (${owner.id})`);
  log("\tnothing on disk was changed; uninstall can now plan against the remaining owner");
}

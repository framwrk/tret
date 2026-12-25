// `tret forget <tool>` (plan 03 items 4 and 5).
//
// Drops a tracked record without touching any files. This is the explicit escape hatch for a record
// whose remaining entries are not worth acting on — for example detect-only mutations of unrelated
// churn that can never be restored. `uninstall` removes files; `forget` only stops tracking them.
// The selector resolves through the same `withRecord` every other command uses, so a display name
// shared by several records fails and lists the ids instead of silently dropping the first one.

import { emitJson, isJsonMode } from "../lib/json-output";
import { EXIT_USAGE } from "../constants";
import type { RecordSession } from "../lib/record-session";
import { collectUnreferencedBlobs } from "../lib/store";
import { fail } from "../lib/failure";
import { log } from "../lib/utilities";
import { withRecord } from "../lib/record-session";

/** Drops one record; `selector` is a display name or a stable record id. */
export async function forget(selector: string | undefined): Promise<void> {
  if (!selector || selector.startsWith("--")) {
    fail("forget-usage", "forget requires a tool name or record id: tret forget <tool>", EXIT_USAGE);
  }

  return withRecord("forget", selector, forgetRecord);
}

async function forgetRecord({ storage, record }: RecordSession): Promise<void> {
  await storage.removeRecord(record.id, record.revision);
  // The dropped record no longer keeps its before-images alive; collect them after the fact, and
  // never fail the completed forget if cleanup does.
  await collectUnreferencedBlobs();

  if (isJsonMode()) {
    emitJson({ ok: true, command: "forget", tool: record.name, id: record.id });
    return;
  }

  log(`forgot ${record.name}; its files were left untouched`);
}

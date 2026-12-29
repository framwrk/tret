// The one opening for commands that act on a tracked record.
//
// `approve`, `forget`, `inspect`, `trace`, `unclaim`, `uninstall` and `update <tool>` all need the
// same thing before they start: the store lease, a readable records file, and exactly one record
// for the selector. This module does that in one order and refuses in one shape, so a command body
// only ever runs with its record in hand.

import { EXIT_AMBIGUOUS, EXIT_NOT_FOUND } from "../constants";
import { formatSelectionCandidates, selectRecord } from "./record-selection";
import { refuseStoreError, runStoreOperation } from "./command-operation";
import { FileStorage } from "./store";
import type { RecordV4 } from "../types";
import { fail } from "./failure";
import { log } from "./utilities";

/** What a command body receives: its record, the snapshot it came from, and the store both live in. */
export type RecordSession = {
  storage: FileStorage;
  /** Every record read with `record`, for checks against other tools' claims. */
  records: RecordV4[];
  record: RecordV4;
};

export type RecordSessionOptions = {
  /** Takes no lease and writes nothing: for previews, which must work beside a running command. */
  readOnly?: boolean;
  /** The store to open; defaults to the one in HOME. */
  storage?: FileStorage;
  /**
   * Runs when no single record was selected, before anything is reported. Return true when the
   * command has given its own answer; otherwise the standard refusal follows.
   */
  unselected?: (reason: "not-found" | "ambiguous", storage: FileStorage) => boolean;
};

/**
 * Runs `work` with the one record `selector` names. The store lease is held from before the records
 * are read until `work` settles, and store calls or whole commands inside `work` reuse it.
 *
 * Without a record, `work` never runs and the process exits. `command` prefixes the error code:
 * `<command>-records` (1) for an unreadable records file, `<command>-ambiguous` (4) after listing
 * the candidates, `<command>-not-found` (3). Store refusals such as `operation-locked` keep their
 * shared codes, also when a read-only command looks at receipts. Check usage and consent before
 * calling: those refusals must not wait for the store.
 */
export async function withRecord(
  command: string,
  selector: string,
  work: (session: RecordSession) => Promise<void>,
  options: RecordSessionOptions = {},
): Promise<void> {
  const storage = options.storage ?? new FileStorage();
  const open = async (): Promise<void> => {
    const records = await readRecords(command, storage);
    const selection = selectRecord(records, selector);
    if (selection.ok) return work({ storage, records, record: selection.record });
    if (options.unselected?.(selection.reason, storage)) return;
    for (const candidate of formatSelectionCandidates(selection)) log(`\t${candidate}`);
    fail(`${command}-${selection.reason}`, selection.message, selection.reason === "ambiguous" ? EXIT_AMBIGUOUS : EXIT_NOT_FOUND);
  };
  if (!options.readOnly) return runStoreOperation(storage, open);
  try {
    await open();
  } catch (error) {
    refuseStoreError(error);
    throw error;
  }
}

async function readRecords(command: string, storage: FileStorage): Promise<RecordV4[]> {
  try {
    return await storage.loadRecords();
  } catch (error) {
    fail(`${command}-records`, `could not read the install records: ${error instanceof Error ? error.message : String(error)}`);
  }
}

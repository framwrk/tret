import { PrivateReadLimitError, readFileIfExists } from "./atomic";

/**
 * A file in the operations directory whose content Tret cannot use, or whose name it does not
 * recognize. Raised where the file is read, so every reader fails closed with the same facts.
 * Failures to read at all, such as a permission error, are not damage and keep their own error.
 */
export class DamagedOperationError extends Error {
  /** Set by the operation log when the damage surfaced after external work or cleanup began. */
  executionMayHaveStarted = false;
  constructor(
    readonly path: string,
    reason: string,
  ) {
    super(`damaged recovery evidence at ${path}: ${reason}; it was left as found and no tret command can repair or discard it, so inspect it and reconcile it manually`);
    this.name = "DamagedOperationError";
  }
}

/** Reads evidence up to the size its format allows; anything larger cannot be a valid file. */
export function readEvidence(path: string, maxBytes: number): Uint8Array | undefined {
  try {
    return readFileIfExists(path, maxBytes);
  } catch (error) {
    if (error instanceof PrivateReadLimitError) throw new DamagedOperationError(path, `larger than the ${maxBytes}-byte limit`);
    throw error;
  }
}

/** Parses evidence read from `path`; only a syntax error means damaged content. */
export function parseEvidence(path: string, text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    // The parser can quote the file, so its message stays out of the refusal.
    if (error instanceof SyntaxError) throw new DamagedOperationError(path, "not valid JSON");
    throw error;
  }
}

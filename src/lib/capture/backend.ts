import type { AbsolutePath, CaptureCompleteness, OwnedKind, Privilege } from "../../types";
import type { BackupPolicy } from "./normalize";
import type { BeforeImage } from "./content";
import type { CaptureBudget } from "./budget";
import type { Journal } from "./events";

export type CaptureCommand = { program: string; args: string[] };

/** Inputs for one bounded capture window. */
export type CaptureStartOptions = {
  /** Process id of the installer; its descendants are the attribution target. */
  pid: number;
  command?: CaptureCommand;
  /** Privilege the install runs under, for sudo-aware handling (D8). */
  privilege: Privilege;
  /** Absolute roots to observe, already expanded from the active Platform table. */
  roots: AbsolutePath[];
  /**
   * Before-image backup policy (D2). Off by default, so a backend captures no file content unless
   * the caller opts in; when on, a backend captures pre-existing bytes within the size limit.
   */
  backups?: BackupPolicy;
  /** One invocation's aggregate limits, shared with all fallback attempts. */
  budget?: CaptureBudget;
  /** Private directory that streamed before-images are staged in; without it they stay in memory. */
  beforeImageStaging?: AbsolutePath;
};

/** An active observation window; `stop` closes it and returns the collected journal. */
export type CaptureSession = {
  readonly backend: string;
  readonly beforeImages?: ReadonlyMap<string, BeforeImage>;
  readonly baseline?: readonly CaptureBaselineEntry[];
  /** Revalidates attach readiness after durable persistence and before external work. */
  ready?(): Promise<void>;
  runProgram?(): Promise<number>;
  /** Cumulative append-only event prefix; snapshot-only backends omit it instead of inventing live coverage. */
  checkpoint?(): Promise<Journal | undefined>;
  stop(): Promise<Journal>;
};

export type CaptureBaselineEntry = {
  path: string;
  kind: OwnedKind;
  presence?: "present" | "absent" | "unknown";
  childrenComplete?: boolean;
  hash?: string;
  mode?: number;
  linkTarget?: string;
};

/**
 * A replaceable mechanism that turns an install's filesystem activity into a journal. Record
 * processing and uninstall depend on this interface, never on a particular OS mechanism, so a
 * Linux tracer and the labeled macOS heuristic fallback produce the same shape.
 */
export interface CaptureBackend {
  /** Identifier stored in `record.capture.backend` (for example "linux-fanotify"). */
  readonly name: string;
  /** Coverage the backend can prove; advisory until a session reports its own journal. */
  readonly completeness: CaptureCompleteness;
  /** Cheap prerequisite checks without baseline scanning or external execution. */
  preflight?(childLaunch?: boolean): Promise<void>;
  /** Begins observing the process tree for the bounded install window. */
  start(options: CaptureStartOptions): Promise<CaptureSession>;
}

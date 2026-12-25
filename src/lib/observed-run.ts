import type { AbsolutePath, CaptureSegment, Diff, RecordV3, Snapshot } from "../types";
import type { BackupPolicy, NormalizedEffects } from "./capture/normalize";
import { BeforeExecutionError, formatCoverage } from "./session";
import { BlobCorruptionError, type FileStorage } from "./store";
import type { BoundedSessionResult, SessionCoverage } from "./session";
import type { CaptureBackend, CaptureCommand, CaptureSession } from "./capture/backend";
import { CaptureBudgetError, type CaptureResourceReport } from "./capture/budget";
import { captureBackendFor, heuristicCaptureBackendFor } from "./capture/current";
import { currentPlatform, processPrivilege } from "./platform";
import { heuristicFallbackRoots, runCaptureFallback } from "./capture/fallback";
import { runProgram, withInstaller } from "./installer";
import { CaptureConsentError } from "./capture/preflight";
import type { DurableOperation } from "./operation-log";
import type { Journal } from "./capture/events";
import type { TraceObservations } from "./capture/trace-observations";
import { VERSION } from "../constants";
import { adoptedEntries } from "./adoption";
import { diff } from "./diff";
import { log } from "./utilities";
import { normalizationDetails } from "./capture/diagnostics";
import { normalizeJournal } from "./journal/normalize";
import { prepareCapture } from "./capture/preflight";
import { snapshot } from "./snapshot";
import { withTracedEvidence } from "./records-v4";

/** The external code to observe. `run` is in-process work that no backend can launch as its child. */
export type ObservedProgram =
  | { script: string; args: string[] }
  | { path: AbsolutePath }
  | { run: () => Promise<number> };

export type ObservedRunSettings = {
  /** An install may continue on metadata snapshots, with consent; a trace never runs without a window. */
  kind: "install" | "trace";
  storage: FileStorage;
  program: ObservedProgram;
  /** Roots to observe before any narrowing for weaker capture. */
  roots: AbsolutePath[];
  /** Root entries the user excluded; reported by preflight and kept on the segment. */
  omittedRoots?: AbsolutePath[];
  caseSensitive: boolean;
  backups: BackupPolicy;
  /** `false` selects metadata snapshots, which need the same consent as any weaker capture. */
  capture?: boolean;
  /** Fresh permission for this invocation; without it weaker capture prompts or refuses. */
  allowWeakerCapture?: boolean;
  /** Default to the running platform's backends. */
  backend?: CaptureBackend;
  fallbackBackend?: CaptureBackend;
  now?: () => number;
};

const KINDS = {
  install: {
    subject: "installer",
    origin: "capture",
    primaryFailed: "observing the install with a heuristic window",
  },
  trace: {
    subject: "tool",
    origin: "trace",
    primaryFailed: "tracing the tool with a heuristic window",
  },
} as const;

/** Neither backend attached and the run may not continue without a window. The program was not run. */
export class CaptureAttachError extends Error {
  constructor(primary: unknown, fallback: unknown) {
    super(`could not attach a capture window; the tool was not run: ${message(primary)}; heuristic fallback failed: ${message(fallback)}`);
    this.name = "CaptureAttachError";
  }
}

/** The program ran, but its effects could not be enumerated within the budget. */
export class EffectInventoryError extends Error {
  constructor(operationId: string, cause: CaptureBudgetError) {
    super(`installer ran, but effect inventory exceeded its budget; retained evidence in tret recover ${operationId}`, { cause });
    this.name = "EffectInventoryError";
  }
}

/** True for the errors `PreparedRun.run` throws when it refused before starting the program. */
export function refusedBeforeExecution(error: unknown): error is CaptureConsentError | CaptureBudgetError | BeforeExecutionError {
  return error instanceof CaptureConsentError || error instanceof CaptureBudgetError || error instanceof BeforeExecutionError;
}

/**
 * Reports what this run would observe and obtains any consent weaker capture needs. It writes
 * nothing and runs nothing, so a caller can still ask for execution consent, or abort, afterwards.
 * Throws `CaptureConsentError` when weaker capture is needed and not permitted.
 */
export async function prepareObservedRun(settings: ObservedRunSettings): Promise<PreparedRun> {
  const platform = currentPlatform();
  const plan = await prepareCapture({
    primary: settings.backend ?? captureBackendFor(platform, settings.caseSensitive),
    fallback: settings.fallbackBackend ?? heuristicCaptureBackendFor(platform, settings.caseSensitive),
    roots: settings.roots,
    omittedRoots: settings.omittedRoots,
    backups: settings.backups,
    enabled: settings.capture,
    childLaunch: !("run" in settings.program),
    allowWeakerCapture: settings.allowWeakerCapture,
  });
  return new PreparedRun(settings, plan);
}

/** A consented window that has not opened yet. */
export class PreparedRun {
  constructor(
    private readonly settings: ObservedRunSettings,
    private readonly plan: Awaited<ReturnType<typeof prepareCapture>>,
  ) {}

  /** What a durable operation must hold before `run` can take it over; see `run`. */
  intent(record: RecordV3) {
    return {
      checkpoint: record,
      execution: {
        recordId: record.id,
        roots: this.plan.roots,
        ...(this.settings.kind === "trace" ? { executable: record.executable } : { scriptSha256: record.scriptSha256 }),
      },
    };
  }

  /**
   * Runs the program at most once and returns what it changed. Requires the store's operation lease.
   *
   * `record` is what recovery republishes if this process dies: an install's provisional record or
   * the record being traced. Without `opened`, this opens the durable operation itself; a replacement
   * passes the one that already carries its cleanup and this run's `intent`.
   *
   * The baseline and before-images are durable before the program starts. A failure up to that point
   * closes the receipt as partial and throws, and never selects another backend (see
   * `refusedBeforeExecution`, `CaptureAttachError`). Once the program has started, capture failures
   * are reported on the result. The caller must finish the result with `save` or `abandon`.
   */
  async run(record: RecordV3, opened?: DurableOperation): Promise<ObservedRun> {
    const { settings, plan } = this;
    const { storage, backups, caseSensitive, kind } = settings;
    const words = KINDS[kind];
    const intent = this.intent(record);
    // Weaker capture can narrow the roots after consent, so the execution facts are read fresh.
    const execution = () => ({ ...intent.execution, roots: plan.roots, resources: plan.budget.report() });
    const receipt = new Receipt(storage, opened ?? (await this.open(record)));

    // Before-images stream into private blob staging; every one the run relies on is published
    // before it starts, so anything still staged afterwards belongs to an abandoned attempt.
    const staging = backups.enabled ? storage.beforeImageStaging() : undefined;
    let window: Window;
    try {
      window = await this.observe(receipt, execution, staging);
    } catch (error) {
      if (refusedBeforeExecution(error))
        receipt.update({ stage: "partial", execution: execution(), reason: `${words.subject} was not run: ${error.message}` });
      if (error instanceof CaptureAttachError)
        receipt.update({ stage: "partial", reason: `${words.subject} was not run because both capture backends failed to attach` });
      throw error;
    } finally {
      if (staging) storage.discardStagedBeforeImages();
    }

    const { exitCode, session, legacy } = window;
    const captured = session ? closedCapture(session.journal) : {
      backend: "disabled", completeness: "partial" as const, events: [], resources: legacy.resources,
      ...(legacy.reason ? { partialReason: legacy.reason } : {}),
    };
    // Recovery normalizes a journal by itself. A snapshot diff has none, so its paths go on the record.
    const available: RecordV3 = legacy ? {
      ...record,
      owned: legacy.changes.added.map((path) => ({ path, kind: "unknown" })),
      mutated: legacy.changes.edited.map((path) => ({ path })),
      deleted: legacy.changes.deleted.map((path) => ({ path })),
      capture: { ...record.capture, backend: "disabled" },
    } : record;
    receipt.update({ stage: "captured", checkpoint: available, capture: captured, execution: { ...execution(), exitCode } });
    if (kind === "install") {
      log(session ? `observed the install with ${formatCoverage(session.coverage)}` : "capture disabled for this install; no observation window was recorded");
      if (legacy?.reason) log(`\t${legacy.reason}`);
    }

    let effects: NormalizedEffects;
    try {
      effects = session
        ? effectsFromJournal(session.journal, { caseSensitive, backups, beforeImages: session.journal.beforeImages?.keys() }).effects
        : this.inventory(legacy);
    } catch (error) {
      if (!(error instanceof CaptureBudgetError)) throw error;
      receipt.update({ stage: "partial", checkpoint: available, execution: { ...execution(), exitCode }, reason: `${words.subject} ran; effect inventory is incomplete: ${error.message}` });
      throw new EffectInventoryError(receipt.id, error);
    }
    const resources = plan.budget.report();
    const reason = legacy && plan.budget.losses.size ? [...plan.budget.losses].join("; ") : legacy?.reason;
    // An install can still end without a record, so its receipt gets the notes now; a trace
    // publishes them together with its merged record.
    if (kind === "install")
      receipt.update({
        capture: { ...captured, ...normalizationDetails(effects), resources, ...(reason ? { partialReason: reason } : {}) },
        execution: { ...execution(), exitCode },
      });

    const coverage: ObservedRun["coverage"] = session?.coverage ?? {
      backend: "none", completeness: reason ? "partial" : "heuristic", ...(reason ? { partialReason: reason } : {}), events: 0, roots: [...plan.roots],
    };
    const omitted = [...new Set([...(settings.omittedRoots ?? []), ...settings.roots.filter((root) => !coverage.roots.includes(root))])];
    const at = new Date((settings.now ?? Date.now)()).toISOString();
    const segment: CaptureSegment = {
      ...(session?.coverage.segment ?? {
        kind, startedAt: at, endedAt: at, resources, roots: coverage.roots,
        partialReason: ["capture disabled for this install", ...(reason ? [reason] : [])].join("; "),
      }),
      backend: coverage.backend,
      captureEngineVersion: VERSION,
      exitCode,
      // Trace segments have always listed this, even when nothing was omitted.
      ...(omitted.length || kind === "trace" ? { excludedRoots: omitted } : {}),
      ...normalizationDetails(effects),
    };
    return new ObservedRun(settings, receipt, session?.journal, {
      effects, segment, coverage, exitCode, resources, captureError: session?.captureError, budgetError: plan.budget.fatalError,
    });
  }

  private async open(record: RecordV3): Promise<DurableOperation> {
    const { storage, kind } = this.settings;
    await storage.prepareCurrentFormat();
    const operation = storage.operations.begin(kind, kind === "trace" ? [record] : []);
    return storage.operations.checkpoint(operation, this.intent(record));
  }

  private async observe(receipt: Receipt, execution: () => DurableOperation["execution"], staging?: AbsolutePath): Promise<Window> {
    const { plan, settings } = this;
    const { kind, program, storage } = settings;
    const words = KINDS[kind];

    /** The durable barrier: external code may start only after this returns. */
    const beforeRun = async ({ baseline, beforeImages }: Pick<CaptureSession, "baseline" | "beforeImages">) => {
      receipt.update({ execution: execution(), pins: [...(beforeImages?.keys() ?? [])], ...(baseline ? { baseline } : {}) });
      if (beforeImages?.size) {
        const stored = await storage.putBlobs(function* () {
          for (const bytes of beforeImages.values()) {
            plan.budget.check();
            yield bytes;
          }
        }());
        for (const [index, id] of [...beforeImages.keys()].entries())
          if (stored[index]?.id !== id) throw new Error("capture before-image does not match its content address");
      }
      receipt.update({ stage: "running", unknownSince: new Date().toISOString() });
    };

    if (settings.capture === false) return this.observeSnapshots(beforeRun);

    const attempt = await withCommand(program, (command) => runCaptureFallback({
      primary: plan.backend!,
      fallback: plan.fallback,
      // Capture starts first and the program is a descendant of this process, so all of it is observed.
      pid: process.pid,
      ...(command ? { command } : {}),
      privilege: processPrivilege(),
      roots: plan.roots,
      fallbackRoots: heuristicFallbackRoots(settings.roots),
      beforeFallback: plan.beforeFallback,
      backups: settings.backups,
      ...(staging ? { beforeImageStaging: staging } : {}),
      budget: plan.budget,
      kind,
      beforeRun,
      onCheckpoint: async (journal, observedAt) =>
        receipt.update({ stage: "running", checkpointAt: observedAt, capture: {
          backend: journal.backend, completeness: "partial", events: journal.events, partialReason: journal.partialReason, resources: journal.resources,
        } }),
      run: (session) => (command && session.runProgram?.()) ?? launch(program, command),
      ...(settings.now ? { now: settings.now } : {}),
      onPrimaryFailure: (error) => log(`capture unavailable (${message(error)}); ${words.primaryFailed}`),
      onFallbackFailure: (error) => {
        if (kind === "install") log(`heuristic capture unavailable (${message(error)}); the install runs without an observation window`);
      },
    }));

    if (attempt.session === undefined) {
      // Both backends failed before the program started, so it has not run yet.
      if (kind === "trace") throw new CaptureAttachError(attempt.primaryError, attempt.fallbackError);
      await plan.beforeLegacy();
      return this.observeSnapshots(beforeRun);
    }
    if (kind === "install" && attempt.session.error !== undefined) throw attempt.session.error;
    return { exitCode: attempt.session.value, session: attempt.session };
  }

  /** Metadata snapshots around the program, for `--no-capture` and installs no backend could attach to. */
  private async observeSnapshots(beforeRun: (session: Pick<CaptureSession, "baseline">) => Promise<void>): Promise<Window> {
    const { budget, roots } = this.plan;
    budget.beginPhase();
    const before = snapshot(roots, budget);
    await beforeRun({ baseline: [...before].map(([path, stamp]) => ({
      path, kind: stamp.kind ?? (stamp.isDir ? "directory" : "file"), presence: "present", ...(stamp.mode !== undefined ? { mode: stamp.mode } : {}),
    })) });
    budget.check();
    budget.pause();
    const exitCode = await withCommand(this.settings.program, (command) => launch(this.settings.program, command));
    let changes: Diff = { added: [], edited: [], deleted: [] };
    let after: Snapshot | undefined;
    try {
      budget.beginPhase();
      const closing = snapshot(roots, budget);
      changes = diff(before, closing);
      after = closing;
      for (const reason of [...(before.errors ?? []), ...(closing.errors ?? [])]) budget.note(`metadata observation unknown: ${reason}`);
    } catch (error) {
      budget.note(`after-execution observation failed: ${message(error)}`);
    }
    budget.pause();
    return { exitCode, legacy: { changes, after, resources: budget.report(), ...(budget.losses.size ? { reason: [...budget.losses].join("; ") } : {}) } };
  }

  /**
   * Fingerprints a snapshot diff's added paths from disk: the only evidence a later uninstall can
   * verify. Mutations and deletions stay detect-only because no before-image exists.
   */
  private inventory({ changes, after }: LegacyWindow): NormalizedEffects {
    const { budget } = this.plan;
    return {
      owned: adoptedEntries(changes.added, budget, after ? (path) => !after.has(path) : undefined),
      mutated: changes.edited.map((path) => { budget.event({ path, kind: "mutation" }); return { path }; }),
      deleted: changes.deleted.map((path) => { budget.event({ path, kind: "deletion" }); return { path }; }),
      diagnostics: [],
    };
  }
}

/** A finished window whose durable receipt is still open; `save` or `abandon` closes it. */
export class ObservedRun {
  /** The caller may narrow these lists in place before `save`; dropped paths publish no before-image. */
  readonly effects: NormalizedEffects;
  /** Record-shaped description of this window. */
  readonly segment: CaptureSegment;
  readonly coverage: Omit<SessionCoverage, "segment">;
  /** Undefined only when in-process work threw instead of returning a code. */
  readonly exitCode: number | undefined;
  readonly resources: CaptureResourceReport;
  /** Capture failed after the program started: report a partial failure, never retry. */
  readonly captureError?: unknown;
  /** The budget ran out after the program started. */
  readonly budgetError?: CaptureBudgetError;

  constructor(
    private readonly settings: ObservedRunSettings,
    private readonly receipt: Receipt,
    private readonly journal: Journal | undefined,
    facts: Pick<ObservedRun, "effects" | "segment" | "coverage" | "exitCode" | "resources" | "captureError" | "budgetError">,
  ) {
    this.effects = facts.effects;
    this.segment = facts.segment;
    this.coverage = facts.coverage;
    this.exitCode = facts.exitCode;
    this.resources = facts.resources;
    this.captureError = facts.captureError;
    this.budgetError = facts.budgetError;
  }

  get operationId(): string {
    return this.receipt.id;
  }

  /**
   * Checkpoints `record`, publishes it, then closes the receipt. An interruption between those
   * steps leaves an operation `tret recover` can reconcile without running the program again.
   */
  async save(record: RecordV3, outcome: { stage: "completed" | "partial"; reason?: string; observations?: TraceObservations }): Promise<void> {
    const { observations, ...closing } = outcome;
    const { storage, kind } = this.settings;
    const { origin } = KINDS[kind];
    const evidenced = this.journal ? withTracedEvidence(record, this.journal, origin) : record;
    this.receipt.update({
      checkpoint: evidenced,
      ...(observations ? { capture: { ...this.receipt.capture!, observations, ...normalizationDetails(this.effects) } } : {}),
    });
    await this.settleBeforeImages();
    await storage.saveRecord(evidenced, origin);
    this.receipt.update({ ...closing, checkpoint: evidenced });
  }

  /** Closes the receipt as partial without publishing a record; the captured evidence is retained. */
  abandon(reason: string): void {
    this.receipt.update({ stage: "partial", reason });
  }

  /** Drops any restore claim whose bytes are not stored, so a record never advertises a missing blob. */
  private async settleBeforeImages(): Promise<void> {
    const { backups, storage } = this.settings;
    for (const entry of [...this.effects.mutated, ...this.effects.deleted]) {
      const id = entry.beforeBlob;
      if (id === undefined) continue;
      const bytes = backups.enabled ? this.journal?.beforeImages?.get(id) : undefined;
      if (bytes === undefined) {
        delete entry.beforeBlob;
        continue;
      }
      // Staging is already discarded; a staged image that was not published before the run cannot be
      // published now, so its claim becomes detect-only instead of failing after execution.
      const stored = await storage.captureBeforeImage(bytes).catch((error: unknown) => {
        if (bytes instanceof Uint8Array || !(error instanceof BlobCorruptionError)) throw error;
        return undefined;
      });
      if (stored === undefined || stored.id !== id) delete entry.beforeBlob;
    }
  }
}

/** The one journal-to-effects step, shared by a live window and by recovery of an interrupted one. */
export function effectsFromJournal(
  journal: Journal,
  options: { caseSensitive: boolean; backups: BackupPolicy; /** Content addresses that can actually be restored. */ beforeImages?: Iterable<string> },
): { effects: NormalizedEffects; details: ReturnType<typeof normalizationDetails> } {
  const effects = normalizeJournal({
    journal,
    caseSensitive: options.caseSensitive,
    backups: options.backups,
    availableBeforeImages: new Set(options.beforeImages ?? []),
  });
  return { effects, details: normalizationDetails(effects) };
}

type LegacyWindow = { changes: Diff; after?: Snapshot; resources: CaptureResourceReport; reason?: string };
type Window =
  | { exitCode: number | undefined; session: BoundedSessionResult<number>; legacy?: undefined }
  | { exitCode: number; session?: undefined; legacy: LegacyWindow };

/** The latest durable checkpoint of one operation; every write must build on the one before it. */
class Receipt {
  constructor(private readonly storage: FileStorage, private operation: DurableOperation) {}
  get id(): string {
    return this.operation.id;
  }
  get capture(): DurableOperation["capture"] {
    return this.operation.capture;
  }
  update(change: Parameters<FileStorage["operations"]["checkpoint"]>[1]): void {
    this.operation = this.storage.operations.checkpoint(this.operation, change);
  }
}

function closedCapture(journal: Journal): NonNullable<DurableOperation["capture"]> {
  return {
    backend: journal.backend, completeness: journal.completeness, events: journal.events,
    ...(journal.resources ? { resources: journal.resources } : {}),
    ...(journal.partialReason ? { partialReason: journal.partialReason } : {}),
  };
}

/** A script exists on disk only while `use` runs; in-process work has no command to launch. */
function withCommand<T>(program: ObservedProgram, use: (command?: CaptureCommand) => Promise<T>): Promise<T> {
  if ("script" in program) return withInstaller(program.script, (path) => use({ program: path, args: program.args }));
  return use("path" in program ? { program: program.path, args: [] } : undefined);
}

function launch(program: ObservedProgram, command?: CaptureCommand): Promise<number> {
  return "run" in program ? program.run() : runProgram(command!.program, command!.args);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

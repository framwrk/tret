# Cleanup authority and durable operations

Version 4 implements the evidence and operation boundaries below. Work explicitly
marked pending is not implemented. See [safety-contract.md](safety-contract.md) for
capture limits and [recovery.md](recovery.md) for the recovery commands.

## Evidence and authorization

Capture observations describe candidate effects. Process attribution, coverage,
before-image availability, installer exit status and cleanup outcome are separate
facts. Neither an installed hash, a backup, an exclusive-create syscall without
object identity, nor a historical `complete` label independently authorizes
cleanup. This applies to every backend and to runtime traces.

Trace segments retain separate window observations for already-tracked and shared
paths, including available before/after fingerprints. The install's original
candidate evidence stays intact. These reports are bounded inspection metadata,
not new cleanup decisions or restoration backups; omitted counts are visible in
`inspect`/`recover`. The raw operation journal remains subject to explicit evidence
disposal. Interrupted recovery preserves the same separation without executing code.

Version 4 records carry a revision and per-effect decisions. Migration from v2 or
v3 preserves observations and before-images but supplies no cleanup approvals.
Unknown optional fields in legacy files cannot inject approvals. Older readers
must reject the version 4 wrapper without changing its bytes. The first mutation
retains the exact original, including any blob references in a v3 original.

`approve --revoke` withdraws a decision without target changes.
Explicit approval can adopt a missing file fingerprint, symlink target, or a
backed mutation's current file hash. This records current observation, not
installer causality; before-images and known historical fingerprints are preserved.
Restore approval refuses known content mismatches. Approval also refuses type
mismatches, absent mutations and reoccupied deletions before saving a decision;
those require manual reconciliation.
Removal approval preserves known fingerprints: changed content/link targets still
require `--force` during cleanup in addition to a fresh object-bound approval.
Path approval is explicit, limited to an enumerated action on one object,
and bound to the effect, current identity, parent chain and content/link state.
It is labeled user authorization, never process proof. Approving removal of an
owned directory approves each owned path recorded inside it in the same decision.
Each one is bound to its own current object and verified again before removal, a
blocked or changed path inside refuses the whole approval, and revoking the
directory withdraws them all. Unrecorded or later descendants are never covered, so
a directory that still holds them is kept. Execution consent, `--force`, a tool name and a
package marker cannot supply this decision. Shared/protected roots and unsupported
nodes remain blocked. Changed evidence invalidates an earlier decision.

## Operation protocol

Conflicting mutations use one kernel-held operation lease per store, with a
five-second bounded wait. Internal calls reuse the enclosing operation; unrelated
concurrent calls must contend. The stable private lease file is never unlinked or
replaced. The last holder closing releases the kernel lease; a foreground
supervisor retains it after the Tret parent dies. Durable intent survives both.
Filesystem support for locking is required; failures refuse work.

Lock order during initial migration is operation lease, then legacy records lease.
V4 transactions use the enclosing kernel lease without another persistent lock.
Read-only previews require neither a long operation lease nor a migration write.
Record writes compare the expected revision and advance a store-wide sequence;
deleting and recreating an id cannot make an old revision current again.

An operation intent is flushed before external execution or target modification.
It retains prior records, active blob pins, checkpoints and the last known stage.
Stages distinguish preparation, execution, captured evidence, application and a
completed/partial outcome. An unfinished intent or retained native cursor blocks new store mutations
until explicit recovery/discard. Recovery never reruns an installer automatically.

The baseline metadata and permitted before-images are persisted before execution.
The closed journal and normalized record are checkpointed afterward. Strace also
persists changed partial event prefixes once per second, up to 32 publications;
snapshot-only backends retain their baseline until close. A killed process may
retain only its last prefix or baseline and an explicitly unknown interval. A crash can leave an unknown interval
after the last checkpoint. Disk failure, power loss and unobserved effects do not
become evidence of absence. A failed replacement retains the previous manifest
and partial new evidence even when replacement cannot be atomic.

Receipts retain unresolved effects and recovery references after an executable is
gone. Garbage collection accounts for active records, retained originals,
operations and receipts. Unknown recovery graphs prevent collection. Explicit
evidence discard relinquishes these references without modifying target files.

## Application and outcomes

Inspect, dry-run and apply use the same read-only preflight, including authority,
blob integrity, shell/delegated scopes, shared claims and privilege requirements.
Apply revalidates prerequisites and uses supported directory-relative, no-follow
operations bound to the approved object. An unsupported native capability refuses
cleanup; repeated path checks do not claim atomicity.

An object captured for removal is verified before deletion. A substituted or new
object is preserved. Restores never overwrite a concurrently reoccupied name;
incomplete rollback keeps recovery evidence. Empty directories are removed
non-recursively. Special nodes and unsupported metadata remain unresolved.

Exit 5 means refusal before target application. A change during apply, failed
postcondition or a gap in capture coverage for full recorded-scope cleanup yields
exit 1 and a durable partial receipt. JSON reports `trackedActionsCompleted`
separately from success and lists `coverageGaps`. Dry-run reports the expected
outcome while preserving the store. Exit 0 means the requested, enumerated scope
was verified complete. Use `--approved-only` to explicitly select approved
actions. Its receipt names retained paths and unknown coverage, and makes no
claim about machine-wide or historical reversal.

Uninstall and the cleanup before a replacement settle a change during apply the
same way: the receipt closes as partial, paths that were not cleaned stay tracked,
and no replacement installer runs. The error names a step that matches the retained
state. A retained native cursor blocks the store, so it points to
`tret recover <id>` and an explicit discard after manual reconciliation. A retry is
suggested only when a fresh preflight passes. A process killed during apply leaves
an `applying` receipt instead, which `recover <id> --resume` can finish.

Default uninstall retains candidates first observed while tracing the running
tool and reports their exact paths. The record stays available for a later
explicit `--approved-only` cleanup if the user approves those individual actions.
A tracked replacement still preflights the entire old record before proceeding.
Shell-profile recognition also checks resolved names, so a profile alias
cannot hide an unsupported edit.

## Supported scope and remaining limits

`approve <tool> <path> --remove|--restore` approves one exact current object.
`uninstall --approved-only` selects the approved effects and retains other claims
and named unresolved scopes. Full recorded-scope preflight refuses before apply
when any required authority, restoration or shared-scope check fails.

Managed payloads and shared package roots are excluded through both their
recorded spelling and current parent aliases. A marker is read as bounded
recognition evidence. Recognized scopes persist when an explicitly approved
launcher is removed from a legacy record.

Native application supports regular files, symlinks and empty directories. Restore
supports four recorded sources under an existing parent:

- Regular-file before-image bytes, with ordinary permission bits.
- A symlink's recorded link text.
- An empty directory with its recorded permission bits.
- A permission-bit change on the same file or directory, applied in place.

A replacement is staged privately and published with a no-replace rename, so a
symlink, file or empty directory can replace an installed file or symlink of
another type. A directory is never replaced, because its contents would have to
move. Only its mode is restored in place, after its identity is verified. A file's
mode is restored in place only when both window fingerprints prove its content
did not change. A restored directory's children need their own approvals once
the parent exists again, so cleanup of a removed tree can take several rounds.
Missing parents, hard-link aliases, special nodes and special permission bits are
refused. Restoration reads back what it wrote, so a recorded mode that denies the
owner read access (or search, for a directory) stays detect-only, and approval
refuses an in-place mode change on an object whose current mode denies it. Ownership, ACLs, extended attributes, timestamps and hard-link
relationships are not restored. Native metadata handles use Linux O_PATH or Darwin O_EVTONLY/O_SYMLINK;
content is read only after regular-file inspection and descriptor revalidation.
Private staging and pinned parents protect names/object identity; they do not
freeze writes through existing descriptors or sandbox hostile same-user processes.
Private writes and native staging create files at owner-only mode before
applying final permissions. Darwin uses the fixed-argument libc entry point
for directory-relative creation because the public variadic API places the
mode on the stack on arm64. [Apple ARM64 ABI](https://developer.apple.com/documentation/xcode/writing-arm64-code-for-apple-platforms)
Content verification streams 64 KiB chunks, with a 4 GiB/30-second per-file budget.
Operation manifests are capped at 16 MiB and are read with an actual byte bound.
Larger logical operations use verified immutable 1 MiB chunks up to a 64 MiB
reconstructed limit; [recovery retention](recovery-retention.md) covers quotas,
older-reader refusal, interrupted publication and explicit chunk disposal.

`recover` summarizes receipts, baseline size, capture loss and unknown intervals.
`recover <id> --resume --yes` reconciles supported filesystem cursors or publishes
available partial capture evidence. It never reexecutes an installer or traced tool.
A retained cursor requires manual reconciliation and explicit evidence discard;
discard never deletes target/staging files and keeps their locations. `inspect`
finds related receipts when no active record remains.

The broader interruption/lifecycle matrix, complete rename semantics,
richer metadata and precise shell-edit reversal remain
pending. Bounded retention and explicit original/receipt discard are described in
[recovery retention](recovery-retention.md). The version barrier prevents
new older-reader commands from using the store; it cannot retroactively coordinate
an already-running old installer. Mixed-version concurrent operations are unsupported.

A foreground supervisor retains the kernel lease until the program exits, even if
Tret is killed. The program receives that descriptor closed; daemonized descendants
do not hold it indefinitely and remain part of the bounded-capture uncertainty.
The `.tret-stage-<uuid>` namespace is reserved for private application staging and
is excluded from capture alongside `.tret`, including explicit observation roots.

# Records, operations and recovery

Capture receipts include their effective resource limits, counters and observed
losses. [Capture resource limits](capture-budgets.md) describes refusals, oversized
private evidence, blob quotas and retention limits that are still pending.

Read commands normalize v2/v3 evidence in memory without rewriting `records.json`.
Migration invents no ownership, absence, causality or cleanup approval. Version 4
stores an increasing sequence, record revisions and per-effect evidence/decisions.
Older readers reject this wrapper. Before external work, the writer commits the
format barrier and a durable operation intent. Refusal before execution consent or
cleanup preflight does not migrate records.

The first migration retains the exact raw original in an owner-only file named
`records.json.legacy-v2-<sha256>.json` or `records.json.legacy-v3-<sha256>.json`.
A matching retained original is validated/flushed before reuse. A mismatched copy
fails closed without replacing either file. Originals are recovery evidence, not
active claims. V3 originals can reference blobs and keep them alive after active
records are forgotten; v2 originals cannot. Original selectors and explicit
discard/purge decisions are described in [recovery retention](recovery-retention.md).

## Serialization and revisions

One kernel operation lease spans command reads, capture, target application and
persistence. Contention waits up to five seconds. The stable `operation.lock`
file is never unlinked/replaced. The parent and foreground supervisor retain its
kernel lock until the foreground program exits. Its
PID/token metadata is advisory and timestamps never grant permission to steal it.
Internal update/install/cleanup calls reuse the enclosing lease sequentially.
Initial migration additionally acquires the legacy owner-token records lease.
After the v4 barrier, ordinary transactions rely on the kernel lease and create no
second persistent lock to strand. An interrupted migration still using an older
active format can require manual legacy-lease owner reconciliation, never age-based
deletion. An obsolete migration lease does not authorize a v4 write and is left intact.

Saves and removals compare the revision read earlier. Every record mutation
advances the store sequence, including removals, so delete/recreate cannot revive
a stale claim. A revision conflict requires a fresh read and plan.

## Durable evidence

Private operation evidence under `.tret/operations/` (manifests and their immutable
chunks) contains prior records,
before-image pins, baseline metadata, the latest prefix or closed capture journal, normalized
record checkpoints and per-action native cursors/outcomes. Permitted before-images
are pinned and flushed before external execution. Install accounts for retained
blob bytes once per before-image batch and checks each new write against the
store limit. A persistence barrier failure
refuses execution and cannot trigger fallback/reexecution.

New operation payloads use logical version 2 inside the existing physical-v2
envelope. This prevents older readers from reinterpreting exchanged or uncertain
rename endpoints during recovery. Logical-v1 evidence is read without migration;
only an explicit operation write upgrades it. Neither version grants cleanup
approval. See [recovery retention](recovery-retention.md#chunked-operation-evidence).

Strace event capture persists changed partial prefixes once per second, up to 32
publications during foreground execution. Snapshot-only and disabled capture keep
the baseline until close. Prefixes contain scoped metadata without repeated file
hashing; final capture reconstructs and hashes the closed window. All work shares
the configured capture/retention budgets. A failed prefix write stops sampling;
it never repeats or cancels the installer. Close waits for an in-flight write.

SIGKILL, disk failure or power loss preserves only the last durable checkpoint.
`checkpointAt` names the start of its sample, not a completeness watermark:
unfinished calls and other losses can precede it. `unknownSince` conservatively
keeps the running barrier, and the interval after the prefix is also unknown.
If close fails or omits earlier observations, available prefix events are retained
and the command exits 1, even if an executable was observed.
Recovery preserves partial coverage and grants no cleanup approval. Replacement
is currently non-atomic: the previous manifest and its
recovery content remain even if a replacement fails after old cleanup.

## Commands

```sh
tret recover
tret recover <operation-id>
tret recover <operation-id> --resume --yes
tret recover <operation-id> --discard --yes
```

Inspection reads summaries without target changes. `inspect <tool-or-record-id>`
also finds related receipts if no active record remains. Resume requires exclusive
store access and reconciles supported native steps/postconditions or available
partial capture evidence. It never runs external code and never blindly overwrites
a later user edit. Finished action outcomes are not replayed. An interrupted
replacement's prior cleanup may finish, but its replacement installer is not run.
An interrupted prepared intent is retained as a receipt without publishing
its provisional tool record. An application cursor resumes from the next
action index and validates that its saved outcomes form an ordered prefix.


Unfinished manifests and retained native cursors block new mutations. Retained
objects must be reconciled manually; explicit discard relinquishes the receipt's
references without deleting target or staging files. Their locations remain in
the discarded summary. JSON/noninteractive recovery decisions require `--yes`.

## Damaged evidence

A file in `.tret/operations/` is damaged when Tret cannot use its content or does not
recognize its name: a truncated or invalid receipt, a missing or altered chunk, a file
above its format limit, or a stray file. A receipt written by a newer Tret looks the same
to an older one. Damage could hide unfinished work or the only reference to a blob, so
it blocks every mutation and blob collection. Tret never skips, moves or deletes it.

| When it is found                              | Code                        | Exit |
| --------------------------------------------- | --------------------------- | ---- |
| Before the command changed or ran anything    | `operation-damaged`         | 5    |
| By `recover`, before it changed anything      | `recover-blocked`           | 5    |
| After external work or cleanup may have begun | `operation-damaged-partial` | 1    |

The message names the damaged file. `inspect` and `uninstall --dry-run` also refuse when
they need receipts; `list` does not read them. No command can repair or discard a damaged
receipt, so inspect the named file and reconcile it manually. After a partial failure,
also run `tret recover` to check for an unfinished operation. Other receipts can still
be inspected, discarded and purged by exact id. A file that cannot be read at all, for
example because of its permissions, is not reported as damaged.

## Garbage collection and private storage

Both GC entry points serialize their reference read and sweep with writers. Active
records, operations, receipts and retained v3 originals keep referenced blobs alive.
Unknown/corrupt recovery graphs prevent collection. Completed inline receipts shed unused
baseline-content pins while preserving their prior/current record references.
Chunked receipts conservatively retain generation pins until explicit discard.
`forget` drops active tracking, not historical receipts/originals. Receipt discard
releases its pins; a later GC may collect content no other evidence references.

Private reads reject final symlinks/non-regular nodes, and bounded operation reads
check actual bytes. A read interrupted by atomic replacement retries at most twice
when the name points at a different inode or has disappeared. Changes to the same
inode still refuse; every attempt retains the byte and no-follow checks.
State directories must be real directories. Atomic private
writes stage initial operation manifests before publishing their names with a
no-replace rename, so readers cannot observe an unfinished first write. Other private
writes use exclusive no-follow temporary files, handle short writes and flush the
file and directory. Failed exclusive writes clean their own partial file; existing
names survive failed exclusive opens. A post-rename directory-flush failure can
leave replacement bytes visible; inspect current state before retrying.

The active records file has a 64 MiB read/write
ceiling, measured on the serialized UTF-8 bytes. Oversized saves and migration
expansion refuse before publishing or making a legacy backup; existing records
remain readable and unchanged. A known pre-work refusal exits 5 with
`records-capacity`. If the current durable intent indicates work may have started,
or its phase cannot be inspected, the command exits 1 with
`records-capacity-partial`; retain and inspect the last durable receipt before
deciding how to free tracking space. There is no automatic eviction or rerun.

Manifests have a 16 MiB limit, with verified immutable chunks supporting logical
operations up to 64 MiB. New physical version 2 manifests reject older readers;
version 1 receipts remain readable without migration. Chunks and manifests share a bounded
[recovery inventory](recovery-retention.md). Live prefixes do not guarantee every
event survives interruption. Same-user state is not tamper-proof, and private persistence still uses
path-based primitives. Native target application, its supported scope and further
limits are described in [authority-and-operations.md](authority-and-operations.md).

A foreground supervisor retains the kernel lease until the program exits, even if
Tret is killed. The program receives that descriptor closed; daemonized descendants
do not hold it indefinitely and remain part of the bounded-capture uncertainty.
The `.tret-stage-<uuid>` namespace is reserved for private application staging and
is excluded from capture alongside `.tret`, including explicit observation roots.

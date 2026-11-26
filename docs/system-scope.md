# System effects and manual cleanup

Capture preflight lists each selected root and whether the current account can
read it. Directory checks include search permission. A readable root can still
contain inaccessible descendants. An absent root can be created during execution.
Backup eligibility and cleanup permission are checked separately at the file.

Default roots include user installation surfaces and a small platform-specific
system scope. Linux includes `/usr/bin`, `/usr/local/bin`, and `/etc/profile.d`.
macOS includes `/opt/homebrew/bin` and `/usr/local/bin`. The normal user scopes
include shell profiles and Linux user systemd or macOS user LaunchAgent
definitions. Use `--observe /absolute/path` to add a specific system file or
directory such as a service-definition directory. The usual resource bounds
and private-state and sensitive-content rules still apply.

Tret observes ordinary files, directories and symlinks where the process can
access them. Package-manager and managed-install scopes require manual
reconciliation. Capturing or deleting a launchd or systemd definition leaves
active jobs and service registration unverified. The same applies to scheduler
registrations, package receipts, accounts and groups, Keychain or defaults
changes, and network effects. Script previews provide context about these
effects. A script can elevate or delegate at runtime, with resulting capture
and restoration gaps.

Use `tret inspect <tool> --json` to review `manualChecks` and the shared cleanup
plan. Privileged or unreadable paths and known service-definition paths carry
their corresponding reasons. Verify each remaining path and any active service
with the appropriate administrator or service manager. Repeat inspect to check
the filesystem state after manual reconciliation. Tret launches no elevated
cleanup or service commands. Existing explicit root invocations still require
the same object approvals and scope checks.

[Capture and removal safety](safety-contract.md)

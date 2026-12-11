# Headless service IPC

The IPC modules use Node built-ins and do not import VS Code. The installed
service and its window/adapter clients use these modules. This document and
synthetic tests are excluded from the extension package.

## API

- `service-endpoint.locations({root?})` computes discovery and the fixed listener.
  Always supply a unique temporary `root` in tests: it isolates discovery **and**
  the pipe/socket name. The root is hashed in Windows pipe names, never embedded.
- `startService({root?, entryPath?, serviceVersion?, call?})` returns either
  `{status:'already_running', connect(options)}` or an owner exposing `ready()`,
  `dispose()`, `clients()`, `busy()`, `broadcast(method, params)`, and `generation`.
  `clients()` includes regular connections awaiting authentication; probe-only
  connections accepted during shutdown are excluded. `busy()` counts
  unsettled application RPC work, including work whose connection has closed.
  Only the owner publishes discovery. `starting` is published before returning;
  the future service entry calls `ready()` after its own recovery gates.
- `connectService({root?, startupTimeoutMs?, pingTimeoutMs?})` rereads discovery
  and retries ping/hello during the bounded startup window (20 s default,
  100–1000 ms backoff). It returns an authenticated peer with
  `call(method, params, timeoutMs)`, `on('event', ...)`, `on('closed', ...)`,
  and `close()`. Calls automatically carry generation. Mutations are never retried.
  Discovery FS failures have a separate bounded retry budget (`discoveryRetryMs`,
  2 s default, capped by the remaining startup deadline); exhaustion reports
  `discovery_unavailable`, distinct from `service_start_timeout`. `probeOwner`
  and `recoverHung` apply the same bounded discovery-read retry policy.
- `probeOwner(options)` returns absent/responding/hung/dead/unverified/unknown.
  Failed ping precedes PID and OS process-start verification. Idle exit and
  handover answer pings but reject new hellos. The first pause starts a
  60 s grace period. After that the endpoint reports `shutdown_timeout`
  and the watchdog applies the usual hang thresholds after checking owner
  identity. Retrying shutdown preserves the deadline and resuming service
  clears it. A closed or refused peer at the connection limit is unverified.
- `recoverHung({...options, generation, verifyEntry, stopVerified})` is called by
  the window watchdog. Probes use the same 5 s ping timeout as the authenticated
  heartbeat. Polling is single-flight on a 5 s cadence. The hang timer resets
  after any non-hung result, change of generation, or more than 15 s from the
  end of one watchdog cycle to the start of the next probe. Time spent in a
  probe or recovery attempt does not break continuity or reset retry backoff.
  The panel's timer uses the same observation window.
  The threshold is two minutes with confirmed idle activity in the same
  generation and ten minutes with active or unknown activity. After disconnect,
  the last evidence remains provisional for that generation. An observed IPC
  response while disconnected invalidates it until fresh activity arrives.
  Active includes running, waiting for approval,
  an active turn, a queued task being dispatched, a limit wait with a pending
  continuation, and any task requiring recovery or reconciliation.
  The existing startup lease serializes verification, shutdown, cleanup and
  updates to the shared retry and restart budget. Failed recoveries back off
  for 1, 2, 4 and at most 5 minutes. Across all windows, at most one automatic
  restart is authorized per 15 minutes and three per rolling hour. The
  authorization is persisted before stopping the process so a closed window
  or ambiguous stop consumes the same budget. Once the hang threshold is met,
  the panel shows a budget pause and the time when automatic restart becomes
  available. Reload Window can reconnect but preserves the shared budget.
  Future timestamps and legacy absolute retry deadlines are dropped when
  reading the budget. New retry records keep the failure time and duration.
  A transient read skips the current poll. Corrupt budget data is replaced
  under the startup lease, with recovery deferred to a later poll.
  A verified installed entry may be from an older version. The exact file
  must be `versions/<version>/runtime/service-main.cjs` under the service root
  with no symlinks or junctions in that path, and the live invocation must match
  it and the registered node image. Discovery generation, PID and start time
  still have to match. After shutdown the connection uses normal demand-start.
  On Windows the bounded helper verifies process handles, checks IPC before
  preparing Job Objects and checks it again before termination. Vanished or
  changed descendants are skipped. If a live descendant cannot be contained
  or a surviving grandchild is found below a skipped parent, recovery fails
  with `recovery_required`. Descendants whose intermediate parent vanished
  before the first snapshot cannot be attributed to this tree. An unavailable
  or blocked helper leaves the service running and logs a fixed failure code.
  If the service responds during containment, the helper cancels termination.
  Windows may retain jobs already assigned to live processes until they exit.
  Linux/macOS verify the detached service group before signaling it.
- `service-ipc` exposes low-level `Peer`, `accept`, `dial`, `authenticate`,
  `proof`, size constants, and safe coded errors. A peer emits events only after
  hello. Server `call(method, params, peer, context)` must scope async side effects to its
  own session, honor per-call `context.signal` and connection `peer.signal`,
  and check ownership after awaits. Handler timeout aborts only that call, sends
  `rpc_timeout`, suppresses late delivery and retains its in-flight slot until
  work settles. Other calls and events on the connection remain usable. The service caps unsettled application work across all
  connections at 64. Timeout/close cancels delivery, not arbitrary application
  work; include `service.busy()` in the idle hook's busy callback.
  Domain RPC dispatch must validate binding/space,
  roles and capabilities; this foundation only validates auth and generation.
- `service-process.processIdentity(pid)` obtains OS creation identity without
  command lines or credential files; `ownerState(descriptor, inspect?)` compares
  both PID and start identity. A different start time proves the descriptor owner
  is gone; an unknown identity does not. `processIdentityAsync(pid)` is used by
  endpoint/recovery to avoid blocking IPC timers. Self start identity is cached;
  remote identities are queried afresh.
  On Windows the start time comes from `Get-Process`, falling back to
  `Win32_Process.CreationDate` (CIM) for protected or other-user processes whose
  `StartTime` is unreadable; the two differ by sub-millisecond rounding, so
  `ownerState` treats starts within 10 ms as equal. An `EPERM` from the liveness
  probe is neither "dead" nor proof of life: the start time is still queried.
- Dead-owner rules in `probeOwner`: a descriptor whose pipe/socket dial fails with
  `ENOENT` while the owner identity stays unverified is `dead` (a live service
  always holds its endpoint; `dispose` removes the descriptor before closing it, so
  this never describes a stopping owner; if removing it fails, the endpoint still
  closes and the stale descriptor is handled by this rule). `EACCES`/`EPERM` prove nothing and stay
  `unverified`, which keeps the singleton.
- Lease PID reuse (`store.cjs`, Windows only — elsewhere the start time is not
  comparable and behaviour is unchanged): a lease or record lock whose pid answers the
  liveness probe (or `EPERM`) is reaped when that process started more than 30 s
  after the lease file was written (the slack absorbs clock skew). Leases younger
  than 10 s skip the query, an unreadable start time keeps the lease held, results
  are cached per (pid, lease mtime) in a 64-entry map ("reused" permanently, other
  results for 30 s, since the owner can die and its pid be reused later), and `assertNoActiveTurns`
  applies the same check. A held lease raises an error with `code: 'SESSION_BUSY'`,
  which `service_start_failed` logs as `errorCode`.
- `service-lifecycle.idleExit({clients, busy, onIdle, idleMs?, pollMs?})` returns a
  disposable idle hook. A successful `onIdle` completes the hook; `false` or
  `{exiting:false}` declines and rearms, as does rejection. An injected `log`
  receives sanitized error codes. `now`, `schedule`, and `cancel` allow
  deterministic clock tests. Integrators must report queued/running work, waits,
  approvals, uncertain turns and children as busy. No process exit is performed.

## Choices relative to headless-protocol.md D11–D16

Windows uses the specified SID from bounded PowerShell WindowsIdentity, SHA-256
truncated to 24 hex characters. The validated SID is cached per process.
PowerShell SID/process queries use a 10 s cap, matching mcp-bridge; remote process
queries are asynchronous and are not cached across ownership checks. No user name or personal path occurs in the fixed
pipe name. Pure Node here means no native addons; bounded OS tools are used for
SID, ACL and process creation identity as permitted by the design.

macOS/Linux use `/tmp/rundix-<uid>/service-v1.sock`, private and owner-checked.
macOS discovery uses `~/Library/Application Support/Rundix/service`; Linux uses
`~/.local/state/Rundix/service` (Linux discovery location was unspecified).
Directory symlinks and wrong POSIX owners are rejected; modes are 0700/0600.
Windows follows `mcp-bridge`'s SID+SYSTEM `icacls` inheritance removal. Native pipe
DACL, peer UID and hostile same-user protection remain deferred per H01.

The existing `SessionStore.acquire('service-startup')` guards listen/publication
and shutdown as well as POSIX stale socket cleanup. It does not replace listen
as the singleton authority. `EADDRINUSE` returns already_running; no loser writes
discovery. Socket removal requires either a missing descriptor or a proven dead
owner (including PID reuse), plus an OS connect probe returning ECONNREFUSED
under the startup lease. A live/unknown owner or listening/unverifiable endpoint
prevents unlink. Watchdog observation probes run outside the lease. Recovery
rechecks discovery before launching the helper and again before termination.
Discovery is a bounded version-2 record written through unique temp+rename.
EPERM/EBUSY/EACCES are retried during startup discovery reads and publication;
symlink, owner and mode validation failures remain hard security errors.

NDJSON JSON-RPC 2.0 follows D15: one object per line, no batch, maximum 1 MiB in
UTF-8 per line, incremental parsing and 5 s incomplete-frame timeout. Malformed
transport frames close the peer; domain JSON-RPC parse/method error mapping is
left to the later dispatcher. Generic RPC error envelopes use safe symbolic
codes without exposing original exception text. Write queue >2 MiB disconnects;
write stalls have a 5 s deadline. Maximum 64 connections, 64 pending outgoing
and 64 in-flight incoming calls per peer bound unauthenticated and slow clients.
Default request/handler deadline is 12 s; explicit outgoing budgets are bounded
to 1515 s. Dispatcher option `ipc.getHandlerTimeoutMs(method, params, peer)`
selects a per-call handler budget (maximum 1515 s), with `undefined` falling back
to `handlerTimeoutMs` or the 12 s default. The dispatcher must validate long-poll
arguments and choose the matching client budget; raw wire values do not change
the deadline unless the dispatcher authorizes them.

Ping works before hello and reports status/generation plus a random 32-byte
connection-bound nonce. The one-use nonce expires after 5 s; proof uses
HMAC-SHA256 with the exact D15 prefix and generation. The 64-hex discovery secret
is used as the HMAC key string; it is never sent. Comparison is constant-time.
Unauthenticated connections expire after 5 s; repeated hello cannot reuse a nonce.
Auth failures trigger discovery reread and fresh connection/ping/hello, with no
spawn/kill. The secret stays in private discovery and memory, never diagnostics.

Launcher demand-start, verified recovery, binding/capability negotiation,
heartbeat/reconnect and application dispatch are integrated as described in
[service-headless.md](service-headless.md).

## Validation

`node test/service-ipc.cjs` (included in `npm test`) uses temporary roots only:
real two-process singleton race and loser connection, stale discovery replacement,
request/event flow, pre-auth denial, wrong secret and nonce replay, startup secret
race and starting/ready transition, byte limits and combined frames, partial-frame
and RPC deadlines, backpressure, ping timeout with PID reuse/unknown identity,
explicit recovery refusal/success, and idle exit with clients/busy work, rejection
logging and decline/retry under an injected clock.
`test/service-watchdog.cjs` covers timing, continuity, backoff and disposal with
an injected clock. Its Windows fixture races two watchdogs against a synthetic
multi-level process tree and checks authenticated demand-start after recovery.
Regression cases cover a shared ping/hello startup deadline, isolated handler
timeout/work accounting, mixed handler budgets, retryable shutdown after lease
contention, actual stale socket unlink through injected fs/probe, and transient
discovery read/rename failures with hard security rejection (14 groups).
Shutdown regression also checks that a client can still connect after guard
contention, and that descriptor read/unlink after close retries transient errors.
Windows pipe/ACL/process identity are exercised on Windows. POSIX behaviour is
covered only through injected fs/probe mocks and naming/permission logic tests
on Windows. These do not establish native POSIX behaviour: a native POSIX smoke
run, including Unix socket cleanup and process identity, is still required.

Validation commands: `npm.cmd test`, three separate runs of
`node test/service-ipc.cjs`, and `npm.cmd run package` with its actual-ZIP audit.
Delete the generated VSIX after auditing. No live sign-in or CLI account is used.

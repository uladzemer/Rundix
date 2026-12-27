# Connection API v1 — Rundix 0.2.0

Rundix uses local CLI sign-in by default. An installed companion extension may register an additional connection provider through the object returned by `vscode.extensions.getExtension('local-rundix-tools.rundix').activate()`. A companion declares that extension ID in `extensionDependencies` and checks `api.connections.version === 1` before registration.

This is an API for trusted installed extensions in the extension host, not a sandbox for web content. The public package does not include any companion's authentication service implementation, device keys, account pool or rotation code. Registration alone never changes the selected connection.

## Registration and configuration

`api.connections.registerProvider(ownerExtensionId, provider)` returns a disposable. Provider IDs must be unique. The owner extension ID is retained with an explicitly selected provider so Rundix can activate the same owner after a restart. A missing or incompatible selected provider causes an error; Rundix never silently sends through local sign-in instead.

The provider supplies:

- `id`, `label`: stable identifier and display label.
- `accountLabel` (optional): a generic account label, at most 100 characters. External connections expose no account email or plan to the webview by default.
- `authenticate(client)`: establish or renew authorization through a scoped CLI facade. The facade exposes only `request` and `respond`, and checks the connection revision and server owner before and after requests.
- `recoverConnection({assertCanChange})` (optional, `api.connections.recoveryVersion === 1`, Rundix 0.4.16+): reconcile unavailable selection before sending and during idle status refresh, including before a cold connection. Open sessions also get an idle refresh about once a minute. The host holds its credential lease. Call `assertCanChange()` immediately before any selection mutation; active tasks in any window refuse the change (only this window's tasks for a provider with per-window selection, see below). Return `true` after changing selection: the host replaces an existing CLI and awaits fresh limits. A cold connection starts normally. Network failures must preserve selection; this hook must bound its own waits. It is never called from an active turn's credential-refresh request.
- `configure()`: show the companion's settings. Return `activate`, `local` or `cancel`. Runs under Rundix's idle credential lease; running tasks prevent connection mutation.
- `requestMethods` and `handleRequest(client, request)` (optional): explicitly declared CLI requests handled by the companion. Methods are bounded in number/length; the owner must bound network waits and handle failures.
- `prepareTurn({limits, assertCanChange, reconnect, readLimits})` (optional): inspect fresh limits before a task. Call `assertCanChange()` before any account-selection mutation. `reconnect()` checks idle turns, saves session state, replaces the CLI and reloads account/catalog state. Never repeat a model turn after an ambiguous response.
- Since Rundix 0.4.15, `reconnect()` also waits for confirmed exit of the retiring CLI (five-second deadline) and awaits a usage-limit refresh on the replacement. Quota-read failures remain represented by `limits.error`; the wait does not guarantee a successful snapshot. A pending exit refuses the handoff with a retryable error and remains fenced on later attempts; do not start a model turn on that failure. A transient active-writer snapshot is rechecked on the next continuation attempt without latching the chat as locally busy.
- Since Rundix 0.4.12, `prepareTurn` also receives `usageLimitReached: true` at most once after a turn ended with the typed `usageLimitExceeded` error, and only while the same CLI instance, connection and visible account are still in use, within 30 minutes and before a later turn on that CLI succeeds. Treat the currently selected account as exhausted even when a quota snapshot still looks sufficient. The hint is best-effort: a provider must still honor quota snapshots without it. `automatic: true` marks a continuation nobody is attending; do not open a modal dialog for it — return `{waitUntil}` for a known reset or throw.
- `recoversAuthorization()` (optional, Rundix 0.4.31+): return `true` when `recoverConnection` can restore a lost sign-in or select another account. A turn that failed with the typed `unauthorized` error, or after the provider refused a credential refresh during that turn, then gets the same fixed continuation as a usage limit.
- Since Rundix 0.4.31, `recoverConnection` may receive `authorizationFailed: true` once after such a failure. Record the hint before calling `assertCanChange()`. An error from `authenticate`, `recoverConnection` or a connection start that carries `accountUnavailable: true` asks Rundix to call `recoverConnection` again with this hint, at most five times and always before anything is sent. Since 0.4.35, a provider that returns `true` from `recoversAuthorization()` gets the same call when Codex rejects the account on its first read and the provider refused the credential refresh for it; in service mode Rundix calls `authenticate` again instead. Throw an ordinary error when no other account can be used.
- `recoversUsageLimit()` (optional, Rundix 0.4.12+): return `true` only when the next `prepareTurn` may select another account. Rundix then sends one fixed same-thread continuation per limited turn (at most two in a row on one CLI process and, since 0.4.31, 20 in a row across account changes, never replaying the original input), one chat at a time. Other running tasks are not awaited by Rundix; `assertCanChange()` refuses the switch with a retryable error, and Rundix retries with backoff (5 s up to 60 s) for up to an hour. Record the `usageLimitReached` hint before calling `assertCanChange()`: it is delivered only once, including when that preparation is refused. Without it, the user continues manually.
- `waitForReset(until, isAlive)` (required if preparation returns `{waitUntil}`): cancellable waiting after the send credential lease is released. Stop when `isAlive()` returns false. It may return `true` before `until` when an account becomes available sooner. Returns whether to retry preparation; the actual task is never replayed after an ambiguous send result.

`api.connections.configure(providerId)` opens/configures a registered provider. `api.connections.useLocal()` explicitly selects local CLI sign-in. The account menu exposes generic connection settings whenever an additional provider is registered or selected.

## Optional connection menu (Rundix 0.4.4+)

`api.connections.menuVersion === 1` advertises a generic provider menu in the account dialog. Providers may implement both `readMenu()` and `runMenuAction(id)`. A read returns `null` to show nothing, or `{title, items:[{id,label,detail?,quota?,checked?,disabled?}]}`. The base accepts at most 32 items, bounds text lengths and projects only these presentation fields. `quota` entries contain a short `label`, `remaining` percentage and optional `resetAt` epoch seconds; the base renders them compactly with color based on remaining percentage. The provider remains responsible for freshness, visibility and privacy and must return no hidden identifiers or credentials in presentation fields.

Opening the account menu or refreshing status reads fresh presentation with a bounded wait. Failure removes previous rows and shows a generic retry message. Results and one-use action revisions are scoped to the selected provider instance and connection revision. Actions run under the existing idle credential lease; the provider must recheck its current policy and bound its own network operations. Returning `activate` reconnects the CLI, while `cancel` preserves it. Existing providers without menu methods retain the settings-only interface.

Since Rundix 0.4.17, menus may provide an optional `sortLabel` (nonempty, at most 64 characters) and item `order` (integer from -1000000 to 1000000). The default menu sort uses these presentation ranks when supplied; name sorting remains available. Providers own the ranking and localized caption. Without these fields the previous quota-based presentation is preserved. These fields do not grant additional action capabilities.

## Per-window account selection (Rundix 0.4.30+)

`api.connections.windowSelectionVersion === 1` advertises that a provider may declare `windowSelection: true` (a boolean, read when the host checks the barrier). Without it nothing changes: an account change is refused while a task runs in any Rundix window.

Each VS Code window runs its own extension host, so it has its own provider instance, its own Rundix host and its own CLI process; external sign-in lives in the memory of that CLI. A provider that declares `windowSelection: true` promises:

- The selected account is kept per provider instance (per window). A change made by another window never alters what this instance uses until this instance changes it itself.
- `authenticate` and the handled credential-refresh request always answer with this instance's account, also in the middle of a turn. Returning another account to a running turn is the failure this barrier used to prevent; the provider now owns that guarantee.
- Several windows may use the same account at once. Renewal of one account's credentials must be safe when several instances request it concurrently (serialize it across processes or renew through one authority), and one instance's renewal must not invalidate another instance's running turn.
- Shared state (quota snapshots, exhausted marks, the account a new window starts with) may stay common. A manual choice may also become the starting account of windows opened later; it must not move windows that are already open.

For such a provider the host relaxes only the cross-window part of the barrier:

- `assertCanChange()` (in `prepareTurn`, `reconnect()` and `recoverConnection`) refuses only while this window has a running or compacting task. Menu actions, the idle status refresh and the retry action additionally wait for a task that is still starting in this window. This replaces the "any window" and "idle" wording of the hook descriptions above for such a provider.
- `configure()`, `api.connections.configure`, `useLocal` and `importHistory` still require idle tasks in every window: they change state shared by all windows (the selected connection and its revision).
- The host credential lease is still a short mutex across windows while a hook runs or a turn starts, so hooks must keep their waits bounded. Another window waits briefly and then reports a retryable error with the draft preserved.
- Replacing the managed CLI executable still waits for all windows.

Local CLI sign-in keeps the full barrier: its sign-in is one file shared by every window. The background MCP service uses its own provider contract and is not affected by this flag.

## Chat selection (0.4.44+)

When api.connections.chatSelectionVersion === 1, providers may mark individual menu items with chatSelection: true and implement synchronous bindChat(id). A marked item only records a choice for that open editor chat. It never calls runMenuAction. The next manual or queued send creates an isolated CLI with a fresh binding. Steering, approvals and automatic recovery stay with the current turn. MCP tasks keep the window or service connection. Closing the chat or reconfiguring the connection clears the choice.

The binding provides authenticate(client), handleRequest(client, request) for the registered request methods, and optional synchronous dispose(). Revalidate policy and availability before login, keep renewals on the selected account and bound network waits. Never update shared selection or substitute another account. If unavailable, reject the send. No binding or menu choice is persisted. On older hosts omit the flag to retain window actions.

## Legacy conversation metadata

`api.connections.importHistory(ownerExtensionId, {sessions, metadata})` accepts a bounded snapshot from a registered owner. It copies session records, drafts, queued tasks and metadata into Rundix's store under an idle lease. Existing keys, duplicate thread IDs and damaged targets are preserved, not overwritten. The result includes imported/unchanged/conflict counts. It does not read the source extension's files or credentials and does not import every VS Code setting or native tab arrangement.

The companion owns reading its own legacy metadata safely, checking old active leases and leaving the source intact. It must not include credentials or authentication files in the snapshot. The owner remains responsible for checking conflicts before retiring its old installation.

## Validation

Synthetic tests cover the per-window flag (registry validation, send preparation, recovery, the idle sign-in lease and its exclusive form). Synthetic registry/history tests cover registration without switching, unavailable/stale owners, privacy projection, unreadable selection recovery, repeat imports and preserved newer/damaged targets. Ordinary local CLI/browser/startup checks remain required. Companion integration should test two extensions together in an isolated profile with a synthetic transport and synthetic service; do not switch a user's real sign-in for test convenience.

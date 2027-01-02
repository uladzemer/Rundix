# Changelog / История изменений

## 0.5.0 — 2027-01-02

- Local voice dictation inserts speech into the original draft. Hiding or reloading the editor stops dictation and saves the text. Interrupted recordings retain recognized speech. Russian is bundled. Kazakh downloads from Hugging Face after confirmation. A live waveform shows the recording next to Send; Send finishes the recording and sends the text at once. The RU/KK menu has a replacement dictionary for misheard words.
- Локальная диктовка вставляет речь в исходный черновик. Скрытие или перезагрузка редактора останавливает запись с сохранением текста. При сбое сохраняется распознанная часть. Русская модель входит в расширение, казахская скачивается с Hugging Face после подтверждения. Во время записи рядом с отправкой видна волна голоса; «Отправить» завершает запись и сразу отправляет текст. В меню RU/KK есть словарь замен для неверно распознанных слов.
- New chats start with GPT-6.3-Astra at Medium when available. The settings `rundix.newChatModel`, `rundix.newChatEffort` and `rundix.newChatAccessMode` choose the model, effort and access mode of new chats in all projects.
- Новые чаты начинаются с GPT-6.3-Astra и глубины Medium, если модель доступна. Общие для всех проектов настройки: `rundix.newChatModel`, `rundix.newChatEffort`, `rundix.newChatAccessMode`.

## 0.4.48 — 2027-01-01

- The service log now shows the account that really ran a turn when the account changed while the task was starting. Accounts are still shown only as numbers.

## 0.4.47 — 2027-01-01

- A finished service task can be continued while another task uses the Codex process it ran in. Before, the continuation stopped with "Execution did not start", because Codex lets only one process write to a chat. The service now lets a chat go before it gives the process to another task.
- Reading a saved chat no longer blocks its continuation.
- The first task after an update of the companion connection no longer stops; it reconnects and starts.

## 0.4.46 — 2027-01-01

- Service mode: each parallel task gets its own Codex process and sign-in when the companion connection supports it. A limit or a lost sign-in of one task changes the account of that task only; the others keep running. With fewer free accounts than tasks, tasks share an account.
- Extra processes start on demand and close after two minutes without work. With an older companion connection the service works as before.

## 0.4.45 — 2027-01-01

- Service mode: several parallel tasks no longer stop with "Open companion connection settings and reconnect" after an account change. Tasks start one at a time; waiting for a neighbour was counted as a failed connection, so the fourth and later tasks could stop after three waits or two minutes. Now only real connection failures are counted.
- A task that reads its chat while a neighbour signs in repeats the reading instead of stopping with "Execution did not start".

## 0.4.44 — 2026-12-27

- Choose a connection for an individual chat without changing the connection used by other chats or MCP. A running turn keeps its original connection.

## 0.4.43 — 2026-12-27

- Manage VS Code browser tabs from interactive chats. Review each action and inspect captured content before sending it to the model.
- Use /browser to check tools and local processes or disable agent browser access for this workspace.

## 0.4.42 — 2026-12-27

- Shift-click a web link in an answer to open it beside the chat in VS Code.
- New interactive chats can request a fresh VS Code browser preview when browser tools are available. Each request asks before opening a page and sharing its text and optional screenshot with the model. The new tab is shared with VS Code agents. Existing tabs are left alone.

## 0.4.41 — 2026-12-27

- Use the globe in the chat title bar to open VS Code’s integrated browser beside Rundix. Enter the address in VS Code. This command does not grant the agent access to the browser.

## 0.4.40 — 2026-12-27

- On Windows, when Computer Use cannot find its native pipe, the active chat offers to open the ChatGPT (Codex) desktop app. Keep the app running and start a new Rundix chat after it loads. Rundix does not retry the failed action.

## 0.4.39 — 2026-12-23

- A task or message no longer stops when an account change leaves the model list empty for a moment. The list is read again, and if it is still missing, an MCP task returns to the queue. These repeats are bounded: if the chat or model list stays unreadable, the task or automatic continuation stops and keeps its unsent input.
- The service diagnostics record why a task did not start (`task_start_refused`): only an error code, without message text.

## 0.4.38 — 2026-12-23

- Tasks restored together after a service restart no longer stop with "Execution did not start" when one of them changes the account while another reads its chat. The reading is repeated, and if the account keeps changing, the task returns to the queue with its input.

## 0.4.37 — 2026-12-23

- In a window, checking the status of an MCP task or cancelling it also replaces a rejected account when the chat has to be restored first. While another chat is busy the check waits instead of marking the task as failed.

## 0.4.36 — 2026-12-23

- A window also replaces a rejected account when it restores the chat of a continued MCP task, and before it applies a mode change waiting for the next message. Previously these two steps failed before the account could be replaced.

## 0.4.35 — 2026-12-23

- An account that Codex rejects right after signing in no longer breaks the connection. In service mode Rundix signs in again, so the connection extension can use another account; before, the first request or task after a service restart failed. A chat in the window asks the extension for another account before sending.
- The bounded service diagnostics record rejected sign-ins, without message text.

## 0.4.34 — 2026-12-23

- The first request after a sign-in or a service restart no longer fails while Codex is still settling. Codex can answer an account or limit check with a temporary error that only asks to repeat it; Rundix now repeats it instead of closing the connection, and a queued task retries its start.
- In service mode, waiting tasks check the connection about every two minutes whatever they are waiting for, unless the connection extension asks for a longer pause. Previously the pause grew to 15 minutes when limits were unknown or the connection was down, so an account that became available went unnoticed.
- Chats in the window also notice that Codex stopped when a command it started, such as a dev server, keeps running. A broken output stream now ends the connection instead of the whole process.
- Service mode: a sign-in renewal overtaken by a new check is now answered, so it no longer keeps the service busy.
- The bounded service diagnostics record repeated reads and declined renewals, without message text.

## 0.4.33 — 2026-12-23

- Service mode: a command started by Codex that keeps running after it, such as a dev server, no longer blocks the next Codex start or the service update. Previously tasks then stopped with "Open companion connection settings and reconnect" until the service was restarted.

## 0.4.32 — 2026-12-23

- Service mode: a failed connection check no longer leaves tasks stuck with "Open companion connection settings and reconnect" until the service restarts. Rundix now withdraws the sign-in it stopped trusting, so the connection extension signs in again and waiting tasks continue.

## 0.4.31 — 2026-12-23

- A task whose account lost its sign-in no longer stays stopped: with a connection extension that supports it, Rundix lets the extension restore the sign-in or choose another account and continues the same chat. If the sign-in fails before sending, another account is tried right away.
- Automatic continuation after a usage limit is no longer cut off after two accounts. Two repeats on the same account still stop it; account changes may continue up to 20 times in a row.
- In service mode, tasks waiting for a limit reset check the connection again every two minutes, so an account that became available meanwhile is used without waiting for the reset.

## 0.4.30 — 2026-12-12

- A connection extension can now keep its account selection separately for each VS Code window (`windowSelection`, Connection API). With such a connection, a window changes accounts — automatically at a limit or from the account menu — while tasks keep running in other windows, instead of showing "Wait for tasks in all Rundix windows to finish before switching accounts." Tasks in the same window still have to finish first. Local CLI sign-in and connections without this capability behave as before, and choosing another connection still waits for all windows.

## 0.4.29 — 2026-12-12

- Reconnect can start a replacement once the previous CLI has exited, even when a descendant still holds its output streams open.

## 0.4.28 — 2026-12-11

- In service mode, a CLI that stopped or was quarantined after an uncertain sign-in is started again on the next authentication instead of failing every new task until the service is restarted. Reads that are safe to repeat are retried, and the limit poller backs off while the connection is down.
- A window now watches the background service. A service that stops answering is restarted automatically: after 2 minutes when it was confirmed idle, after 10 minutes otherwise, so running tasks get time to finish. Automatic restarts are limited to one per 15 minutes and three per hour across all windows. The MCP panel shows **Running**, **Not responding** with a timer, **Restarting**, or a pause with the time when restarts resume.
- The bounded service diagnostics record CLI lifecycle events: exit with its code or signal, restart attempts and their reason, sign-in quarantine, and the provider error code of a failed authentication. No chat text, paths or credentials are recorded.
- CLI installation retries a directory rename that Windows refuses transiently, and a task status snapshot taken while the session changed is discarded instead of being shown.

## 0.4.27 — 2026-11-25

- **Clear finished** also archives finished tasks that still carry an input left over from an earlier failed send, and counts them among tasks with unsent text in the confirmation. Automatic archival leaves them in the list.

## 0.4.26 — 2026-11-25

- In service mode, a manual input is recorded together with its dispatch checkpoint. If delivery stays unknown (timeout, lost connection, service restart), `get_task` lists it with `possiblyNotDelivered: true`, compact responses add `possiblyNotDeliveredCount`, and the MCP panels label it. Proof of delivery removes the entry; a confirmed CLI exit or a definite refusal turns it into an ordinary unsent input. Nothing is re-sent automatically.
- Finished service tasks untouched for 14 days move to the archive automatically, except tasks with unsent input, a subscribed chat, pending work or recovery. The MCP panel adds **Clear finished** with a confirmation that states how many tasks hold unsent text, and hides archived tasks behind an **Archive** toggle. Archived tasks stay readable by ID and return on continuation.
- The service removes its own crashed temporary files and old registry backups older than 30 days from the service root, keeping the newest backup.

## 0.4.25 — 2026-11-25

- In service mode, an input whose delivery was not confirmed when the CLI exited is kept as a recoverable unsent input instead of being silently replaced by the next continuation. Nothing is re-sent automatically.
- Old service copies are pruned during launcher installation even while the service runs. The registered copy, the running copy, the two newest complete copies and copies used within the last 14 days are kept.

## 0.4.24 — 2026-11-25

- The background MCP service hands over to a validated newer installation after 60 seconds of quiescence, even with clients connected.
- The MCP panel shows the running service version, warns about older versions, and can restart capable services. Restarting with active tasks requires confirmation across all projects.

## 0.4.23 — 2026-11-25

- MCP task chats hide per-turn model captions after any steering attempt, including refused or uncertain delivery, so clipped history cannot attach a caption to a later user message. Session-only marks survive restore; task snapshots and header selections stay unchanged.

## 0.4.22 — 2026-11-24

- Automatic MCP model selection offers the catalog's supported reasoning efforts when the preferred model is unavailable, matching the regular chat fallback used at execution.
- MCP task chats show a muted model and effort caption after the user message of each recorded turn. Sessions retain the newest 100 confirmed selections; task APIs and panel summaries keep only the last selection.

## 0.4.21 — 2026-11-24

- The MCP panel offers catalog-backed model and reasoning-effort dropdowns for new tasks, saving the existing user settings in window and background service modes.
- Task snapshots and task chat headers show the host-selected model and effort of the last confirmed turn. The selection survives chat restore and task archiving; rejected or uncertain starts retain the previous value.

## 0.4.20 — 2026-11-19

- Submitted attachments leave the composer immediately and return if sending fails. This release also includes the MCP model and reasoning defaults from 0.4.19.

## 0.4.19 — 2026-11-19

- New MCP tasks prefer GPT-6.2 Sol at Medium when the connection offers it. User settings can change the default model and effort for both window and background task execution.
- MCP model listing verifies the active connection before returning cached models. Restoring an MCP task chat preserves its saved model and reasoning effort.
- On Windows, saving a local record retries briefly when file sharing blocks atomic replacement.

## 0.4.18 — 2026-11-09

- Automatic usage-limit continuation retains the terminal turn identity after restoring an already running chat and accepts equivalent spellings of the same project directory. Cancellation messages include a fixed guard reason without session data or paths.

- New session settings include a project-specific access mode, including Full access. The saved choice overrides mode inheritance for new chats; existing chats keep their own permissions.

- Restoring a chat before sending preserves its selected model, reasoning effort and Fast setting. Historical defaults returned after a companion connection handoff no longer cancel automatic usage-limit continuation.

## 0.4.17 — 2026-11-08

- Connection menus accept bounded optional presentation ranks and a localized sort caption. Name sorting and menus without the new fields retain their previous behavior.

## 0.4.16 — 2026-11-08

- Optional companion connections can reconcile an unavailable selection before sending and during idle status refresh, under the shared credential lease. Open chats retry about once a minute, including after a failed cold connection. A changed selection replaces the CLI and refreshes limits without reloading the window. Active tasks prevent switching; drafts and queued input are preserved and never replayed by recovery.

## 0.4.15 — 2026-11-07

- Chat continuation after a companion connection handoff treats an unset Fast option and Fast off as the same setting, so restoring an older chat no longer cancels automatic usage-limit recovery.
- A transient active-writer snapshot refuses the send without leaving the chat permanently busy; automatic continuation can recheck it and Reconnect remains available.
- Connection replacement waits up to five seconds for the retiring CLI to exit before launching another one, and a timed-out stop remains fenced on later attempts. Superseded connection attempts cannot replace or stop a newer one. Reconnect uses the shared credential lease, invalidates all loaded chats and awaits a usage-limit refresh, as does the companion reconnect hook. Drafts and queued input are preserved; original model input is never replayed.

## 0.4.14 — 2026-11-07

- A chat that sends while its folder is busy with another chat or MCP task moves into its own git worktree (`<repo>/.rundix/worktrees/<name>`, branch `rundix/<name>`) with a copy of the folder's uncommitted changes. The chat shows the branch with Merge and Remove worktree buttons. Outside a git repository the send is refused and the draft is kept.
- A chat in Plan mode runs in a read-only sandbox, so it shares a busy folder instead of waiting or moving to a worktree, and does not block a writing chat.
- A chat in a window without an open folder says so instead of failing with "projectDirectory must be absolute."; it uses the folder once the window opens one.
- When another window is starting its own turn, a chat waits up to 20 seconds for the shared account instead of failing at once.

## 0.4.13 — 2026-10-26

- The headless service recovers on its own when Windows reuses a dead service's PID for another process (for example `svchost`). Previously the owner stayed "unverified": no new service was started, MCP `tools/list` timed out ("tools fetch failed"), and a stale `mcp-bridge` lease made every new service exit silently. The start time is now read via CIM when `Get-Process` cannot read it, a missing pipe with an unverifiable owner counts as dead (access denied still blocks, keeping the singleton), leases whose PID belongs to a process started after the lease was written are reaped (also when switching accounts), the descriptor is removed before the pipe closes, and a failed start is logged as `service_start_failed` with a safe error code. See `docs/service-ipc.md`.

## 0.4.12 — 2026-10-26

- When a chat turn ends with the typed usage-limit error, the connection companion is told once which account was exhausted, so the next preparation switches even if the quota snapshot still looks sufficient. A companion that declares `recoversUsageLimit()` gets an automatic same-thread continuation once the switch is possible (one chat at a time, at most two in a row; the original input is never replayed; no modal dialogs). Overload and limit continuations no longer reset each other's budgets. The chat shows the pause and can cancel it. Automatic continuation is chat-only: local sign-in, window MCP tasks and the headless service are not auto-continued, although the next send of any window task still reports the limit to the companion.

## 0.4.11 — 2026-10-23

- Completed CLI turns now produce a bounded diagnostic record that distinguishes typed model overload, authorization and transport failures and whether the visible account or client changed since the previous dispatch. Account/model aliases are process-local numbers; no chat text, account names, tokens, thread IDs or paths are logged. Diagnostics do not change account selection or retry behavior. See `docs/turn-diagnostics.md` for interpretation and limits.

## 0.4.10 — 2026-10-22

- Companion account handoffs now verify the saved thread has no active writer before reusing it, even when the provider reports the replacement account as ready.

## 0.4.9 — 2026-10-22

- Thread restoration now keeps all RPC reads on its owning connection and rejects results after an account, connection or chat change. An interrupted restore preserves the draft and cached history for a fresh attempt instead of marking the replacement connection as loaded.

## 0.4.8 — 2026-10-22

- A running CLI turn with `willRetry: true` now shows a retry status instead of a fatal error and Reconnect button. Progress, terminal completion and disconnect clear this transient status.
- Model-capacity recovery now recognizes the typed `serverOverloaded` protocol error even when its display text changes. Typed usage-limit and transport errors do not trigger capacity continuations.

## 0.4.7 — 2026-10-22

- Visible ordinary chats automatically continue a confirmed model-capacity failure in the same thread after 60, 120 and 300 seconds, at most three times. Cancel from the error card. Drafts, attachments and queued messages are preserved; changed connections/accounts/models cancel recovery. MCP/service tasks and task preparation keep their existing recovery behavior.
- Successful turns now clear transient CLI retry errors; stale terminal/error notifications cannot stop a newer turn.

Install and update Rundix through [Microsoft Marketplace](https://marketplace.visualstudio.com/items?itemName=local-rundix-tools.rundix).

## 0.4.6 — 2026-10-21

- Account menu adds limit/name sorting and shows countdowns alongside five-hour and weekly reset times.

## 0.4.5 — 2026-10-21

- Server account choices now show each account's five-hour and weekly remaining percentages with their reset times.

## 0.4.4 — 2026-10-21

- Optional connections can supply a bounded menu of choices directly in the account dialog. Opening or refreshing it reloads the provider's presentation; hidden or failed reads remove previous choices. Switching is guarded by the idle credential lease and rejects stale actions.

## 0.4.3 — 2026-10-21

- Background service: after a task chat was recreated during an account switch, the finished turn kept the project directory reserved, so the next Continue waited forever ("a turn is still running in this project directory"). The turn now follows the recreated chat and releases the directory.

## 0.4.2 — 2026-10-21

- Background service: a typed Codex usage-limit failure now records one automatic continuation in the same chat, then waits for the selected provider to confirm availability. Account selection remains in the installed provider.
- Background service: tasks restore their existing thread and configuration on a replacement CLI; task/history failures back off, then keep slow retries without occupying execution slots. Explicit Continue resets recovery; unsent input survives restarts.
- Background service: automatic limit continuations are bounded to two consecutive turns, at least 60 seconds apart; ordinary window recovery keeps the 0.4.1 behavior.
- Background service: time waiting in the task queue no longer consumes the connection startup budget.
- Background service: a turn interrupted by a Codex or service restart becomes a recoverable error — Continue resumes the same chat instead of the task being cancelled.
- Background service: a new task chat whose thread was lost by a restart before its first turn is recreated automatically instead of failing with "Execution did not start".
- Background service: a failed or interrupted turn no longer leaves the project directory reserved ("project directory is unavailable") until the service restarts.
- Background service: your own Continue is always sent, even after the automatic continuation limit; an already answered limit never triggers another automatic continuation.

## 0.4.1 — 2026-10-21

- Background service: MCP task history from 0.3.x is imported even when older task chats lack the MCP marker; tasks whose chat is missing are kept as read-only entries instead of blocking the import with "data needs repair".
- Background service: the MCP button shows the green indicator when the window is connected to the service.
- Background service: storage locations that no longer exist are removed from the import list.

## 0.4.0 — 2026-10-21

- Experimental background service (`rundix.mcpService: "service"`): MCP tasks run in a per-user background process, so Claude Code can submit, wait for and continue Codex tasks with VS Code closed. Each task belongs to the project (Git root) of the Claude session that submitted it; other projects cannot list, read or continue it, and every VS Code window shows only its project's tasks and task chats. Off by default — window mode is unchanged.
- The service starts on demand, keeps a single instance per user, survives restarts without re-running work, waits for a usage-limit reset instead of failing, and runs Codex with an ephemeral credential store so your own Codex sign-in is never touched. Tasks from 0.3.x are imported into the service.
- Service task chats render Codex reports as readable text; continuations and answers to Codex questions go through the service.
- Connection companions can provide a background connection through a versioned, fail-closed provider interface; without one, service tasks report that action is required.
- Internal: session core and MCP task hosting no longer depend on the VS Code API.

## 0.3.1 — 2026-10-20

- Fixed: after an MCP task continued (for example once the companion connection switched accounts on a usage limit), the delivered continuation could stay in the chat's input box. The composer now tracks who owns a draft, clears text the extension placed there once it is delivered, and never removes what you typed yourself.
- MCP: continuations that were definitely not sent are kept on the task and returned by `get_task` (full text) and shown in the MCP panel; other tool replies carry only `unsentInputCount`. A queued continuation cancelled with `cancel_task` stays recoverable.
- Internal: the session core and MCP task hosting no longer depend on the VS Code API, in preparation for running MCP tasks with VS Code closed. Behaviour is unchanged.

## 0.3.0 — 2026-10-20

Reliability and automation release. Highlights:

- Claude Code ↔ Codex over MCP is fully automatic: `wait_task`/`wait_tasks` and a background `--wait` launcher instead of polling, Codex questions routed to the agent client, parallel tasks across projects, per-task model/effort (`list_models`), `close_task`, `reload_window`, configurable access mode and per-thread Codex config.
- Safer sending: a lost `turn/start` reply is reconciled instead of resent or released early; queued follow-ups are never replayed when delivery is uncertain; adding to the queue is transactional.
- Safer storage across VS Code windows: atomic leases (with a fallback for volumes without hard links) and locked record saves so drafts are not overwritten.
- Chat: quiz answers and queued-message edits survive panel reloads (secret answers are never stored); answers with unconfirmed delivery can be re-sent after checking the chat; the configured history scope is honoured and history keeps keyboard focus.
- Security and robustness: `rundix.cliPath` is read only from user settings; a pending browser sign-in holds the account lock with a clear message and a 5-minute limit; a hung companion no longer blocks switching connections; broken CLI installs are repaired; catalog paging is bounded.
- Packaging: the VSIX audit fails if a packaged script requires a module that is not packaged.

- MCP: task chats open in focus mode; task tab titles carry the task description (shown in the tab hover; use fixed tab sizing to keep tabs narrow); `close_task` closes the tab of a finished task so tabs do not pile up; `list_models` lets the client pick model and reasoning effort per task.
- MCP: `rundix.mcpThreadConfig` applies per-thread Codex config overrides to MCP task chats only, for example to disable helper MCP servers and plugins that keep a finished task's worktree in use on Windows.
- MCP: task turns address Codex as an automated agent client, so its questions go to Claude as blocking requests; asynchronous chat quizzes in MCP task chats are surfaced as `rundix/asyncQuestion` pending requests and answered through `continue_task`.
- MCP: tasks for different projects or worktrees run in parallel, up to `rundix.mcpMaxParallelTasks` (default 3); `wait_tasks` and `--wait <id1>,<id2>` wake the client on the first task that needs attention. The shared Codex app-server no longer pins a task's worktree folder on Windows.
- MCP: new user setting `rundix.mcpAccessMode` chooses the access mode of chats created by MCP tasks, including full access; workspace settings cannot change it. MCP task chats are titled `MCP · <task description>` instead of a generic name.
- MCP: `wait_task` blocks until a task needs attention, and the launcher's `--wait` mode lets Claude wait in the background and be notified on completion, so clients no longer poll `get_task`. Tasks carry a `revision`.
- MCP: Claude's configuration now points at a stable launcher copy in extension storage that survives Rundix updates; copy the configuration once more after updating from 0.2.2.
- MCP: errors carry a code and the next step (for example how to start the bridge); `list_tasks` returns compact summaries with state/directory filters and a cursor; `effort` is honoured without `model`.
- MCP reliability: replayed cancellations and failed approvals can no longer act on a later turn; a busy directory no longer stalls tasks for other directories; a stopped bridge never starts a pending turn; reports use only the task's own turn and flag incomplete evidence; directory leases cover the enclosing git worktree and are released even if the directory was deleted. `recoveryRequired` is reported only when no turn is executing.

- Add a visible MCP button to the chat toolbar. It opens the MCP controls in an editor tab, with inline Claude configuration and a copy button, without requiring the command palette.
- Add a bilingual MCP task panel with companion connection, task reports, chat navigation, continuation and cancellation. Explicit companion connection discovers installed companions and reuses the selected working provider.
- Add an opt-in local MCP bridge for Claude Code: asynchronous tasks, durable chat bindings and request deduplication, same-chat continuations, approval forwarding and cancellation.
- Reuse the selected companion's existing executor and limit preparation; protect local IPC and serialize directory changes across Rundix chats. See `docs/mcp.md` for setup and recovery limits.

## 0.2.2 — 2026-10-18

- Added a Microsoft Marketplace installation badge and a 29-second, seven-scene tour of a real VS Code window: native chat tabs, grouped history, split code/chat layout, follow-up queue, access modes and Russian questions in the light theme.
- Added version notes and feedback links. Microsoft Marketplace is the only distribution channel promoted in the documentation.
- Documentation and package presentation only; chat, history and connection behavior are unchanged.

Добавлены значок установки из Microsoft Marketplace, 29-секундный тур по настоящему окну VS Code с вкладками, историей, кодом рядом с чатом, очередью и вопросами в светлой теме, история изменений и ссылки для обратной связи. Работа чатов, истории и подключений не менялась.

## 0.2.1 — 2026-10-18

- Reworked the English and Russian descriptions around features, setup and settings.
- Added search keywords and a Marketplace category.
- Included the connection API v1 groundwork from 0.2.0: explicit companion selection, fail-closed sending when a selected provider is missing, and conflict-preserving import of legacy conversation metadata.

Обновлены описание на двух языках, поисковые теги и категория. Включён API подключения v1 из основы 0.2.0: явный выбор модуля, сохранение черновика при его недоступности и перенос метаданных прежних чатов без перезаписи конфликтов.

## 0.1.1 — 2026-10-18

- Initial Marketplace version of the independent Codex CLI interface: native chat tabs, images, queued follow-ups and local CLI sign-in.

Первый выпуск в Marketplace: независимый интерфейс Codex CLI с вкладками чатов, изображениями, очередью уточнений и текущим локальным входом CLI.

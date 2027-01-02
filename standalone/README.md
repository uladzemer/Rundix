# Rundix

[![Install from Microsoft Marketplace](https://raw.githubusercontent.com/uladzemer/Rundix/main/standalone/docs/branding/marketplace-badge.png)](https://marketplace.visualstudio.com/items?itemName=local-rundix-tools.rundix)

**English** · [Русский](#русский)

Work with the official Codex CLI in VS Code. Keep conversations in editor tabs, attach images and project files, and queue follow-ups while a task is running.

Rundix is an independent extension, not an official OpenAI product.

## Features

Use the globe in the chat title bar to open VS Code's integrated browser. Shift-click a web link in a reply to open it beside the chat. Neither action shares page contents with Rundix.

In a new interactive chat in a trusted workspace, ask for a **VS Code browser preview** of an HTTP or HTTPS address. When VS Code's browser tools are available, Rundix asks before opening a fresh agent-shared tab and returning page text and an optional screenshot to the model. Check the address before approving. Pages can redirect or contain private data. Close the tab when done.

Use **/browser** for diagnostics and workspace access. In a new chat, ask to open a public page, click a link, fill a non-sensitive field, select an option by label, scroll, take a screenshot or navigate history. List, select and close only tabs created in this chat. Access resets on disconnect, account change or revocation. Tabs remain open in VS Code. Inspect the exact text and image before sharing. Reject any private data. Pages with frames or detected credentials are blocked. Diagnostics check local Windows processes and CLI tool registration, not live control.

- **Organize conversations:** native editor tabs, history, groups, bookmarks and conversation branches.
- **Work with code:** streaming responses, Markdown, syntax highlighting and file changes.
- **Add context:** paste images, attach files and include selected code or IDE context.
- **Keep tasks moving:** edit and reorder queued follow-ups, steer a running task or send a queued task to a new tab.
- **Control each task:** choose a model, reasoning effort, access mode and Fast tier when supported by the CLI and account.
- **Stay informed:** answer questions in chat and check account usage limits.
- **Make it yours:** English and Russian UI, VS Code theme colors, chat width and motion settings.

Rundix can install and update the official CLI, or use an executable you choose in settings.

## See it in action

![Rundix full-window tour with native VS Code tabs, session history, split editor, queue and questions](https://raw.githubusercontent.com/uladzemer/Rundix/main/standalone/docs/screenshots/demo.gif)

A 29-second tour captured from a real VS Code window: three native chat tabs, grouped session history, code beside the chat, queued follow-ups, access modes, history search and Russian questions in the light theme. The content and transport are synthetic; no model request, real account or personal conversation is used.

| Native chat tabs and history | Code and chat side by side |
| --- | --- |
| ![Rundix workbench with three native chat tabs and grouped history](https://raw.githubusercontent.com/uladzemer/Rundix/main/standalone/docs/screenshots/workbench-overview.jpg) | ![Source code beside a Rundix chat in split editor groups](https://raw.githubusercontent.com/uladzemer/Rundix/main/standalone/docs/screenshots/workbench-split.jpg) |

## Get started

1. Install **Rundix** from the VS Code Extensions view.
2. Open the Command Palette and run **Rundix: New tab**.
3. If you already use Codex CLI, Rundix reuses its current sign-in. Otherwise, open `/account` → **Sign in through browser**, or run `codex login` in a terminal.
4. Choose a model and send your first message.

The CLI manages local sign-in and credential storage. Rundix does not read or copy credential files. Available models, Fast tiers and usage limits depend on your account and CLI version. After changing sign-in outside Rundix, use **Refresh status** in the account menu.

## Settings and optional features

Open **New session defaults** in the chat command menu to save a model, reasoning effort and access mode for new tabs in this project. **Full access** allows files and network outside the project without approval requests. Existing chats keep their own permissions. Select **Same as the current chat** to restore mode inheritance. For all projects, use the settings `rundix.newChatModel` (default `gpt-6.3-astra`), `rundix.newChatEffort` (default `medium`) and `rundix.newChatAccessMode` (default `workspace`). Project defaults and the chat a new one is opened from take precedence.

Find **Rundix** in VS Code Settings to change the language, chat width, context indicator, motion, CLI path, update channel and history scope.

Completion sounds, Telegram notifications and local Stop scripts are optional. Telegram is off until configured; when enabled, it sends the final answer to the chat you select. Stop scripts run with your user permissions. Experimental task preparation asks for explicit approval before execution.

Compatible companion extensions can add another connection. Select one through `/account` → **Connection settings**. If the selected companion is unavailable, Rundix preserves your draft and reports the error before sending.

If a visible ordinary chat ends with “Selected model is at capacity”, Rundix sends a continuation in the same thread after pauses of 60, 120 and 300 seconds, up to three attempts. Cancel from the error card or send your own message. Drafts, attachments and queued messages are preserved. Changing the account, connection, model or task settings cancels recovery; reloading the window does not restore pending attempts. MCP/service tasks and task preparation use their existing recovery behavior. Server capacity still determines when the model can respond.

Control Rundix from Claude Code through the optional [local MCP bridge](https://github.com/uladzemer/Rundix/blob/main/standalone/docs/mcp.md). Click **MCP** at the top of the chat to open its controls, tasks and copyable Claude configuration. VS Code must remain open and an installed companion connection must be selected.

### Claude Code and Codex working together

With the bridge running, Claude Code can hand coding tasks to Codex and supervise them without polling:

- `submit_task` opens a visible Codex chat for the task (titled `MCP · <task>`, in focus mode); `list_models` lets Claude pick model and reasoning effort per task.
- `wait_task` / `wait_tasks`, or the launcher's background `--wait` mode, wake Claude when a task finishes or needs a decision. Codex asks its questions to Claude, which answers with `continue_task`.
- Tasks for different projects or git worktrees run in parallel; `close_task` closes finished task tabs and `reload_window` applies an updated build.

Useful user settings (read only from your user settings, never from a repository):

- `rundix.mcpAccessMode` — access mode of task chats: `workspace` (default), `manual`, `auto` or `full` (no approval requests; Codex can change files and use the network outside the project).
- `rundix.mcpMaxParallelTasks` — how many tasks run at once (default 3).
- `rundix.mcpDefaultModel` and `rundix.mcpDefaultEffort` — model and reasoning effort for new MCP tasks. By default, Rundix prefers GPT-6.2 Sol at Medium when available. Choose them in the MCP panel under **Model for new tasks**, or in VS Code User Settings.
- `rundix.mcpThreadConfig` — Codex config overrides for task chats only, for example to disable browser or computer-use helpers that unattended tasks do not need and that keep task folders in use on Windows.
- `"workbench.editor.tabSizing": "fixed"` — keeps tabs narrow while hovering a task tab shows its description.
- `rundix.mcpService` — experimental: `"service"` runs MCP tasks in a per-user background service instead of a VS Code window. Tasks keep running with VS Code closed, and each project (Git root of the Claude session) sees only its own tasks; every window shows its project's tasks and chats. Requires an installed companion that provides a background connection; see [background service](https://github.com/uladzemer/Rundix/blob/main/standalone/docs/mcp.md).
  The MCP panel shows the running version and offers **Restart service** when supported. After an update, a capable service hands over to the registered newer version after 60 seconds of quiescence.

## What's new and feedback

See the [changelog](https://github.com/uladzemer/Rundix/blob/main/standalone/CHANGELOG.md) for version notes. Install and update through **Microsoft Marketplace**.

Found a bug or have an idea? [Open an issue](https://github.com/uladzemer/Rundix/issues). If Rundix helps you, a **Star** on the [GitHub repository](https://github.com/uladzemer/Rundix) is welcome.

### Local voice dictation

In a local VS Code window, select **RU** or **KK** beside Send and click the microphone. A live waveform replaces the composer buttons. Stop inserts speech at the selection in the original draft, so that you can review it. Send (or Enter) finishes the recording and sends the draft with what was said. If recognition fails, is interrupted, or you switch to another chat, nothing is sent and the text stays in the draft. The trash button or Esc cancels. Recording stops at ten minutes. Hiding or reloading the editor stops recording and appends the result to the original draft. Closing the tab or panel cancels recording. If recording is interrupted, Rundix keeps speech already recognized and shows a notice. Moving the chat to another window finishes the recording first. The RU/KK menu also has a replacement dictionary for misheard words (setting `rundix.dictationDictionary`).

Russian works offline with the bundled TinyASR model. Kazakh requires a one-time download (about 38 MB) from huggingface.co and its HTTPS CDN (*.huggingface.co or *.hf.co), after confirmation. Rundix verifies SHA-256 and stores the model locally. Set `rundix.dictationLanguage` for all projects. Supported platforms are Windows and macOS x64/arm64 and Linux x64.

Audio stays in memory on this computer. Dictation sends no audio or text to a server. Recognized text is saved like any other draft. On a fresh clone, run `node scripts/fetch-dictation-model.cjs` from `standalone/` before tests or packaging. This downloads and verifies the bundled Russian model. Then run `npm.cmd test`, `npm.cmd run test:browser` and `npm.cmd run package` from that directory.

## Русский

### Локальная диктовка

В локальном окне VS Code выберите **RU** или **KK** рядом с отправкой и нажмите на микрофон. Вместо кнопок появится живая волна голоса. «Стоп» вставит текст на место выделения в исходном черновике, чтобы его проверить. «Отправить» (или Enter) завершит запись и сразу отправит черновик вместе со сказанным. Если распознать не удалось, запись прервалась или вы перешли в другой чат, ничего не отправится, а текст останется в черновике. Корзина или Esc удаляет запись. Через десять минут запись остановится автоматически. При скрытии или перезагрузке редактора запись остановится, а текст добавится к исходному черновику. Закрытие вкладки или панели отменяет запись. Если запись прервётся, Rundix сохранит уже распознанную часть и покажет уведомление. Перед переносом чата в другое окно запись сначала завершится. В меню RU/KK есть словарь замен для неверно распознанных слов (настройка `rundix.dictationDictionary`).

Русская модель TinyASR входит в расширение. Для казахского языка Rundix после подтверждения скачает около 38 МБ с huggingface.co и его CDN (*.huggingface.co или *.hf.co), проверит SHA-256 и сохранит модель локально. Настройка `rundix.dictationLanguage` действует во всех проектах. Поддерживаются Windows и macOS x64/arm64 и Linux x64.

Звук обрабатывается в памяти компьютера. Диктовка не передаёт звук или текст на сервер. Распознанный текст сохраняется как обычный черновик.


Работайте с официальным Codex CLI прямо в VS Code. Открывайте чаты в отдельных вкладках редактора, добавляйте изображения и файлы проекта, ставьте уточнения в очередь во время выполнения задачи.

Rundix — независимое расширение, не официальный продукт OpenAI.

### Возможности

Кнопка с глобусом в заголовке чата открывает встроенный браузер VS Code. Чтобы открыть веб-ссылку из ответа рядом с чатом, нажмите её с зажатым Shift. Эти действия не передают содержимое страницы в Rundix.

В новом чате доверенного проекта попросите **показать страницу в браузере VS Code** и укажите адрес HTTP или HTTPS. Если инструменты браузера доступны, Rundix запросит подтверждение перед открытием новой вкладки и передачей модели текста страницы и, по запросу, снимка. Вкладка будет доступна агентам VS Code. Проверьте адрес перед подтверждением. Страница может перенаправить вас или содержать личные данные. После работы закройте вкладку.

В **/browser** доступны диагностика и отключение доступа для проекта. В новом чате можно попросить открыть публичную страницу, нажать ссылку, заполнить несекретное поле, выбрать пункт по названию, прокрутить страницу, получить снимок или перейти по истории. Список, переключение и закрытие доступны для вкладок, созданных в этом чате. При отключении, смене аккаунта или отзыве доступа привязка теряется. Сами вкладки остаются в VS Code. Проверьте текст и снимок перед передачей, отклоните отправку личных данных. Страницы с фреймами и обнаруженными секретами блокируются. Диагностика проверяет процессы Windows и регистрацию инструментов CLI. Для проверки управления нужна отдельная команда агенту.

- **Порядок в чатах:** вкладки редактора, история, группы, закладки и ветки разговоров.
- **Работа с кодом:** потоковые ответы, Markdown, подсветка синтаксиса и просмотр изменений файлов.
- **Контекст задачи:** вставка изображений, вложения, выделенный код и контекст IDE.
- **Очередь уточнений:** редактирование и перестановка задач, уточнения во время выполнения и отправка задачи в новую вкладку.
- **Управление задачей:** выбор модели, глубины рассуждения, режима доступа и Fast при поддержке CLI и аккаунтом.
- **Вопросы и лимиты:** ответы на вопросы прямо в чате и просмотр доступных квот.
- **Настройка интерфейса:** русский и английский языки, цвета темы VS Code, ширина чата и анимация.

Rundix может установить и обновлять официальный CLI или использовать исполняемый файл, выбранный в настройках.

### Начало работы

1. Установите **Rundix** из раздела расширений VS Code.
2. Откройте палитру команд и выполните **Rundix: Новая вкладка**.
3. Если вы уже вошли в Codex CLI, Rundix использует текущий вход. Иначе откройте `/account` → **Войти через браузер** или выполните `codex login` в терминале.
4. Выберите модель и отправьте первое сообщение.

Входом и хранением учётных данных управляет CLI. Rundix не читает и не копирует файлы авторизации. Доступные модели, Fast и лимиты зависят от аккаунта и версии CLI. После внешней смены входа нажмите **Обновить статус** в меню аккаунта.

### Настройки и дополнительные возможности

В меню команд чата откройте **Настройки новых сессий**, чтобы сохранить модель, глубину и режим доступа для новых вкладок этого проекта. **Полный доступ** разрешает файлы и сеть вне проекта без запросов подтверждения. Существующие чаты сохраняют свои разрешения. Выберите **Как в текущем чате**, чтобы вернуть наследование режима. Для всех проектов есть настройки `rundix.newChatModel` (по умолчанию `gpt-6.3-astra`), `rundix.newChatEffort` (`medium`) и `rundix.newChatAccessMode` (`workspace`). Настройки проекта и чат, из которого открыт новый, важнее.

В настройках VS Code найдите **Rundix**: там доступны язык, ширина чата, индикатор контекста, анимация, путь к CLI, канал обновлений и область истории.

Звуки завершения, Telegram и локальные Stop-скрипты включаются по желанию. Telegram выключен до настройки; после включения он отправляет итоговый ответ в выбранный чат. Stop-скрипты выполняются с вашими правами. Экспериментальная подготовка задачи запрашивает явное согласование перед выполнением.

Совместимый дополнительный модуль может предоставить другой способ подключения. Выберите его через `/account` → **Настройки подключения**. Если выбранный модуль недоступен, Rundix сохранит черновик и сообщит об ошибке до отправки.

Если открытый обычный чат завершился ошибкой «Selected model is at capacity», Rundix отправит продолжение в том же чате после пауз 60, 120 и 300 секунд — до трёх попыток. Отменить можно в карточке ошибки или отправкой своего сообщения. Черновик, вложения и очередь сохраняются. Смена аккаунта, подключения, модели или параметров задачи отменяет восстановление; после перезагрузки окна попытки не возобновляются. MCP-задачи, фоновый сервис и подготовка задания используют прежнее восстановление. Доступность модели по-прежнему зависит от сервера.

### Claude Code и Codex вместе

Через [локальный мост MCP](https://github.com/uladzemer/Rundix/blob/main/standalone/docs/mcp.md) Claude Code отдаёт Codex задачи и ведёт их без ручного опроса:

- `submit_task` открывает видимый чат Codex для задачи (заголовок `MCP · <задача>`, фокус-режим); `list_models` позволяет выбрать модель и глубину рассуждения под задачу.
- `wait_task` / `wait_tasks` или фоновый режим `--wait` будят Claude, когда задача завершилась или нужен выбор. Вопросы Codex приходят Claude, он отвечает через `continue_task`.
- Задачи разных проектов или git worktree идут параллельно; `close_task` закрывает вкладки завершённых задач, `reload_window` применяет обновлённую сборку.

Полезные пользовательские настройки (читаются только из ваших настроек, не из репозитория):

- `rundix.mcpAccessMode` — режим доступа чатов задач: `workspace` (по умолчанию), `manual`, `auto` или `full` (без запросов разрешений; Codex может менять файлы и пользоваться сетью вне проекта).
- `rundix.mcpMaxParallelTasks` — сколько задач выполняется одновременно (по умолчанию 3).
- `rundix.mcpDefaultModel` и `rundix.mcpDefaultEffort` — модель и глубина рассуждений для новых MCP-задач. По умолчанию Rundix предпочитает GPT-6.2 Sol с глубиной Medium, когда она доступна. Выберите их в MCP-панели в разделе **Модель для новых задач** или в пользовательских настройках VS Code.
- `rundix.mcpThreadConfig` — переопределения конфигурации Codex только для чатов задач, например отключение браузерных и computer-use помощников, которые не нужны автоматическим задачам и на Windows держат папки задач.
- `"workbench.editor.tabSizing": "fixed"` — вкладки остаются узкими, а при наведении на вкладку задачи видно её описание.
- `rundix.mcpService` — экспериментально: `"service"` выполняет MCP-задачи в фоновом сервисе пользователя, а не в окне VS Code. Задачи продолжаются при закрытом VS Code, и каждый проект (Git-корень сессии Claude) видит только свои задачи; каждое окно показывает задачи и чаты своего проекта. Нужно установленное дополнение, которое даёт фоновое подключение; см. [фоновый сервис](https://github.com/uladzemer/Rundix/blob/main/standalone/docs/mcp.md).
  MCP-панель показывает версию запущенного сервиса и предлагает **Перезапустить сервис**, если это поддерживается. После обновления сервис с поддержкой смены поколения уступает место зарегистрированной новой версии спустя 60 секунд покоя.

### Демонстрация и обратная связь

На 29-секундной демонстрации выше показано настоящее окно VS Code: три вкладки чатов, группы истории, код рядом с чатом, очередь уточнений, режимы доступа, поиск истории и вопросы на русском в светлой теме. Содержимое и транспорт синтетические: реальные чаты, аккаунты и модельные запросы не используются.

Установка и обновления — через **Microsoft Marketplace**. Изменения версий описаны в [истории изменений](https://github.com/uladzemer/Rundix/blob/main/standalone/CHANGELOG.md). Об ошибках и идеях можно рассказать в [Issues](https://github.com/uladzemer/Rundix/issues); поддержать проект — кнопкой **Star** в [репозитории](https://github.com/uladzemer/Rundix).

---

License / Лицензия: [MIT](https://github.com/uladzemer/Rundix/blob/main/LICENSE). Third-party notices / Лицензии библиотек: [THIRD_PARTY_NOTICES.txt](https://github.com/uladzemer/Rundix/blob/main/standalone/THIRD_PARTY_NOTICES.txt).

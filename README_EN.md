# Agy Bot

```sh
agy plugin install https://github.com/hinson0/agy-bot
```

[中文](README.md) · [MIT license](LICENSE) · [Antigravity plugin guide](https://antigravity.google/docs/plugins/)

Keep a persistent bot for each kind of work in Antigravity. Each bot has its own persona, private memory, skills and scheduled routines. Invite a bot into a regular chat for one turn or reference another conversation from the workspace.

You need **Node.js 24+** and a signed-in local `agy` CLI. To use Codex, install and sign in to `codex` as well. The plugin uses Node.js built-ins and the host's `sidecar_sdk`. It needs no external npm dependencies or frontend build step.

![Two entry points, two-way mentions, local engines and routine pre-checks](docs/images/overview-en.svg)

## First run

1. Enable the plugin and open **Agy Bot** in the auxiliary pane or sidebar. Both views share the same data. On first launch, the plugin creates a read-only example bot named 巡检助手.
2. Click the engine and permission controls at the bottom right of the composer to choose the engine (with vertical filtering), model, reasoning effort, and directory permissions; the bottom left provides quick `@` mention and skill shortcuts. Switching engines resets the model and effort to their defaults and permissions to read-only.
3. Open bot details at the top right (or press **⌘/Ctrl + ⇧ + I**) to pick from 100 mascot icons with a shared purple-blue gradient (10 categories, keyword search, and a random picker) and set a default working directory (leave blank to use the bot's own `workspace/`). Wide views allow collapsing the left rail and remember the right panel state; narrow views switch bots from the top bar and start with the drawer closed. Press **⌘/Ctrl + K** anytime to search and switch bots.
4. Define responsibilities and limits under 人设 (Persona), save facts under 记忆 (Memory), and create and mount skills under 技能 (Skills). All bots share the global user profile.
5. Press Enter to send or Shift + Enter for a new line. Use 停止 (Stop) to interrupt a turn. Changing the engine or working directory switches the external session.

Idle bots show no status dot; a pulse appears only while running. When a chat or relay reply finishes with no visible workspace viewing that bot, the bot list shows an unread count, which clears automatically when you open that conversation.

| Action | Result |
| --- | --- |
| Mention `@ci-bot`, `@巡检助手` or `@rules/bot-ci-bot.md` in regular chat | The bot uses the current chat directory for one guest reply. The original agent resumes on the next turn. |
| Type `@` in the workspace and select another bot or chat | The current bot analyzes recent messages. The default read-only mode leaves the target idle. |
| Switch the chip to 读完传话 (Read and relay) and send | Preview the target's latest message, relay the composer text and see a receipt. Relays stop after one hop. If the host API is unavailable, the offline outbox retains the message for the regular chat. This version does not retry automatically. |

## Edit bot files

Open bot settings at the top right and select 文件 (Files). Expand a folder and click a file to open an editor tab beside the conversation. Refresh the tree to see files added elsewhere. Set an existing absolute working directory under 详情 (Details) to browse an external project. Leaving it blank shows only the bot home.

- Click 保存 (Save) or press ⌘/Ctrl + S. A dot marks an unsaved tab. Closing it asks for confirmation. Each bot keeps its own tabs and drafts in page memory. Save before reloading.
- Persona and bot configuration changes sync to the host. Memory edits update the search index. Schedule changes take effect on the next scheduler check. If another window changed a file, copy your draft before reopening the file to compare.
- The editor supports existing UTF-8 text files up to 512 KB. Folders load on demand, up to 24 levels and 512 entries per folder. The tree skips symbolic links, locks, temporary files, `.git` and `node_modules`. Filesystem roots, your home directory and paths overlapping bot data cannot be mounted.

## Message queue

Keep sending while a bot is busy. Each bot has its own queue above the composer. The next message runs when the current turn finishes, fails or is stopped. Restarting the workspace resumes pending messages.

- **编辑 (Edit)** changes the text or removes references. Press Enter to save, Shift + Enter for a new line, or Esc to cancel. References are read at delivery time.
- **移除 (Remove)** deletes only the selected message. **停止 (Stop)** ends only the current turn.
- **加塞 (Steer)** gives the selected message priority and keeps the others in order. Wait for a running routine or memory tidy-up to finish before steering. Any partial reply stays in the conversation.

## Tidy up private memory

Open 详情 → 记忆 (Details → Memory). New and existing bots default to a nightly tidy-up at 03:00 local time. You can switch to Mondays, change the time or turn off the schedule. After sleep, the workspace catches up on the most recent missed run once the bot is idle. 立即整理 (Tidy now) also works with scheduling off.

- With no new conversation, the bot makes no model call. Otherwise, its engine processes new messages and the current `MEMORY.md` in a separate read-only session. Messages sent during tidy-up go into the message queue.
- Each run processes up to 60 messages within a 48,000-character prompt budget including existing memory. Remaining messages wait for the next run. If one message exceeds the whole batch's available space, only its beginning is processed. The original chat stays intact.
- Open 文件 (Files) to see the updated `MEMORY.md` and retired entries in `memory/archive.md`. The receipt in the conversation does not increase the unread count. Select 查看 / 撤销 (View / Undo) to see the summary and restore both files. Undo stops if either file has changed.
- Undo runs in reverse order, starting with the latest. This restores the previous message position so the next manual or scheduled run can process those messages again.

## Call the engine only when needed

Open 定时 → 新建计划 (Routines → New routine). To check a trusted Git workspace every 15 minutes on weekdays, set it as the bot's working directory and use the following settings.

| Field | Example |
| --- | --- |
| Cron | `*/15 * * * 1-5` |
| Time zone | `Asia/Shanghai` |
| Pre-check command | `git status --porcelain` |
| Trigger | 输出变化 (Output changed) |
| Prompt | Summarize changes and items to verify. Keep the review read-only. |

Save the routine and click 立即运行 (Run now). The first output wakes the bot. If the workspace status stays the same, run it again and check 历史 (History). The second run should show a skip with **zero engine calls**. Enable the schedule when ready. Manual runs also use the pre-check unless you bypass it for that run.

- **Output changed** compares SHA-256 hashes of stdout. After a zero exit code, the first output and later changes trigger a turn. A nonzero exit records a failure and skips the engine. The baseline updates after a successful reply is archived. Legacy string commands use this mode.
- **Nonzero exit** triggers a turn only when the command exits normally with a nonzero code. Timeouts and missing commands count as failures. An empty command runs the engine directly.
- Five-field Cron supports wildcards, steps, ranges and comma-separated lists. Sunday is 0 or 7. Prefix the expression with `CRON_TZ=UTC` to override the time zone field. Automatic triggers are at least 60 seconds apart. Overlapping runs of one routine are skipped and logged. The Sidecar must be running. Missed slots are not replayed.
- **Pre-checks run as your local user, outside the engine sandbox.** Use trusted, lightweight, read-only commands. Quoted arguments are supported. There is no implicit shell or pipe expansion. The default timeout is 15 seconds, with a maximum of 60 seconds and a 1 MiB output limit.
- Replies go to the bot's main thread. Both successful and failed routines raise an alert even while you are viewing the bot. Click the unread count or select the bot again to mark it read. Regular chats show a workspace link and up to three reminders per turn. Remaining reminders stay pending for later turns.
- An optional webhook sends a one-way JSON POST with bot and routine IDs, names, status, a redacted summary and a timestamp. Use HTTP(S) without embedded credentials, preferably HTTPS. Delivery times out after 10 seconds and does not follow redirects. History records delivery failures separately from the routine result.
- Webhooks reject loopback, link-local and common cloud metadata addresses such as `169.254.169.254` and `metadata.google.internal` by default. This check covers the host in the URL only. It does not inspect DNS results. Isolated tests can explicitly set `allowLoopbackWebhook: true` to allow `http://127.0.0.1` on ports 1024 and above. The workspace does not expose this option.

## Automatic update checks & one-click upgrade

The bottom of the left rail displays the current plugin version (and mirrors a compact trigger in the top bar when the rail is collapsed or in narrow views). By default, Agy Bot checks the latest GitHub Release of `hinson0/agy-bot` after startup and every 6 hours, highlighting the entry when a newer semantic version is available without touching bot unread counts or chat history.

- Background checks fail silently when offline, rate-limited, or before any Release is published; clicking 重新检查 (Check now) in the dialog shows readable feedback.
- The update dialog shows Release notes, an auto-check toggle, and a skip-this-version action (which re-alerts when a newer release arrives); on failure it displays the error and a copy-command button.
- Before applying an update, the workspace checks for active tasks (running turns, routines, memory tidy-ups, in-flight relays, or non-empty queues) and local source installs (worktrees, feature branches, unpushed commits, or non-official remotes), requiring explicit confirmation when either applies.
- A detached updater process outside the Sidecar lifecycle runs disable, reinstall from the official repository, and re-enable (falling back to re-enabling on install failure and recording the error), while the UI polls and reloads automatically once ready.

## Data and permissions

| Location or interface | Access |
| --- | --- |
| `${PLUGIN_DATA}` | Reads and writes `USER.md`, `bots/<id>/`, `memory.sqlite`, SQLite journals, and `plugin-update-result.json`. Stores settings, memory indexes, tidy-up snapshots, messages, run history, reminders, the message queue, the offline outbox, and plugin update state. Falls back to `~/.gemini/antigravity/plugin_data/agy-bot`. |
| `api.github.com` | Performs read-only checks against the latest `hinson0/agy-bot` GitHub Release every 6 hours by default; can be disabled at any time in the update dialog. |
| `${PLUGIN_ROOT}` | Syncs managed `rules/bot-*.md` and `agents/bot-*.md` files with bot descriptions and persona summaries. The default installation directory is `~/.gemini/config/plugins/agy-bot`. |
| `~/.gemini/antigravity/brain` | Mention suggestions read the 100 most recent candidate `transcript.jsonl` files, skipping internal chats and logs without a complete user message in the first 64 KiB. Use `AGY_BOT_BRAIN_DIRS` to override the directory list. Separate paths with a colon on macOS/Linux or a semicolon on Windows. Only an explicit relay uses the host API to wake a regular chat. |
| Local CLIs and working directories | Reuses existing logins. The selected engine receives the bot context, referenced excerpts and messages. Choose read-only, workspace-write or full access. Full access relaxes engine restrictions. |

Synced subagents set `commandExecutionPolicy` according to the bot's permissions. The mappings are `read-only` → `off`, `workspace-write` → `sandbox` and `full-access` → `auto`. The workspace sets `AGY_BOT_INTERNAL=1` for engine subprocesses so the hook skips guest replies and leaves reminders pending. Leave this variable unset for regular chats.

Use `GET /api/bots/:botId/queue` to list pending messages, `PATCH` or `DELETE /api/bots/:botId/queue/:id` to edit or remove a message, and `POST /api/bots/:botId/queue/:id/steer` to prioritize one. Each workspace reuses a single focus-switchable SSE stream (`GET /api/stream` with `PUT /api/stream/focus` and `POST /api/stream/close`, capped at 3 active connections with FIFO eviction) to deliver turn deltas, `queue` updates, cross-bot unread summaries, and global `plugin-update` events.

Use `GET /api/outbox` to inspect offline relays and `DELETE /api/outbox/:id` to remove one. Deleting a bot also clears its associated entries. If the host exits successfully but returns an unreadable receipt, verify delivery before retrying. The plugin does not queue a duplicate.

The workspace listens on loopback only. The plugin does not ask for or store sign-in keys. It masks common credentials before storing messages and memory. Redaction cannot catch every secret. Keep secrets out of messages, personas, commands and webhook URLs. Check that summaries are safe to share before enabling delivery.

## Local development

```sh
git clone https://github.com/hinson0/agy-bot
cd agy-bot
npm test
agy plugin validate . --strict
agy plugin install .
```

Make sure you edit the copy the host loads. If installation copied the files, update the installed copy first. Press **⌘+R** to refresh the workspace after frontend changes. Disable and re-enable the plugin to restart the Sidecar after backend changes. Tests use temporary data and stub engines.

## Complete removal

1. Disable the plugin. Back up any plugin data, bot workspaces and queued messages you need. Note the actual `PLUGIN_DATA` and `PLUGIN_ROOT` directories.
2. Run `agy plugin uninstall agy-bot` and verify removal with `agy plugin list`.
3. For a full cleanup, delete any remaining plugin data and installation directories after checking that they belong exclusively to Agy Bot. In a shared installation directory, remove only generated files marked `agy-bot:managed`. Keep external workspaces, host chat logs and CLI login settings. Removal cannot retract delivered messages or webhooks.

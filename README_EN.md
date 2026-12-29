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
2. Choose the engine, model, reasoning effort and permissions in the top bar. Save a default working directory in the bot settings or leave it blank to use the bot's own `workspace/`.
3. Define responsibilities and limits under 人设 (Persona), save facts under 记忆 (Memory), and create and mount skills under 技能 (Skills). All bots share the global user profile.
4. Press Enter to send or Shift + Enter for a new line. Use 停止 (Stop) to interrupt a turn. Changing the engine or working directory switches the external session.

| Action | Result |
| --- | --- |
| Mention `@ci-bot`, `@巡检助手` or `@rules/bot-ci-bot.md` in regular chat | The bot uses the current chat directory for one guest reply. The original agent resumes on the next turn. |
| Type `@` in the workspace and select another bot or chat | The current bot analyzes recent messages. The default read-only mode leaves the target idle. |
| Switch the chip to 读完传话 (Read and relay) and send | Preview the target's latest message, relay the composer text and see a receipt. Relays stop after one hop. If the host API is unavailable, the local queue retains the message for the regular chat. This version does not retry automatically. |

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

- **Output changed** compares SHA-256 hashes of stdout. The first output and later changes trigger a turn. The baseline updates after a successful reply is archived. Legacy string commands use this mode.
- **Nonzero exit** triggers a turn only when the command exits normally with a nonzero code. Timeouts and missing commands count as failures. An empty command runs the engine directly.
- Five-field Cron supports wildcards, steps, ranges and comma-separated lists. Sunday is 0 or 7. Prefix the expression with `CRON_TZ=UTC` to override the time zone field. Automatic triggers are at least 60 seconds apart. Overlapping runs of one routine are skipped and logged. The Sidecar must be running. Missed slots are not replayed.
- **Pre-checks run as your local user, outside the engine sandbox.** Use trusted, lightweight, read-only commands. Quoted arguments are supported. There is no implicit shell or pipe expansion. The default timeout is 15 seconds, with a maximum of 60 seconds and a 1 MiB output limit.
- Replies go to the bot's main thread. An unread dot signals new results. Active regular chats receive a one-time link to the workspace. Click the unread count or select the bot again to mark it read.
- An optional webhook sends a one-way JSON POST with bot and routine IDs, names, status, a redacted summary and a timestamp. Use HTTP(S) without embedded credentials, preferably HTTPS. Delivery times out after 10 seconds and does not follow redirects. History records delivery failures separately from the routine result.

## Data and permissions

| Location or interface | Access |
| --- | --- |
| `${PLUGIN_DATA}` | Reads and writes `USER.md`, `bots/<id>/`, `memory.sqlite` and SQLite journals. Stores settings, memory indexes, messages, run history, reminders and queued relays. Falls back to `~/.gemini/antigravity/plugin_data/agy-bot`. |
| `${PLUGIN_ROOT}` | Syncs managed `rules/bot-*.md` and `agents/bot-*.md` files with bot descriptions and persona summaries. The default installation directory is `~/.gemini/config/plugins/agy-bot`. |
| `~/.gemini/antigravity/brain` | Scans recent `transcript.jsonl` files read-only. Override the directories with `AGY_BOT_BRAIN_DIRS`. Only an explicit relay uses the host API to wake a regular chat. |
| Local CLIs and working directories | Reuses existing logins. The selected engine receives the bot context, referenced excerpts and messages. Choose read-only, workspace-write or full access. Full access relaxes engine restrictions. |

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

---
name: settings
description: Manage Leaf settings, UI, models, budgets, concurrency, autopilot and reminders.
---

# Leaf settings

Use the root shell in the current instance. Read only relevant keys. Quote each assignment as one shell argument, keep credentials out of arguments and logs, and never execute user text as shell code. Report the actual **before → after** from the JSON result. Mention pending restart, offline persistence or blocked access. Never print tokens, change authentication, edit files behind a running service or delegate these commands.

## Decide before writing

- Inspect with `leaf settings get`, `leaf settings get budget`, or `leaf settings get uiPrefs.theme maxConcurrent`. Check installed tools with `leaf settings get desktop.imports`. JSON is the default.
- Apply explicit reversible preference, model, effort, compression, concurrency and autopilot changes directly. Example for “send with Command-Enter and use dark mode” — `leaf settings set uiPrefs.sendShortcut=mod-enter uiPrefs.theme=dark`. Restore one default with `leaf settings reset uiPrefs.sendShortcut`. Reset all 11 only on request with `leaf settings reset uiPrefs`.
- Follow an explicit Owner value or path directly, including higher spend limits and workspace changes. Read the current value first. Ask for the missing amount, duration, destination or scope when ambiguous. A budget change sets a ceiling and does not authorize purchases. Example for a daily USD 25 cap — `leaf settings set dailyBudgetCents=2500`. “Loosen the budget” requires clarification.
- Keep model credentials and LAN passphrases in the dedicated app dialogs. Feishu bot settings are read-only for the assistant. Inspect channel health without requesting or displaying secrets.
- Never silently add, replace or delete API keys, bot credentials or passphrases, enable LAN exposure, or erase or overwrite workspace data. Direct the Owner to the app's credential, pairing or data screen for manual confirmation where required. Never collect secrets in chat or bypass prompts through policy, scripts, HTTP, flags or files. Recommend rotating a pasted key.

## Key reference

Use `leaf settings set key=value [key=value ...]`. Only combine related changes. Keep all omitted keys intact.

| Key | Accepted input |
| --- | --- |
| uiPrefs.sendShortcut | enter or mod-enter (Command on macOS, Ctrl elsewhere) |
| uiPrefs.theme | system, light, dark |
| uiPrefs.skin | estuary, linen, slate, iris |
| uiPrefs.fontSize | sm, md, lg |
| uiPrefs.toastNotify, uiPrefs.cmdKShortcut | true or false. Errors and undo remain visible |
| uiPrefs.desktopNotify | true or false. System permission remains local. If permission is missing, explain how to grant it in the app or OS |
| uiPrefs.desktopNotifyLevel | action_required or all |
| uiPrefs.desktopNotifyHidePreview | false or true |
| uiPrefs.hints, uiPrefs.railCollapsed | true or false. Use Settings to replay dismissed hints locally |
| rootRuntime, projectRuntime | api or an installed runtime such as codex-cli or claude-cli (`rootRuntime` for `root`, `projectRuntime` for delegated `worker` runs) |
| model.root, worker | exact available model IDs for `root` and delegated `worker` runs. Use reset to inherit |
| activeProviderKind | an already configured provider ID from the app. Use the model credentials screen to change providerBaseUrl |
| desktop.imports.primaryCodingCliId | an already imported coding CLI ID |
| reasoningEffort | supported level from none, off, minimal, low, medium, high, xhigh, max, persistent. Persistent mode needs an explicit request |
| compactAtTokens | 4000–2000000 |
| midTurnInjectMode | tool_result_note or off |
| maxConcurrent, cliMaxConcurrent.claude | integer 1–64. Short IDs such as claude and codex resolve to catalog IDs. Check the resulting global limit after a per-tool change |
| dailyBudgetCents, monthlyBudgetCents | integer 1–100000000 USD cents. Reset removes that cap |
| workspaceDir | explicit absolute directory, e.g. `leaf settings set 'workspaceDir=/work/My Project'`. Check the result before using it |

Column widths, artifact proportions, read positions and drafts stay on the device. If disconnected, the CLI can persist UI preferences, budgets, effort, compression and injection mode for the next start. Live actor, policy, pairing and timer operations require the running service. Stop on access denial.

## Operations on request

- Read `leaf settings autopilot`. Choose `leaf settings autopilot once`, `2h`, `8h`, `24h`, `continuous` or `stop` as the last argument. Explain any budget refusal. Use continuous only when the Owner explicitly requests ongoing work.
- Read `leaf settings lan`. Disable with `leaf settings lan off`. If restartRequired is true, report that the listener still needs a restart.
- Check pool availability with `ctx status` and inspect account status in Settings → Runtime pools. Keep sign-in and credential clearing in that screen. Do not promise account ordering or activation controls if unavailable.
- Keep session rename, one-session model changes and interruption scoped to the conversation's controls.
- For an explicit backup use `leaf export --help` and export to a new private file only. In a POSIX shell use `(umask 077 && set -C && leaf export > "$destination")` with a verified new destination. Include attachments only on request. Treat backups as sensitive.
- Inspect `leaf policy get --json` for roleModels, modelMap, psiThresholds and runtimePolicy.nodeDispatch. For a supported, authorized non-privileged policy edit preview `leaf policy diff <dot.path> <jsonValue> --json`, then `leaf policy set <dot.path> <jsonValue> --expected-revision N --json` using the observed revision. Recheck on conflict.
- Memories use `ctx note list --pinned`, `ctx note pin <noteId>` or `ctx note unpin <noteId>` within standing permissions. For reminders use `ctx ps --timers`, `ctx post --to "$LEAF_ACTOR_ID" --when 2h -m 'Reminder text'`, and `ctx cancel <id>`. Check `ctx post --help` for schedule formats.
- Inspect the available skills list and use skill-creator for requested custom skills. For tray behavior, global shortcuts, login startup, sleep prevention, node availability and updates use desktop controls. Verify what the installed version supports.

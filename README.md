# token-status

A Claude Code mod that reports token usage as it happens and logs it per prompt and per subagent.

## What it does

**Live status line.** After every model request, from the main agent or a subagent, it prints a dim transcript line:

```
[09:23:29] main · thinking~ + tool:Agent + tool:Bash  in 2 | cache r 39,481 w 0 | out 196 | total 39,679
[09:23:32] agent:general-purpose · thinking~ + tool:SubagentHandback  in 2 | cache r 18,317 w 8,298 | out 242 | total 26,859
```

- Who made the request: `main`, or `agent:<type>`.
- What the request produced: `text`, `tool:<Name>` for each tool call, and `thinking~`.
- Tokens: input, cache read, cache write, output, and total (the sum of all four).

Claude Code reports usage once per model request, so each line covers the whole request. Thinking blocks aren't exposed to mods. `thinking~` is inferred: it appears when the output tokens clearly exceed what the visible text and tool inputs account for.

**Session log.** When a session ends (exit, `/clear`, `/resume`, `/branch`), the mod writes `<project>/.claude/token-status/<YYYYMMDD-HHMMSS>_<session-id>.json`. The log contains:

- `totals`: request count and token totals for the whole session.
- `prompts[]`: one entry per user prompt. Each entry has the prompt text, its `start` time (when it was submitted) and `end` time (when its last token was used, counting its subagents). It also has the prompt's own `usage`, a `subagent_usage`, a `total_usage`, and the IDs of the subagents it started. Turns caused by subagent hand-backs or task notifications count toward the prompt that started them.
- `subagents[]`: one entry per subagent, with its type, description, background flag, parent `prompt_index`, models, `start` and `end` times, request count and `usage`.

Timestamps are local ISO-8601 with the UTC offset.

Run `/token-log` to write the log at any point mid-session and see the running totals.

Consider adding `.claude/token-status/` to the `.gitignore` of projects where you use this mod.

## Development

```bash
claude --plugin-dir /path/to/token-status   # load with hot reload
claude plugin validate /path/to/token-status
```

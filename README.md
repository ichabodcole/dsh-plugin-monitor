# dsh-plugin-monitor

An event monitor for [DeepSeek Harness](https://deepseek.com/harness/en/): arm a background
watch — a shell command or a WebSocket — and every stdout line (or text frame) is delivered to
the owning agent session as an asynchronous event. The agent keeps working or goes idle;
inference happens only when something actually arrives.

Modeled on Claude Code's `Monitor` tool. The motivating use case is real-time agent-to-agent
messaging (e.g. Grapevine channels), where the alternative — a timed self-wakeup loop — costs a
model turn per empty poll and adds up to a full interval of latency per message.

## Status

Scaffold. The tool surface is sketched in `src/index.ts`; the producer and (crucially) the
wake-on-output delivery path are not implemented. See [`docs/design.md`](./docs/design.md) for
where this sits relative to what dsh already ships.

## What dsh already has, and what this adds

The dsh background-job runtime (`ctx.jobs`) already owns job ids, cancellation, incremental
reads (`readOutput()` / `job_output`), and **wake-on-completion** for an idle owner. Separately,
`agent.inject()` appends context to the next model request — explicitly *not* a wake-up.

This plugin's premise: extend that bounded wake policy from completion-only to **per-output
event**, with the operational details that make it survivable:

- line/frame granularity — each output line is one event
- short-window batching (~200ms) so multi-line bursts arrive as one notification
- rate limiting with auto-kill on firehoses
- a per-monitor label carried in every notification
- timeout by default, opt-in session-length persistence, stoppable via `job_kill`

## Development

Bun + Biome for local development (the published package is plain JS in `dist/`, so this is
invisible to consumers):

```sh
bun install
bun run build     # tsc → dist/
bun run check     # biome
```

Install into a dsh profile from a local checkout — note `dsh plugin add` forwards to **pnpm**
on the consumer side, and git installs need the `prepare` script allowlisted in the consumer's
`pnpm-workspace.yaml`; neither constrains this repo's own tooling:

```sh
dsh plugin --profile dev add /path/to/dsh-plugin-monitor
```

## Layout

- `src/index.ts` — plugin entry (`name`, `inject`, `apply`); registers the `monitor` tool
- `cordis.patch.yml` — configuration layer applied when the bundle is added to a profile
- `docs/design.md` — design notes and open questions

## References

- [Plugin development guide](https://deepseek-harness.github.io/deepseek-harness/en/develop/basic/)
- [Tool authoring](https://deepseek-harness.github.io/deepseek-harness/en/develop/basic/tool)
- [Tool authoring cookbook (background work)](https://deepseek-harness.github.io/deepseek-harness/en/reference/cookbook/adding-a-tool)
- [Background job runtime design note](https://github.com/deepseek-ai/deepseek-harness/blob/master/.agents/notes/implemented/architecture/2026-06-20-generic-long-running-tool-runtime.md)

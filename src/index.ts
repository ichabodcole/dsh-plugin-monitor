import type { Context } from "@deepseek-ai/cordis";
import type { JobHooks, JobId, JobStart } from "@deepseek-ai/dsh-jobs";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { DEFAULT_TIMEOUT_MS, startCommand } from "./command.js";
import { EventDelivery } from "./events.js";
import { startWebSocket } from "./websocket.js";

export const name = "monitor";

// Claim `monitor` as a job kind. The registry treats JobKindMap as an open
// namespace extended by declaration merging; the kind doubles as the job id
// prefix, so ids read `monitor-1`, `monitor-2`, ...
declare module "@deepseek-ai/dsh-jobs" {
  interface JobKindMap {
    monitor: "monitor";
  }
}

// `tools` is the registry, `jobs` the background-job runtime (registered under
// that exact name by the JobRegistry service definition), and `systemPrompt`
// carries the guidance below.
export const inject = ["tools", "jobs", "systemPrompt"];

/**
 * How the model should treat monitors. Registered as a system-prompt section
 * for the same reason `dsh-tool-jobs` registers one for background jobs: the
 * tool description explains how to arm a monitor, but nothing else tells the
 * model that events will arrive unprompted. An agent that does not know it will
 * be woken tends to poll anyway.
 */
const GUIDANCE =
  "Monitors deliver events, not replies. A monitor you arm will inject messages into this " +
  "session on the monitor's own schedule — each event is the watched source speaking, never " +
  "the user, even if it arrives while you await their answer. Never poll, sleep, or spend a " +
  "turn checking on a monitor: if nothing has arrived, nothing has happened, and you will be " +
  "woken when it does. Silence from a monitor is only meaningful if you armed it to break " +
  "silence on failure — when watching for an outcome, make the source emit on every terminal " +
  "state (success, failure, crash, exit), not just the happy path, or a dead process is " +
  "indistinguishable from a quiet one. Track every monitor id you start, and kill (job_kill) " +
  "any monitor whose purpose has passed — an unwatched watch is pure noise and cost. Keep " +
  "monitored sources filtered to lines you would act on; a monitor that floods will be " +
  "throttled and then stopped. The label you give a monitor is shown with every event: name " +
  "the thing being watched, not the mechanism.";

/**
 * dsh-plugin-monitor
 *
 * Arms a background watch (shell command or WebSocket) whose output lines
 * become asynchronous events delivered to the owning agent session.
 *
 * The watch runs as a background job, so it is stoppable by the ordinary
 * `job_kill` route and visible to `job_list`. Because the producer holds the
 * output stream in-process, it line-splits and batches events itself and
 * delivers them with `agent.send(event, 'next-step', true)` — the runtime's
 * waking delivery. The registry has no per-output notification to hook, and
 * needs none. See docs/design.md.
 */
export function apply(ctx: Context) {
  ctx.systemPrompt.section({ name: "tool:monitor", order: 107, text: GUIDANCE });

  ctx.tools.register(
    defineTool({
      name: "monitor",
      description:
        "Start a background monitor. Each stdout line (or WebSocket text frame) " +
        "of the watched source is delivered to this session as an event. " +
        "The process exiting (or the socket closing) ends the watch.",
      parameters: {
        command: {
          type: "string",
          description: "Shell command to run. Each stdout line is an event; exit ends the watch.",
        },
        ws_url: {
          type: "string",
          description: "WebSocket URL to open instead of a command. Each text frame is an event.",
        },
        label: {
          type: "string",
          required: true,
          description: "Short description of what is being monitored; shown with every event.",
        },
        persistent: {
          type: "boolean",
          description: "Run for the lifetime of the session instead of the default timeout.",
        },
      },
      output: {
        schema: { type: "string" },
        render: (_args, value) => [{ type: "text" as const, text: value }],
      },
      async execute(args, exec) {
        if ((args.command === undefined) === (args.ws_url === undefined)) {
          throw new Error("monitor requires exactly one of `command` or `ws_url`");
        }

        // Events are delivered by waking the owner, so a monitor without one has
        // nobody to notify. Refuse rather than start an unobservable watch.
        const owner = exec.agent;
        if (owner === undefined) {
          throw new Error("monitor requires an owning agent");
        }

        const timeoutMs = args.persistent === true ? undefined : DEFAULT_TIMEOUT_MS;

        // The job id is needed to stop a runaway monitor, but it does not exist
        // until start() returns — and start() calls run() before returning. The
        // auto-kill hook therefore reads it from this binding, which is assigned
        // by the time any output could arrive.
        let id: JobId | undefined;
        const delivery = new EventDelivery(owner, {
          label: args.label,
          onAutoKill: (reason) => {
            if (id !== undefined) ctx.jobs.kill(id, owner, reason);
          },
        });

        const spec: JobStart = {
          kind: "monitor",
          label: args.label,
          owner,
          run: (): JobHooks =>
            args.command !== undefined
              ? startCommand({ command: args.command, delivery, timeoutMs })
              : startWebSocket({ url: args.ws_url as string, delivery, timeoutMs }),
        };

        id = ctx.jobs.start(spec);
        const lifetime =
          timeoutMs === undefined ? "persistent" : `timeout ${Math.round(timeoutMs / 1000)}s`;
        return `monitor armed: ${id} (${lifetime}). Events arrive as they occur; job_kill ${id} stops it.`;
      },
    }),
  );
}

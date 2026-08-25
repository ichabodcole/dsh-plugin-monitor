import type { ToolDefinition } from "@deepseek-ai/dsh-tools";
import { defineTool } from "@deepseek-ai/dsh-tools";

export const name = "monitor";

// Minimal view of the harness context this plugin touches. The jobs surface
// follows the background-job runtime's producer contract; replace with the
// real exported types once we depend on the jobs package directly.
interface MonitorPluginContext {
  tools: { register(tool: ToolDefinition): void };
  jobs: {
    start(spec: {
      kind: string;
      label: string;
      owner: unknown;
      run(): unknown;
    }): Promise<{ id?: string }>;
  };
}

// `tools` gives us the registry; `jobs` is the background-job runtime
// (ctx.jobs.start with a producer supplying cancel/done/readOutput).
export const inject = ["tools", "jobs"];

/**
 * dsh-plugin-monitor
 *
 * Arms a background watch (shell command or WebSocket) whose output lines
 * become asynchronous events delivered to the owning agent session.
 *
 * Builds on the dsh background-job runtime: the watch runs as a job whose
 * producer streams line-delimited output via readOutput(). The open design
 * question this plugin exists to explore: dsh wakes an idle owner on job
 * COMPLETION only, and agent.inject() appends context without waking. A true
 * monitor needs wake-on-output — see docs/design.md.
 */
export function apply(ctx: MonitorPluginContext) {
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
        render: (_args: unknown, value: string) => [{ type: "text" as const, text: value }],
      },
      async execute(args, exec) {
        // TODO: producer that spawns args.command (or opens args.ws_url) and
        // exposes cancel/done/readOutput per the ctx.jobs producer contract.
        const job = await ctx.jobs.start({
          kind: "monitor",
          label: args.label,
          owner: exec.agent,
          run: () => {
            throw new Error("not implemented: see docs/design.md");
          },
        });
        return `monitor armed: ${job.id ?? job}`;
      },
    }),
  );
}

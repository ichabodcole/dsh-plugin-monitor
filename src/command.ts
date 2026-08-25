import { spawn } from "node:child_process";
import type { JobHooks, JobOutcome } from "@deepseek-ai/dsh-jobs";
import type { EventDelivery } from "./events.js";
import { LineSplitter } from "./lines.js";
import { SpillBuffer } from "./spill.js";

/** How long a non-persistent monitor runs before it is stopped. */
export const DEFAULT_TIMEOUT_MS = 5 * 60_000;

/** Stderr retained for `job_output`, past which the oldest bytes are dropped. */
const STDERR_CAP_BYTES = 64 * 1024;

/** Grace between SIGTERM and SIGKILL for a child that ignores the first. */
const KILL_GRACE_MS = 5_000;

/** Capacity of the buffer holding output clipped from events. */
export const DEFAULT_SPILL_BYTES = 256 * 1024;

/** Inputs for {@link startCommand}. */
export interface CommandOptions {
  /** Shell command to run. Each stdout line becomes one event. */
  readonly command: string;
  /** Sink for stdout lines and terminal announcements. */
  readonly delivery: EventDelivery;
  /** Deadline in ms, or `undefined` for a session-length (persistent) watch. */
  readonly timeoutMs?: number;
  /** Grace before SIGTERM escalates to SIGKILL. Defaults to {@link KILL_GRACE_MS}. */
  readonly killGraceMs?: number;
  /** Capacity of the event-clip spill buffer. Defaults to {@link DEFAULT_SPILL_BYTES}. */
  readonly spillBytes?: number;
}

/**
 * Spawn a shell command as a monitor producer.
 *
 * Stdout is the event stream: each line is delivered through `delivery`.
 * Stderr is *not* — it accumulates for the job's readable output, which is what
 * `job_output` reads. Process exit ends the watch and reports the exit code.
 *
 * The child is spawned in its own process group and cancelled by signalling
 * that group, because the command may be a pipeline, a subshell, or a script
 * that forks: killing only the spawned head would orphan the rest. See the
 * operational contract in docs/design.md.
 *
 * @param options - command, delivery sink, and deadline.
 * @returns hooks over the running child, per the job producer contract.
 */
export function startCommand(options: CommandOptions): JobHooks {
  const { command, delivery } = options;

  if (command.trim() === "") {
    // A synchronous throw leaves nothing registered, which is the right outcome
    // for input that was never going to run.
    throw new Error("monitor requires a non-empty command");
  }

  const child = spawn(command, {
    shell: true,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let settle: (outcome: JobOutcome) => void = () => {};
  const done = new Promise<JobOutcome>((resolve) => {
    settle = resolve;
  });

  const spill = new SpillBuffer(options.spillBytes ?? DEFAULT_SPILL_BYTES);
  delivery.attachSpill(spill);

  let settled = false;
  let stderr = "";
  let readCursor = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  let cancelReason: string | undefined;
  let timedOut = false;

  /** Settle once, flushing anything still batched. Never rejects. */
  const finish = (outcome: JobOutcome): void => {
    if (settled) return;
    settled = true;
    if (timer !== undefined) clearTimeout(timer);
    if (graceTimer !== undefined) clearTimeout(graceTimer);
    delivery.flush();
    delivery.close();
    settle(outcome);
  };

  /**
   * Signal the child's whole process group. Falls back to the child alone if
   * the group is already gone (ESRCH) or was never created.
   */
  const signalGroup = (signal: NodeJS.Signals): void => {
    const pid = child.pid;
    if (pid === undefined) return;
    try {
      process.kill(-pid, signal);
    } catch {
      try {
        child.kill(signal);
      } catch {
        // Already reaped; `close`/`error` has settled or is about to.
      }
    }
  };

  /**
   * Ask the process group to stop, then insist. The producer contract requires
   * `cancel` to settle `done`; a child that traps or ignores SIGTERM would
   * otherwise wedge the job forever.
   */
  const stopGroup = (): void => {
    signalGroup("SIGTERM");
    if (graceTimer !== undefined) return;
    graceTimer = setTimeout(() => {
      if (!settled) signalGroup("SIGKILL");
    }, options.killGraceMs ?? KILL_GRACE_MS);
  };

  const splitter = new LineSplitter((line) => delivery.push(line));

  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => splitter.push(chunk));

  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
    if (stderr.length > STDERR_CAP_BYTES) {
      const dropped = stderr.length - STDERR_CAP_BYTES;
      stderr = stderr.slice(dropped);
      readCursor = Math.max(0, readCursor - dropped);
    }
  });

  // A spawn failure (ENOENT and friends) surfaces here, asynchronously, long
  // after run() returned — so it cannot throw. It must both settle the job and
  // announce itself, or a monitor that died at birth looks exactly like one
  // that has nothing to report.
  child.on("error", (error: Error) => {
    delivery.announce(`monitor failed to start: ${error.message}`);
    finish({ status: "failed", detail: error.message });
  });

  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;

  // `exit` fires when the process dies, but its stdio pipes may still hold
  // unread data whose `data` events arrive afterwards. Take the terminal path on
  // `close`, which fires only once both streams have ended, or the last batch of
  // output races the shutdown and is dropped.
  child.on("exit", (code, signal) => {
    exitCode = code;
    exitSignal = signal;
  });

  child.on("close", () => {
    if (settled) return;
    splitter.end();
    if (timedOut) {
      delivery.announce("monitor stopped: timeout reached");
      finish({ status: "killed", detail: "timeout" });
      return;
    }
    if (cancelReason !== undefined) {
      delivery.announce(`monitor stopped: ${cancelReason}`);
      finish({ status: "killed", detail: cancelReason });
      return;
    }
    const detail = exitSignal !== null ? `signal: ${exitSignal}` : `exit code: ${exitCode ?? 0}`;
    delivery.announce(`monitor ended (${detail})`);
    finish({ status: "completed", detail });
  });

  const timeoutMs = options.timeoutMs;
  if (timeoutMs !== undefined) {
    timer = setTimeout(() => {
      timedOut = true;
      stopGroup();
    }, timeoutMs);
  }

  return {
    cancel(reason?: string): void {
      cancelReason = reason ?? "cancelled";
      stopGroup();
    },
    done,
    readOutput(): string {
      const delta = stderr.slice(readCursor);
      readCursor = stderr.length;
      // Both halves of the readable side: stderr, which was never an event, and
      // whatever the byte budget clipped out of one.
      return [delta, spill.readDelta()].filter((part) => part !== "").join("");
    },
  };
}

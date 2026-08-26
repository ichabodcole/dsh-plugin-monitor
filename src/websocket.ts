import type { JobHooks, JobOutcome } from "@deepseek-ai/dsh-jobs";
import { DEFAULT_SPILL_BYTES } from "./command.js";
import type { EventDelivery } from "./events.js";
import { SpillBuffer } from "./spill.js";

/**
 * Byte length of one binary frame, whichever representation the runtime used.
 *
 * Runtimes deliver binary frames as a Buffer or typed array far more often than
 * as a bare ArrayBuffer, so checking only for ArrayBuffer silently drops the
 * size from every placeholder it was meant to describe.
 *
 * @param data - the frame payload.
 * @returns the size in bytes, or undefined if it cannot be determined.
 */
function frameSize(data: unknown): number | undefined {
  if (data instanceof ArrayBuffer) return data.byteLength;
  if (ArrayBuffer.isView(data)) return data.byteLength;
  if (typeof Blob !== "undefined" && data instanceof Blob) return data.size;
  return undefined;
}

/** Inputs for {@link startWebSocket}. */
export interface WebSocketOptions {
  /** URL to open. Each text frame becomes one event. */
  readonly url: string;
  /** Sink for frames and terminal announcements. */
  readonly delivery: EventDelivery;
  /** Deadline in ms, or `undefined` for a session-length (persistent) watch. */
  readonly timeoutMs?: number;
  /** Capacity of the event-clip spill buffer. Defaults to {@link DEFAULT_SPILL_BYTES}. */
  readonly spillBytes?: number;
}

/**
 * Open a WebSocket as a monitor producer.
 *
 * Each text frame is one event; a binary frame becomes a placeholder line
 * rather than being passed through, since arbitrary bytes are not model-facing
 * content. Socket close ends the watch and reports the close code. Errors are
 * announced before the close that follows them.
 *
 * @param options - URL, delivery sink, and deadline.
 * @returns hooks over the open socket, per the job producer contract.
 */
export function startWebSocket(options: WebSocketOptions): JobHooks {
  const { url, delivery } = options;

  // Validate synchronously: a throw here leaves nothing registered, which beats
  // registering a job that can only fail.
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`monitor requires a valid ws_url, got: ${url}`);
  }
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    throw new Error(`monitor ws_url must be ws: or wss:, got: ${parsed.protocol}`);
  }

  const spill = new SpillBuffer(options.spillBytes ?? DEFAULT_SPILL_BYTES);
  delivery.attachSpill(spill);

  const socket = new WebSocket(url);

  let settle: (outcome: JobOutcome) => void = () => {};
  const done = new Promise<JobOutcome>((resolve) => {
    settle = resolve;
  });

  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancelReason: string | undefined;
  let timedOut = false;
  let lastError: string | undefined;

  const finish = (outcome: JobOutcome): void => {
    if (settled) return;
    settled = true;
    if (timer !== undefined) clearTimeout(timer);
    delivery.flush();
    delivery.close();
    settle(outcome);
  };

  socket.addEventListener("message", (event: MessageEvent) => {
    if (typeof event.data === "string") {
      // A multi-line frame stays one event: the frame is the unit here, not the line.
      delivery.push(event.data);
      return;
    }
    const size = frameSize(event.data);
    delivery.push(size === undefined ? "[binary frame]" : `[binary frame, ${size} bytes]`);
  });

  socket.addEventListener("error", () => {
    // The event carries no detail cross-runtime; the close that follows does.
    lastError = "socket error";
  });

  socket.addEventListener("close", (event: CloseEvent) => {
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
    const detail = `close code: ${event.code}`;
    if (lastError !== undefined) {
      delivery.announce(`monitor ended after ${lastError} (${detail})`);
      finish({ status: "failed", detail });
      return;
    }
    delivery.announce(`monitor ended (${detail})`);
    finish({ status: "completed", detail });
  });

  const timeoutMs = options.timeoutMs;
  if (timeoutMs !== undefined) {
    timer = setTimeout(() => {
      timedOut = true;
      socket.close();
    }, timeoutMs);
  }

  return {
    cancel(reason?: string): void {
      cancelReason = reason ?? "cancelled";
      socket.close();
    },
    done,
    // A ws monitor had no readable side at all before the byte budget; it needs
    // one for the same reason the command producer does.
    readOutput(): string {
      return spill.readDelta();
    },
  };
}

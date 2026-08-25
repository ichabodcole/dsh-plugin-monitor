import { describe, expect, test } from "bun:test";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { UserMessage } from "@deepseek-ai/dsh-llm";
import { startCommand } from "./command.ts";
import { EventDelivery } from "./events.ts";

function harness(
  label = "test",
  overrides: { throttleAt?: number; killAt?: number; maxEventBytes?: number } = {},
) {
  const texts: string[] = [];
  const agent = {
    id: "session-1",
    send: (message: UserMessage) => {
      texts.push(message.content.map((block) => ("text" in block ? block.text : "")).join(""));
    },
  } as unknown as Agent;
  const delivery = new EventDelivery(agent, {
    label,
    batchWindowMs: 5,
    onAutoKill: () => {},
    ...overrides,
  });
  return { texts, delivery };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("startCommand", () => {
  test("delivers each stdout line and reports the exit code", async () => {
    const { texts, delivery } = harness("lines");
    const hooks = startCommand({ command: "printf 'alpha\\nbeta\\n'", delivery });

    const outcome = await hooks.done;

    expect(outcome.status).toBe("completed");
    expect(outcome.detail).toBe("exit code: 0");
    expect(texts.join("\n")).toContain("alpha");
    expect(texts.join("\n")).toContain("beta");
  });

  test("reports a non-zero exit rather than ending in silence", async () => {
    const { texts, delivery } = harness();
    const hooks = startCommand({ command: "exit 3", delivery });

    const outcome = await hooks.done;

    expect(outcome).toMatchObject({ status: "completed", detail: "exit code: 3" });
    expect(texts.join("\n")).toContain("exit code: 3");
  });

  // Stderr is not the event stream, but it must still be readable via job_output.
  test("keeps stderr out of events and in the readable output", async () => {
    const { texts, delivery } = harness();
    const hooks = startCommand({ command: "printf 'oops\\n' >&2", delivery });

    await hooks.done;

    expect(texts.join("\n")).not.toContain("oops");
    expect(hooks.readOutput?.()).toContain("oops");
  });

  test("readOutput consumes its cursor", async () => {
    const { delivery } = harness();
    const hooks = startCommand({ command: "printf 'one\\n' >&2", delivery });

    await hooks.done;

    expect(hooks.readOutput?.()).toContain("one");
    expect(hooks.readOutput?.()).toBe("");
  });

  test("cancel stops the watch and reports the reason", async () => {
    const { texts, delivery } = harness();
    const hooks = startCommand({ command: "sleep 30", delivery });

    hooks.cancel("no longer needed");
    const outcome = await hooks.done;

    expect(outcome).toMatchObject({ status: "killed", detail: "no longer needed" });
    expect(texts.join("\n")).toContain("no longer needed");
  });

  // The whole point of the process-group contract: a pipeline's tail must die
  // with its head, or it lingers holding whatever resource it had open.
  test("cancel kills the whole pipeline, not just its head", async () => {
    const { delivery } = harness();
    const marker = `monitor-group-test-${process.pid}`;
    const hooks = startCommand({ command: `sleep 30 | cat # ${marker}`, delivery });

    await sleep(150);
    hooks.cancel("done");
    await hooks.done;
    await sleep(150);

    const survivors = await Bun.$`ps -eo command`.text();
    expect(survivors).not.toContain(marker);
  });

  test("a timeout stops the watch and says so", async () => {
    const { texts, delivery } = harness();
    const hooks = startCommand({ command: "sleep 30", delivery, timeoutMs: 50 });

    const outcome = await hooks.done;

    expect(outcome).toMatchObject({ status: "killed", detail: "timeout" });
    expect(texts.join("\n")).toContain("timeout");
  });

  // A monitor that dies at birth must not look like one with nothing to say.
  test("announces a spawn failure instead of failing silently", async () => {
    const { texts, delivery } = harness();
    const hooks = startCommand({ command: "definitely-not-a-real-command-xyz", delivery });

    const outcome = await hooks.done;

    // The shell reports the failure; either way the watch ends loudly.
    expect(outcome.status).toBe("completed");
    expect(texts.join("\n")).toMatch(/monitor ended/);
  });

  test("refuses an empty command synchronously", () => {
    const { delivery } = harness();
    expect(() => startCommand({ command: "  ", delivery })).toThrow(/non-empty command/);
  });
});

describe("startCommand terminal ordering", () => {
  // Guard, not a proven regression. Node documents `exit` as firing while the
  // stdio streams "might still be open", and only `close` guarantees they have
  // drained — which is why the terminal path hangs off `close`. Simulating the
  // old ordering did not drop output on Bun (echo, 20x echo, seq 1 50000) or on
  // Node/macOS (20x seq 1 200000, 200x echo-and-exit), as of 2026-08. So this
  // asserts the documented guarantee rather than demonstrating a failure; if it
  // ever fires on another platform or runtime, that was a live question, not a
  // superstition.
  test("delivers output written just before exit", async () => {
    // Every budget raised: this test is about drain ordering, not rate
    // limiting or byte clipping.
    const { texts, delivery } = harness("test", {
      throttleAt: 1e6,
      killAt: 1e6,
      maxEventBytes: 1e9,
    });
    const hooks = startCommand({ command: "echo hello; seq 1 20000", delivery });
    await hooks.done;
    await sleep(20);
    expect(texts.join("\n")).toContain("hello");
    expect(texts.join("\n")).toContain("20000");
  });

  test("escalates to SIGKILL when the child ignores SIGTERM", async () => {
    const { delivery } = harness();
    const hooks = startCommand({
      command: "trap '' TERM; sleep 30",
      delivery,
      killGraceMs: 100,
    });

    await sleep(150);
    hooks.cancel("stop");

    // Without escalation this never settles and the job wedges.
    const outcome = await hooks.done;
    expect(outcome.status).toBe("killed");
  });
});

describe("startCommand spill recovery", () => {
  // The clip notice promises job_output can recover the remainder. Before this,
  // readOutput served stderr only and that promise named nothing.
  test("recovers event-clipped stdout through readOutput", async () => {
    const { texts, delivery } = harness("clip", { maxEventBytes: 20 });
    const hooks = startCommand({
      command: "printf 'aaaa\\nbbbbbbbbbbbbbbbbbbbbbbbb\\n'",
      delivery,
    });

    await hooks.done;
    await sleep(20);

    expect(texts.join("\n")).toMatch(/monitor clipped/);
    expect(hooks.readOutput?.()).toContain("bbbbbbbb");
  });

  test("keeps stderr and spilled stdout distinguishable in readOutput", async () => {
    const { delivery } = harness("both", { maxEventBytes: 20 });
    const hooks = startCommand({
      command: "printf 'oops\\n' >&2; printf 'cccccccccccccccccccccccc\\n'",
      delivery,
    });

    await hooks.done;
    await sleep(20);

    const readable = hooks.readOutput?.() ?? "";
    expect(readable).toContain("oops");
    expect(readable).toContain("monitor spill #1");
  });
});

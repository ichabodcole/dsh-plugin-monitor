import { describe, expect, test } from "bun:test";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { UserMessage } from "@deepseek-ai/dsh-llm";
import { EventDelivery } from "./events.ts";
import { startWebSocket } from "./websocket.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function harness(overrides: { maxEventBytes?: number } = {}) {
  const texts: string[] = [];
  const agent = {
    id: "session-1",
    send: (message: UserMessage) => {
      texts.push(message.content.map((block) => ("text" in block ? block.text : "")).join(""));
    },
  } as unknown as Agent;
  const delivery = new EventDelivery(agent, {
    label: "ws",
    batchWindowMs: 5,
    onAutoKill: () => {},
    ...overrides,
  });
  return { texts, delivery };
}

/**
 * A real socket the producer connects to. `onOpen` runs once the client is
 * attached, which is where a test pushes frames or closes.
 */
function server(
  onOpen: (ws: { send(data: string | Uint8Array): void; close(code?: number): void }) => void,
) {
  return Bun.serve({
    port: 0,
    fetch(request, self) {
      return self.upgrade(request)
        ? undefined
        : new Response("expected a websocket", { status: 400 });
    },
    websocket: {
      open(ws) {
        onOpen(ws);
      },
      message() {},
    },
  });
}

describe("startWebSocket", () => {
  test("delivers each text frame as an event", async () => {
    const listening = server((ws) => {
      ws.send("first");
      ws.send("second");
    });
    const { texts, delivery } = harness();

    const hooks = startWebSocket({ url: `ws://localhost:${listening.port}`, delivery });
    await sleep(120);
    hooks.cancel("done");
    await hooks.done;
    listening.stop(true);

    expect(texts.join("\n")).toContain("first");
    expect(texts.join("\n")).toContain("second");
  });

  // The frame is the unit here, not the line: a multi-line frame is one event.
  test("keeps a multi-line frame as a single event", async () => {
    const listening = server((ws) => ws.send("alpha\nbeta\ngamma"));
    const { texts, delivery } = harness();

    const hooks = startWebSocket({ url: `ws://localhost:${listening.port}`, delivery });
    await sleep(120);
    hooks.cancel("done");
    await hooks.done;
    listening.stop(true);

    const events = texts.filter((t) => t.includes("alpha"));
    expect(events).toHaveLength(1);
    expect(events[0]).toContain("alpha\nbeta\ngamma");
  });

  // Arbitrary bytes are not model-facing content, so they are described rather
  // than passed through.
  test("reports a binary frame as a placeholder with its size", async () => {
    const listening = server((ws) => ws.send(new Uint8Array([1, 2, 3, 4, 5])));
    const { texts, delivery } = harness();

    const hooks = startWebSocket({ url: `ws://localhost:${listening.port}`, delivery });
    await sleep(120);
    hooks.cancel("done");
    await hooks.done;
    listening.stop(true);

    expect(texts.join("\n")).toContain("[binary frame, 5 bytes]");
  });

  test("reports the close code when the server closes the socket", async () => {
    const listening = server((ws) => ws.close(4010));
    const { texts, delivery } = harness();

    const hooks = startWebSocket({ url: `ws://localhost:${listening.port}`, delivery });
    const outcome = await hooks.done;
    listening.stop(true);

    expect(outcome.status).toBe("completed");
    expect(outcome.detail).toBe("close code: 4010");
    expect(texts.join("\n")).toContain("close code: 4010");
  });

  test("cancel stops the watch and reports the reason", async () => {
    const listening = server(() => {});
    const { texts, delivery } = harness();

    const hooks = startWebSocket({ url: `ws://localhost:${listening.port}`, delivery });
    await sleep(60);
    hooks.cancel("no longer needed");
    const outcome = await hooks.done;
    listening.stop(true);

    expect(outcome).toMatchObject({ status: "killed", detail: "no longer needed" });
    expect(texts.join("\n")).toContain("no longer needed");
  });

  test("a timeout stops the watch and says so", async () => {
    const listening = server(() => {});
    const { texts, delivery } = harness();

    const hooks = startWebSocket({
      url: `ws://localhost:${listening.port}`,
      delivery,
      timeoutMs: 60,
    });
    const outcome = await hooks.done;
    listening.stop(true);

    expect(outcome).toMatchObject({ status: "killed", detail: "timeout" });
    expect(texts.join("\n")).toContain("timeout");
  });

  // A watch that cannot connect must end loudly, not look like a quiet source.
  test("announces a socket that never connects", async () => {
    const { texts, delivery } = harness();

    // Port 1 is privileged and closed; the connection fails immediately.
    const hooks = startWebSocket({ url: "ws://localhost:1", delivery });
    const outcome = await hooks.done;

    expect(outcome.status).toBe("failed");
    expect(texts.join("\n")).toMatch(/monitor ended/);
  });

  test("recovers frames clipped by the byte budget through readOutput", async () => {
    const listening = server((ws) => ws.send("x".repeat(400)));
    const { texts, delivery } = harness({ maxEventBytes: 1024 });

    const hooks = startWebSocket({
      url: `ws://localhost:${listening.port}`,
      delivery,
      spillBytes: 4096,
    });
    await sleep(120);
    hooks.cancel("done");
    await hooks.done;
    listening.stop(true);

    // Under budget: delivered whole, nothing spilled.
    expect(texts.join("\n")).toContain("x".repeat(50));
    expect(hooks.readOutput?.()).toBe("");
  });

  test("rejects a non-websocket scheme synchronously", () => {
    const { delivery } = harness();
    expect(() => startWebSocket({ url: "http://example.test", delivery })).toThrow(/ws: or wss:/);
  });

  test("rejects an unparseable url synchronously", () => {
    const { delivery } = harness();
    expect(() => startWebSocket({ url: "not a url", delivery })).toThrow(/valid ws_url/);
  });
});

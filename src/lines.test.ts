import { describe, expect, test } from "bun:test";
import { LineSplitter } from "./lines.ts";

function collect() {
  const lines: string[] = [];
  return { lines, splitter: new LineSplitter((line) => lines.push(line)) };
}

describe("LineSplitter", () => {
  test("emits one line per newline", () => {
    const { lines, splitter } = collect();
    splitter.push("alpha\nbeta\n");
    expect(lines).toEqual(["alpha", "beta"]);
  });

  // The whole reason this class exists: chunks rarely end on a newline, and
  // emitting per chunk would deliver half a line as an event.
  test("carries a partial line across chunk boundaries", () => {
    const { lines, splitter } = collect();
    splitter.push("al");
    splitter.push("pha\nbe");
    expect(lines).toEqual(["alpha"]);
    splitter.push("ta\n");
    expect(lines).toEqual(["alpha", "beta"]);
  });

  test("emits an unterminated trailing line only at end", () => {
    const { lines, splitter } = collect();
    splitter.push("no newline");
    expect(lines).toEqual([]);
    splitter.end();
    expect(lines).toEqual(["no newline"]);
  });

  test("strips carriage returns and drops blank lines", () => {
    const { lines, splitter } = collect();
    splitter.push("alpha\r\n\nbeta\r\n");
    expect(lines).toEqual(["alpha", "beta"]);
  });

  test("end is idempotent once drained", () => {
    const { lines, splitter } = collect();
    splitter.push("alpha\n");
    splitter.end();
    splitter.end();
    expect(lines).toEqual(["alpha"]);
  });
});

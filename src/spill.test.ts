import { describe, expect, test } from "bun:test";
import { clipToBytes, SpillBuffer } from "./spill.ts";

describe("SpillBuffer", () => {
  test("numbers each spill monotonically from one", () => {
    const spill = new SpillBuffer(1024);

    expect(spill.add(["a"]).seq).toBe(1);
    expect(spill.add(["b"]).seq).toBe(2);
  });

  // Keep-oldest, not drop-oldest: the retained text has to join up with what
  // was already delivered, or the recovery pointer names an incoherent middle.
  test("keeps whole lines earliest-first up to capacity", () => {
    const spill = new SpillBuffer(10);

    const result = spill.add(["abcd", "efgh", "ijkl"]);

    expect(result.keptLines).toBe(2);
    expect(result.totalLines).toBe(3);
    expect(spill.readDelta()).toContain("abcd\nefgh");
  });

  test("reports kept and total bytes so a reader can price the call", () => {
    const spill = new SpillBuffer(10);

    const result = spill.add(["abcd", "efgh", "ijkl"]);

    expect(result.keptBytes).toBe(9);
    expect(result.totalBytes).toBe(14);
  });

  test("clips a single line that alone exceeds capacity", () => {
    const spill = new SpillBuffer(4);

    const result = spill.add(["abcdefghij"]);

    expect(result.clipped).toBe(true);
    expect(result.keptBytes).toBe(4);
    expect(spill.readDelta()).toContain("abcd");
  });

  test("consumes its cursor, so a second read is empty", () => {
    const spill = new SpillBuffer(1024);
    spill.add(["only once"]);

    expect(spill.readDelta()).toContain("only once");
    expect(spill.readDelta()).toBe("");
  });

  test("frees capacity as blocks are read", () => {
    const spill = new SpillBuffer(8);
    spill.add(["abcdefgh"]);
    spill.readDelta();

    const second = spill.add(["ijklmnop"]);

    expect(second.keptBytes).toBe(8);
    expect(second.clipped).toBe(false);
  });

  // Sequence numbers make the eviction promise self-reporting: job_output can
  // answer present-or-evicted instead of the reader guessing.
  test("labels each block with its sequence and what it kept", () => {
    const spill = new SpillBuffer(10);
    spill.add(["abcd", "efgh", "ijkl"]);

    const text = spill.readDelta();

    expect(text).toContain("spill #1");
    expect(text).toContain("2 of 3");
  });

  test("drops a block entirely when nothing fits, and says so", () => {
    const spill = new SpillBuffer(4);
    spill.add(["abcd"]);

    const result = spill.add(["efgh"]);

    expect(result.keptBytes).toBe(0);
    expect(result.dropped).toBe(true);
    expect(spill.readDelta()).toContain("dropped");
  });
});

describe("clipToBytes", () => {
  test("returns the text unchanged when it fits", () => {
    expect(clipToBytes("hello", 10)).toBe("hello");
  });

  test("cuts to the byte budget for ASCII", () => {
    expect(clipToBytes("abcdefgh", 3)).toBe("abc");
  });

  // A naive slice by string index would split the codepoint and emit a
  // replacement char into the event.
  test("never splits a multi-byte codepoint", () => {
    // "é" is 2 bytes; a 3-byte budget over "éé" must keep only the first.
    const clipped = clipToBytes("éé", 3);

    expect(clipped).toBe("é");
    expect(Buffer.byteLength(clipped)).toBeLessThanOrEqual(3);
  });

  test("keeps a replacement char the source actually contained", () => {
    expect(clipToBytes("a�b", 100)).toBe("a�b");
  });

  test("returns empty for a non-positive budget", () => {
    expect(clipToBytes("abc", 0)).toBe("");
  });
});

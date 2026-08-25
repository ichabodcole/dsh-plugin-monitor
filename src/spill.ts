/** What one `add` retained, so the caller can describe it in the event notice. */
export interface SpillResult {
  /** Monotonic block number, echoed in the event so a reader can correlate. */
  readonly seq: number;
  /** Whole lines retained. */
  readonly keptLines: number;
  /** Lines offered. */
  readonly totalLines: number;
  /** Bytes retained. */
  readonly keptBytes: number;
  /** Bytes offered. */
  readonly totalBytes: number;
  /** A single oversized line was cut mid-line to fit. */
  readonly clipped: boolean;
  /** Nothing fit; the block is a labelled stump. */
  readonly dropped: boolean;
}

interface Block extends SpillResult {
  readonly text: string;
}

/**
 * Holds output clipped from events so `job_output` can recover it.
 *
 * Deliberately separate from the readable stderr buffer, because their
 * eviction policies are opposite. Stderr keeps the NEWEST bytes, which is right
 * for diagnostics. A spill must keep the OLDEST bytes of the remainder — the
 * part contiguous with what was already delivered — or the recovered text does
 * not join up with the event and the pointer names an incoherent middle. One
 * buffer cannot hold both policies. Sharing would also let a large spill evict
 * the stderr needed to debug the source that produced it.
 *
 * Bounded, and honest about it: what does not fit is reported rather than
 * silently lost. Total recovery is not the goal — a source emitting megabyte
 * lines is a misarmed monitor, and what matters is identifying what the line
 * was, not preserving all of it.
 */
export class SpillBuffer {
  private readonly capacityBytes: number;
  private blocks: Block[] = [];
  private used = 0;
  private nextSeq = 1;

  constructor(capacityBytes: number) {
    this.capacityBytes = capacityBytes;
  }

  /**
   * Retain as many whole lines as fit, earliest first.
   * @param lines - the clipped remainder, in delivery order.
   * @returns what was kept, for the caller's event notice.
   */
  add(lines: string[]): SpillResult {
    // Separators count: the budget has to bound the text actually stored,
    // which is the lines joined by newlines.
    const totalBytes = lines.reduce(
      (sum, line, i) => sum + Buffer.byteLength(line) + (i > 0 ? 1 : 0),
      0,
    );
    const room = this.capacityBytes - this.used;

    const kept: string[] = [];
    let keptBytes = 0;
    let clipped = false;

    for (const line of lines) {
      const size = Buffer.byteLength(line) + (kept.length > 0 ? 1 : 0);
      if (keptBytes + size <= room) {
        kept.push(line);
        keptBytes += size;
        continue;
      }
      // Only the first line may be cut mid-line, and only when it alone
      // overflows; past that, stop on a line boundary so every recovered unit
      // stays independently parseable.
      if (kept.length === 0 && room > 0) {
        const head = clipToBytes(line, room);
        if (head !== "") {
          kept.push(head);
          keptBytes += Buffer.byteLength(head);
          clipped = true;
        }
      }
      break;
    }

    const result: SpillResult = {
      seq: this.nextSeq,
      keptLines: kept.length,
      totalLines: lines.length,
      keptBytes,
      totalBytes,
      clipped,
      dropped: kept.length === 0,
    };
    this.nextSeq += 1;
    this.used += keptBytes;
    this.blocks.push({ ...result, text: kept.join("\n") });
    return result;
  }

  /**
   * Consume every block written since the previous read, freeing its capacity.
   * @returns the blocks with their headers, or an empty string when none are pending.
   */
  readDelta(): string {
    if (this.blocks.length === 0) return "";
    const rendered = this.blocks.map(renderBlock).join("\n");
    this.blocks = [];
    this.used = 0;
    return rendered;
  }
}

/** Header plus body for one block, stating exactly what it holds. */
function renderBlock(block: Block): string {
  const state = block.dropped
    ? "dropped, nothing fit"
    : `${block.keptLines} of ${block.totalLines} line(s)`;
  const clip = block.clipped ? ", last line cut" : "";
  const header =
    `--- monitor spill #${block.seq}: ${state}, ` +
    `${block.keptBytes} of ${block.totalBytes} bytes${clip} ---`;
  return block.dropped ? header : `${header}\n${block.text}`;
}

/**
 * Cut a string to a byte budget without splitting a codepoint.
 *
 * Producers decode to UTF-8 strings before any of this runs, so the text is
 * already well-formed and re-encoding is exact; a source that was mojibake to
 * begin with keeps its replacement characters, which is the correct place for
 * that fidelity to end.
 *
 * @param text - the string to cut.
 * @param maxBytes - the budget in UTF-8 bytes.
 * @returns the longest prefix within budget.
 */
export function clipToBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const encoded = Buffer.from(text, "utf8");
  if (encoded.length <= maxBytes) return text;
  const cut = encoded.subarray(0, maxBytes).toString("utf8");
  // A cut through a multi-byte codepoint decodes to a trailing replacement
  // char. Drop it only when the cut produced it, so a legitimate U+FFFD in the
  // source survives.
  const producedReplacement = cut.endsWith("�") && !text.startsWith(cut);
  return producedReplacement ? cut.slice(0, -1) : cut;
}

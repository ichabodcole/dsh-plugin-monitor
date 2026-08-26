/**
 * Splits a byte stream into complete lines, carrying a partial trailing line
 * across chunk boundaries. A chunk rarely ends on a newline, so emitting per
 * chunk would cut lines in half and deliver the halves as separate events.
 *
 * Blank lines are dropped deliberately: an empty event carries nothing a model
 * can act on. A source that signals through blank-line delimiters therefore
 * goes quiet here, which is the intended trade — do not "fix" it into a stream
 * of empty notifications.
 */
export class LineSplitter {
  private carry = "";
  private readonly emit: (line: string) => void;

  constructor(emit: (line: string) => void) {
    this.emit = emit;
  }

  /** Consume one chunk, emitting every complete line it closes. */
  push(chunk: string): void {
    this.carry += chunk;
    let newline = this.carry.indexOf("\n");
    while (newline !== -1) {
      const line = this.carry.slice(0, newline).replace(/\r$/, "");
      this.carry = this.carry.slice(newline + 1);
      if (line !== "") this.emit(line);
      newline = this.carry.indexOf("\n");
    }
  }

  /** Emit any unterminated trailing line. Call once, when the stream closes. */
  end(): void {
    const line = this.carry.replace(/\r$/, "");
    this.carry = "";
    if (line !== "") this.emit(line);
  }
}

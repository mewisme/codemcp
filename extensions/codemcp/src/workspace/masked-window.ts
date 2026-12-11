/** Largest head and tail of a command's output that a result keeps. */
export const HEAD_BYTES = 224 * 1024;
export const TAIL_BYTES = 32 * 1024;

/**
 * The bounded text a run result carries: the head and the tail of the output, built only from text that was already
 * masked. A secret is therefore never cut in half by the omission and left unmasked, and no character is split.
 */
export class MaskedWindow {
  private readonly head: Buffer[] = [];
  private headBytes = 0;
  private headFull = false;
  private tail: Buffer = Buffer.alloc(0);
  private total = 0;

  constructor(private readonly headMax: number = HEAD_BYTES, private readonly tailMax: number = TAIL_BYTES) {}

  /** Adds masked text. */
  push(text: string): void {
    if (text === "") return;
    const b = Buffer.from(text, "utf8");
    this.total += b.length;
    let rest = b;
    if (!this.headFull) {
      let n = Math.min(b.length, this.headMax - this.headBytes);
      if (n < b.length) {
        this.headFull = true;
        while (n > 0 && (b[n]! & 0xc0) === 0x80) n--;
      }
      this.head.push(b.subarray(0, n));
      this.headBytes += n;
      rest = b.subarray(n);
    }
    if (rest.length === 0) return;
    this.tail = Buffer.concat([this.tail, rest]);
    if (this.tail.length > this.tailMax) {
      let cut = this.tail.length - this.tailMax;
      while (cut < this.tail.length && (this.tail[cut]! & 0xc0) === 0x80) cut++;
      this.tail = this.tail.subarray(cut);
    }
  }

  /** The kept text with a marker where bytes were left out. */
  result(): { text: string; omitted: number } {
    const omitted = Math.max(0, this.total - this.headBytes - this.tail.length);
    return { text: Buffer.concat(this.head).toString("utf8") + (omitted > 0 ? `\n…[${omitted} bytes omitted]…\n` : "") + this.tail.toString("utf8"), omitted };
  }
}

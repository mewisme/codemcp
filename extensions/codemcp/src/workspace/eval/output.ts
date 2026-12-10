// What a cell's output becomes: ordered, masked, bounded in memory, spilled to a private artifact when it outgrows the inline
// window, and never marked complete when something was left out.
import type { ArtifactInfo, ArtifactWriter } from "../artifacts.js";
import { StreamMasker, maskSecrets } from "../redact.js";
import type { EvalDisplay } from "./types.js";

export const LIMITS = {
  /** Stdout, stderr and display text together up to this many bytes are returned whole and never stored. */
  inlineBytes: 64 * 1024,
  /** Once the output outgrew the inline window each stream keeps its first and its last characters. */
  streamHead: 24 * 1024,
  streamTail: 8 * 1024,
  /** One text-like display (text, markdown, json, table) as returned inline, in characters. */
  displayChars: 16 * 1024,
  /** One image, as base64 characters; a larger one is left out and said so. */
  imageChars: 256 * 1024,
  /** Everything displays put into one result, in characters. */
  displayTotalChars: 512 * 1024,
  displays: 50,
  /** A display's text as stored in the artifact transcript, in characters. */
  transcriptDisplayChars: 256 * 1024,
  /** Entries of the interleaving record. */
  chunks: 256,
} as const;

export type OutDisplay = EvalDisplay & { seq: number; truncated?: boolean; omitted?: string; bytes?: number };

/** One entry of the order in which output arrived: a run of `stdout` or `stderr` characters, or display number `display`. */
export type Chunk = { stream: "stdout" | "stderr"; chars: number } | { display: number };

export interface CollectedOutput {
  stdout: string;
  stderr: string;
  stdoutChars: number;
  stderrChars: number;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  displays: OutDisplay[];
  chunks: Chunk[];
  chunksTruncated: boolean;
  warnings: string[];
  artifact: ArtifactInfo | undefined;
  /** The output did not fit inline and could not be stored either. */
  artifactUnavailable: boolean;
}

/** The first `head` and last `tail` characters of a stream, never splitting a surrogate pair. */
class Window {
  private whole = "";
  private head = "";
  private tail = "";
  total = 0;
  private windowed = false;

  push(s: string): void {
    this.total += s.length;
    if (!this.windowed) {
      this.whole += s;
      return;
    }
    if (this.head.length < LIMITS.streamHead) {
      const room = LIMITS.streamHead - this.head.length;
      this.head += s.slice(0, room);
      s = s.slice(room);
    }
    if (s.length > 0) this.tail = cutStart(this.tail + s, LIMITS.streamTail);
  }

  /** The stream outgrew the inline window: from here on only its ends are kept. */
  window(): void {
    if (this.windowed) return;
    this.windowed = true;
    const w = this.whole;
    this.whole = "";
    this.head = w.slice(0, LIMITS.streamHead);
    this.tail = cutStart(w.slice(LIMITS.streamHead), LIMITS.streamTail);
  }

  get truncated(): boolean {
    return this.windowed && this.total > this.head.length + this.tail.length;
  }

  render(note: string): string {
    if (!this.windowed) return this.whole;
    const omitted = this.total - this.head.length - this.tail.length;
    return omitted > 0 ? `${this.head}\n…[${omitted} characters omitted${note}]…\n${this.tail}` : this.head + this.tail;
  }
}

function cutStart(s: string, keep: number): string {
  if (s.length <= keep) return s;
  let from = s.length - keep;
  const c = s.charCodeAt(from);
  if (c >= 0xdc00 && c <= 0xdfff) from++; // never begin inside a surrogate pair
  return s.slice(from);
}

const IMAGE_MIME = /^image\/(png|jpeg|gif|webp|svg\+xml)$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * Receives the events of one cell in order. Text is masked line by line (a secret split across chunks is still masked), so the
 * interleaving of the two streams is exact at line boundaries. Memory stays bounded whatever the cell prints: past the inline
 * window the complete, ordered transcript goes to the artifact writer and only the ends of each stream stay in memory.
 */
export class OutputCollector {
  private readonly out = new Window();
  private readonly err = new Window();
  private readonly maskOut: StreamMasker;
  private readonly maskErr: StreamMasker;
  private readonly displays: OutDisplay[] = [];
  private readonly chunks: Chunk[] = [];
  private chunksTruncated = false;
  private readonly warnings: string[] = [];
  private seq = 0;
  private transcriptBytes = 0;
  private displayChars = 0;
  private omittedDisplays = 0;
  private last: "stdout" | "stderr" | "display" | undefined;
  private endsWithNewline = true;
  private closed = false;

  constructor(private readonly secrets: string[], private readonly spill: ArtifactWriter | undefined) {
    this.maskOut = new StreamMasker(secrets);
    this.maskErr = new StreamMasker(secrets);
  }

  /** Appends to the ordered transcript. The writer and the in-memory windows switch at the same byte count, so output is never cut without an artifact holding it. */
  private transcript(kind: "stdout" | "stderr" | "display", text: string, label = ""): void {
    let piece = text;
    if (kind === "display" || kind !== this.last) {
      const marker = this.last === undefined && kind === "stdout" ? "" : `--- ${kind}${label} ---\n`;
      piece = `${this.endsWithNewline ? "" : "\n"}${marker}${text}`;
    }
    if (piece.length > 0) this.endsWithNewline = piece.endsWith("\n");
    this.last = kind;
    this.transcriptBytes += Buffer.byteLength(piece);
    this.spill?.write(piece);
    if (this.transcriptBytes > LIMITS.inlineBytes) {
      this.out.window();
      this.err.window();
    }
  }

  private record(c: Chunk): void {
    const tail = this.chunks[this.chunks.length - 1];
    if (tail && "stream" in tail && "stream" in c && tail.stream === c.stream) {
      tail.chars += c.chars;
      return;
    }
    if (this.chunks.length >= LIMITS.chunks) {
      this.chunksTruncated = true;
      return;
    }
    this.chunks.push(c);
  }

  private text(stream: "stdout" | "stderr", masked: string): void {
    if (masked === "") return;
    (stream === "stdout" ? this.out : this.err).push(masked);
    this.record({ stream, chars: masked.length });
    this.transcript(stream, masked);
  }

  stdout(text: string): void {
    if (this.closed) return;
    this.text("stdout", this.maskOut.push(text));
  }

  stderr(text: string): void {
    if (this.closed) return;
    this.text("stderr", this.maskErr.push(text));
  }

  display(d: EvalDisplay): void {
    if (this.closed) return;
    if (this.displays.length + this.omittedDisplays >= LIMITS.displays) {
      this.omittedDisplays++;
      return;
    }
    const seq = this.seq++;
    const title = d.title === undefined ? undefined : maskSecrets(d.title, this.secrets).slice(0, 120);
    const base = { seq, ...(title !== undefined ? { title } : {}) };
    if (d.type === "image") {
      const data = typeof d.data === "string" ? d.data : "";
      const mime = d.mime ?? "";
      if (!IMAGE_MIME.test(mime) || data.length === 0 || !BASE64.test(data)) {
        this.warnings.push("an image display was left out: it is not a base64 png, jpeg, gif, webp or svg image");
        this.omittedDisplays++;
        return;
      }
      if (data.length > LIMITS.imageChars || this.displayChars + data.length > LIMITS.displayTotalChars) {
        this.warnings.push(`an image display of ${data.length} base64 characters was left out: it exceeds the image or total display limit`);
        this.displays.push({ type: "image", mime, omitted: "too large", bytes: Math.floor((data.length * 3) / 4), ...base });
        return;
      }
      this.displayChars += data.length;
      this.displays.push({ type: "image", mime, data, ...base });
      this.record({ display: this.displays.length - 1 });
      this.transcript("display", `[image ${mime}, ${Math.floor((data.length * 3) / 4)} bytes]\n`, " image");
      return;
    }
    if (d.type === "artifact") {
      const id = typeof d.artifactId === "string" ? d.artifactId.slice(0, 128) : "";
      this.displays.push({ type: "artifact", artifactId: id, ...base });
      this.record({ display: this.displays.length - 1 });
      return;
    }
    let text: string;
    if (d.type === "text" || d.type === "markdown") text = typeof d.data === "string" ? d.data : String(d.data);
    else {
      try {
        text = JSON.stringify(d.data ?? null);
      } catch {
        this.warnings.push("a display was left out: it is not JSON-serializable");
        this.omittedDisplays++;
        return;
      }
    }
    text = maskSecrets(text, this.secrets);
    const inline = text.length > LIMITS.displayChars || this.displayChars + Math.min(text.length, LIMITS.displayChars) > LIMITS.displayTotalChars;
    this.transcript("display", `${text.length > LIMITS.transcriptDisplayChars ? `${text.slice(0, LIMITS.transcriptDisplayChars)}\n…[display cut at ${LIMITS.transcriptDisplayChars} characters]` : text}\n`, ` ${d.type}`);
    let data: unknown;
    if (inline) {
      const room = Math.max(0, Math.min(LIMITS.displayChars, LIMITS.displayTotalChars - this.displayChars));
      data = text.slice(0, room);
      this.displayChars += room;
      this.warnings.push(`a ${d.type} display was cut to ${room} characters`);
      this.displays.push({ type: d.type, data, truncated: true, bytes: Buffer.byteLength(text), ...base });
    } else {
      this.displayChars += text.length;
      if (d.type === "text" || d.type === "markdown") data = text;
      else {
        try {
          data = JSON.parse(text) as unknown;
        } catch {
          data = text;
        }
      }
      this.displays.push({ type: d.type, data, ...base });
    }
    this.record({ display: this.displays.length - 1 });
  }

  /** Releases what the maskers hold back and stops accepting events (a kernel's late output never lands in a finished result). */
  async finish(): Promise<CollectedOutput> {
    if (!this.closed) {
      this.text("stdout", this.maskOut.flush());
      this.text("stderr", this.maskErr.flush());
      this.closed = true;
    }
    await this.spill?.end();
    if (this.omittedDisplays > 0) this.warnings.push(`${this.omittedDisplays} display(s) were left out (limit ${LIMITS.displays} per cell or invalid)`);
    const artifact = this.spill?.describe();
    const unavailable = this.spill?.unavailable === true || artifact?.state === "failed";
    const note = artifact !== undefined && !unavailable ? `; complete output: artifact ${artifact.id}` : unavailable ? "; the complete output could not be stored" : "";
    if (artifact?.capped) this.warnings.push(`the stored copy of the output was cut at ${artifact.bytes} bytes (${artifact.droppedBytes} more were dropped)`);
    const truncated = this.out.truncated || this.err.truncated;
    if (truncated && artifact === undefined && !unavailable) this.warnings.push("output was truncated and no artifact store is available to keep the rest");
    return {
      stdout: this.out.render(note),
      stderr: this.err.render(note),
      stdoutChars: this.out.total,
      stderrChars: this.err.total,
      stdoutTruncated: this.out.truncated,
      stderrTruncated: this.err.truncated,
      displays: this.displays,
      chunks: this.chunks,
      chunksTruncated: this.chunksTruncated,
      warnings: this.warnings,
      artifact,
      artifactUnavailable: unavailable,
    };
  }
}

// The control-frame codec every backend uses between the host and a kernel's private control channel.
//
// A frame is one JSON object per line: `{"v":1,"n":<nonce>,"q":<seq>,"t":<type>, ...}`. The host verifies version, nonce and a strictly
// increasing sequence, bounds the frame size and the JSON depth, and treats anything else as a protocol violation that kills the
// kernel. User code writes to stdout/stderr, which are separate pipes and never parsed as frames.
export const FRAME_VERSION = 1;

/** Frame types a kernel may send, and those the host sends. */
export const KERNEL_FRAME_TYPES = ["ready", "started", "stdout", "stderr", "display", "status", "tool_request", "error", "done", "heartbeat"] as const;
export const HOST_FRAME_TYPES = ["hello", "init", "execute", "interrupt", "reset", "inspect", "shutdown", "tool_reply"] as const;
export type KernelFrameType = (typeof KERNEL_FRAME_TYPES)[number];
export type HostFrameType = (typeof HOST_FRAME_TYPES)[number];

export interface Frame {
  v: number;
  n: string;
  q: number;
  t: string;
  [key: string]: unknown;
}

export class FrameError extends Error {
  constructor(readonly reason: "too_large" | "malformed" | "version" | "nonce" | "sequence" | "type" | "depth", message: string) {
    super(message);
  }
}

const MAX_DEPTH = 32;

function depthOf(v: unknown, d = 0): number {
  if (d > MAX_DEPTH) return d;
  if (typeof v !== "object" || v === null) return d;
  let m = d;
  for (const x of Array.isArray(v) ? v : Object.values(v)) {
    m = Math.max(m, depthOf(x, d + 1));
    if (m > MAX_DEPTH) break;
  }
  return m;
}

/** Splits a byte stream into frames. Partial lines wait for more bytes; a line over the limit is an error, never buffered. */
export class FrameDecoder {
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private last = 0;

  constructor(private readonly nonce: string, private readonly maxFrameBytes: number, private readonly allowed: readonly string[] = KERNEL_FRAME_TYPES) {}

  /** Feeds bytes; returns the complete valid frames in order. Throws {@link FrameError} on the first violation. */
  push(chunk: Buffer): Frame[] {
    const out: Frame[] = [];
    let start = 0;
    for (;;) {
      const nl = chunk.indexOf(0x0a, start);
      if (nl < 0) {
        const rest = chunk.subarray(start);
        this.pendingBytes += rest.length;
        if (this.pendingBytes > this.maxFrameBytes) throw new FrameError("too_large", "control frame too large");
        if (rest.length > 0) this.pending.push(rest);
        return out;
      }
      const piece = chunk.subarray(start, nl);
      this.pendingBytes += piece.length;
      if (this.pendingBytes > this.maxFrameBytes) throw new FrameError("too_large", "control frame too large");
      const line = this.pending.length === 0 ? piece : Buffer.concat([...this.pending, piece]);
      this.pending = [];
      this.pendingBytes = 0;
      start = nl + 1;
      const text = line.toString("utf8").replace(/\r$/, "");
      if (text.length > 0) out.push(this.parse(text));
    }
  }

  private parse(text: string): Frame {
    let v: unknown;
    try {
      v = JSON.parse(text);
    } catch {
      throw new FrameError("malformed", "control frame is not JSON");
    }
    if (typeof v !== "object" || v === null || Array.isArray(v)) throw new FrameError("malformed", "control frame is not an object");
    const f = v as Record<string, unknown>;
    if (f["v"] !== FRAME_VERSION) throw new FrameError("version", "unsupported frame version");
    if (typeof f["n"] !== "string" || f["n"] !== this.nonce) throw new FrameError("nonce", "frame nonce mismatch");
    const q = f["q"];
    if (typeof q !== "number" || !Number.isSafeInteger(q) || q !== this.last + 1) throw new FrameError("sequence", "frame out of sequence");
    if (typeof f["t"] !== "string" || !this.allowed.includes(f["t"])) throw new FrameError("type", "unexpected frame type");
    if (depthOf(f) > MAX_DEPTH) throw new FrameError("depth", "control frame nests too deeply");
    this.last = q;
    return f as Frame;
  }
}

/** Encodes a host frame. `seq` is the caller's own counter (host → kernel sequence is checked by the kernel runner). */
export function encodeFrame(nonce: string, seq: number, type: HostFrameType, body: Record<string, unknown> = {}): Buffer {
  return Buffer.from(`${JSON.stringify({ ...body, v: FRAME_VERSION, n: nonce, q: seq, t: type })}\n`, "utf8");
}

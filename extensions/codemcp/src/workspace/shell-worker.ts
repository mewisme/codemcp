/**
 * Frames spoken with the shell worker (`codemcp-gateway --shell-worker`); twin of `crates/shell-worker/src/frame.rs`.
 *
 * Layout (little endian): magic "CMSW", version u8, kind u8, seq u32, len u32, nonce 16 bytes, payload. The channel is
 * the worker's stdin/stdout. Script output reaches the host only as Stdout/Stderr frames, and every frame carries the
 * run's nonce, which the host chose; bytes that are not a valid frame of this run end the run as a protocol violation.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";

export const FRAME_VERSION = 1;
export const MAX_PAYLOAD = 1 << 20;
export const HEADER = 30;
const MAGIC = Buffer.from("CMSW", "latin1");

export const Kind = { Hello: 1, Ready: 2, Execute: 3, Cancel: 4, Stdout: 5, Stderr: 6, Done: 7, Error: 8 } as const;
export type KindId = (typeof Kind)[keyof typeof Kind];

export interface Frame {
  kind: KindId;
  seq: number;
  payload: Buffer;
}

export class WorkerProtocolError extends Error {}

export const newNonce = (): Buffer => randomBytes(16);

export function encodeFrame(kind: KindId, seq: number, nonce: Buffer, payload: Buffer | string = ""): Buffer {
  const body = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
  if (body.length > MAX_PAYLOAD) throw new WorkerProtocolError("payload too large");
  const head = Buffer.alloc(HEADER);
  MAGIC.copy(head, 0);
  head[4] = FRAME_VERSION;
  head[5] = kind;
  head.writeUInt32LE(seq >>> 0, 6);
  head.writeUInt32LE(body.length, 10);
  nonce.copy(head, 14);
  return Buffer.concat([head, body]);
}

const KINDS = new Set<number>(Object.values(Kind));

/**
 * Incremental frame parser for the worker's stdout. Every frame must carry this run's nonce and the next sequence
 * number (starting at 0); anything else throws {@link WorkerProtocolError}.
 */
export class FrameReader {
  private buf: Buffer = Buffer.alloc(0);
  private expected = 0;

  constructor(private readonly nonce: Buffer) {}

  push(chunk: Buffer): Frame[] {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    const out: Frame[] = [];
    for (;;) {
      if (this.buf.length < HEADER) break;
      if (!this.buf.subarray(0, 4).equals(MAGIC) || this.buf[4] !== FRAME_VERSION) throw new WorkerProtocolError("not a frame");
      const kind = this.buf[5] as number;
      if (!KINDS.has(kind)) throw new WorkerProtocolError("unknown frame kind");
      const len = this.buf.readUInt32LE(10);
      if (len > MAX_PAYLOAD) throw new WorkerProtocolError("frame too large");
      const nonce = this.buf.subarray(14, 30);
      if (!timingSafeEqual(nonce, this.nonce)) throw new WorkerProtocolError("wrong run nonce");
      if (this.buf.length < HEADER + len) break;
      const seq = this.buf.readUInt32LE(6);
      if (seq !== this.expected) throw new WorkerProtocolError("frame out of sequence");
      this.expected = (this.expected + 1) >>> 0;
      out.push({ kind: kind as KindId, seq, payload: Buffer.from(this.buf.subarray(HEADER, HEADER + len)) });
      this.buf = this.buf.subarray(HEADER + len);
    }
    return out;
  }
}

export interface WorkerDone {
  requestId: string;
  exitCode: number | null;
  cancelled: boolean;
  timedOut: boolean;
  exited: boolean;
}

export function parseDone(payload: Buffer): WorkerDone {
  const v: unknown = JSON.parse(payload.toString("utf8"));
  if (typeof v !== "object" || v === null) throw new WorkerProtocolError("bad done frame");
  const o = v as Record<string, unknown>;
  const code = o["exitCode"];
  if ((code !== null && typeof code !== "number") || typeof o["cancelled"] !== "boolean" || typeof o["timedOut"] !== "boolean") throw new WorkerProtocolError("bad done frame");
  return { requestId: String(o["requestId"] ?? ""), exitCode: code as number | null, cancelled: o["cancelled"], timedOut: o["timedOut"], exited: o["exited"] === true };
}

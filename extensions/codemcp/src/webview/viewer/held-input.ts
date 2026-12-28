// What the person holds down in the picture. The browser gets a release for every press it got: also when the pointer is cancelled, when
// the picture loses the keyboard (Alt+Tab never sends the key up) and when only one of two pressed buttons goes up.
import type { PageInput } from "@/ui/browser-viewer";

type Point = { x: number; y: number; modifiers?: number };
type KeyInfo = { key: string; code: string; keyCode: number };

/** Bits of `PointerEvent.buttons` and the button each stands for. */
const BUTTONS = [[1, 0], [4, 1], [2, 2]] as const;

export class HeldInput {
  private buttons = 0;
  private last: Point = { x: 0, y: 0 };
  private readonly keys = new Map<string, KeyInfo>();

  /** The pointer is at `p` with `buttons` down: the presses and releases that lead there. */
  pointer(p: Point, buttons: number): PageInput[] {
    this.last = p;
    const out: PageInput[] = [];
    for (const [bit, button] of BUTTONS) {
      if ((this.buttons ^ buttons) & bit) out.push({ type: buttons & bit ? "down" : "up", ...p, button });
    }
    this.buttons = buttons;
    return out;
  }

  /** A move. A button pressed outside the picture is not a press in it; while one is held, a further press or release comes as a move. */
  move(p: Point, buttons: number): PageInput[] {
    return [...(this.buttons === 0 ? [] : this.pointer(p, buttons)), { type: "move", ...p }];
  }

  /** The browser took the pointer away: nothing is pressed any more. */
  cancelPointer(): PageInput[] {
    return this.pointer(this.last, 0);
  }

  keyDown(k: KeyInfo, text: string | undefined): PageInput[] {
    this.keys.set(k.code || k.key, k);
    return [{ type: "key", down: true, ...k, ...(text !== undefined ? { text } : {}) }];
  }

  /** Only a key whose press was sent has a release to send. */
  keyUp(k: KeyInfo): PageInput[] {
    return this.keys.delete(k.code || k.key) ? [{ type: "key", down: false, ...k }] : [];
  }

  releaseKeys(): PageInput[] {
    const out = [...this.keys.values()].map((k): PageInput => ({ type: "key", down: false, ...k }));
    this.keys.clear();
    return out;
  }

  /** Control ended: the gateway released what was held. */
  clear(): void {
    this.buttons = 0;
    this.keys.clear();
  }
}

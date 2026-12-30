export interface Rect { x: number; y: number; w: number; h: number }

export const WIDTH = 1440;
export const HEIGHT = 1080;

/** Reading column. 1104 px gives the code 66 characters a line, where both long strings wrap at their own `\n`. */
export const COLUMN = 1104;
/** As in the product, header and footer run wider than the reading column. */
const FOOTER_COLUMN = 1328;
export const EDGE = (WIDTH - FOOTER_COLUMN) / 2;
export const FOOTER_TOP = 970;

const RIGHT = EDGE + FOOTER_COLUMN;
const GAP = 15;
const button = (right: number, w: number): Rect => ({ x: right - w, y: FOOTER_TOP + 26, w, h: 58 });

const allow = button(RIGHT, 178);
const session = button(allow.x - GAP, 302);
export const BUTTONS = { deny: button(session.x - GAP, 112), session, allow } as const;

/** "Allow once", in surface pixels. */
export const ALLOW_BUTTON: Rect = BUTTONS.allow;

export const contains = (r: Rect, x: number, y: number): boolean => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;

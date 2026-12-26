// The layout contract of Control Center pages. Stylesheets cannot import these: layout-contract.test.ts holds them equal.

/** A page is never narrower than this; a narrower editor scrolls it sideways. */
export const LAYOUT_MIN = 640;
/** From this page width a list and its details sit side by side; below it (the compact layout) details expand in the list. */
export const SPLIT_MIN = 860;
/** A page is never wider than this; it is centred in a wider editor. */
export const LAYOUT_MAX = 1440;
/** Prose, descriptions and forms are not stretched past this, however wide the page. */
export const READING_WIDTH = 760;

/** The CodeMCP monogram, one path copied unchanged from the brand file. */
export const Monogram = ({ size, color }: { size: number; color: string }) => (
  <svg width={size} height={size} viewBox="0 0 100 100" style={{ flex: "none", display: "block" }}>
    <path fill={color} d="M24 18 H46 V34 H29 Q20 34 20 43 V57 Q20 66 29 66 H31 Q34 66 36.5 62 L57 32 L69 51 L82 32 L96 56 V82 L79 61 L69 78 L57 61 L44 82 H24 Q4 82 4 62 V38 Q4 18 24 18 Z" />
  </svg>
);

// Split the host's plain notice text into readable ideas; never interpret it as
// HTML or Markdown. Intl.Segmenter respects abbreviations, versions and URLs.
// The original text remains unchanged when it describes just one idea.
export function noticePoints(text: string): string[] {
  const value = text.trim();
  if (value === "") return [];
  const segments = value.split(/\s+[·•]\s+/u).flatMap((part) =>
    [...new Intl.Segmenter(undefined, { granularity: "sentence" }).segment(part)]
      .map((segment) => segment.segment.trim()).filter(Boolean),
  );
  return segments.length > 1 ? segments : [value];
}

const WF_CARD_ID_REGEX = /\b([a-z][a-z0-9]{1,15}-\d{4}(?:-[a-z0-9]+)+)\b/gi;
const CARD_ID_BEFORE = /[/.\:\\0-9a-z]/i;
const CARD_ID_AFTER = /[./0-9a-z]/i;

function hasCardIdBoundary(text: string, start: number, end: number): boolean {
  const before = start > 0 ? text[start - 1] : '';
  const after = end < text.length ? text[end] : '';
  if (before && CARD_ID_BEFORE.test(before)) return false;
  if (after && CARD_ID_AFTER.test(after)) return false;
  return true;
}

export function extractWfCardIds(parts: readonly string[], limit: number): string[] {
  if (limit <= 0) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of parts) {
    for (const match of part.matchAll(WF_CARD_ID_REGEX)) {
      const raw = match[1];
      if (!raw || match.index === undefined) continue;
      const idStart = match.index + match[0].indexOf(raw);
      const idEnd = idStart + raw.length;
      if (!hasCardIdBoundary(part, idStart, idEnd)) continue;
      const key = raw.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(key);
      if (result.length >= limit) return result;
    }
  }
  return result;
}

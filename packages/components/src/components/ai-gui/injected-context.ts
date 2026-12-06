const contextKinds = {
  INSTRUCTIONS: 'project-rules',
  environment_context: 'environment',
  'permissions instructions': 'environment',
  skills_instructions: 'skills',
} as const;

export type InjectedContextKind = (typeof contextKinds)[keyof typeof contextKinds];
export type ContextSegment = { text: string; kind: InjectedContextKind | null };

export function splitInjectedContext(
  role: unknown,
  contentType: unknown,
  text: string
): ContextSegment[] {
  if (contentType !== 'input_text' || (role !== 'user' && role !== 'developer')) {
    return [{ text, kind: null }];
  }

  // ACP replay can concatenate consecutive context blocks and the prompt.
  // Once prose starts, later markers belong to that prose.
  const opener =
    /\s*((?:# AGENTS\.md instructions(?: for [^\r\n]+)?\r?\n\s*(?=<INSTRUCTIONS>))?<([^<>]+)>)/y;
  const segments: ContextSegment[] = [];
  let cursor = 0;
  for (let match = opener.exec(text); match; match = opener.exec(text)) {
    const [, opening, tag] = match;
    if (!opening || !tag || !isContextTag(tag)) break;
    const closer = `</${tag}>`;
    const closingIndex = text.indexOf(closer, opener.lastIndex);
    if (closingIndex < 0) break;
    const end = closingIndex + closer.length;
    segments.push({
      text: text.slice(opener.lastIndex - opening.length, end),
      kind: contextKinds[tag],
    });
    cursor = end;
    opener.lastIndex = cursor;
  }
  if (cursor < text.length) segments.push({ text: text.slice(cursor), kind: null });
  return segments;
}

function isContextTag(tag: string): tag is keyof typeof contextKinds {
  return Object.hasOwn(contextKinds, tag);
}

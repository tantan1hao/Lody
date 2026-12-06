type WfCardLink = { id?: string; of?: string };

function cardIndex<T extends WfCardLink>(cards: readonly T[]): Map<string, T> {
  const byId = new Map<string, T>();
  for (const card of cards) {
    const id = card.id?.trim();
    if (!id) continue;
    byId.set(id, card);
    byId.set(id.toLowerCase(), card);
  }
  return byId;
}

/** 顺着 of 走到根卡。of 指向的卡不在列表里时，那个卡号就是根。 */
function rootOf(card: WfCardLink, byId: Map<string, WfCardLink>): string {
  const seen = new Set<string>();
  let current: WfCardLink | undefined = card;
  let root = card.id?.trim() || '';
  while (current) {
    const id = current.id?.trim() ?? '';
    if (id) {
      if (seen.has(id.toLowerCase())) break;
      seen.add(id.toLowerCase());
      root = id;
    }
    const parentId: string | undefined = current.of?.trim();
    if (!parentId || seen.has(parentId.toLowerCase())) break;
    root = parentId;
    current = byId.get(parentId) ?? byId.get(parentId.toLowerCase());
    if (!current) break;
  }
  return root.toLowerCase();
}

/** Keep the latest card in each of-linked family, preserving family order. */
export function latestWfCards<T extends WfCardLink>(
  cards: readonly T[],
  updatedAt: (card: T) => number
): T[] {
  const byId = cardIndex(cards);
  const latest = new Map<string, T>();
  cards.forEach((card, index) => {
    const key = card.id?.trim() ? rootOf(card, byId) : `anon:${index}`;
    const previous = latest.get(key);
    if (
      !previous ||
      updatedAt(card) > updatedAt(previous) ||
      (updatedAt(card) === updatedAt(previous) &&
        (card.id ?? '').localeCompare(previous.id ?? '') < 0)
    ) {
      latest.set(key, card);
    }
  });
  return [...latest.values()];
}

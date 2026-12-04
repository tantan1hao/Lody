import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';

import { matchWholeFilePath, splitTextIntoFilePathSegments } from './linkify-file-paths.ts';
import { remarkSingleDollarTextMath } from './markdown-single-dollar-math.ts';

type MdastNode = {
  type: string;
  value?: string;
  children?: MdastNode[];
  url?: string;
  alt?: string;
  title?: string | null;
};

// Stop at the first non-ASCII character so a Chinese comma does not swallow
// the card id that follows: https://example.com，lody-1203-ux01
const AUTOLINK_PATTERN = /(https?:\/\/[^\s<\u0080-\uFFFF]+|www\.[^\s<\u0080-\uFFFF]+)/giu;

// GFM autolinks keep going through a Chinese comma, and `www.` links store
// `http://` on the url while the visible text omits it. Put the comma and the
// prose after it back into a text node. Leave an explicit link destination as
// the author wrote it.
const splitSwallowedComma = (node: MdastNode): MdastNode[] | null => {
  if (node.type !== 'link' || typeof node.url !== 'string') return null;
  const onlyChild = node.children?.length === 1 ? node.children[0] : undefined;
  if (!onlyChild || onlyChild.type !== 'text' || typeof onlyChild.value !== 'string') return null;
  const text = onlyChild.value;
  const url = node.url;
  const autolink = text === url || url === `http://${text}` || url === `https://${text}`;
  if (!autolink) return null;
  const cut = text.indexOf('，');
  if (cut <= 0) return null;
  const visible = text.slice(0, cut);
  const rest = text.slice(cut);
  const nextUrl = text === url ? visible : url.slice(0, url.length - (text.length - cut));
  return [
    { ...node, url: nextUrl, children: [{ type: 'text', value: visible }] },
    { type: 'text', value: rest },
  ];
};

const countChar = (value: string, char: string) =>
  Array.from(value).reduce((count, current) => count + (current === char ? 1 : 0), 0);

const splitAutolinkTrailing = (value: string) => {
  let url = value;
  let trailing = '';

  while (url.length > 0) {
    const last = url[url.length - 1];
    if (!last) break;

    if (last === ')' && countChar(url, ')') <= countChar(url, '(')) break;
    if (last === ']' && countChar(url, ']') <= countChar(url, '[')) break;
    if (last === '}' && countChar(url, '}') <= countChar(url, '{')) break;

    if (!/[\]})"'.,:;!?，。！？；：”’»›]+/u.test(last)) break;

    trailing = `${last}${trailing}`;
    url = url.slice(0, -1);
  }

  return { url, trailing };
};

const linkifyTextValue = (value: string): MdastNode[] => {
  const result: MdastNode[] = [];
  AUTOLINK_PATTERN.lastIndex = 0;

  let cursor = 0;
  let match = AUTOLINK_PATTERN.exec(value);
  if (!match) {
    return [{ type: 'text', value }];
  }

  while (match) {
    const rawUrl = match[0];
    const matchStart = match.index;
    const matchEnd = matchStart + rawUrl.length;

    if (matchStart > cursor) {
      result.push({ type: 'text', value: value.slice(cursor, matchStart) });
    }

    const { url, trailing } = splitAutolinkTrailing(rawUrl);
    if (url.length === 0) {
      result.push({ type: 'text', value: rawUrl });
    } else {
      const href = url.startsWith('www.') ? `https://${url}` : url;
      result.push({
        type: 'link',
        url: href,
        title: null,
        children: [{ type: 'text', value: url }],
      });

      if (trailing.length > 0) {
        result.push({ type: 'text', value: trailing });
      }
    }

    cursor = matchEnd;
    match = AUTOLINK_PATTERN.exec(value);
  }

  if (cursor < value.length) {
    result.push({ type: 'text', value: value.slice(cursor) });
  }

  return result;
};

const remarkLinkifyPlainUrls = () => {
  const walk = (node: MdastNode) => {
    if (node.type === 'link' || node.type === 'linkReference') return;
    if (node.type === 'code') return;

    const children = node.children;
    if (!Array.isArray(children) || children.length === 0) return;

    const nextChildren: MdastNode[] = [];
    for (const child of children) {
      const splitAutolink = splitSwallowedComma(child);
      if (splitAutolink) {
        const [linkNode, restNode] = splitAutolink;
        nextChildren.push(linkNode!);
        if (restNode?.type === 'text' && typeof restNode.value === 'string') {
          nextChildren.push(...linkifyTextValue(restNode.value));
        }
        continue;
      }

      if (child.type === 'text' && typeof child.value === 'string') {
        const linkified = linkifyTextValue(child.value);
        nextChildren.push(...linkified);
        continue;
      }

      if (child.type === 'inlineCode' && typeof child.value === 'string') {
        const value = child.value;
        AUTOLINK_PATTERN.lastIndex = 0;
        if (AUTOLINK_PATTERN.test(value)) {
          const linkified = linkifyTextValue(value);
          const wrappedChildren: MdastNode[] = linkified.map((n) => {
            if (n.type === 'link') {
              return {
                ...n,
                children: [{ type: 'inlineCode', value: (n.children?.[0] as MdastNode)?.value }],
              };
            }
            return { type: 'inlineCode', value: n.value };
          });
          nextChildren.push(...wrappedChildren);
        } else {
          nextChildren.push(child);
        }
        continue;
      }

      nextChildren.push(child);
      walk(child);
    }

    node.children = nextChildren;
  };

  return (tree: unknown) => {
    if (typeof tree !== 'object' || tree === null) return;
    const root = tree as MdastNode;
    if (typeof root.type !== 'string') return;
    walk(root);
  };
};

// Auto-link bare file paths (text + whole-content inline code) into the same
// `link` nodes that explicit markdown file links use, so they flow through the
// `a` -> AgentFileLink renderer. Runs AFTER URL linkify so URLs are already
// `link` nodes (which this walk skips) and can't be re-grabbed as paths.
const buildFilePathLinkNode = (path: string): MdastNode => ({
  type: 'link',
  url: path,
  title: null,
  children: [{ type: 'text', value: path }],
});

const remarkLinkifyFilePaths = () => {
  const walk = (node: MdastNode) => {
    if (node.type === 'link' || node.type === 'linkReference') return;
    if (node.type === 'code') return;

    const children = node.children;
    if (!Array.isArray(children) || children.length === 0) return;

    const nextChildren: MdastNode[] = [];
    for (const child of children) {
      if (child.type === 'text' && typeof child.value === 'string') {
        const segments = splitTextIntoFilePathSegments(child.value);
        if (segments.length === 1 && segments[0]?.type === 'text') {
          nextChildren.push(child);
          continue;
        }
        for (const segment of segments) {
          nextChildren.push(
            segment.type === 'path'
              ? buildFilePathLinkNode(segment.value)
              : { type: 'text', value: segment.value }
          );
        }
        continue;
      }

      if (child.type === 'inlineCode' && typeof child.value === 'string') {
        const path = matchWholeFilePath(child.value);
        nextChildren.push(path ? buildFilePathLinkNode(path) : child);
        continue;
      }

      nextChildren.push(child);
      walk(child);
    }

    node.children = nextChildren;
  };

  return (tree: unknown) => {
    if (typeof tree !== 'object' || tree === null) return;
    const root = tree as MdastNode;
    if (typeof root.type !== 'string') return;
    walk(root);
  };
};

// Same remark list the assistant markdown renderer passes to Streamdown.
export const MARKDOWN_REMARK_PLUGINS = [
  remarkGfm,
  remarkLinkifyPlainUrls,
  remarkLinkifyFilePaths,
  remarkSingleDollarTextMath,
];

// Streamdown turns raw HTML nodes into text when rehype-raw is off (chat).
const remarkHtmlAsText = () => (tree: MdastNode) => {
  const walk = (node: MdastNode) => {
    if (!node.children) return;
    node.children = node.children.map((child) =>
      child.type === 'html' ? { type: 'text', value: child.value ?? '' } : child
    );
    for (const child of node.children) walk(child);
  };
  walk(tree);
};

export function parseAssistantMarkdown(markdown: string): MdastNode {
  const processor = unified().use(remarkParse);
  for (const plugin of MARKDOWN_REMARK_PLUGINS) {
    processor.use(plugin as never);
  }
  processor.use(remarkHtmlAsText as never);
  return processor.runSync(processor.parse(markdown)) as MdastNode;
}

const PATH_BREAK = /[\s，。！？；：、]/;

/** A file URL and its #fragment are one token, even when Markdown splits the hash. */
export function maskFileUrls(markdown: string): string {
  return markdown.replace(/file:\/\/\S+/gi, (token) => ' '.repeat(token.length));
}

/** Drop a whole path or file URL, including a #fragment and a Chinese filename. */
export function maskPathsAndFileUrls(value: string): string {
  const skip = new Array<boolean>(value.length).fill(false);
  const isBreak = (char: string) => PATH_BREAK.test(char);
  for (let index = 0; index < value.length; index += 1) {
    if (value[index] !== '/') continue;
    let start = index;
    let end = index + 1;
    while (start > 0 && !isBreak(value[start - 1]!)) start -= 1;
    while (end < value.length && !isBreak(value[end]!)) end += 1;
    for (let cursor = start; cursor < end; cursor += 1) skip[cursor] = true;
  }
  if (!skip.some(Boolean)) return value;
  let masked = '';
  for (let index = 0; index < value.length; index += 1) {
    masked += skip[index] ? ' ' : value[index];
  }
  return masked;
}

/** Plain text and inline code only. Links, images (including alt), and code blocks are omitted. */
export function collectAssistantMarkdownCardText(markdown: string): string[] {
  const parts: string[] = [];
  const visit = (node: MdastNode) => {
    if (
      node.type === 'code' ||
      node.type === 'math' ||
      node.type === 'inlineMath' ||
      node.type === 'image' ||
      node.type === 'imageReference' ||
      node.type === 'link' ||
      node.type === 'linkReference' ||
      node.type === 'definition'
    ) {
      return;
    }
    if (node.type === 'text' || node.type === 'inlineCode') {
      const value = maskPathsAndFileUrls(node.value ?? '');
      if (value.trim()) parts.push(value);
      return;
    }
    for (const child of node.children ?? []) visit(child);
  };
  visit(parseAssistantMarkdown(maskFileUrls(markdown)));
  return parts;
}

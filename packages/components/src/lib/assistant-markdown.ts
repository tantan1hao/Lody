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

const firstNonAsciiIndex = (value: string): number => {
  for (let index = 0; index < value.length; ) {
    const code = value.codePointAt(index);
    if (code === undefined) break;
    if (code > 0x7f) return index;
    index += code > 0xffff ? 2 : 1;
  }
  return -1;
};

// remark-gfm autolinks run at parse time and keep characters through the first
// whitespace, including a following Chinese comma and card id. Trim those back
// to the same ASCII boundary this file's own autolink uses.
const splitAutolinkAtNonAscii = (node: MdastNode): MdastNode[] | null => {
  if (node.type !== 'link' || typeof node.url !== 'string') return null;
  const onlyChild = node.children?.length === 1 ? node.children[0] : undefined;
  if (!onlyChild || onlyChild.type !== 'text' || onlyChild.value !== node.url) return null;
  const cut = firstNonAsciiIndex(node.url);
  if (cut <= 0) return null;
  const url = node.url.slice(0, cut);
  const rest = node.url.slice(cut);
  return [
    { ...node, url, children: [{ type: 'text', value: url }] },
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
      const splitAutolink = splitAutolinkAtNonAscii(child);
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

function isLinkAddress(value: string, url: string): boolean {
  return value === url || url === `https://${value}` || url === `http://${value}`;
}

/** Plain text and inline code, in document order. Code blocks and link/image addresses are omitted. */
export function collectAssistantMarkdownCardText(markdown: string): string[] {
  const parts: string[] = [];
  const visit = (node: MdastNode, address: string | null) => {
    if (node.type === 'code' || node.type === 'math' || node.type === 'inlineMath') return;
    if (node.type === 'image' || node.type === 'imageReference') {
      const url = typeof node.url === 'string' ? node.url : '';
      if (typeof node.alt === 'string' && url && !isLinkAddress(node.alt, url)) {
        parts.push(node.alt);
      } else if (typeof node.alt === 'string' && !url) {
        parts.push(node.alt);
      }
      return;
    }
    if (node.type === 'link' || node.type === 'linkReference' || node.type === 'definition') {
      const url = typeof node.url === 'string' ? node.url : address;
      for (const child of node.children ?? []) visit(child, url);
      return;
    }
    if (node.type === 'text' || node.type === 'inlineCode') {
      const value = node.value ?? '';
      if (address && isLinkAddress(value, address)) return;
      if (value) parts.push(value);
      return;
    }
    for (const child of node.children ?? []) visit(child, address);
  };
  visit(parseAssistantMarkdown(markdown), null);
  return parts;
}

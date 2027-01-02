import { promptMatchRanges } from "@/rich-text";

const BLOCK_TAGS = new Set(["p", "pre", "li", "td", "th", "h1", "h2", "h3", "h4", "h5", "h6"]);
const IGNORED_TAGS = new Set(["annotation", "annotation-xml", "button", "svg", "script", "style"]);

const BLOCKS = [
  ...Array.from(BLOCK_TAGS).flatMap((tag) => [tag, `[data-paseo-markdown-tag="${tag}"]`]),
  '[role="math"][data-display="block"]',
].join(",");
const PLUGIN_BLOCKS = `${BLOCKS},div`;
const IGNORED =
  '[data-paseo-markdown-ignore="true"], [aria-hidden="true"], .katex-mathml, annotation, annotation-xml, button, [role="button"], svg, script, style';

function isBlockElement(el: Element, pluginRow: boolean): boolean {
  const tag = el.localName;
  if (BLOCK_TAGS.has(tag) || (pluginRow && tag === "div")) return true;
  const mdTag = el.getAttribute("data-paseo-markdown-tag");
  if (mdTag !== null && BLOCK_TAGS.has(mdTag)) return true;
  return el.getAttribute("role") === "math" && el.getAttribute("data-display") === "block";
}

function isIgnoredElement(el: Element): boolean {
  if (IGNORED_TAGS.has(el.localName)) return true;
  if (el.getAttribute("data-paseo-markdown-ignore") === "true") return true;
  if (el.getAttribute("aria-hidden") === "true") return true;
  if (el.getAttribute("role") === "button") return true;
  return el.classList.contains("katex-mathml");
}

/** Rendered rows carrying a source message identity, in reading order. */
export function findMessageRows(root: HTMLElement | null, messageId: string): HTMLElement[] {
  if (!root) return [];
  return Array.from(
    root.querySelectorAll<HTMLElement>(`[data-message-id="${CSS.escape(messageId)}"]`),
  );
}

/** Occurrences in one message, ordered by row and then by position inside the row. */
export function findMessageMatches(
  root: HTMLElement | null,
  messageId: string,
  query: string,
): Range[] {
  const pattern = searchPatternForQuery(query);
  if (!pattern) return [];
  return findMessageRows(root, messageId).flatMap((row) =>
    findRenderedMatches(row, query, pattern),
  );
}

const SEARCH_PATTERN_CACHE_MAX = 32;
const searchPatternCache = new Map<string, RegExp>();
function searchPatternForQuery(query: string): RegExp | null {
  const trimmed = query.trim();
  if (!trimmed) return null;
  let pattern = searchPatternCache.get(trimmed);
  if (!pattern) {
    const source = trimmed
      .split(/\s+/)
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("\\s+");
    pattern = new RegExp(source, "giu");
    if (searchPatternCache.size >= SEARCH_PATTERN_CACHE_MAX) searchPatternCache.clear();
    searchPatternCache.set(trimmed, pattern);
  }
  return pattern;
}

function advanceToNextNode(node: Node, content: HTMLElement, blockStack: Element[]): Node | null {
  let current: Node = node;
  let next: Node | null = current.nextSibling;
  while (!next) {
    const parent: Node | null = current.parentNode;
    if (!parent || parent === content) return null;
    if (parent === blockStack[blockStack.length - 1]) {
      blockStack.pop();
    }
    current = parent;
    next = current.nextSibling;
  }
  return next;
}

function collectContentTextGroups(
  content: HTMLElement,
  pluginRow: boolean,
  blocks: string,
  groups: (Text | HTMLBRElement)[][],
): void {
  if (content.closest(IGNORED)) return;
  let group: { block: Element; texts: (Text | HTMLBRElement)[] } | undefined;
  const blockStack: Element[] = [content.closest(blocks) ?? content];
  let lastCheckedParent: Element | null = null;
  let lastParentVisible = false;

  let node: Node | null = content.firstChild;
  while (node) {
    if (node.nodeType === 1 && !(node instanceof HTMLBRElement)) {
      const el = node as Element;
      const block = isBlockElement(el, pluginRow);
      // Even an empty nested block separates the text before and after it.
      if (block) group = undefined;
      if (!isIgnoredElement(el) && el.firstChild) {
        if (block) blockStack.push(el);
        node = el.firstChild;
        continue;
      }
    } else if (node instanceof Text || node instanceof HTMLBRElement) {
      let visible = true;
      if (pluginRow && node instanceof HTMLBRElement) {
        visible = node.checkVisibility();
      } else if (pluginRow) {
        const parent = node.parentElement;
        if (parent !== lastCheckedParent) {
          lastCheckedParent = parent;
          lastParentVisible = Boolean(
            parent?.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
          );
        }
        visible = lastParentVisible;
      }
      if (visible) {
        const block = blockStack[blockStack.length - 1]!;
        if (group?.block !== block) {
          group = { block, texts: [] };
          groups.push(group.texts);
        }
        group.texts.push(node);
      }
    }

    node = advanceToNextNode(node, content, blockStack);
  }
}

/** The elements of a row whose text is searched, each on its own. */
function searchedElements(row: HTMLElement): Iterable<HTMLElement> {
  // A plugin renderer owns the DOM of the message it replaced and sets no markers, so the
  // whole row is searched.
  if (row.dataset.pluginRow === "true") return [row];
  return row.querySelectorAll<HTMLElement>('[data-message-text="true"]');
}

function advanceZeroLengthIndex(pattern: RegExp, text: string, totalLength: number): boolean {
  if (pattern.lastIndex >= totalLength) return false;
  const code = text.charCodeAt(pattern.lastIndex);
  pattern.lastIndex +=
    code >= 0xd800 && code <= 0xdbff && pattern.lastIndex + 1 < totalLength ? 2 : 1;
  return true;
}

function createMatchRange(
  start: Text | HTMLBRElement,
  startOffset: number,
  end: Text | HTMLBRElement,
  endOffset: number,
): Range {
  const range = document.createRange();
  if (start instanceof Text) range.setStart(start, startOffset);
  else range.setStartBefore(start);
  if (end instanceof Text) range.setEnd(end, endOffset);
  else range.setEndAfter(end);
  return range;
}

function collectGroupMatches(
  texts: (Text | HTMLBRElement)[],
  pattern: RegExp,
  ranges: Range[],
): void {
  const nodes: (Text | HTMLBRElement)[] = [];
  const ends: number[] = [];
  const parts: string[] = [];
  let totalLength = 0;
  for (let i = 0; i < texts.length; i++) {
    const node = texts[i]!;
    const data = node instanceof Text ? node.data : "\n";
    if (data.length === 0) continue;
    totalLength += data.length;
    nodes.push(node);
    ends.push(totalLength);
    parts.push(data);
  }
  const count = nodes.length;
  if (count === 0) return;

  const text = count === 1 ? parts[0]! : parts.join("");
  pattern.lastIndex = 0;
  let startIdx = 0;
  let endIdx = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const matchStart = match.index;
    const matchLength = match[0].length;
    if (matchLength === 0 && !advanceZeroLengthIndex(pattern, text, totalLength)) break;

    while (startIdx < count && ends[startIdx]! <= matchStart) startIdx++;
    if (startIdx >= count) break;

    const endOffset = matchStart + matchLength;
    if (endOffset === 0) continue;
    if (matchLength > 0 && endIdx < startIdx) endIdx = startIdx;
    while (endIdx < count && ends[endIdx]! < endOffset) endIdx++;
    if (endIdx >= count) continue;

    const startBase = startIdx === 0 ? 0 : ends[startIdx - 1]!;
    const endBase = endIdx === 0 ? 0 : ends[endIdx - 1]!;
    ranges.push(
      createMatchRange(
        nodes[startIdx]!,
        matchStart - startBase,
        nodes[endIdx]!,
        endOffset - endBase,
      ),
    );
  }
}

/** Local offsets belong to the DOM that supplied the text, never to a host parser. */
export function findRenderedMatches(
  row: HTMLElement,
  query: string,
  compiledPattern?: RegExp,
): Range[] {
  const pattern = compiledPattern ?? searchPatternForQuery(query);
  if (!pattern) return [];
  const pluginRow = row.dataset.pluginRow === "true";
  const blocks = pluginRow ? PLUGIN_BLOCKS : BLOCKS;
  const ranges: Range[] = [];
  for (const content of searchedElements(row)) {
    pattern.lastIndex = 0;
    // A sent prompt shortens what it names, so it is searched as written.
    const promptRanges = promptMatchRanges(content, pattern);
    if (promptRanges !== null) {
      for (let i = 0; i < promptRanges.length; i++) ranges.push(promptRanges[i]!);
      continue;
    }
    const groups: (Text | HTMLBRElement)[][] = [];
    collectContentTextGroups(content, pluginRow, blocks, groups);
    for (const texts of groups) {
      collectGroupMatches(texts, pattern, ranges);
    }
  }
  return ranges;
}

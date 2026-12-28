import { LogCallItem } from './types';
import { buildLineOffsets } from './parser';

export interface HideFoldingSpan {
  startLine: number;
  endLine: number;
  kind: 'hide-anchored' | 'multiline-self';
}

/**
 * Strips a trailing Python comment from a single line, ignoring '#' inside quotes.
 */
export function stripTrailingComment(lineText: string): string {
  let i = 0;
  const len = lineText.length;
  let activeQuote: string | null = null;

  while (i < len) {
    const ch = lineText[i];
    if (activeQuote) {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === activeQuote) {
        activeQuote = null;
      }
      i++;
      continue;
    }

    if (ch === '"' || ch === "'") {
      activeQuote = ch;
      i++;
      continue;
    }

    if (ch === '#') {
      return lineText.slice(0, i);
    }

    i++;
  }

  return lineText;
}

/**
 * Checks whether a preceding line can safely host a hide-mode folding range
 * without colliding with Python block/indent folding headers or blank lines.
 */
export function isSafeAnchorLine(lineText: string): boolean {
  const trimmed = lineText.trim();
  if (!trimmed) {
    return false;
  }

  // Pure comment lines are safe unless they are explicit editor region markers.
  if (trimmed.startsWith('#')) {
    return !/^#\s*(?:end)?region\b/i.test(trimmed);
  }

  const codeWithoutComment = stripTrailingComment(lineText).trimEnd();
  if (!codeWithoutComment) {
    return false;
  }

  const lastChar = codeWithoutComment[codeWithoutComment.length - 1];
  // Avoid colliding with compound statement headers (def/class/if/for/...:),
  // line continuations, or opening brackets that typically start indent folds.
  if (
    lastChar === ':' ||
    lastChar === '\\' ||
    lastChar === '(' ||
    lastChar === '[' ||
    lastChar === '{'
  ) {
    return false;
  }

  return true;
}

function getLineSliceBounds(
  text: string,
  lineOffsets: number[],
  line: number
): { start: number; end: number } {
  const start = lineOffsets[line];
  let end = line + 1 < lineOffsets.length ? lineOffsets[line + 1] - 1 : text.length;
  if (end > start && text[end - 1] === '\r') {
    end -= 1;
  }
  return { start, end };
}

function isOnlyWhitespaceOrSemicolon(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== ';') {
      return false;
    }
  }
  return true;
}

/**
 * Computes which log items occupy lines exclusively (only whitespace / ';' outside calls)
 * and builds merged folding ranges for Hide mode with safe fallback when anchoring conflicts.
 */
export function computeHideFoldingRanges(
  text: string,
  items: readonly LogCallItem[],
  lineOffsets: number[] = buildLineOffsets(text)
): HideFoldingSpan[] {
  if (items.length === 0) {
    return [];
  }

  // 1. Collect per-line item spans overlapping each line.
  const lineSpans = new Map<number, Array<{ start: number; end: number; itemIndex: number }>>();
  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx];
    for (let line = item.startLine; line <= item.endLine; line++) {
      const bounds = getLineSliceBounds(text, lineOffsets, line);
      const overlapStart = Math.max(bounds.start, item.startOffset);
      const overlapEnd = Math.min(bounds.end, item.endOffset);
      let spans = lineSpans.get(line);
      if (!spans) {
        spans = [];
        lineSpans.set(line, spans);
      }
      spans.push({ start: overlapStart, end: overlapEnd, itemIndex: idx });
    }
  }

  // 2. Determine which lines contain nothing except log calls, whitespace, and ';'.
  const pureLines = new Set<number>();
  for (const [line, spans] of lineSpans.entries()) {
    const bounds = getLineSliceBounds(text, lineOffsets, line);
    const sorted = [...spans].sort((a, b) => a.start - b.start);
    let cursor = bounds.start;
    let isPure = true;

    for (const span of sorted) {
      if (span.start > cursor) {
        if (!isOnlyWhitespaceOrSemicolon(text.slice(cursor, span.start))) {
          isPure = false;
          break;
        }
      }
      if (span.end > cursor) {
        cursor = span.end;
      }
    }

    if (isPure && cursor < bounds.end) {
      if (!isOnlyWhitespaceOrSemicolon(text.slice(cursor, bounds.end))) {
        isPure = false;
      }
    }

    if (isPure) {
      pureLines.add(line);
    }
  }

  // 3. A log item is standalone only if every line it spans is pure.
  const itemIsStandalone = items.map(item => {
    for (let line = item.startLine; line <= item.endLine; line++) {
      if (!pureLines.has(line)) {
        return false;
      }
    }
    return true;
  });

  // 4. A line is hideable for folding only if it is pure and all items touching it are standalone.
  const hideableLines: number[] = [];
  for (const [line, spans] of lineSpans.entries()) {
    if (!pureLines.has(line)) continue;
    if (spans.every(span => itemIsStandalone[span.itemIndex])) {
      hideableLines.push(line);
    }
  }
  hideableLines.sort((a, b) => a - b);

  // 5. Merge adjacent hideable lines into contiguous blocks.
  const blocks: Array<{ startLine: number; endLine: number }> = [];
  for (const line of hideableLines) {
    const last = blocks[blocks.length - 1];
    if (last && line === last.endLine + 1) {
      last.endLine = line;
    } else {
      blocks.push({ startLine: line, endLine: line });
    }
  }

  // 6. Anchor each block to the previous line when safe; otherwise fall back safely.
  const ranges: HideFoldingSpan[] = [];
  for (const block of blocks) {
    if (block.startLine > 0) {
      const anchorLine = block.startLine - 1;
      const anchorBounds = getLineSliceBounds(text, lineOffsets, anchorLine);
      const anchorText = text.slice(anchorBounds.start, anchorBounds.end);

      if (isSafeAnchorLine(anchorText)) {
        ranges.push({
          startLine: anchorLine,
          endLine: block.endLine,
          kind: 'hide-anchored'
        });
        continue;
      }
    }

    // Fallback: multi-line blocks fold on themselves; single-line blocks rely on display:none.
    if (block.endLine > block.startLine) {
      ranges.push({
        startLine: block.startLine,
        endLine: block.endLine,
        kind: 'multiline-self'
      });
    }
  }

  return ranges;
}

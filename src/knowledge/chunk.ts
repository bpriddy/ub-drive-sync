/**
 * chunk.ts — a document's text as passages to embed and cite (UB D49).
 *
 * Passages follow the text's own structure: paragraphs are kept whole and
 * joined until a passage reaches TARGET characters; a paragraph longer than
 * MAX is split at sentence ends, then at spaces. Each passage carries where it
 * starts, for citing:
 *   - a page ("p. 3") when the text has form feeds (PDF pages);
 *   - otherwise the last heading above it: extractText marks slides, sheets
 *     and document sections with Markdown headings ("## Slide 4").
 */

export interface Passage {
  ord: number;
  locator: string | null;
  text: string;
}

export const TARGET = 1200;
export const MAX = 1800;

const HEADING = /^#{1,6}\s+(.+?)\s*$/;

export function chunkText(text: string): Passage[] {
  const pages = text.split('\f');
  const paged = pages.length > 1;
  const out: Passage[] = [];
  let heading: string | null = null;

  pages.forEach((page, i) => {
    let buffer: string[] = [];
    let bufferLocator: string | null = null;
    const flush = () => {
      const joined = buffer.join('\n\n').trim();
      if (joined) out.push({ ord: out.length, locator: bufferLocator, text: joined });
      buffer = [];
    };
    const here = () => (paged ? `p. ${i + 1}` : heading);

    for (const block of page.split(/\n\s*\n/)) {
      const trimmed = block.trim();
      if (!trimmed) continue;
      const firstLine = trimmed.split('\n', 1)[0]!;
      const isHeading = HEADING.exec(firstLine);
      if (isHeading) {
        // A new section starts a new passage, so its locator is right.
        flush();
        heading = isHeading[1]!;
      }
      for (const piece of split(trimmed)) {
        if (buffer.length === 0) bufferLocator = here();
        const size = buffer.reduce((n, b) => n + b.length + 2, 0);
        if (buffer.length > 0 && size + piece.length > TARGET) {
          flush();
          bufferLocator = here();
        }
        buffer.push(piece);
      }
    }
    flush();
  });
  return out;
}

/** A paragraph as pieces of at most MAX characters. */
function split(paragraph: string): string[] {
  if (paragraph.length <= MAX) return [paragraph];
  const pieces: string[] = [];
  let rest = paragraph;
  while (rest.length > MAX) {
    const window = rest.slice(0, MAX);
    const sentence = Math.max(window.lastIndexOf('. '), window.lastIndexOf('.\n'));
    const space = window.lastIndexOf(' ');
    const cut = sentence > MAX / 2 ? sentence + 1 : space > MAX / 2 ? space : MAX;
    pieces.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) pieces.push(rest);
  return pieces;
}

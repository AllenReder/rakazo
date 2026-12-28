import { parseMarkdown } from "chat";

type Node = {
  type: string;
  children?: Node[];
  position?: { start: { offset?: number; line: number }; end: { offset?: number; line: number } };
};

// A definition can resolve a link or footnote anywhere in the reply.
const defines = (node: Node): boolean =>
  node.type === "definition" ||
  node.type === "footnoteDefinition" ||
  Boolean(node.children?.some(defines));

/** Whether a formula opened in this text is still waiting for its closing line. */
const opensMath = (source: string) =>
  (source.match(/\$\$/g)?.length ?? 0) % 2 === 1 ||
  (/^ {0,3}\\\[/m.test(source) && !/\\\][ \t]*$/.test(source));

/**
 * Splits a reply at the blank lines between its top-level blocks, as the web app does. A heading
 * opens the text below it, and past `max` the shortest neighbours share a message.
 */
export function replyBubbles(text: string, max: number): string[] {
  if (!/\n[ \t]*\r?\n/.test(text)) return [text];
  let nodes: Node[];
  try {
    nodes = parseMarkdown(text).children as Node[];
  } catch {
    return [text];
  }
  if (nodes.some(defines)) return [text];
  const pieces: { start: number; end: number }[] = [];
  let previous: Node | undefined;
  for (const node of nodes) {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) return [text];
    const open = pieces.at(-1);
    const joins =
      open &&
      previous &&
      (previous.type === "heading" ||
        previous.type === "html" ||
        node.type === "html" ||
        node.position!.start.line <= previous.position!.end.line + 1 ||
        (previous.type !== "code" && opensMath(text.slice(open.start, open.end))));
    // The gap between two messages already separates them.
    if (node.type === "thematicBreak" && !joins) {
      previous = undefined;
      continue;
    }
    if (joins) open.end = end;
    // Keep the indentation of a first line.
    else pieces.push({ start: text.lastIndexOf("\n", start - 1) + 1, end });
    previous = node;
  }
  while (pieces.length > max) {
    let at = 0;
    const size = (i: number) => pieces[i + 1]!.end - pieces[i]!.start;
    for (let i = 1; i < pieces.length - 1; i++) if (size(i) < size(at)) at = i;
    pieces.splice(at, 2, { start: pieces[at]!.start, end: pieces[at + 1]!.end });
  }
  return pieces.length > 1 ? pieces.map((p) => text.slice(p.start, p.end)) : [text];
}

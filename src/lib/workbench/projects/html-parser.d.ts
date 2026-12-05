declare module 'next/dist/compiled/node-html-parser' {
  interface ParsedNode {
    nodeType: number;
    tagName?: string;
    textContent: string;
    childNodes: ParsedNode[];
    querySelector(selector: string): ParsedNode | null;
  }
  export function parse(html: string): ParsedNode;
}

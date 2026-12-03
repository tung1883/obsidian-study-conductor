export interface MindNode {
  label: string;
  children: MindNode[];
}

export interface MindSource {
  title: string;
  // A vault note or PDF becomes a file node that opens the source. Anything else becomes a text node.
  vaultPath?: string;
  url?: string;
}

const MAX_DEPTH = 5;
const MAX_CHILDREN = 10;
const MAX_NODES = 80;
const MAX_LABEL = 70;

export function mindmapPrompt(concept: string, material: string, label: string): string {
  const topic = concept
    ? `Make a mind map about "${concept}", using the material below as the reference.`
    : 'Make a mind map of the material below as a whole.';
  return `You are building a mind map for studying. ${topic}

Return ONLY valid JSON, no other text, in this shape:
{"label": "<central topic>", "children": [ {"label": "<branch>", "children": [ {"label": "<leaf>"} ]} ]}

Rules:
- The root label is the central topic, at most 6 words.
- 4 to 8 main branches, each with 2 to 6 children. Go at most 4 levels deep below the root. At most 60 nodes in total.
- Labels are short noun phrases of at most 8 words, not sentences. Use the specific terms, names and numbers from the material.
- Capture the structure and the relationships between ideas. Group related ideas under one branch. Do not list every detail.
- Cover the whole material, not just the opening. No duplicate labels.

${label}:
${material}`;
}

function cleanLabel(s: unknown): string {
  return String(s ?? '').replace(/[*_`#>]/g, '').replace(/\s+/g, ' ').trim().slice(0, MAX_LABEL);
}

export function parseMindTree(text: string): MindNode | null {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return null;
  let raw: unknown;
  try { raw = JSON.parse(m[0]); } catch { return null; }

  let count = 0;
  const build = (n: any, depth: number): MindNode | null => {
    if (!n || typeof n !== 'object') return null;
    const label = cleanLabel(n.label);
    if (!label || count >= MAX_NODES) return null;
    count++;
    const children: MindNode[] = [];
    if (Array.isArray(n.children) && depth < MAX_DEPTH) {
      for (const c of n.children.slice(0, MAX_CHILDREN)) {
        const child = build(c, depth + 1);
        if (child) children.push(child);
      }
    }
    return { label, children };
  };
  const root = build(raw, 0);
  return root && root.children.length > 0 ? root : null;
}

export function countNodes(n: MindNode): number {
  return 1 + n.children.reduce((s, c) => s + countNodes(c), 0);
}

// The same tree as a nested bullet list, so the mind map is searchable text in the note.
export function toOutline(root: MindNode): string {
  const lines: string[] = [];
  const walk = (n: MindNode, depth: number) => {
    for (const c of n.children) {
      lines.push(`${'  '.repeat(depth)}- ${c.label}`);
      walk(c, depth + 1);
    }
  };
  walk(root, 0);
  return lines.join('\n');
}

// Mermaid reads these characters as node shapes or comments, so they are replaced.
function mermaidLabel(s: string): string {
  return s.replace(/[()[\]{}"`;]/g, ' ').replace(/%%/g, ' ').replace(/:{2,}/g, ':').replace(/\s+/g, ' ').trim() || '-';
}

export function toMermaid(root: MindNode): string {
  const lines = ['mindmap', `  root((${mermaidLabel(root.label)}))`];
  const walk = (n: MindNode, depth: number) => {
    for (const c of n.children) {
      lines.push(`${'  '.repeat(depth + 1)}${mermaidLabel(c.label)}`);
      walk(c, depth + 1);
    }
  };
  walk(root, 1);
  return lines.join('\n');
}

// ---- Reading a mind map back out of Mermaid or a canvas ----

const MERMAID_BLOCK = /```mermaid[^\S\n]*\n(mindmap[\s\S]*?)```/;

// Shapes Mermaid allows around a node's text: ((circle)), (rounded), [square], ))bang((, )cloud(, {{hexagon}}.
function mermaidNodeText(raw: string): string {
  const s = raw.trim();
  const shapes: RegExp[] = [
    /^[^\s()[\]{}]*\(\((.*)\)\)$/, /^[^\s()[\]{}]*\{\{(.*)\}\}$/, /^[^\s()[\]{}]*\)\)(.*)\(\($/,
    /^[^\s()[\]{}]*\((.*)\)$/, /^[^\s()[\]{}]*\[(.*)\]$/, /^[^\s()[\]{}]*\)(.*)\($/,
  ];
  for (const re of shapes) {
    const m = s.match(re);
    if (m) return cleanLabel(m[1].replace(/^"(.*)"$/, '$1'));
  }
  return cleanLabel(s.replace(/^"(.*)"$/, '$1'));
}

// Reads the first Mermaid mindmap in a note (or a bare mindmap) back into a tree.
export function parseMermaidMindmap(text: string): MindNode | null {
  const block = text.match(MERMAID_BLOCK)?.[1] ?? (/^\s*mindmap\b/.test(text) ? text : null);
  if (!block) return null;

  const lines = block.split('\n').slice(1);
  let root: MindNode | null = null;
  const stack: Array<{ indent: number; node: MindNode }> = [];
  for (const line of lines) {
    if (!line.trim() || /^\s*%%/.test(line) || /^\s*:::|^\s*::icon/.test(line)) continue;
    const indent = (line.match(/^[ \t]*/)?.[0] ?? '').replace(/\t/g, '  ').length;
    const label = mermaidNodeText(line);
    if (!label) continue;
    const node: MindNode = { label, children: [] };
    if (!root) { root = node; stack.push({ indent, node }); continue; }
    while (stack.length > 1 && stack[stack.length - 1].indent >= indent) stack.pop();
    stack[stack.length - 1].node.children.push(node);
    stack.push({ indent, node });
  }
  return root && root.children.length > 0 ? root : null;
}

interface CanvasShape { nodes?: Array<{ id: string; type: string; text?: string; x?: number; y?: number }>; edges?: Array<{ fromNode: string; toNode: string }> }

// Reads a canvas back into a tree: edges give the structure, vertical position gives the order.
// File nodes and the source nodes that link into the root are ignored.
export function parseCanvas(json: string): MindNode | null {
  let canvas: CanvasShape;
  try { canvas = JSON.parse(json) as CanvasShape; } catch { return null; }
  const nodes = (canvas.nodes ?? []).filter(n => n && n.type === 'text' && typeof n.text === 'string' && n.id);
  const byId = new Map(nodes.map(n => [n.id, n]));
  const edges = (canvas.edges ?? []).filter(e => byId.has(e.fromNode) && byId.has(e.toNode) && e.fromNode !== e.toNode);
  if (nodes.length === 0) return null;

  const indeg = new Map<string, number>();
  const out = new Map<string, string[]>();
  for (const n of nodes) { indeg.set(n.id, 0); out.set(n.id, []); }
  for (const e of edges) { indeg.set(e.toNode, (indeg.get(e.toNode) ?? 0) + 1); out.get(e.fromNode)!.push(e.toNode); }

  const descendants = (id: string, seen = new Set<string>()): number => {
    if (seen.has(id)) return 0;
    seen.add(id);
    return (out.get(id) ?? []).reduce((s, c) => s + 1 + descendants(c, seen), 0);
  };

  // A source node has nothing pointing at it and a single edge into the node it feeds.
  const isSource = (id: string) => indeg.get(id) === 0 && (out.get(id) ?? []).length === 1;
  const sourceTargets = new Set(nodes.filter(n => isSource(n.id) && (out.get(n.id) ?? [])[0] !== undefined && (out.get(out.get(n.id)![0]) ?? []).length > 0).map(n => out.get(n.id)![0]));

  let rootId: string | undefined;
  if (sourceTargets.size > 0) {
    rootId = [...sourceTargets].sort((a, b) => descendants(b) - descendants(a))[0];
  } else {
    const tops = nodes.filter(n => indeg.get(n.id) === 0);
    rootId = (tops.length ? tops : nodes).sort((a, b) => descendants(b.id) - descendants(a.id))[0]?.id;
  }
  if (!rootId) return null;

  const seen = new Set<string>();
  const build = (id: string): MindNode => {
    seen.add(id);
    const n = byId.get(id)!;
    const kids = (out.get(id) ?? [])
      .filter(c => !seen.has(c))
      .sort((a, b) => (byId.get(a)!.y ?? 0) - (byId.get(b)!.y ?? 0) || (byId.get(a)!.x ?? 0) - (byId.get(b)!.x ?? 0));
    return { label: cleanLabel((n.text ?? '').split('\n').find(l => l.trim()) ?? ''), children: kids.filter(c => !seen.has(c)).map(build) };
  };
  const tree = build(rootId);
  return tree.label && tree.children.length > 0 ? tree : null;
}

// Rewrites the mind map inside an existing note, keeping its frontmatter and anything else the user added.
export function replaceMindmapInNote(content: string, tree: MindNode): string {
  const block = `\`\`\`mermaid\n${toMermaid(tree)}\n\`\`\``;
  const outline = `## Outline\n\n${toOutline(tree)}\n`;

  const next = MERMAID_BLOCK.test(content)
    ? content.replace(/```mermaid[^\S\n]*\nmindmap[\s\S]*?```/, () => block)
    : `${content.trimEnd()}\n\n${block}\n`;

  const start = next.search(/^## Outline[ \t]*$/m);
  if (start === -1) return `${next.trimEnd()}\n\n${outline}`;
  // The Outline section runs to the next heading of level 1 or 2, or to the end of the note.
  const rest = next.slice(start + 1);
  const nextHeading = rest.search(/\n#{1,2} /);
  const tail = nextHeading === -1 ? '' : next.slice(start + 1 + nextHeading + 1);
  return next.slice(0, start) + outline + (tail ? `\n${tail}` : '');
}

// ---- Canvas (JSON Canvas 1.0) ----

interface CanvasNode {
  id: string;
  type: 'text' | 'file';
  x: number;
  y: number;
  width: number;
  height: number;
  text?: string;
  file?: string;
  color?: string;
}

interface CanvasEdge {
  id: string;
  fromNode: string;
  toNode: string;
  fromSide: 'left' | 'right';
  toSide: 'left' | 'right';
  color?: string;
}

const COLORS = ['1', '2', '3', '4', '5', '6']; // red, orange, yellow, green, cyan, purple
const GAP_Y = 22;
const GAP_X = 90;

function sizeOf(label: string, isRoot: boolean): { width: number; height: number } {
  const width = isRoot ? 260 : Math.max(150, Math.min(300, label.length * 8 + 44));
  const perLine = Math.max(8, Math.floor((width - 36) / 8));
  const lines = Math.max(1, Math.ceil(label.length / perLine));
  return { width, height: Math.max(isRoot ? 80 : 54, lines * 24 + 30) };
}

export function toCanvas(root: MindNode, sources: MindSource[] = []): string {
  const nodes: CanvasNode[] = [];
  const edges: CanvasEdge[] = [];
  let seq = 0;
  const id = (p: string) => `${p}${(++seq).toString(16).padStart(6, '0')}`;

  interface Laid { node: MindNode; id: string; depth: number; w: number; h: number; subtree: number; kids: Laid[]; color?: string; cy: number }
  const lay = (n: MindNode, depth: number, color?: string, branch = 0): Laid => {
    const { width, height } = sizeOf(n.label, depth === 0);
    const c = depth === 1 ? COLORS[branch % COLORS.length] : color;
    const kids = n.children.map((k, i) => lay(k, depth + 1, c, depth === 0 ? i : branch));
    const kidsH = kids.reduce((s, k) => s + k.subtree, 0);
    return { node: n, id: id('n'), depth, w: width, h: height, subtree: Math.max(height + GAP_Y, kidsH), kids, color: c, cy: 0 };
  };
  const tree = lay(root, 0);

  // Column x: widest node at each depth, then a gap.
  const colWidth: number[] = [];
  const measure = (l: Laid) => { colWidth[l.depth] = Math.max(colWidth[l.depth] ?? 0, l.w); l.kids.forEach(measure); };
  measure(tree);
  const colX: number[] = [];
  for (let d = 0; d < colWidth.length; d++) colX[d] = d === 0 ? 0 : colX[d - 1] + colWidth[d - 1] + GAP_X;

  const place = (l: Laid, top: number) => {
    let y = top;
    for (const k of l.kids) { place(k, y); y += k.subtree; }
    l.cy = l.kids.length
      ? (l.kids[0].cy + l.kids[l.kids.length - 1].cy) / 2
      : top + l.subtree / 2;
  };
  place(tree, 0);

  const emit = (l: Laid, parent?: Laid) => {
    nodes.push({ id: l.id, type: 'text', text: l.node.label, x: Math.round(colX[l.depth]), y: Math.round(l.cy - l.h / 2), width: l.w, height: l.h, ...(l.color ? { color: l.color } : {}) });
    if (parent) {
      edges.push({ id: id('e'), fromNode: parent.id, toNode: l.id, fromSide: 'right', toSide: 'left', ...(l.color ? { color: l.color } : {}) });
    }
    l.kids.forEach(k => emit(k, l));
  };
  emit(tree);

  // Sources sit in a column to the left of the root and link to it.
  if (sources.length) {
    const rootNode = nodes[0];
    const srcH = 110;
    const total = sources.length * (srcH + GAP_Y) - GAP_Y;
    const startY = rootNode.y + rootNode.height / 2 - total / 2;
    sources.forEach((s, i) => {
      const sid = id('s');
      const base = { id: sid, x: -(340 + GAP_X), y: Math.round(startY + i * (srcH + GAP_Y)), width: 340, height: srcH };
      if (s.vaultPath) nodes.push({ ...base, type: 'file', file: s.vaultPath });
      else nodes.push({ ...base, type: 'text', text: s.url ? `[${s.title.replace(/[[\]]/g, '')}](${s.url})` : s.title });
      edges.push({ id: id('e'), fromNode: sid, toNode: rootNode.id, fromSide: 'right', toSide: 'left' });
    });
  }

  return JSON.stringify({ nodes, edges }, null, 2);
}

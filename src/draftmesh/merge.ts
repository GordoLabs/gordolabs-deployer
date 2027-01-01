// Brings new documentation and what people did with the last one together, line by line: their answers, notes and comments
// stay, and what the Deployer wrote is renewed. Where both changed the same lines, the Deployer's are right, because they say how
// the servers are now. What people had there stays in DraftMesh's history.
//
// DraftMesh keeps a comment as an HTML comment inside the text. Those are taken out first and put back last, so that a
// comment never counts as a change, and never gets lost with the line it was on.

export interface Merged {
  text: string;
  /** How many places people had changed that now say what the Deployer wrote. */
  replaced: number;
}

const COMMENT = /<!--\s*(?:@draftmesh\{|@comment\{|DRAFTMESH_(?:ANSWER|QUESTION|SUGGESTION):).*?-->/g;

interface Note {
  text: string;
  /** The line it is in, or the one it stands below. -1: above everything. */
  line: number;
  /** null: on a line of its own. */
  column: number | null;
}

interface Line {
  text: string;
  /** The line of theirs it is. */
  theirs?: number;
}

function takeOut(text: string): { lines: string[]; notes: Note[] } {
  const lines: string[] = [];
  const notes: Note[] = [];
  for (const line of text.split("\n")) {
    const found: { text: string; column: number }[] = [];
    let removed = 0;
    const rest = line.replace(COMMENT, (comment: string, at: number) => {
      found.push({ text: comment, column: at - removed });
      removed += comment.length;
      return "";
    });
    if (found.length > 0 && rest.trim() === "") notes.push({ text: line, line: lines.length - 1, column: null });
    else {
      for (const note of found) notes.push({ ...note, line: lines.length });
      lines.push(rest);
    }
  }
  return { lines, notes };
}

/**
 * Takes the part under a heading out of a document that held everything, as the page it is now: `title` is the first line of that page.
 * null: the document has no such part.
 */
export function takePart(document: string, title: string): { page: string; rest: string } | null {
  const lines = document.split("\n");
  const plain = lines.map((line) => line.replace(COMMENT, "").trimEnd());
  const from = plain.indexOf(`#${title}`);
  if (from === -1) return null;
  const length = plain.slice(from + 1).findIndex((line) => line.startsWith("## "));
  const to = length === -1 ? lines.length : from + 1 + length;
  const page = lines.slice(from, to).map((line) => line.replace(/^##/, "#").replaceAll("](images/", "](../images/")).join("\n");
  return { page: `${page.trimEnd()}\n`, rest: [...lines.slice(0, from), ...lines.slice(to)].join("\n") };
}

/** The longest run of lines that both have, as pairs of their numbers (Myers' way). */
function common(a: string[], b: string[]): [number, number][] {
  const most = a.length + b.length;
  const middle = most + 1;
  const reach = new Int32Array(2 * most + 3);
  const steps: Int32Array[] = [];
  search: for (let d = 0; d <= most; d += 1) {
    steps.push(reach.slice(middle - d - 1, middle + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && reach[middle + k - 1]! < reach[middle + k + 1]!) ? reach[middle + k + 1]! : reach[middle + k - 1]! + 1;
      while (x < a.length && x - k < b.length && a[x] === b[x - k]) x += 1;
      reach[middle + k] = x;
      if (x >= a.length && x - k >= b.length) break search;
    }
  }
  const pairs: [number, number][] = [];
  let x = a.length;
  let y = b.length;
  for (let d = steps.length - 1; d >= 0; d -= 1) {
    const before = (k: number): number => steps[d]![k + d + 1]!;
    const k = x - y;
    const from = k === -d || (k !== d && before(k - 1) < before(k + 1)) ? k + 1 : k - 1;
    const startX = d === 0 ? 0 : before(from);
    const startY = d === 0 ? 0 : startX - from;
    while (x > startX && y > startY && x > 0 && y > 0 && a[x - 1] === b[y - 1]) pairs.push([x -= 1, y -= 1]);
    [x, y] = [startX, startY];
  }
  return pairs.reverse();
}

const same = (a: string[], b: string[]): boolean => a.length === b.length && a.every((line, i) => line === b[i]);

/** In place of the number of a line that is not there any more. */
const GONE = -2;

/** The parts of the document: one for each deployment, and the general ones. */
const headings = (lines: string[]): string[] => lines.filter((line) => line.startsWith("## "));

/** The numbers of the lines outside the parts with these headings; with `inside`, of the others. */
function without(lines: string[], parts: string[], inside = false): number[] {
  let part = false;
  return lines.flatMap((line, i) => {
    if (line.startsWith("## ")) part = parts.includes(line);
    return part === inside ? [i] : [];
  });
}

/** `base`: what the Deployer saved last, before people worked on it. null: it did not write this document. */
export function merge(base: string | null, theirs: string, ours: string): Merged {
  const people = takeOut(theirs);
  if (base === null) {
    const text = putBack(ours.split("\n").map((line) => ({ text: line })), people.notes.map((note) => ({ ...note, line: GONE })), new Map(), people.lines);
    return { text, replaced: people.lines.some((line) => line.trim() !== "") && people.lines.join("\n") !== ours ? 1 : 0 };
  }
  // A space at the end of a line is nobody's change.
  const plain = (lines: string[]): string[] => lines.map((line) => line.trimEnd());
  const mine = ours.split("\n");
  const before = plain(base.split("\n"));
  const over = headings(before).filter((heading) => !headings(plain(mine)).includes(heading));
  const old = without(before, over).map((i) => before[i]!);
  // What is gone goes as a whole. Their words about it would stand below something else.
  const kept = without(plain(people.lines), over);
  const written = kept.map((i) => people.lines[i]!);
  const number = new Map(kept.map((i, n) => [i, n]));
  const notes = people.notes.map((note) => ({ ...note, line: note.line === -1 ? -1 : number.get(note.line) ?? GONE }));
  const [t, o] = [plain(written), plain(mine)];
  const inTheirs = new Map(common(old, t));
  const inOurs = new Map(common(old, o));

  const out: Line[] = [];
  /** Where a line of theirs went that the Deployer replaced. */
  const moved = new Map<number, number>();
  let replaced = same(without(before, over, true).map((i) => before[i]!), plain(without(plain(people.lines), over, true).map((i) => people.lines[i]!))) ? 0 : 1;

  const addTheirs = (from: number, to: number): void => { for (let i = from; i < to; i += 1) out.push({ text: written[i]!, theirs: i }); };
  const addOurs = (from: number, to: number): void => { for (let i = from; i < to; i += 1) out.push({ text: mine[i]! }); };

  /** The lines between two that all three have. */
  function between([b0, t0, o0]: number[], [b1, t1, o1]: number[]): void {
    const [b, th, ou] = [old.slice(b0, b1), t.slice(t0, t1), o.slice(o0, o1)];
    if (same(ou, b) || same(ou, th)) return addTheirs(t0!, t1!);
    if (same(th, b)) {
      const start = out.length;
      addOurs(o0!, o1!);
      return follow(t0!, t1!, start);
    }
    const longer = th.length - b.length;
    const grown = ou.length - b.length;
    // One side only added lines before or after these.
    if (longer > 0 && same(th.slice(0, b.length), b)) { between([b0!, t0!, o0!], [b1!, t1! - longer, o1!]); return addTheirs(t1! - longer, t1!); }
    if (longer > 0 && same(th.slice(longer), b)) { addTheirs(t0!, t0! + longer); return between([b0!, t0! + longer, o0!], [b1!, t1!, o1!]); }
    if (grown > 0 && same(ou.slice(0, b.length), b)) { addTheirs(t0!, t1!); return addOurs(o1! - grown, o1!); }
    if (grown > 0 && same(ou.slice(grown), b)) { addOurs(o0!, o0! + grown); return addTheirs(t0!, t1!); }
    if (b.length > 1 && b.length === th.length && b.length === ou.length) {
      for (let i = 0; i < b.length; i += 1) between([b0! + i, t0! + i, o0! + i], [b0! + i + 1, t0! + i + 1, o0! + i + 1]);
      return;
    }
    if (th.some((line) => line !== "")) replaced += 1;
    const start = out.length;
    addOurs(o0!, o1!);
    follow(t0!, t1!, start);
  }

  /** For comments: the new line that each replaced one resembles. */
  function follow(from: number, to: number, start: number): void {
    for (let i = from; i < to; i += 1) {
      let best = 3;
      for (let j = start; j < out.length; j += 1) {
        const alike = shared(written[i]!, out[j]!.text);
        if (alike <= best) continue;
        best = alike;
        moved.set(i, j);
      }
    }
  }

  let at = [0, 0, 0];
  for (let b = 0; b < old.length; b += 1) {
    const [x, y] = [inTheirs.get(b), inOurs.get(b)];
    if (x === undefined || y === undefined) continue;
    between(at, [b, x, y]);
    addTheirs(x, x + 1);
    at = [b + 1, x + 1, y + 1];
  }
  between(at, [old.length, t.length, o.length]);
  return { text: putBack(out, notes, moved, written), replaced };
}

/** How many characters two lines begin with alike. */
function shared(a: string, b: string): number {
  let n = 0;
  while (n < a.length && a[n] === b[n]) n += 1;
  return n;
}

function putBack(out: Line[], notes: Note[], moved: Map<number, number>, written: string[]): string {
  const place = new Map(moved);
  out.forEach(({ theirs }, i) => { if (theirs !== undefined) place.set(theirs, i); });
  const fenced = new Set<number>();
  let fence: string | null = null;
  out.forEach(({ text }, i) => {
    const mark = /^ {0,3}(```+|~~~+)/.exec(text)?.[1];
    if (fence !== null || mark) fenced.add(i);
    if (fence === null) fence = mark ?? null;
    else if (mark?.startsWith(fence)) fence = null;
  });
  const within = new Map<number, { text: string; column: number }[]>();
  const below = new Map<number, string[]>();
  const left: string[] = [];
  const add = <T>(to: Map<number, T[]>, key: number, item: T): void => void to.set(key, [...(to.get(key) ?? []), item]);
  for (const { text, line, column } of notes) {
    const to = line === -1 ? -1 : place.get(line);
    const kept = to !== undefined && (to === -1 || out[to]!.theirs === line);
    if (to === undefined || (!kept && fenced.has(to)) || (!kept && column === null)) left.push(text);
    else if (column === null) add(below, to, text);
    else {
      const now = out[to]!.text;
      // In a table, a comment behind the last | would be a cell of its own.
      const end = /\s*\|\s*$/.exec(now)?.index ?? now.length;
      add(within, to, { text, column: kept || shared(written[line]!, now) >= column ? column : end });
    }
  }
  const lines = [...(below.get(-1) ?? [])];
  out.forEach(({ text }, i) => {
    let done = "";
    let from = 0;
    for (const note of (within.get(i) ?? []).sort((a, b) => a.column - b.column)) {
      done += text.slice(from, note.column) + note.text;
      from = note.column;
    }
    lines.push(done + text.slice(from), ...(below.get(i) ?? []));
  });
  if (left.length === 0) return lines.join("\n");
  while (lines.at(-1) === "") lines.pop();
  return [...lines, "", ...left, ""].join("\n");
}

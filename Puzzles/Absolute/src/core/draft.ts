import { buildIndex, cellStates, countFor, lineCounts, type LineCounts } from './model';
import type { Clue, ClueKind, Color, Puzzle, PuzzleCore, Thermo, ThermoState } from './types';

/**
 * A puzzle being built by hand. The designer paints the intended solution and picks a clue
 * kind per line; clue numbers follow from the solution unless a line has a manual value.
 */
export interface Draft {
  size: number;
  thermos: Thermo[];
  /** Painted solution, one per thermometer (level 0 = empty). */
  solution: ThermoState[];
  /** Clue kind per line: rows 0..n-1, then columns n..2n-1. */
  kinds: ClueKind[];
  /** Manual clue value per line, or null to follow the painted solution. */
  manual: (number | null)[];
}

export const MIN_SIZE = 4;
export const MAX_SIZE = 8;

export function emptyDraft(n: number): Draft {
  return {
    size: n,
    thermos: [],
    solution: [],
    kinds: new Array(2 * n).fill('none'),
    manual: new Array(2 * n).fill(null),
  };
}

export function cloneDraft(d: Draft): Draft {
  return {
    size: d.size,
    thermos: d.thermos.map((t) => ({ cells: t.cells.slice() })),
    solution: d.solution.map((s) => ({ ...s })),
    kinds: d.kinds.slice(),
    manual: d.manual.slice(),
  };
}

export function sameDraft(a: Draft, b: Draft): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Thermometer id per cell (-1 = no thermometer) and position within it. */
export function draftIndex(d: Draft) {
  return buildIndex(d.size, d.thermos);
}

export function thermoAt(d: Draft, cell: number): number {
  return d.thermos.findIndex((t) => t.cells.includes(cell));
}

export function adjacent(n: number, a: number, b: number): boolean {
  return Math.abs(Math.floor(a / n) - Math.floor(b / n)) + Math.abs((a % n) - (b % n)) === 1;
}

/** A path can become a thermometer if it is a chain of adjacent, distinct, uncovered cells. */
export function validPath(d: Draft, path: number[], ignoreThermo = -1): boolean {
  if (!path.length) return false;
  const idx = draftIndex(d);
  const seen = new Set<number>();
  for (let i = 0; i < path.length; i++) {
    const c = path[i];
    if (c < 0 || c >= d.size * d.size || seen.has(c)) return false;
    if (idx.thermo[c] >= 0 && idx.thermo[c] !== ignoreThermo) return false;
    if (i && !adjacent(d.size, path[i - 1], c)) return false;
    seen.add(c);
  }
  return true;
}

/** Add a thermometer; path[0] is the bulb. Returns null if the path is not allowed. */
export function addThermo(d: Draft, path: number[]): Draft | null {
  if (!validPath(d, path)) return null;
  const out = cloneDraft(d);
  out.thermos.push({ cells: path.slice() });
  out.solution.push({ color: 'R', level: 0 });
  return out;
}

/** Replace thermometer t's cells (used to extend one from its tip). Keeps its fill. */
export function setThermoCells(d: Draft, t: number, path: number[]): Draft | null {
  if (!validPath(d, path, t)) return null;
  const out = cloneDraft(d);
  out.thermos[t] = { cells: path.slice() };
  out.solution[t].level = Math.min(out.solution[t].level, path.length);
  return out;
}

export function removeThermo(d: Draft, t: number): Draft {
  const out = cloneDraft(d);
  out.thermos.splice(t, 1);
  out.solution.splice(t, 1);
  return out;
}

/** Swap the bulb to the other end. The fill level is kept, now measured from the new bulb. */
export function reverseThermo(d: Draft, t: number): Draft {
  const out = cloneDraft(d);
  out.thermos[t].cells.reverse();
  return out;
}

/**
 * Paint the solution the way play works: fill thermometer up to `cell` in `color`, recolor
 * when clicking an already-filled part with the other color, and click the top filled cell
 * again to empty it down to there.
 */
export function setFill(d: Draft, cell: number, color: Color): Draft {
  const t = thermoAt(d, cell);
  if (t < 0) return d;
  const p = d.thermos[t].cells.indexOf(cell);
  const out = cloneDraft(d);
  const s = out.solution[t];
  if (s.level === p + 1 && s.color === color) s.level = p;
  else if (s.level > p && s.color !== color) s.color = color;
  else out.solution[t] = { color, level: p + 1 };
  return out;
}

/** Fill up to `cell` (never empties). Used while dragging. */
export function fillTo(d: Draft, cell: number, color: Color): Draft {
  const t = thermoAt(d, cell);
  if (t < 0) return d;
  const p = d.thermos[t].cells.indexOf(cell);
  const s = d.solution[t];
  if (s.color === color && s.level >= p + 1) return d;
  const out = cloneDraft(d);
  out.solution[t] = { color, level: Math.max(p + 1, s.color === color ? s.level : 0) };
  return out;
}

export function paintedCounts(d: Draft): LineCounts {
  return lineCounts(d.size, cellStates(d.size, d.thermos, d.solution));
}

/** What the painted solution gives a clue of this kind on this line. */
export function computedValue(d: Draft, line: number, kind = d.kinds[line], counts = paintedCounts(d)): number {
  return kind === 'none' ? 0 : countFor(kind, counts, line);
}

/** Clue values shown: manual where set, else computed from the painted solution. */
export function clueValues(d: Draft): number[] {
  const counts = paintedCounts(d);
  return d.kinds.map((k, line) => (k === 'none' ? 0 : (d.manual[line] ?? computedValue(d, line, k, counts))));
}

const CYCLE: ClueKind[] = ['none', 'red', 'blue', 'black'];

/**
 * Next clue kind for a line (dir +1 or -1): blank → red → blue → black. Black is skipped
 * when the line would show black 0, which the rules never allow. Clears any manual value.
 */
export function cycleKind(d: Draft, line: number, dir: 1 | -1 = 1): Draft {
  const counts = paintedCounts(d);
  const hasManual = d.manual[line] !== null;
  let i = CYCLE.indexOf(d.kinds[line]);
  for (let step = 0; step < CYCLE.length; step++) {
    i = (i + dir + CYCLE.length) % CYCLE.length;
    const k = CYCLE[i];
    if (k === 'black' && (hasManual ? d.manual[line] === 0 : counts.total[line] === 0)) continue;
    break;
  }
  return setKind(d, line, CYCLE[i]);
}

export function setKind(d: Draft, line: number, kind: ClueKind): Draft {
  const out = cloneDraft(d);
  out.kinds[line] = kind;
  out.manual[line] = null;
  return out;
}

/** Set (or with null, clear) a manual clue value. Blank lines become black if needed. */
export function setManual(d: Draft, line: number, value: number | null): Draft {
  const out = cloneDraft(d);
  if (value !== null) {
    value = Math.max(0, Math.min(d.size, Math.round(value)));
    if (out.kinds[line] === 'none') out.kinds[line] = value === 0 ? 'red' : 'black';
    if (out.kinds[line] === 'black' && value === 0) out.kinds[line] = 'red';
  }
  out.manual[line] = value;
  return out;
}

/**
 * Give every line a clue from the painted fill: the only color on the line if there is one,
 * black if both colors appear, and red 0 for an empty line. Manual values are cleared.
 */
export function cluesFromFill(d: Draft): Draft {
  const counts = paintedCounts(d);
  const out = cloneDraft(d);
  for (let line = 0; line < 2 * d.size; line++) {
    const r = counts.red[line];
    const b = counts.blue[line];
    out.kinds[line] = r && b ? 'black' : b ? 'blue' : 'red';
    out.manual[line] = null;
  }
  return out;
}

export function clearClues(d: Draft): Draft {
  const out = cloneDraft(d);
  out.kinds.fill('none');
  out.manual.fill(null);
  return out;
}

export function clearFill(d: Draft): Draft {
  const out = cloneDraft(d);
  out.solution = out.thermos.map(() => ({ color: 'R', level: 0 }));
  return out;
}

export function draftCore(d: Draft): PuzzleCore {
  const vals = clueValues(d);
  const clue = (line: number): Clue => ({ kind: d.kinds[line], value: vals[line] });
  return {
    size: d.size,
    thermos: d.thermos.map((t) => ({ cells: t.cells.slice() })),
    rowClues: [...Array(d.size).keys()].map(clue),
    colClues: [...Array(d.size).keys()].map((i) => clue(d.size + i)),
  };
}

/** True if the given fill satisfies every clue of the draft. */
export function satisfies(core: PuzzleCore, solution: ThermoState[]): boolean {
  const counts = lineCounts(core.size, cellStates(core.size, core.thermos, solution));
  const clues = [...core.rowClues, ...core.colClues];
  return clues.every((c, line) => c.kind === 'none' || countFor(c.kind, counts, line) === c.value);
}

export function draftToPuzzle(d: Draft, id: string, name = '', solution = d.solution): Puzzle {
  return {
    ...draftCore(d),
    solution: solution.map((s) => ({ color: s.color === 'B' ? 'B' : 'R', level: s.level })),
    seed: `custom-${id}`,
    ...(name ? { name } : {}),
  };
}

/** Open any puzzle (generated, daily, imported) for editing. Clues that the solution doesn't give become manual. */
export function puzzleToDraft(p: PuzzleCore & { solution?: ThermoState[] }): Draft {
  const n = p.size;
  const d = emptyDraft(n);
  d.thermos = p.thermos.map((t) => ({ cells: t.cells.slice() }));
  d.solution = d.thermos.map((_, t) => {
    const s = p.solution?.[t];
    return s ? { color: s.color === 'B' ? 'B' : 'R', level: s.level } : { color: 'R', level: 0 };
  });
  const counts = paintedCounts(d);
  [...p.rowClues, ...p.colClues].forEach((c, line) => {
    d.kinds[line] = c.kind;
    if (c.kind !== 'none' && countFor(c.kind, counts, line) !== c.value) d.manual[line] = c.value;
  });
  return d;
}

export interface Issue {
  /** Errors block play and export; warnings don't. */
  level: 'error' | 'warn';
  text: string;
  cells?: number[];
  lines?: number[];
}

const lineLabel = (line: number, n: number) => (line < n ? `Row ${line + 1}` : `Column ${line - n + 1}`);

export function validate(d: Draft): Issue[] {
  const n = d.size;
  const out: Issue[] = [];
  if (!d.thermos.length) {
    out.push({ level: 'error', text: 'Draw at least one thermometer.' });
    return out;
  }
  const idx = draftIndex(d);
  const uncovered = [...Array(n * n).keys()].filter((c) => idx.thermo[c] < 0);
  if (uncovered.length)
    out.push({ level: 'warn', text: `${uncovered.length} cell${uncovered.length > 1 ? 's have' : ' has'} no thermometer.`, cells: uncovered });
  const long = d.thermos.filter((t) => t.cells.length > n).length;
  if (long) out.push({ level: 'warn', text: `${long} thermometer${long > 1 ? 's are' : ' is'} longer than the board is wide.` });
  const vals = clueValues(d);
  const counts = paintedCounts(d);
  if (d.kinds.every((k) => k === 'none')) out.push({ level: 'warn', text: 'No clues yet. Click the margins to add some.' });
  const black0 = d.kinds.map((k, l) => (k === 'black' && vals[l] === 0 ? l : -1)).filter((l) => l >= 0);
  if (black0.length)
    out.push({
      level: 'error',
      text: `Black 0 isn't allowed (${black0.map((l) => lineLabel(l, n)).join(', ')}). Use red 0, blue 0 or blank.`,
      lines: black0,
    });
  const big = d.kinds.map((k, l) => (k !== 'none' && vals[l] > n ? l : -1)).filter((l) => l >= 0);
  if (big.length) out.push({ level: 'error', text: `Clue larger than the line (${big.map((l) => lineLabel(l, n)).join(', ')}).`, lines: big });
  const off = d.kinds
    .map((k, l) => (k !== 'none' && d.manual[l] !== null && d.manual[l] !== countFor(k, counts, l) ? l : -1))
    .filter((l) => l >= 0);
  if (off.length)
    out.push({
      level: 'warn',
      text: `Manual clue${off.length > 1 ? 's' : ''} ${off.map((l) => lineLabel(l, n)).join(', ')} disagree${off.length > 1 ? '' : 's'} with the painted fill.`,
      lines: off,
    });
  return out;
}

import { cloneDraft, draftCore, paintedCounts, satisfies, type Draft } from './draft';
import { ambiguity, isExtreme } from './generator';
import { Rng } from './rng';
import { cellStates, clueOf, setClueOf } from './model';
import { buildCSP } from './solver/csp';
import { countSolutions, solutionToStates } from './solver/exact';
import { logicSolve, M_BLUE, M_EMPTY, M_RED, type Grade } from './solver/logic';
import type { ClueKind, PuzzleCore, ThermoState } from './types';

/** Node budget for the main uniqueness check (same as the generator's final check). */
const NODE_LIMIT = 300_000;
/** Smaller budget per clue when testing which clues can go. */
const CLUE_LIMIT = 100_000;

export type Uniq = 'unique' | 'multiple' | 'none' | 'aborted';

export interface Analysis {
  uniq: Uniq;
  /** Does the painted fill satisfy all clues? */
  paintedOk: boolean;
  /** The solution to play against: the unique one, else the painted fill if it fits, else the first found. */
  solution: ThermoState[] | null;
  /** When not unique: cells where another solution differs from `solution`, as solver masks. */
  altDiff: { cell: number; mask: number }[];
  /** Logic grade, computed when the puzzle is unique. */
  grade: Grade | null;
  /** Per line: true if the clue can be blanked and the puzzle stays unique. Only when unique and asked for. */
  removable: boolean[] | null;
}

function count(core: PuzzleCore, limit: number, nodes: number) {
  const csp = buildCSP(core);
  const r = countSolutions(csp, limit, nodes);
  return { ...r, states: r.solutions.map((s) => solutionToStates(csp, s)) };
}

export function uniqueness(core: PuzzleCore, nodes = NODE_LIMIT): Uniq {
  const r = countSolutions(buildCSP(core), 2, nodes);
  if (r.aborted) return 'aborted';
  return r.count === 1 ? 'unique' : r.count === 0 ? 'none' : 'multiple';
}

/** Cells where `b` differs from `a`, with b's state as a mask. */
function diffCells(core: PuzzleCore, a: ThermoState[], b: ThermoState[]): { cell: number; mask: number }[] {
  const ca = cellStates(core.size, core.thermos, a);
  const cb = cellStates(core.size, core.thermos, b);
  const out: { cell: number; mask: number }[] = [];
  for (let i = 0; i < ca.length; i++) if (ca[i] !== cb[i]) out.push({ cell: i, mask: cb[i] === 1 ? M_RED : cb[i] === 2 ? M_BLUE : M_EMPTY });
  return out;
}

export function analyze(core: PuzzleCore, painted?: ThermoState[], withRemovable = false): Analysis {
  const paintedOk = !!painted && painted.length === core.thermos.length && satisfies(core, painted);
  const empty: Analysis = { uniq: 'none', paintedOk, solution: null, altDiff: [], grade: null, removable: null };
  if (!core.thermos.length) return empty;
  const r = count(core, 2, NODE_LIMIT);
  if (r.aborted && r.count < 2) return { ...empty, uniq: 'aborted', solution: paintedOk ? painted! : (r.states[0] ?? null) };
  if (r.count === 0) return empty;
  if (r.count === 1) {
    const solution = r.states[0];
    return {
      uniq: 'unique',
      paintedOk,
      solution,
      altDiff: [],
      grade: logicSolve(core),
      removable: withRemovable ? removableClues(core) : null,
    };
  }
  const ref = paintedOk ? painted! : r.states[0];
  const refCells = cellStates(core.size, core.thermos, ref).join();
  const alt = r.states.find((s) => cellStates(core.size, core.thermos, s).join() !== refCells) ?? r.states[1];
  return { uniq: 'multiple', paintedOk, solution: ref, altDiff: diffCells(core, ref, alt), grade: null, removable: null };
}

/** For each line: can its clue be blanked with the puzzle staying unique? (false for blank lines) */
export function removableClues(core: PuzzleCore): boolean[] {
  const p: PuzzleCore = { ...core, rowClues: core.rowClues.map((c) => ({ ...c })), colClues: core.colClues.map((c) => ({ ...c })) };
  const out: boolean[] = [];
  for (let line = 0; line < 2 * p.size; line++) {
    const orig = clueOf(p, line);
    if (orig.kind === 'none') {
      out.push(false);
      continue;
    }
    setClueOf(p, line, { kind: 'none', value: 0 });
    out.push(uniqueness(p, CLUE_LIMIT) === 'unique');
    setClueOf(p, line, orig);
  }
  return out;
}

/**
 * Blank every clue that isn't needed, one at a time, keeping the puzzle unique. Clues near
 * 0 or the line length go first because they give cells away. Returns the lines blanked.
 */
export function trimClues(core: PuzzleCore): number[] {
  const p: PuzzleCore = { ...core, rowClues: core.rowClues.map((c) => ({ ...c })), colClues: core.colClues.map((c) => ({ ...c })) };
  if (uniqueness(p) !== 'unique') return [];
  const clued = [...Array(2 * p.size).keys()].filter((l) => clueOf(p, l).kind !== 'none');
  const ext = (l: number) => isExtreme(clueOf(p, l).value, p.size, 1);
  const order = [...clued.filter(ext), ...clued.filter((l) => !ext(l))];
  const blanked: number[] = [];
  for (const line of order) {
    const orig = clueOf(p, line);
    setClueOf(p, line, { kind: 'none', value: 0 });
    if (uniqueness(p) === 'unique') blanked.push(line);
    else setClueOf(p, line, orig);
  }
  return blanked;
}

export type ClueTarget = 'any' | 'easy' | 'medium' | 'hard' | 'expert';
const LABEL_ORDER = ['Easy', 'Medium', 'Hard', 'Expert', 'Needs guessing'];
const TARGET_LABEL: Record<Exclude<ClueTarget, 'any'>, string> = { easy: 'Easy', medium: 'Medium', hard: 'Hard', expert: 'Expert' };

export interface AutoClueResult {
  /** New clue kinds for every line (null when no unique clue set was found). */
  kinds: ClueKind[] | null;
  grade: Grade | null;
  /** Did the grade land in the target band? */
  targetMet: boolean;
  runs: number;
  /** Why it failed, for the designer. */
  reason?: string;
}

/**
 * Choose clues for a hand-built board so its painted fill is the only solution. Lines that
 * already have a clue keep it; only blank lines get clues. Each run gives every free line a
 * random kind, re-rolls kinds on lines through undecided thermometers until line deduction
 * settles the board, proves uniqueness exactly, then blanks every added clue the puzzle
 * doesn't need. Runs repeat until the grade hits `target` (or time runs out) and the
 * closest result is kept. Never produces a black 0.
 */
export function autoClue(d: Draft, target: ClueTarget, seed: string, budgetMs = 4000, maxRuns = 2000): AutoClueResult {
  const n = d.size;
  const fail = (reason: string): AutoClueResult => ({ kinds: null, grade: null, targetMet: false, runs: 0, reason });
  if (!d.thermos.length) return fail('Draw some thermometers first.');
  if (!satisfies(draftCore(d), d.solution)) return fail("Some of your clues don't match the painted fill. Fix those first.");
  const counts = paintedCounts(d);
  const free = [...Array(2 * n).keys()].filter((l) => d.kinds[l] === 'none');
  if (!free.length) return fail('Every line already has a clue. Clear some to let auto-clue choose.');
  const allowed = (l: number): ClueKind[] => (counts.total[l] > 0 ? ['red', 'blue', 'black'] : ['red', 'blue']);
  const linesOf = d.thermos.map((t) => [...new Set(t.cells.flatMap((c) => [Math.floor(c / n), n + (c % n)]))]);
  const rng = new Rng(seed);
  const t0 = Date.now();
  const wantIdx = target === 'any' ? -1 : LABEL_ORDER.indexOf(TARGET_LABEL[target]);
  let best: { kinds: ClueKind[]; grade: Grade; dist: number } | null = null;
  let runs = 0;

  const coreFor = (kinds: ClueKind[]) => {
    const x = cloneDraft(d);
    x.kinds = kinds;
    return draftCore(x);
  };

  while (runs < maxRuns && (runs === 0 || Date.now() - t0 < budgetMs)) {
    runs++;
    const kinds = d.kinds.slice();
    for (const l of free) kinds[l] = rng.pick(allowed(l));
    // Repair: re-roll a free line through an undecided thermometer while it doesn't get worse.
    let amb = ambiguity(coreFor(kinds));
    for (let it = 0; it < 8 * n * n && amb.rem > 0; it++) {
      const t = rng.pick(amb.open);
      const cand = linesOf[t].filter((l) => free.includes(l));
      if (!cand.length) continue;
      const l = rng.pick(cand);
      const old = kinds[l];
      kinds[l] = rng.pick(allowed(l).filter((k) => k !== old));
      const a2 = ambiguity(coreFor(kinds));
      if (a2.rem <= amb.rem) amb = a2;
      else kinds[l] = old;
    }
    const core = coreFor(kinds);
    if (uniqueness(core) !== 'unique') continue;
    // Minimize: blank the added clues the puzzle doesn't need, extremes first, random order otherwise.
    const added = rng.shuffle(free.slice());
    const ext = (l: number) => isExtreme(clueOf(core, l).value, n, 1);
    for (const l of [...added.filter(ext), ...added.filter((x) => !ext(x))]) {
      const orig = clueOf(core, l);
      setClueOf(core, l, { kind: 'none', value: 0 });
      if (uniqueness(core) === 'unique') kinds[l] = 'none';
      else setClueOf(core, l, orig);
    }
    const grade = logicSolve(core);
    const dist = wantIdx < 0 ? 0 : Math.abs(LABEL_ORDER.indexOf(grade.label) - wantIdx);
    if (!best || dist < best.dist) best = { kinds, grade, dist };
    if (dist === 0) break;
  }
  if (!best)
    return {
      ...fail(
        "Couldn't find clues that make this fill the only solution. Some thermometers may be interchangeable under one clue per line. Try changing the fill or the layout, or add a clue yourself.",
      ),
      runs,
    };
  return { kinds: best.kinds, grade: best.grade, targetMet: best.dist === 0, runs };
}

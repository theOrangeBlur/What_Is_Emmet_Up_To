import { describe, expect, it } from 'vitest';
import { analyze, removableClues, trimClues, uniqueness } from '../src/core/analyze';
import {
  addThermo,
  clearClues,
  cluesFromFill,
  clueValues,
  cycleKind,
  draftCore,
  draftToPuzzle,
  emptyDraft,
  puzzleToDraft,
  reverseThermo,
  setFill,
  setKind,
  setManual,
  validate,
} from '../src/core/draft';
import { generate } from '../src/core/generator';
import { clueOf, setClueOf } from '../src/core/model';
import { PRESETS } from '../src/core/presets';
import { DEFAULT_PARAMS } from '../src/core/generator';

const medium = (seed: string, size = 5) => generate({ ...DEFAULT_PARAMS, ...PRESETS.medium, size, seed }).puzzle!;

describe('draft editing', () => {
  it('only accepts chains of adjacent free cells', () => {
    const d = emptyDraft(4);
    expect(addThermo(d, [0, 2])).toBeNull(); // not adjacent
    expect(addThermo(d, [0, 1, 0])).toBeNull(); // repeats
    const d1 = addThermo(d, [0, 1, 2])!;
    expect(d1.thermos).toHaveLength(1);
    expect(addThermo(d1, [2, 3])).toBeNull(); // overlaps
    expect(addThermo(d1, [4, 5])).not.toBeNull();
  });

  it('fills like play: up to the cell, recolor, click top to empty', () => {
    let d = addThermo(emptyDraft(4), [0, 1, 2])!;
    d = setFill(d, 1, 'R');
    expect(d.solution[0]).toEqual({ color: 'R', level: 2 });
    d = setFill(d, 0, 'B');
    expect(d.solution[0]).toEqual({ color: 'B', level: 2 });
    d = setFill(d, 1, 'B');
    expect(d.solution[0].level).toBe(1);
    d = reverseThermo(d, 0);
    expect(d.thermos[0].cells).toEqual([2, 1, 0]);
  });

  it('never cycles a clue to black 0', () => {
    let d = addThermo(emptyDraft(4), [0, 1])!;
    // Row 1 is empty: blank -> red -> blue -> (skip black) -> blank
    const seen: string[] = [];
    for (let i = 0; i < 4; i++) {
      d = cycleKind(d, 0);
      seen.push(d.kinds[0]);
    }
    expect(seen).toEqual(['red', 'blue', 'none', 'red']);
    d = setFill(d, 0, 'R');
    d = cycleKind(d, 0); // red -> blue
    d = cycleKind(d, 0); // blue -> black (line has a filled cell)
    expect(d.kinds[0]).toBe('black');
    expect(clueValues(d)[0]).toBe(1);
    // A manual 0 on a black line becomes red 0.
    d = setManual(d, 0, 0);
    expect(d.kinds[0]).toBe('red');
  });

  it('round-trips puzzles and flags issues', () => {
    const p = medium('builder-rt');
    const d = puzzleToDraft(p);
    expect(d.manual.every((m) => m === null)).toBe(true);
    const back = draftToPuzzle(d, 'x');
    expect(back.rowClues).toEqual(p.rowClues);
    expect(back.colClues).toEqual(p.colClues);
    expect(validate(d).filter((i) => i.level === 'error')).toHaveLength(0);

    let d2 = addThermo(emptyDraft(4), [0, 1])!;
    d2 = setManual(cycleKind(d2, 0), 0, 2);
    const texts = validate(d2).map((i) => i.text).join(' ');
    expect(texts).toMatch(/no thermometer/);
    expect(texts).toMatch(/disagree/);
  });
});

describe('analysis', () => {
  it('grades a unique puzzle and finds another solution when a needed clue goes', () => {
    const p = medium('builder-an');
    const a = analyze(p, p.solution, true);
    expect(a.uniq).toBe('unique');
    expect(a.paintedOk).toBe(true);
    expect(a.grade?.label).toBe('Medium');
    // A minimized puzzle has no removable clues.
    expect(a.removable!.some(Boolean)).toBe(false);

    const line = [...Array(2 * p.size).keys()].find((l) => clueOf(p, l).kind !== 'none')!;
    const q = { ...p, rowClues: p.rowClues.map((c) => ({ ...c })), colClues: p.colClues.map((c) => ({ ...c })) };
    setClueOf(q, line, { kind: 'none', value: 0 });
    const b = analyze(q, p.solution);
    expect(b.uniq).toBe('multiple');
    expect(b.altDiff.length).toBeGreaterThan(0);
  });

  it('trims extra clues back to a unique puzzle without black 0', () => {
    for (const seed of ['trim-1', 'trim-2', 'trim-3']) {
      const p = medium(seed);
      // Add a red clue to every blank line: a superset of a unique puzzle stays unique.
      let d = puzzleToDraft(p);
      for (let l = 0; l < 2 * p.size; l++) if (d.kinds[l] === 'none') d = setKind(d, l, 'red');
      const core = draftCore(d);
      expect(uniqueness(core)).toBe('unique');
      const blanked = trimClues(core);
      expect(blanked.length).toBeGreaterThan(0);
      for (const l of blanked) setClueOf(core, l, { kind: 'none', value: 0 });
      expect(uniqueness(core)).toBe('unique');
      expect(removableClues(core).some(Boolean)).toBe(false);
      expect([...core.rowClues, ...core.colClues].some((c) => c.kind === 'black' && c.value === 0)).toBe(false);
    }
  });

  it('clues every line from the fill', () => {
    const d = cluesFromFill(puzzleToDraft(medium('builder-cf')));
    expect(d.kinds.every((k) => k !== 'none')).toBe(true);
    expect(validate(d).filter((i) => i.level === 'error')).toHaveLength(0);
  });
});

describe('auto-clue', () => {
  it('clues a bare board so the painted fill is the only solution', async () => {
    const { autoClue } = await import('../src/core/analyze');
    for (const [size, seed] of [[5, 'ac-1'], [6, 'ac-2'], [6, 'ac-3']] as const) {
      const d = clearClues(puzzleToDraft(medium(seed, size)));
      const r = autoClue(d, 'any', seed);
      expect(r.kinds).not.toBeNull();
      const core = draftCore({ ...d, kinds: r.kinds! });
      expect(uniqueness(core)).toBe('unique');
      expect(analyze(core, d.solution).paintedOk).toBe(true);
      expect([...core.rowClues, ...core.colClues].some((c) => c.kind === 'black' && c.value === 0)).toBe(false);
      // Minimal over the clues it added.
      expect(removableClues(core).some(Boolean)).toBe(false);
    }
  });

  it("keeps the designer's own clues", async () => {
    const { autoClue } = await import('../src/core/analyze');
    let d = clearClues(puzzleToDraft(medium('ac-keep')));
    d = setKind(d, 0, 'blue');
    d = setKind(d, d.size, 'red');
    const r = autoClue(d, 'any', 'k');
    expect(r.kinds![0]).toBe('blue');
    expect(r.kinds![d.size]).toBe('red');
    expect(uniqueness(draftCore({ ...d, kinds: r.kinds! }))).toBe('unique');
  });

  it('refuses when clues disagree with the fill', async () => {
    const { autoClue } = await import('../src/core/analyze');
    const d = setManual(clearClues(puzzleToDraft(medium('ac-bad'))), 0, 4);
    expect(autoClue(d, 'any', 'x').kinds).toBeNull();
  });
});

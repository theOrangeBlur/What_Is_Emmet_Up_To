import type { Puzzle } from './types';
import library from '../../hand-made/thermo-library.json';

/** A puzzle built by hand in the lab and saved to hand-made/thermo-library.json. */
export interface HandmadePuzzle extends Puzzle {
  name: string;
}

/**
 * The order players unlock them in, by seed. Puzzles in the JSON but not listed here
 * go at the end, in file order, so a new puzzle shows up without a code change.
 */
const HANDMADE_ORDER = [
  'custom-h5g2g4d3gw', // Getting Started
  'custom-fyaa6rao0w', // Heating Up
  'custom-vvm3s2h6i7', // Feeling Blue
  'custom-f02m7oujfu', // Thermal Exchange
  'custom-9x25s5nhiu', // Heat Expansion
  'custom-6zpq5qil2f', // Hot-Air Balloon
  'custom-ajuktl2zfr', // Absolute 64
];

/** The first this-many puzzles are the introduction: they teach the game without words. */
export const HANDMADE_INTRO = 4;

/**
 * Tools come in as the puzzles need them, by position in the order (0-based). The first two
 * are all red: red, ✕ only. Blue (with red ✕ / blue ✕) arrives at puzzle 3, Either and
 * Mark thermo at puzzle 4.
 */
export interface HandmadeTools {
  blue: boolean;
  either: boolean;
  /** Mark thermo (and Ctrl-click). */
  whole: boolean;
}
export const handmadeTools = (i: number): HandmadeTools => ({ blue: i >= 2, either: i >= 3, whole: i >= 3 });

interface LibraryEntry extends Puzzle {
  name?: string;
}

const rank = (seed: string) => {
  const i = HANDMADE_ORDER.indexOf(seed);
  return i < 0 ? HANDMADE_ORDER.length : i;
};

export const HANDMADE: HandmadePuzzle[] = (library as unknown as LibraryEntry[])
  .map((p, i) => ({ p, i }))
  .sort((a, b) => rank(a.p.seed) - rank(b.p.seed) || a.i - b.i)
  .map(({ p }) => ({
    size: p.size,
    thermos: p.thermos,
    rowClues: p.rowClues,
    colClues: p.colClues,
    solution: p.solution,
    seed: p.seed,
    name: p.name ?? p.seed,
  }));

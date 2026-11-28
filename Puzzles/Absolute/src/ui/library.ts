import { emptyDraft, puzzleToDraft, type Draft } from '../core/draft';
import type { Puzzle } from '../core/types';

/** What the live check said when the puzzle was saved. */
export interface Summary {
  uniq: string;
  label: string;
  jumps: number;
  maxChain: number;
}

export interface LibEntry {
  id: string;
  name: string;
  notes: string;
  created: string;
  updated: string;
  draft: Draft;
  summary: Summary | null;
}

/** The puzzle on the builder right now, autosaved so a reload keeps it. */
export interface Working {
  id: string;
  name: string;
  notes: string;
  draft: Draft;
  /** Set once the working puzzle has been saved to the library. */
  saved: boolean;
}

const LIB_KEY = 'thermo.builder.library.v1';
const WORK_KEY = 'thermo.builder.working.v1';

export function newId(): string {
  return Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-4);
}

export function loadLibrary(): LibEntry[] {
  try {
    const v = JSON.parse(localStorage.getItem(LIB_KEY) ?? '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

export function saveLibrary(entries: LibEntry[]): boolean {
  try {
    localStorage.setItem(LIB_KEY, JSON.stringify(entries));
    return true;
  } catch {
    return false;
  }
}

/** Insert or replace by id; newest first. */
export function upsertEntry(e: LibEntry): boolean {
  const all = loadLibrary().filter((x) => x.id !== e.id);
  all.unshift(e);
  return saveLibrary(all);
}

export function deleteEntry(id: string): void {
  saveLibrary(loadLibrary().filter((x) => x.id !== id));
}

export function findBySeed(seed: string): LibEntry | undefined {
  return loadLibrary().find((e) => `custom-${e.id}` === seed);
}

export function loadWorking(): Working {
  try {
    const w = JSON.parse(localStorage.getItem(WORK_KEY) ?? 'null') as Working | null;
    if (w && w.draft && w.id) return w;
  } catch {
    /* fall through */
  }
  return { id: newId(), name: '', notes: '', draft: emptyDraft(5), saved: false };
}

export function saveWorking(w: Working): void {
  try {
    localStorage.setItem(WORK_KEY, JSON.stringify(w));
  } catch {
    /* ignore */
  }
}

function isDraft(x: unknown): x is Draft {
  const d = x as Draft;
  return !!d && typeof d.size === 'number' && Array.isArray(d.thermos) && Array.isArray(d.kinds) && Array.isArray(d.manual);
}

function isPuzzle(x: unknown): x is Puzzle {
  const p = x as Puzzle;
  return !!p && typeof p.size === 'number' && Array.isArray(p.thermos) && Array.isArray(p.rowClues) && Array.isArray(p.colClues);
}

/**
 * Read an import: one puzzle (the lab's export format), an array of puzzles, a library
 * entry, or an array of library entries. Returns entries with fresh ids.
 */
export function parseImport(text: string): LibEntry[] {
  const data = JSON.parse(text);
  const items: unknown[] = Array.isArray(data) ? data : [data];
  const now = new Date().toISOString();
  return items.map((x, i) => {
    const any = x as Partial<LibEntry> & Partial<Puzzle> & { notes?: string };
    let draft: Draft;
    if (isDraft(any.draft)) draft = any.draft;
    else if (isPuzzle(x)) draft = puzzleToDraft(x);
    else throw new Error(`item ${i + 1} is not a puzzle`);
    if (draft.size < 4 || draft.size > 8) throw new Error(`item ${i + 1} is ${draft.size}×${draft.size}; the builder does 4×4 to 8×8`);
    return {
      id: newId(),
      name: any.name ?? (any.seed ? String(any.seed) : `Imported ${i + 1}`),
      notes: any.notes ?? '',
      created: now,
      updated: now,
      draft,
      summary: any.summary ?? null,
    };
  });
}

/** A puzzle as saved in hand-made/thermo-library.json (the builder's "Export library"). */
export type ExportedPuzzle = Puzzle & {
  notes?: string;
  unique?: boolean;
  difficulty?: { label?: string; jumps?: number; maxChain?: number };
};

const SEEDED_KEY = 'thermo.builder.seeded.v1';

/**
 * Put the site's hand-made puzzles into this browser's library, keeping their ids so the
 * seeds (`custom-<id>`) still match the public page. Each seed is added once: one the
 * designer deletes here stays deleted, and one already in the library isn't touched.
 * Returns how many were added.
 */
export function seedLibrary(items: ExportedPuzzle[]): number {
  let seeded: string[] = [];
  try {
    const v = JSON.parse(localStorage.getItem(SEEDED_KEY) ?? '[]');
    if (Array.isArray(v)) seeded = v;
  } catch {
    /* start fresh */
  }
  const lib = loadLibrary();
  const have = new Set(lib.map((e) => e.id));
  const now = new Date().toISOString();
  let added = 0;
  for (const p of items) {
    if (!p.seed?.startsWith('custom-') || seeded.includes(p.seed)) continue;
    seeded.push(p.seed);
    const id = p.seed.slice('custom-'.length);
    if (have.has(id)) continue;
    const d = p.difficulty;
    lib.push({
      id,
      name: p.name ?? id,
      notes: p.notes ?? '',
      created: now,
      updated: now,
      draft: puzzleToDraft(p),
      summary: d ? { uniq: p.unique === false ? 'multiple' : 'unique', label: d.label ?? '', jumps: d.jumps ?? 0, maxChain: d.maxChain ?? 0 } : null,
    });
    added++;
  }
  if (added) saveLibrary(lib);
  try {
    localStorage.setItem(SEEDED_KEY, JSON.stringify(seeded));
  } catch {
    /* ignore */
  }
  return added;
}

import {
  addThermo,
  adjacent,
  cloneDraft,
  cycleKind,
  draftCore,
  draftIndex,
  fillTo,
  removeThermo,
  reverseThermo,
  sameDraft,
  setFill,
  setKind,
  setManual,
  setThermoCells,
  thermoAt,
  validPath,
  type Draft,
} from '../core/draft';
import type { Color, Puzzle } from '../core/types';
import { cellAt, clueSlotAt, renderBoard, type ClueMark } from './board';

export type BuildTool = 'thermo' | 'erase' | 'fill';

export interface BuilderOverlay {
  lines?: number[];
  cells?: { cell: number; mask: number }[];
  focus?: number;
  errors?: number[];
}

export interface BuilderEvents {
  /** Called after every committed change (and after undo/redo). */
  onChange: (d: Draft) => void;
  onMessage: (text: string, kind?: 'info' | 'good' | 'bad') => void;
  /** Called when the tool or selection changes (no draft change). */
  onUi?: () => void;
}

type Drag =
  | { mode: 'draw'; path: number[]; extend: number }
  | { mode: 'erase' }
  | { mode: 'fill'; color: Color }
  | { mode: 'unfill' };

/** Board interaction while building: drawing thermometers, painting the fill, setting clues. */
export class Builder {
  draft: Draft;
  tool: BuildTool = 'thermo';
  selectedThermo = -1;
  selectedLine = -1;
  /** Per-line clue markers computed by the panel (removable, manual, bad). */
  clueMarks: ClueMark[] = [];
  active = false;
  private overlay: BuilderOverlay | null = null;
  private undoStack: Draft[] = [];
  private redoStack: Draft[] = [];
  private drag: Drag | null = null;
  private before: Draft | null = null;

  constructor(
    private svg: SVGSVGElement,
    draft: Draft,
    private ev: BuilderEvents,
  ) {
    this.draft = draft;
  }

  /** Replace the whole draft (new puzzle, opened from the library). Clears history unless `keepHistory`. */
  load(d: Draft, keepHistory = false): void {
    if (keepHistory) this.pushUndo(this.draft);
    else {
      this.undoStack = [];
      this.redoStack = [];
    }
    this.draft = cloneDraft(d);
    this.selectedThermo = -1;
    this.selectedLine = -1;
    this.overlay = null;
    this.render();
    this.ev.onChange(this.draft);
  }

  /** Apply an edit as one undoable step. */
  apply(d: Draft): void {
    if (sameDraft(d, this.draft)) return;
    this.pushUndo(this.draft);
    this.draft = d;
    if (this.selectedThermo >= d.thermos.length) this.selectedThermo = -1;
    this.overlay = null;
    this.render();
    this.ev.onChange(this.draft);
  }

  private pushUndo(d: Draft) {
    this.undoStack.push(cloneDraft(d));
    if (this.undoStack.length > 300) this.undoStack.shift();
    this.redoStack = [];
  }

  undo(): void {
    const d = this.undoStack.pop();
    if (!d) return;
    this.redoStack.push(this.draft);
    this.draft = d;
    this.afterHistory();
  }

  redo(): void {
    const d = this.redoStack.pop();
    if (!d) return;
    this.undoStack.push(this.draft);
    this.draft = d;
    this.afterHistory();
  }

  private afterHistory() {
    if (this.selectedThermo >= this.draft.thermos.length) this.selectedThermo = -1;
    this.overlay = null;
    this.render();
    this.ev.onChange(this.draft);
  }

  setTool(t: BuildTool): void {
    this.tool = t;
    this.render();
    this.ev.onUi?.();
  }

  setOverlay(o: BuilderOverlay | null): void {
    this.overlay = o;
    this.render();
  }

  /** The draft as a puzzle for drawing: the painted fill is shown as the board state. */
  private view(): Puzzle {
    return { ...draftCore(this.draft), solution: this.draft.solution, seed: '' };
  }

  render(): void {
    if (!this.active) return;
    const d = this.draft;
    const idx = draftIndex(d);
    const uncovered = [...Array(d.size * d.size).keys()].filter((c) => idx.thermo[c] < 0);
    const drawing = this.drag?.mode === 'draw' ? this.drag : null;
    renderBoard(this.svg, {
      puzzle: this.view(),
      // An empty thermometer's stored color means nothing, so draw it untinted.
      states: d.solution.map((st) => (st.level ? st : { color: 'U', level: 0 })),
      xs: new Uint8Array(d.size * d.size),
      highlightLines: this.overlay?.lines,
      highlightCells: this.overlay?.cells,
      focusCell: this.overlay?.focus,
      errorCells: this.overlay?.errors,
      editor: {
        clueMarks: this.clueMarks,
        uncovered,
        draftPath: drawing ? drawing.path : undefined,
        selectedThermo: this.selectedThermo >= 0 && !(drawing && drawing.extend === this.selectedThermo) ? this.selectedThermo : undefined,
        selectedLine: this.selectedLine >= 0 ? this.selectedLine : undefined,
      },
    });
  }

  // ---- pointer -------------------------------------------------------------

  pointerDown(e: PointerEvent): void {
    const n = this.draft.size;
    const line = clueSlotAt(this.svg, n, e.clientX, e.clientY);
    if (line >= 0) {
      e.preventDefault();
      this.selectedLine = line;
      this.selectedThermo = -1;
      if (e.shiftKey) this.apply(setManual(this.draft, line, null));
      else this.apply(cycleKind(this.draft, line, e.button === 2 ? -1 : 1));
      this.render();
      this.ev.onUi?.();
      return;
    }
    const cell = cellAt(this.svg, n, e.clientX, e.clientY);
    if (cell < 0) return;
    e.preventDefault();
    this.svg.setPointerCapture(e.pointerId);
    this.selectedLine = -1;
    this.before = this.draft;
    const t = thermoAt(this.draft, cell);
    if (this.tool === 'thermo') {
      if (t < 0) this.drag = { mode: 'draw', path: [cell], extend: -1 };
      else if (e.button === 2) {
        this.selectedThermo = t;
        this.apply(reverseThermo(this.draft, t));
      } else {
        const cells = this.draft.thermos[t].cells;
        this.selectedThermo = t;
        // Pressing on the tip continues drawing that thermometer.
        if (cells[cells.length - 1] === cell) this.drag = { mode: 'draw', path: cells.slice(), extend: t };
      }
    } else if (this.tool === 'erase') {
      this.drag = { mode: 'erase' };
      if (t >= 0) this.draft = removeThermo(this.draft, t);
      this.selectedThermo = -1;
    } else {
      if (t < 0) return;
      const color: Color = e.button === 2 ? 'B' : 'R';
      const was = this.draft.solution[t].level;
      this.draft = setFill(this.draft, cell, color);
      this.drag = this.draft.solution[t].level < was ? { mode: 'unfill' } : { mode: 'fill', color };
    }
    this.render();
    this.ev.onUi?.();
  }

  pointerMove(e: PointerEvent): void {
    const d = this.drag;
    if (!d) return;
    const cell = cellAt(this.svg, this.draft.size, e.clientX, e.clientY);
    if (cell < 0) return;
    if (d.mode === 'draw') {
      const p = d.path;
      const last = p[p.length - 1];
      if (cell === last) return;
      if (p.length > 1 && cell === p[p.length - 2]) p.pop(); // backing up shortens the path
      else if (!p.includes(cell) && adjacent(this.draft.size, last, cell) && thermoAt(this.draft, cell) < 0) p.push(cell);
      this.render();
    } else if (d.mode === 'erase') {
      const t = thermoAt(this.draft, cell);
      if (t >= 0) {
        this.draft = removeThermo(this.draft, t);
        this.render();
      }
    } else if (d.mode === 'fill') {
      this.draft = fillTo(this.draft, cell, d.color);
      this.render();
    } else {
      const t = thermoAt(this.draft, cell);
      if (t < 0) return;
      const p = this.draft.thermos[t].cells.indexOf(cell);
      if (this.draft.solution[t].level > p) {
        this.draft = cloneDraft(this.draft);
        this.draft.solution[t].level = p;
        this.render();
      }
    }
  }

  pointerUp(): void {
    const d = this.drag;
    const before = this.before;
    this.drag = null;
    this.before = null;
    if (!d || !before) return;
    if (d.mode === 'draw') {
      let next: Draft | null = null;
      if (d.extend < 0) {
        next = validPath(this.draft, d.path) ? addThermo(this.draft, d.path) : null;
        if (next) this.selectedThermo = next.thermos.length - 1;
      } else if (d.path.length !== this.draft.thermos[d.extend].cells.length) {
        next = setThermoCells(this.draft, d.extend, d.path);
      }
      if (next) this.apply(next);
      else this.render();
      return;
    }
    // Erase and fill drags edited this.draft live; commit them as one step.
    const after = this.draft;
    this.draft = before;
    this.apply(after);
  }

  // ---- keys ----------------------------------------------------------------

  /** Handle a key while building. Returns true if it was used. */
  key(e: KeyboardEvent): boolean {
    const k = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && k === 'z') {
      if (e.shiftKey) this.redo();
      else this.undo();
      return true;
    }
    if ((e.ctrlKey || e.metaKey) && k === 'y') {
      this.redo();
      return true;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return false;
    const line = this.selectedLine;
    if (line >= 0) {
      if (k === 'escape') {
        this.selectedLine = -1;
        this.render();
        this.ev.onUi?.();
        return true;
      }
      if (/^[0-9]$/.test(k)) {
        this.apply(setManual(this.draft, line, Number(k)));
        return true;
      }
      if (k === 'backspace' || k === 'delete' || k === 'a') {
        this.apply(setManual(this.draft, line, null));
        return true;
      }
      const kind = k === 'r' ? 'red' : k === 'b' ? 'blue' : k === 'k' ? 'black' : k === 'n' || k === '-' ? 'none' : null;
      if (kind) {
        const next = setKind(this.draft, line, kind);
        if (kind === 'black' && draftCore(next)[line < next.size ? 'rowClues' : 'colClues'][line % next.size].value === 0)
          this.ev.onMessage("This line is empty, and a black 0 isn't allowed. Use red 0, blue 0 or blank.", 'bad');
        else this.apply(next);
        return true;
      }
      const step = k === 'arrowdown' || k === 'arrowright' ? 1 : k === 'arrowup' || k === 'arrowleft' ? -1 : 0;
      if (step) {
        const n = this.draft.size;
        const base = line < n ? 0 : n;
        this.selectedLine = base + ((line - base + step + n) % n);
        this.render();
        this.ev.onUi?.();
        return true;
      }
    }
    if (k === 't') this.setTool('thermo');
    else if (k === 'e') this.setTool('erase');
    else if (k === 'f') this.setTool('fill');
    else if (k === 'v' && this.selectedThermo >= 0) this.apply(reverseThermo(this.draft, this.selectedThermo));
    else if ((k === 'delete' || k === 'backspace') && this.selectedThermo >= 0) {
      this.apply(removeThermo(this.draft, this.selectedThermo));
      this.selectedThermo = -1;
      this.render();
    } else if (k === 'escape') {
      this.selectedThermo = -1;
      this.render();
    } else return false;
    return true;
  }
}

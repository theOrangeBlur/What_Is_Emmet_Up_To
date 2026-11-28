import { analyze, type Analysis, type ClueTarget } from '../core/analyze';
import {
  clearClues,
  clearFill,
  cloneDraft,
  cluesFromFill,
  draftCore,
  draftToPuzzle,
  emptyDraft,
  MAX_SIZE,
  MIN_SIZE,
  puzzleToDraft,
  validate,
  type Draft,
  type Issue,
} from '../core/draft';
import { makeLayout } from '../core/layout';
import { Rng } from '../core/rng';
import { makeSolution } from '../core/solution';
import { logicSolve, type Grade, type Step } from '../core/solver/logic';
import type { Puzzle, Shape, ThermoState } from '../core/types';
import { AnalyzeClient } from './analyze-client';
import type { ClueMark } from './board';
import { Builder, type BuildTool } from './builder';
import { download } from './playlog';
import { escapeHtml, renderSteps } from './panel';
import { randomSeed } from './params';
import {
  deleteEntry,
  loadLibrary,
  loadWorking,
  newId,
  parseImport,
  saveWorking,
  upsertEntry,
  type LibEntry,
  type Summary,
  type Working,
} from './library';

export interface BuilderDeps {
  svg: SVGSVGElement;
  toolbar: HTMLElement;
  message: (text: string, kind?: 'info' | 'good' | 'bad') => void;
  /** Show the meta line above the board. */
  setMeta: (html: string) => void;
  /** Start playing a built puzzle. `fresh` is false when the same puzzle can resume. */
  play: (p: Puzzle, grade: Grade | null, fresh: boolean) => void;
  /** Switch the board back to editing. */
  edit: () => void;
  /** The puzzle currently loaded in play, if any (for "Edit in builder"). */
  gamePuzzle: () => Puzzle | null;
}

export interface BuilderApi {
  builder: Builder;
  /** Board is now owned by the builder. */
  enter(): void;
  /** Board is now owned by the game; `ours` when it's playing the builder's puzzle. */
  leave(ours: boolean): void;
  key(e: KeyboardEvent): boolean;
  save(): void;
  /** Open a library entry (or any puzzle) in the builder; `andPlay` starts playing it. */
  open(entry: LibEntry, andPlay?: boolean): void;
  editPuzzle(p: Puzzle): void;
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40) || 'puzzle';

function summaryOf(a: Analysis | null): Summary | null {
  if (!a) return null;
  return { uniq: a.uniq, label: a.grade?.label ?? '', jumps: a.grade?.jumps ?? 0, maxChain: a.grade?.maxChain ?? 0 };
}

/** The puzzle as exported: the lab's Puzzle JSON plus the name, notes and difficulty. */
export function exportPuzzle(id: string, name: string, notes: string, d: Draft): Puzzle & Record<string, unknown> {
  const a = analyze(draftCore(d), d.solution);
  const p = draftToPuzzle(d, id, name, a.solution ?? d.solution);
  return {
    ...p,
    ...(notes ? { notes } : {}),
    unique: a.uniq === 'unique',
    ...(a.grade ? { difficulty: { label: a.grade.label, jumps: a.grade.jumps, maxChain: a.grade.maxChain } } : {}),
  };
}

export function buildBuilder(root: HTMLElement, deps: BuilderDeps): BuilderApi {
  const client = new AnalyzeClient();
  /** Auto-clue runs for seconds, so it gets its own worker that live checks can't cancel. */
  const heavy = new AnalyzeClient();
  let work: Working = loadWorking();
  let savedKey = work.saved ? keyOf() : '';
  let analysis: Analysis | null = null;
  let analysisFor = '';
  let showAlt = false;
  let showNeeded = false;
  let lastPlayKey = '';
  let timer: number | undefined;

  function keyOf(w: Working = work) {
    return JSON.stringify([w.draft, w.name, w.notes]);
  }
  const dirty = () => keyOf() !== savedKey;

  // ---- markup ------------------------------------------------------------

  root.innerHTML = `
    <div class="b-mode seg" role="group" aria-label="Builder mode">
      <button class="tool active" id="bm-edit">Edit</button>
      <button class="tool" id="bm-play">Play it</button>
    </div>
    <button id="b-new" class="b-newbtn" title="Start a new, empty puzzle. Saved puzzles stay in the library.">＋ New puzzle</button>
    <div class="gen-form">
      <div class="row2">
        <label>Name <input type="text" id="b-name" placeholder="Untitled" spellcheck="false" /></label>
        <label>Size <select id="b-size">${[...Array(MAX_SIZE - MIN_SIZE + 1)]
          .map((_, i) => `<option value="${i + MIN_SIZE}">${i + MIN_SIZE}×${i + MIN_SIZE}</option>`)
          .join('')}</select></label>
      </div>
    </div>
    <div class="b-status" id="b-status"></div>
    <ul class="b-issues" id="b-issues"></ul>
    <div class="row b-auto">
      <button class="primary" id="b-auto" title="Choose clues for your thermometers and fill so the fill is the only solution. Clues you set yourself stay. Undo with Ctrl+Z.">Auto-clue</button>
      <select id="b-target" title="Difficulty to aim for. It retries for a few seconds and keeps the closest.">
        <option value="any">Any difficulty</option>
        <option value="easy">Aim for Easy</option>
        <option value="medium">Aim for Medium</option>
        <option value="hard">Aim for Hard</option>
        <option value="expert">Aim for Expert</option>
      </select>
    </div>
    <div class="row b-check-tools">
      <button id="b-alt" title="Outline the cells where another solution differs">Show another solution</button>
      <label class="check"><input type="checkbox" id="b-needed" /> Mark removable clues</label>
      <button id="b-trim" title="Blank every clue the puzzle doesn't need, keeping it unique (undo with Ctrl+Z)">Blank unneeded clues</button>
    </div>
    <details class="steps-box" id="b-steps-box">
      <summary>Solve path</summary>
      <ol id="b-steps" class="steps"></ol>
    </details>
    <details open>
      <summary>Starters</summary>
      <div class="row">
        <button id="b-rlayout" title="Fill the board with random thermometers (clears the fill and clues)">Random layout</button>
        <select id="b-shape" title="Shape for random layouts"><option value="mixed">Mixed</option><option value="straight">Straight</option><option value="bent">Bent</option></select>
        <button id="b-rfill" title="Random fill for the thermometers you have">Random fill</button>
      </div>
      <div class="row">
        <button id="b-cfill" title="Give every line a clue from the fill: its only color, or black when both appear">Clue every line</button>
        <button id="b-cclues">Clear clues</button>
        <button id="b-cfillx">Clear fill</button>
        <button id="b-call">Clear all</button>
      </div>
      <div class="row">
        <button id="b-fromgame" title="Copy the puzzle from play mode (generated, daily or imported) into the builder">Edit the puzzle in play</button>
      </div>
    </details>
    <details open>
      <summary>Library</summary>
      <div class="row">
        <button class="primary" id="b-save" title="Save to this browser (Ctrl+S)">Save</button>
        <button id="b-copy" title="Save as a new library entry">Save as copy</button>
        <span class="muted" id="b-saved"></span>
      </div>
      <label class="block b-notes">Notes<textarea id="b-notes" rows="2" placeholder="Idea, intended break-in, playtest thoughts…"></textarea></label>
      <div id="b-lib"></div>
      <div class="row">
        <button id="b-exp" title="Download this puzzle as JSON">Export this</button>
        <button id="b-expall" title="Download the whole library as JSON">Export library</button>
        <button id="b-imp" title="Import a .json file: one puzzle, a list of puzzles, or an exported library">Import file…</button>
        <input type="file" id="b-file" accept=".json,application/json" hidden />
      </div>
      <details>
        <summary class="muted">Paste JSON</summary>
        <textarea id="b-io" rows="4" spellcheck="false" placeholder="Puzzle JSON or a library export"></textarea>
        <button id="b-impt">Import pasted</button>
      </details>
    </details>
    <details>
      <summary>How to build</summary>
      <ul class="b-help">
        <li><b>Thermo</b> (T): drag from the bulb through free cells. Back up to shorten. Drag from a thermometer's tip to extend or shorten it. Click one to select it; right-click or V flips the bulb, Delete removes it.</li>
        <li><b>Erase</b> (E): click or drag over thermometers to delete them.</li>
        <li><b>Fill</b> (F): paint the solution. Left-click red, right-click blue, click the top cell again to empty. Drag to fill along.</li>
        <li><b>Clues</b>: click a margin slot to cycle blank → red → blue → black (right-click goes back). Numbers follow the fill. With a slot selected, type a digit for a manual value, A or Backspace for automatic, R/B/K/N to set the kind, arrows to move.</li>
        <li>A small dot marks a clue you can blank and stay unique. An underline marks a manual value. A red ring marks a clue that breaks a rule or disagrees with the fill.</li>
        <li>Hatched cells have no thermometer. That's allowed, but they're never filled.</li>
      </ul>
    </details>`;

  const $ = <T extends HTMLElement>(sel: string) => root.querySelector<T>(sel)!;
  const nameEl = $<HTMLInputElement>('#b-name');
  const sizeEl = $<HTMLSelectElement>('#b-size');
  const notesEl = $<HTMLTextAreaElement>('#b-notes');

  deps.toolbar.innerHTML = `
    <div class="seg" role="group" aria-label="Build tool">
      <button class="tool" data-btool="thermo" title="Draw thermometers (T)">Thermo</button>
      <button class="tool" data-btool="erase" title="Erase thermometers (E)">Erase</button>
      <button class="tool" data-btool="fill" title="Paint the solution: left red, right blue (F)"><span class="dot red"></span><span class="dot blue"></span>Fill</button>
    </div>
    <button id="bt-rev" title="Flip the selected thermometer's bulb (V)">Flip bulb</button>
    <button id="bt-del" title="Delete the selected thermometer (Delete)">Delete</button>
    <button id="bt-undo" title="Undo (Ctrl+Z)">Undo</button>
    <button id="bt-redo" title="Redo (Ctrl+Y)">Redo</button>`;

  const builder = new Builder(deps.svg, work.draft, {
    onChange: (d) => {
      work.draft = d;
      changed();
    },
    onMessage: deps.message,
    onUi: () => syncToolbar(),
  });

  // ---- state → UI -----------------------------------------------------------

  function syncToolbar() {
    deps.toolbar.querySelectorAll<HTMLButtonElement>('[data-btool]').forEach((b) => b.classList.toggle('active', b.dataset.btool === builder.tool));
    const sel = builder.selectedThermo >= 0;
    deps.toolbar.querySelector<HTMLButtonElement>('#bt-rev')!.disabled = !sel;
    deps.toolbar.querySelector<HTMLButtonElement>('#bt-del')!.disabled = !sel;
  }

  function writeFields() {
    nameEl.value = work.name;
    notesEl.value = work.notes;
    sizeEl.value = String(work.draft.size);
  }

  function meta() {
    const d = work.draft;
    deps.setMeta(
      `<b>Building</b> · ${escapeHtml(work.name || 'Untitled')} · ${d.size}×${d.size} · ${d.thermos.length} thermometer${d.thermos.length === 1 ? '' : 's'}${dirty() ? ' · <span class="warn">unsaved</span>' : ''}`,
    );
  }

  function marks(issues: Issue[]): ClueMark[] {
    const d = work.draft;
    const bad = new Set(issues.flatMap((i) => i.lines ?? []));
    return d.kinds.map((k, l) => {
      if (k === 'none') return null;
      if (bad.has(l)) return 'bad';
      if (showNeeded && analysis?.removable?.[l]) return 'removable';
      if (d.manual[l] !== null) return 'manual';
      return null;
    });
  }

  function renderStatus() {
    const issues = validate(work.draft);
    const a = analysisFor === JSON.stringify(work.draft) ? analysis : null;
    const el = $('#b-status');
    let html = '';
    if (!work.draft.thermos.length) html = '<span class="muted">Draw thermometers to begin.</span>';
    else if (!a) html = '<span class="muted">Checking…</span>';
    else if (a.uniq === 'unique') {
      const g = a.grade!;
      html = `<b class="good">Unique</b> · <span class="lbl lbl-${g.label.replace(/\s/g, '')}">${g.label}</span> · ${g.jumps} jump${g.jumps === 1 ? '' : 's'}${
        g.maxChain ? ` · longest chain ${g.maxChain}` : ''
      } · ${g.counting} counting steps`;
      if (!a.paintedOk)
        html += `<div class="warn">The clues have one solution, but it isn't the fill you painted. <button id="b-usesol" class="link">Use that solution</button></div>`;
    } else if (a.uniq === 'multiple')
      html = `<b class="bad">More than one solution.</b> <span class="muted">Add or change a clue${showAlt ? '. Outlined cells show where another solution differs' : ''}.</span>`;
    else if (a.uniq === 'none') html = `<b class="bad">No solution.</b> <span class="muted">The clues contradict each other.</span>`;
    else html = `<b class="warn">The check gave up</b> <span class="muted">(too many possibilities). Add clues and it will retry.</span>`;
    el.innerHTML = html;
    el.querySelector('#b-usesol')?.addEventListener('click', () => {
      if (a?.solution) {
        const d = cloneDraft(work.draft);
        d.solution = a.solution.map((s) => ({ ...s }));
        builder.apply(d);
      }
    });

    $('#b-issues').innerHTML = issues.map((i) => `<li class="${i.level === 'error' ? 'bad' : 'warn'}">${escapeHtml(i.text)}</li>`).join('');
    $<HTMLButtonElement>('#b-alt').disabled = !(a && a.uniq === 'multiple');
    $<HTMLButtonElement>('#b-alt').textContent = showAlt ? 'Hide other solution' : 'Show another solution';
    $<HTMLButtonElement>('#b-trim').disabled = !(a && a.uniq === 'unique');
    $<HTMLButtonElement>('#bm-play').disabled = !work.draft.thermos.length;
    renderSteps($('#b-steps'), a?.grade ?? null, (s: Step) => {
      builder.setOverlay({ lines: s.lines, cells: s.cells, focus: s.focus });
      deps.message(s.note, 'info');
    });
    if (showAlt && a?.uniq === 'multiple') builder.setOverlay({ cells: a.altDiff });
    builder.clueMarks = marks(issues);
    builder.render();
    const where = inLibrary() ? `editing saved "${work.name || 'Untitled'}"` : 'new puzzle, not saved yet';
    $('#b-saved').textContent = dirty() && inLibrary() ? `Unsaved changes · ${where}` : dirty() ? where : 'Saved';
    if (builder.active) meta();
  }

  function changed() {
    saveWorking(work);
    showAlt = false;
    renderStatus();
    window.clearTimeout(timer);
    timer = window.setTimeout(runCheck, 250);
  }

  function runCheck() {
    const d = work.draft;
    const key = JSON.stringify(d);
    if (!d.thermos.length) {
      analysis = null;
      analysisFor = key;
      renderStatus();
      return;
    }
    client.analyze(draftCore(d), d.solution as ThermoState[], showNeeded).then((a) => {
      if (JSON.stringify(work.draft) !== key) return;
      analysis = a;
      analysisFor = key;
      renderStatus();
    });
  }

  // ---- library ----------------------------------------------------------------

  function renderLib() {
    const lib = loadLibrary();
    const el = $('#b-lib');
    if (!lib.length) {
      el.innerHTML = '<p class="muted">Saved puzzles appear here. They are stored in this browser; export them to keep a copy.</p>';
      return;
    }
    el.innerHTML = `<div class="table-wrap b-lib"><table class="btable"><thead><tr><th>Name</th><th>Size</th><th>Diff.</th><th>Edited</th><th></th></tr></thead><tbody>${lib
      .map((e) => {
        const s = e.summary;
        const lbl = !s ? '' : s.uniq === 'unique' ? `<span class="lbl lbl-${s.label.replace(/\s/g, '')}">${s.label}</span>` : `<span class="lbl">${s.uniq === 'multiple' ? 'not unique' : s.uniq}</span>`;
        return `<tr class="clickable${e.id === work.id ? ' sel' : ''}" data-id="${e.id}" title="${escapeHtml(e.notes)}">
          <td class="b-lname">${escapeHtml(e.name || 'Untitled')}</td><td>${e.draft.size}</td><td>${lbl}</td>
          <td>${new Date(e.updated).toLocaleDateString()}</td>
          <td class="b-lact"><button data-act="play" title="Play">▶</button><button data-act="dup" title="Duplicate">⧉</button><button data-act="exp" title="Export">⭳</button><button data-act="del" title="Delete">✕</button></td></tr>`;
      })
      .join('')}</tbody></table></div><p class="muted">Click a row to open it.</p>`;
    el.querySelectorAll<HTMLTableRowElement>('tr[data-id]').forEach((tr) =>
      tr.addEventListener('click', (ev) => {
        const e = loadLibrary().find((x) => x.id === tr.dataset.id);
        if (!e) return;
        const act = (ev.target as HTMLElement).closest<HTMLButtonElement>('button')?.dataset.act;
        if (act === 'del') {
          if (confirm(`Delete "${e.name || 'Untitled'}" from the library?`)) {
            deleteEntry(e.id);
            if (e.id === work.id) {
              work.saved = false;
              savedKey = '';
              saveWorking(work);
              renderStatus();
            }
            renderLib();
          }
        } else if (act === 'dup') {
          const now = new Date().toISOString();
          upsertEntry({ ...e, id: newId(), name: `${e.name || 'Untitled'} copy`, created: now, updated: now });
          renderLib();
        } else if (act === 'exp') {
          download(`${slug(e.name)}.json`, JSON.stringify(exportPuzzle(e.id, e.name, e.notes, e.draft), null, 2));
        } else open(e, act === 'play');
      }),
    );
  }

  function confirmDiscard(): boolean {
    return !dirty() || !work.draft.thermos.length || confirm('The current puzzle has unsaved changes. Discard them?');
  }

  function setWork(w: Working, saved: boolean) {
    work = w;
    savedKey = saved ? keyOf() : '';
    analysis = null;
    analysisFor = '';
    lastPlayKey = '';
    writeFields();
    builder.load(w.draft);
    renderLib();
  }

  function open(e: LibEntry, andPlay = false) {
    if (e.id !== work.id && !confirmDiscard()) return;
    if (e.id !== work.id || !dirty()) setWork({ id: e.id, name: e.name, notes: e.notes, draft: cloneDraft(e.draft), saved: true }, true);
    if (andPlay) startPlay();
    else deps.edit();
  }

  function save(copy = false) {
    work.name = nameEl.value.trim();
    work.notes = notesEl.value;
    if (copy) {
      work = { ...work, id: newId(), name: `${work.name || 'Untitled'} copy` };
      nameEl.value = work.name;
    }
    const now = new Date().toISOString();
    let prev = loadLibrary().find((x) => x.id === work.id);
    if (prev && !copy && prev.name !== work.name) {
      const replace = confirm(
        `"${prev.name || 'Untitled'}" is already saved from this board.

OK: replace it with "${work.name || 'Untitled'}".
Cancel: keep it and save "${work.name || 'Untitled'}" as a separate puzzle.`,
      );
      if (!replace) {
        work = { ...work, id: newId() };
        prev = undefined;
      }
    }
    const a = analysisFor === JSON.stringify(work.draft) ? analysis : analyze(draftCore(work.draft), work.draft.solution);
    const ok = upsertEntry({
      id: work.id,
      name: work.name,
      notes: work.notes,
      created: prev?.created ?? now,
      updated: now,
      draft: cloneDraft(work.draft),
      summary: summaryOf(a),
    });
    if (!ok) {
      deps.message("Couldn't save: this browser's storage is full or blocked. Export instead.", 'bad');
      return;
    }
    work.saved = true;
    savedKey = keyOf();
    saveWorking(work);
    renderLib();
    renderStatus();
    deps.message(copy ? 'Saved as a copy.' : `Saved "${work.name || 'Untitled'}".`, 'good');
  }

  const inLibrary = () => loadLibrary().some((e) => e.id === work.id);

  /**
   * Actions that throw the whole board away (Clear all, Random layout, a new size). When the
   * current puzzle is in the library they start a new puzzle instead, so the next Save can't
   * overwrite the saved one.
   */
  function startOver(d: Draft) {
    if (!inLibrary()) {
      builder.apply(d);
      return;
    }
    if (!confirmDiscard()) {
      sizeEl.value = String(work.draft.size);
      return;
    }
    const old = work.name || 'Untitled';
    setWork({ id: newId(), name: '', notes: '', draft: d, saved: false }, false);
    deps.message(`Started a new puzzle. "${old}" is still in the library.`, 'good');
  }

  function editPuzzle(p: Puzzle) {
    if (!confirmDiscard()) return;
    const name = p.name ?? (p.seed.startsWith('daily-') ? `Daily ${p.seed.slice(6)}` : `From ${p.seed}`);
    setWork({ id: newId(), name, notes: '', draft: puzzleToDraft(p), saved: false }, false);
    deps.edit();
    deps.message('Copied into the builder. Save it to keep it.', 'good');
  }

  // ---- play ---------------------------------------------------------------------

  function startPlay() {
    const d = work.draft;
    const errs = validate(d).filter((i) => i.level === 'error');
    if (errs.length) {
      deps.message(errs[0].text, 'bad');
      return;
    }
    const core = draftCore(d);
    const a = analyze(core, d.solution);
    if (!a.solution) {
      deps.message('No fill satisfies these clues, so there is nothing to solve yet.', 'bad');
      return;
    }
    const key = keyOf();
    const p = draftToPuzzle(d, work.id, work.name, a.solution);
    const grade = a.grade ?? logicSolve(core);
    deps.play(p, grade, key !== lastPlayKey);
    lastPlayKey = key;
    if (a.uniq !== 'unique')
      deps.message(
        a.uniq === 'multiple'
          ? 'Not unique: Check and Hint follow your painted fill, and other solutions won\'t count as solved.'
          : 'The uniqueness check gave up. Check and Hint follow your painted fill.',
        'bad',
      );
  }

  // ---- events -------------------------------------------------------------------

  $('#bm-edit').addEventListener('click', () => deps.edit());
  $('#bm-play').addEventListener('click', startPlay);
  nameEl.addEventListener('input', () => {
    work.name = nameEl.value;
    saveWorking(work);
    renderStatus();
  });
  notesEl.addEventListener('input', () => {
    work.notes = notesEl.value;
    saveWorking(work);
    renderStatus();
  });
  sizeEl.addEventListener('change', () => {
    const n = Number(sizeEl.value);
    if (!inLibrary() && work.draft.thermos.length && !confirm(`Switch to ${n}×${n}? This clears the board (undo brings it back).`)) {
      sizeEl.value = String(work.draft.size);
      return;
    }
    startOver(emptyDraft(n));
  });

  $('#b-alt').addEventListener('click', () => {
    showAlt = !showAlt;
    if (!showAlt) builder.setOverlay(null);
    renderStatus();
  });
  $<HTMLInputElement>('#b-needed').addEventListener('change', (e) => {
    showNeeded = (e.target as HTMLInputElement).checked;
    if (showNeeded) runCheck();
    else renderStatus();
  });
  $('#b-trim').addEventListener('click', async () => {
    const btn = $<HTMLButtonElement>('#b-trim');
    btn.disabled = true;
    const d = work.draft;
    const key = JSON.stringify(d);
    const lines = await client.trim(draftCore(d));
    if (JSON.stringify(work.draft) !== key) return;
    if (!lines.length) {
      deps.message('Every clue is needed: blanking any one of them breaks uniqueness.', 'info');
      renderStatus();
      return;
    }
    const next = cloneDraft(d);
    for (const l of lines) {
      next.kinds[l] = 'none';
      next.manual[l] = null;
    }
    builder.apply(next);
    deps.message(`Blanked ${lines.length} clue${lines.length === 1 ? '' : 's'}. Ctrl+Z brings them back.`, 'good');
  });

  /** The board before and after the last auto-clue, so clicking again re-picks instead of keeping its clues. */
  let lastAuto: { before: Draft; after: string } | null = null;
  $('#b-auto').addEventListener('click', async () => {
    const again = lastAuto && lastAuto.after === JSON.stringify(work.draft);
    const d = again ? lastAuto!.before : work.draft;
    if (!d.solution.some((s) => s.level > 0)) {
      deps.message('Paint the fill first (Fill tool). Auto-clue makes your fill the only solution.', 'bad');
      return;
    }
    const btn = $<HTMLButtonElement>('#b-auto');
    const target = $<HTMLSelectElement>('#b-target').value as ClueTarget;
    const key = JSON.stringify(work.draft);
    btn.disabled = true;
    btn.textContent = 'Clueing…';
    deps.message('Searching for clues…', 'info');
    const r = await heavy.autoClue(d, target, randomSeed());
    btn.disabled = false;
    btn.textContent = 'Auto-clue';
    if (JSON.stringify(work.draft) !== key) return deps.message('The board changed while auto-clue was running, so its result was dropped.', 'info');
    if (!r.kinds || !r.grade) return deps.message(r.reason ?? "Couldn't find a unique set of clues.", 'bad');
    const next = cloneDraft(d);
    let added = 0;
    r.kinds.forEach((k, l) => {
      if (d.kinds[l] !== 'none') return;
      next.kinds[l] = k;
      next.manual[l] = null;
      if (k !== 'none') added++;
    });
    builder.apply(next);
    lastAuto = { before: cloneDraft(d), after: JSON.stringify(work.draft) };
    const g = r.grade;
    const what = `Unique · ${g.label} · ${g.jumps} jump${g.jumps === 1 ? '' : 's'}${g.maxChain ? `, longest chain ${g.maxChain}` : ''}`;
    const miss = target !== 'any' && !r.targetMet ? ` Couldn't reach ${target[0].toUpperCase()}${target.slice(1)} in ${r.runs} tries; this is the closest. Click again to retry.` : ' Click again for a different set.';
    deps.message(`Added ${added} clue${added === 1 ? '' : 's'}. ${what}.${miss} Ctrl+Z undoes it.`, r.targetMet || target === 'any' ? 'good' : 'info');
  });

  $('#b-rlayout').addEventListener('click', () => {
    const n = work.draft.size;
    const shape = $<HTMLSelectElement>('#b-shape').value as Shape;
    const d = emptyDraft(n);
    // Merging leftover single cells can add one cell, so n - 1 keeps every thermometer within the width.
    d.thermos = makeLayout(n, shape, 2, Math.min(5, n - 1), new Rng(randomSeed()));
    d.solution = d.thermos.map(() => ({ color: 'R', level: 0 }));
    startOver(d);
  });
  $('#b-rfill').addEventListener('click', () => {
    const d = cloneDraft(work.draft);
    d.solution = makeSolution(d.thermos, 0.5, 0.5, new Rng(randomSeed()));
    builder.apply(d);
  });
  $('#b-cfill').addEventListener('click', () => builder.apply(cluesFromFill(work.draft)));
  $('#b-cclues').addEventListener('click', () => builder.apply(clearClues(work.draft)));
  $('#b-cfillx').addEventListener('click', () => builder.apply(clearFill(work.draft)));
  $('#b-call').addEventListener('click', () => startOver(emptyDraft(work.draft.size)));
  $('#b-fromgame').addEventListener('click', () => {
    const p = deps.gamePuzzle();
    if (p) editPuzzle(p);
    else deps.message('No puzzle is loaded in play mode.', 'bad');
  });

  $('#b-save').addEventListener('click', () => save());
  $('#b-copy').addEventListener('click', () => save(true));
  $('#b-new').addEventListener('click', () => {
    if (!confirmDiscard()) return;
    setWork({ id: newId(), name: '', notes: '', draft: emptyDraft(work.draft.size), saved: false }, false);
    deps.edit();
  });
  $('#b-exp').addEventListener('click', () => {
    work.name = nameEl.value.trim();
    download(`${slug(work.name)}.json`, JSON.stringify(exportPuzzle(work.id, work.name, work.notes, work.draft), null, 2));
  });
  $('#b-expall').addEventListener('click', () => {
    const lib = loadLibrary();
    if (!lib.length) return deps.message('The library is empty.', 'info');
    download('thermo-library.json', JSON.stringify(lib.map((e) => exportPuzzle(e.id, e.name, e.notes, e.draft)), null, 2));
  });
  const doImport = (text: string) => {
    try {
      const entries = parseImport(text);
      for (const e of entries.reverse()) upsertEntry(e);
      renderLib();
      deps.message(`Imported ${entries.length} puzzle${entries.length === 1 ? '' : 's'} into the library.`, 'good');
    } catch (err) {
      deps.message(`Import failed: ${(err as Error).message}`, 'bad');
    }
  };
  const fileEl = $<HTMLInputElement>('#b-file');
  $('#b-imp').addEventListener('click', () => fileEl.click());
  fileEl.addEventListener('change', async () => {
    const f = fileEl.files?.[0];
    if (f) doImport(await f.text());
    fileEl.value = '';
  });
  $('#b-impt').addEventListener('click', () => doImport($<HTMLTextAreaElement>('#b-io').value));

  deps.toolbar.querySelectorAll<HTMLButtonElement>('[data-btool]').forEach((b) =>
    b.addEventListener('click', () => builder.setTool(b.dataset.btool as BuildTool)),
  );
  deps.toolbar.querySelector('#bt-rev')!.addEventListener('click', () => {
    if (builder.selectedThermo >= 0) builder.key(new KeyboardEvent('keydown', { key: 'v' }));
  });
  deps.toolbar.querySelector('#bt-del')!.addEventListener('click', () => {
    if (builder.selectedThermo >= 0) builder.key(new KeyboardEvent('keydown', { key: 'Delete' }));
  });
  deps.toolbar.querySelector('#bt-undo')!.addEventListener('click', () => builder.undo());
  deps.toolbar.querySelector('#bt-redo')!.addEventListener('click', () => builder.redo());

  writeFields();
  syncToolbar();
  renderLib();

  return {
    builder,
    enter() {
      builder.active = true;
      $('#bm-edit').classList.add('active');
      $('#bm-play').classList.remove('active');
      builder.render();
      renderStatus();
      runCheck();
    },
    leave(ours) {
      builder.active = false;
      $('#bm-edit').classList.remove('active');
      $('#bm-play').classList.toggle('active', ours);
    },
    key: (e) => builder.key(e),
    save: () => save(),
    open,
    editPuzzle,
  };
}

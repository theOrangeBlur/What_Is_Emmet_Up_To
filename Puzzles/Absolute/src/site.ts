// The public page: Daily Challenge (5x5 Medium, timed, leaderboard), Free Play (any size
// 5-10, Easy/Medium/Hard) and Hand-made (the designer's own puzzles, in order; the first
// four are the wordless introduction). The old guided tutorial (ui/tutorial.ts) is unwired.
// The designer's lab is lab.html / lab.ts.
import { DEFAULT_PARAMS, type GenResult } from './core/generator';
import { dayKey, dayKeyToString, siteDailyParams } from './core/daily';
import { PRESETS } from './core/presets';
import { logicSolve } from './core/solver/logic';
import type { GenParams, Puzzle, ThermoState } from './core/types';
import { Game, type Tool } from './ui/game';
import { GenClient } from './ui/gen-client';
import { HANDMADE, HANDMADE_INTRO, handmadeTools } from './core/handmade';
import { initColors, openPicker, ownsColors, setColorText } from './ui/colors';
import {
  claimDeviceScores,
  fetchDaily,
  fetchMyScore,
  formatTime,
  insertHandmadeTime,
  insertScore,
  nextDailyCountdown,
  renderLeaderboard,
  shareButton,
  showNameModal,
} from './ui/leaderboard';

/** Each hint used on the daily adds this to the posted time. */
const HINT_PENALTY_MS = 30_000;
const SIZES = [5, 6, 7, 8, 9, 10];
type Diff = 'easy' | 'medium' | 'hard';
const DIFFS: Diff[] = ['easy', 'medium', 'hard'];
const DIFF_LABEL: Record<Diff, string> = { easy: 'Easy', medium: 'Medium', hard: 'Hard' };
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector<T>(sel)!;
const svg = document.querySelector<SVGSVGElement>('#board')!;
const client = new GenClient();

type Mode = 'daily' | 'free' | 'handmade';
let mode: Mode = 'daily';
let game: Game | null = null;
let tool: Tool = 'red';
let wholeMode = false;
/** Tools on offer (null = all). Hand-made puzzles start with fewer and add them as needed. */
let toolset: { tools: ReadonlySet<Tool>; whole: boolean } | null = null;
/** Bumped on every mode switch / new puzzle so stale async work can tell it's stale. */
let epoch = 0;

// ---- storage ---------------------------------------------------------------

function load<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}
function save(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* private mode etc. */
  }
}

interface DailyLocal {
  start?: number;
  hints?: number;
  board?: { states: ThermoState[]; xs: number[] };
  done?: { timeMs: number; hints: number; name?: string };
  revealed?: boolean;
}
const dailyKey = (k: number) => `thermo_daily_${k}`;

// ---- small UI helpers --------------------------------------------------------

/** The last message's text as written (before any color renaming), so it can be added to. */
let lastMessage = '';
function message(text: string, kind: 'info' | 'good' | 'bad' = 'info') {
  const m = $('#message');
  lastMessage = text;
  setColorText(m, text); // with custom colors, "red"/"blue" read "color 1"/"color 2"
  m.className = `message ${kind}`;
}
// Custom colors switched on or off: redraw the message in the new words.
document.addEventListener('thermo:colors', () => setColorText($('#message'), lastMessage));

/** The game is named for its cell count: the 5x5 daily is Absolute 25, a 10x10 is Absolute 100. */
const gameName = (size: number) => `Absolute ${size * size}`;

function applyName(size: number) {
  $('#game-name').textContent = gameName(size);
  document.title = gameName(size);
}

function setMeta(text: string) {
  $('#meta').textContent = text;
}

function showControls(on: boolean) {
  $('#controls').hidden = !on;
}

function cover(content: HTMLElement | string | null) {
  const c = $('#cover');
  c.innerHTML = '';
  if (content === null) {
    c.hidden = true;
    return;
  }
  if (typeof content === 'string') c.appendChild(Object.assign(document.createElement('div'), { className: 'cover-text', textContent: content }));
  else c.appendChild(content);
  c.hidden = false;
}

function after(...nodes: Node[]) {
  const a = $('#after');
  a.innerHTML = '';
  a.append(...nodes);
}

function div(cls: string, text = ''): HTMLDivElement {
  return Object.assign(document.createElement('div'), { className: cls, textContent: text });
}

function button(cls: string, text: string, onClick: () => void): HTMLButtonElement {
  const b = Object.assign(document.createElement('button'), { className: cls, textContent: text });
  b.addEventListener('click', onClick);
  return b;
}

let commentsPage: 'thermo_daily' | 'thermo_free' | null = null;
/** What showComments was last asked for, before any past-day override. */
let commentsAsked: { page: 'thermo_daily' | 'thermo_free' | null; item: string } = { page: null, item: '' };
/** A past day picked with the scoreboard's arrows, while the daily is open. */
let boardPastDay: { key: number; label: string } | null = null;

/**
 * Mount a comment thread (or none, before the daily is finished). The note says how
 * posting unlocks, and shows until this player has the page's comment unlock.
 * When the scoreboard is stepped back to a past day, the daily shows that day's
 * thread instead: that puzzle is over, so there's nothing to spoil.
 */
function showComments(page: 'thermo_daily' | 'thermo_free' | null, item = '') {
  commentsAsked = { page, item };
  const slot = $('#comments');
  const note = $('#comments-note');
  const past = mode === 'daily' && page !== 'thermo_free' ? boardPastDay : null;
  if (past) {
    page = 'thermo_daily';
    item = String(past.key);
  }
  commentsPage = page;
  if (!window.Comments) {
    note.hidden = true;
    return;
  }
  slot.hidden = !page;
  if (page) window.Comments.mount(slot, page, item, past ? { label: past.label } : undefined);
  updateCommentsNote();
}

// The daily scoreboard's day arrows (shared/month-board.js). Week and month views
// go back to today's thread.
document.addEventListener('monthboard:change', (e) => {
  const d = (e as CustomEvent<{ view: string; key: number; isToday: boolean; label: string }>).detail;
  boardPastDay = d && d.view === 'day' && !d.isToday ? { key: d.key, label: d.label } : null;
  if (mode === 'daily') showComments(commentsAsked.page, commentsAsked.item);
});

async function updateCommentsNote() {
  const note = $('#comments-note');
  const page = commentsPage;
  if (!page) {
    // Daily, not finished yet: the thread stays hidden (spoilers), so the note stands in for it.
    note.hidden = mode !== 'daily';
    return;
  }
  note.hidden = true;
  let unlocked = false;
  try {
    unlocked = !!(await window.Unlocks?.has(`perk:comment_${page}`));
  } catch {
    /* treat as locked */
  }
  if (page === commentsPage) note.hidden = unlocked;
}
// Solving the daily grants the unlock; drop the note as soon as it lands.
document.addEventListener('unlocks:changed', () => updateCommentsNote());

function dayLabel(k: number) {
  const s = String(k);
  return `${MONTHS[Number(s.slice(4, 6)) - 1]} ${Number(s.slice(6, 8))}, ${s.slice(0, 4)}`;
}

/** Shown on the board, so a daily's time includes its hint penalty. */
function shownMs(g: Game) {
  return g.elapsedMs + (mode === 'daily' ? g.hints * HINT_PENALTY_MS : 0);
}

// ---- game wiring -------------------------------------------------------------

function startGame(puzzle: Puzzle, onSolved: (g: Game) => void, onChange?: (g: Game) => void): Game {
  const grade = logicSolve(puzzle);
  game = new Game(svg, puzzle, grade, {
    onMessage: message,
    onSolved,
    onChange: () => game && onChange?.(game),
  });
  game.tool = tool;
  game.wholeMode = wholeMode;
  game.tools = toolset?.tools ?? null;
  game.allowWhole = toolset?.whole ?? true;
  // The clue margin is on the left (34 units) and a 6-unit pad on the right of a
  // 40n-unit grid. On wide screens, this shift centers the grid itself, not grid + clues.
  const total = 34 + 40 * puzzle.size + 6;
  svg.style.setProperty('--grid-shift', `${(-(34 - 6) / 2 / total) * 100}%`);
  message('');
  return game;
}

/** Show a finished board: the solution, no input. */
function showSolved(puzzle: Puzzle) {
  const g = startGame(puzzle, () => {});
  g.states = puzzle.solution.map((s) => ({ color: s.level ? s.color : 'U', level: s.level }));
  g.solved = true;
  g.finishedMs = 0;
  g.render();
}

// ---- daily -------------------------------------------------------------------

async function dailyPuzzle(k: number): Promise<Puzzle | null> {
  const published = await fetchDaily(k);
  if (published) return published;
  // Not published (or offline): build it here. Same seed and settings as the publisher.
  generating = true;
  const r = await client.generate(siteDailyParams(k));
  generating = false;
  return r.puzzle;
}

async function openDaily() {
  const my = ++epoch;
  const k = dayKey();
  const local = load<DailyLocal>(dailyKey(k), {});
  applyName(5);
  setMeta(`Daily · ${dayLabel(k)} · 5×5 Medium`);
  document.body.classList.add('is-daily');
  showControls(false);
  after();
  message('');
  cover('loading today’s puzzle...');
  showComments(null);
  const lb = $('#leaderboard');

  const [puzzle, posted] = await Promise.all([dailyPuzzle(k), fetchMyScore(k)]);
  if (my !== epoch) return;
  if (!puzzle) {
    cover('couldn’t load today’s puzzle. Try refreshing.');
    return;
  }

  // Already finished today, here or on another device signed into the same account.
  if (posted || local.done) {
    const timeMs = posted?.time_ms ?? local.done!.timeMs;
    const hints = posted?.hints ?? local.done!.hints;
    const name = posted?.name ?? local.done!.name;
    cover(null);
    showSolved(puzzle);
    dailyRecap(k, 'already solved today', timeMs, hints, name);
    renderLeaderboard(lb, true);
    showComments('thermo_daily', String(k));
    return;
  }
  if (local.revealed) {
    cover(null);
    showSolved(puzzle);
    after(div('recap-solved recap-revealed', 'solution revealed · no score today'), nextDailyCountdown());
    renderLeaderboard(lb, true);
    showComments('thermo_daily', String(k));
    return;
  }

  renderLeaderboard(lb, false);
  const begin = () => {
    const state = load<DailyLocal>(dailyKey(k), {});
    if (!state.start) save(dailyKey(k), { ...state, start: Date.now() });
    playDaily(k, puzzle);
  };
  if (local.start) begin();
  else {
    // The board stays covered until BEGIN so the clock is fair.
    const wrap = div('start-container');
    wrap.append(div('cover-text', '5×5 · Medium · timed'), button('start-btn', 'BEGIN', begin));
    // New players: point them at the introduction levels before the clock starts.
    if (!hasCompletedDaily()) wrap.append(button('pill tut-nudge', 'New here? Start here', () => setMode('handmade')));
    cover(wrap);
  }
}

function playDaily(k: number, puzzle: Puzzle) {
  const local = load<DailyLocal>(dailyKey(k), {});
  const persist = (g: Game) => {
    const cur = load<DailyLocal>(dailyKey(k), {});
    save(dailyKey(k), { ...cur, hints: g.hints, board: { states: g.states, xs: Array.from(g.xs) } });
  };
  const g = startGame(puzzle, (g) => finishDaily(k, g), persist);
  // The clock runs from BEGIN, across refreshes.
  g.startedAt = performance.now() - (Date.now() - (local.start ?? Date.now()));
  g.hints = local.hints ?? 0;
  if (local.board && local.board.states.length === puzzle.thermos.length) {
    g.states = local.board.states;
    g.xs = Uint8Array.from(local.board.xs);
    g.render();
  }
  cover(null);
  showControls(true);
}

async function finishDaily(k: number, g: Game) {
  const timeMs = shownMs(g);
  const hints = g.hints;
  const cur = load<DailyLocal>(dailyKey(k), {});
  save(dailyKey(k), { ...cur, done: { timeMs, hints }, board: undefined });
  renderStartHere();
  showControls(false);
  window.Awards?.unlock('thermo_daily');
  if (hints === 0) window.Awards?.unlock('thermo_nohint');

  const detail = hints ? `${hints} hint${hints === 1 ? '' : 's'} (+${(hints * HINT_PENALTY_MS) / 1000}s)` : 'no hints';
  const name = await showNameModal(timeMs, detail, (n) => insertScore(n, timeMs, hints, k));
  save(dailyKey(k), { ...load<DailyLocal>(dailyKey(k), {}), done: { timeMs, hints, name: name ?? undefined } });
  if (mode !== 'daily') return;
  dailyRecap(k, 'solved!', timeMs, hints, name ?? undefined);
  await renderLeaderboard($('#leaderboard'), true);
  showComments('thermo_daily', String(k));
}

function dailyRecap(k: number, title: string, timeMs: number, hints: number, name?: string) {
  const stats = `${name ? `${name} — ` : ''}${formatTime(timeMs)}${hints ? ` · ${hints} hint${hints === 1 ? '' : 's'}` : ''}`;
  const share = () => `${gameName(5)} daily ${dayKeyToString(k)}: ${formatTime(timeMs)}${hints ? ` (${hints} hint${hints === 1 ? '' : 's'})` : ' no hints'} · whatisemmetupto.com`;
  const box = div('daily-recap');
  box.append(div('recap-solved', title), div('recap-stats', stats), nextDailyCountdown(), shareButton(share));
  after(box);
  message('');
}

// ---- free play -----------------------------------------------------------------

interface FreeSettings {
  size: number;
  diff: Diff;
}
const FREE_KEY = 'thermo_free_settings';
const freeSettings = (): FreeSettings => {
  const s = load<FreeSettings>(FREE_KEY, { size: 6, diff: 'medium' });
  return { size: SIZES.includes(s.size) ? s.size : 6, diff: DIFFS.includes(s.diff) ? s.diff : 'medium' };
};
const bestKey = (s: FreeSettings) => `thermo_best_${s.size}_${s.diff}`;

function freeParams(s: FreeSettings): GenParams {
  const seed = `free-${Math.random().toString(36).slice(2, 10)}`;
  return { ...DEFAULT_PARAMS, ...PRESETS[s.diff], size: s.size, seed };
}

/** The next free puzzle, built in the background while the current one is played. */
let prefetch: { key: string; result: Promise<GenResult> } | null = null;
/** True while the worker is building a puzzle someone is waiting on. */
let generating = false;

/** Drop whatever the worker is doing (a stale request or prefetch), so the next request starts now. */
function stopGenerating() {
  if (generating || prefetch) client.cancelSingle();
  generating = false;
  prefetch = null;
}
const settingsKey = (s: FreeSettings) => `${s.size}-${s.diff}`;

function takePuzzle(s: FreeSettings): Promise<GenResult> {
  if (prefetch && prefetch.key === settingsKey(s)) {
    const r = prefetch.result;
    prefetch = null;
    return r;
  }
  // Settings changed (or nothing prefetched): start fresh rather than queue behind stale work.
  stopGenerating();
  return client.generate(freeParams(s));
}

function startPrefetch(s: FreeSettings) {
  prefetch = { key: settingsKey(s), result: client.generate(freeParams(s)) };
}

async function openFree() {
  const my = ++epoch;
  const s = freeSettings();
  document.body.classList.remove('is-daily');
  $<HTMLSelectElement>('#free-size').value = String(s.size);
  $<HTMLSelectElement>('#free-diff').value = s.diff;
  applyName(s.size);
  setMeta(`Free Play · ${s.size}×${s.size} ${DIFF_LABEL[s.diff]}`);
  showControls(false);
  after();
  message('');
  showComments('thermo_free', 'freeplay');
  renderBest(s);

  // 9x9 / 10x10 Medium and Hard average 1.5-8 s, with rare seeds over 30 s (10x10 Hard), so show a count.
  const slow = s.size >= 9 && s.diff !== 'easy';
  const wrap = div('start-container');
  const label = div('cover-text', slow ? 'building a big one...' : 'building a puzzle...');
  wrap.append(label);
  const t0 = Date.now();
  const ticker = setInterval(() => {
    if (my !== epoch || !wrap.isConnected) return clearInterval(ticker);
    const sec = Math.floor((Date.now() - t0) / 1000);
    if (sec >= 2) label.textContent = `${slow ? 'building a big one' : 'building a puzzle'}... ${sec}s`;
  }, 500);
  wrap.append(button('pill', 'cancel', () => {
    stopGenerating();
    epoch++;
    cover('cancelled. Pick a size and press New puzzle.');
  }));
  cover(wrap);

  const pending = takePuzzle(s);
  generating = true;
  let r = await pending;
  // A miss is rare; retry with fresh seeds rather than show an error.
  for (let i = 0; i < 3 && !r.puzzle && my === epoch; i++) r = await client.generate(freeParams(s));
  if (my !== epoch) return;
  generating = false;
  if (!r.puzzle) {
    cover('couldn’t build a puzzle with these settings. Try again.');
    return;
  }
  cover(null);
  showControls(true);
  startGame(r.puzzle, (g) => finishFree(s, g));
  startPrefetch(s);
}

function finishFree(s: FreeSettings, g: Game) {
  showControls(false);
  const timeMs = g.elapsedMs;
  const solves = load<number>('thermo_free_solves', 0) + 1;
  save('thermo_free_solves', solves);
  window.Awards?.progress('thermo_free10', solves, 10);
  window.Awards?.tally('thermo_free_solves', 1);

  // Personal bests only count clean solves, so a hinted run never beats a real one.
  const prev = load<number | null>(bestKey(s), null);
  const clean = g.hints === 0;
  const isBest = clean && (prev === null || timeMs < prev);
  if (isBest) save(bestKey(s), timeMs);
  renderBest(s);

  const stats = `${formatTime(timeMs)}${g.hints ? ` · ${g.hints} hint${g.hints === 1 ? '' : 's'}` : ''}${isBest ? ' · new best!' : ''}`;
  const box = div('daily-recap');
  box.append(div('recap-solved', 'solved!'), div('recap-stats', stats), button('start-btn', 'NEXT', () => openFree()));
  after(box);
  message('');
}

function renderBest(s: FreeSettings) {
  const lb = $('#leaderboard');
  lb.innerHTML = '';
  lb.appendChild(div('lb-title', 'your best times'));
  const table = document.createElement('table');
  table.className = 'lb-table lb-best';
  const head = document.createElement('tr');
  head.className = 'lb-header';
  for (const h of ['SIZE', ...DIFFS.map((d) => DIFF_LABEL[d].toUpperCase())]) head.appendChild(Object.assign(document.createElement('th'), { textContent: h }));
  table.appendChild(head);
  for (const size of SIZES) {
    const tr = document.createElement('tr');
    tr.className = 'lb-row';
    tr.appendChild(Object.assign(document.createElement('td'), { textContent: `${size}×${size}` }));
    for (const d of DIFFS) {
      const best = load<number | null>(bestKey({ size, diff: d }), null);
      const td = Object.assign(document.createElement('td'), { textContent: best === null ? '·' : formatTime(best) });
      if (size === s.size && d === s.diff) td.className = 'lb-current';
      tr.appendChild(td);
    }
    table.appendChild(tr);
  }
  lb.appendChild(table);
  lb.appendChild(div('lb-note', 'solves without hints'));
}

// ---- hand-made -----------------------------------------------------------------------
// Puzzles built by hand (src/core/handmade.ts), open to everyone and played in order: each
// solve opens the next one. The first HANDMADE_INTRO levels are the introduction and teach the
// game without words; the rest (and the group labels) appear once those are solved. No timer
// or times are shown; each solve's time goes to Supabase thermo_handmade_times for the designer.

const HANDMADE_PROGRESS = 'thermo_handmade_progress';
interface HandmadeProgress {
  /** Seeds of the puzzles solved (a reveal doesn't count). */
  solved: string[];
}
const handmadeProgress = (): HandmadeProgress => {
  const p = load<Partial<HandmadeProgress>>(HANDMADE_PROGRESS, {});
  return { solved: Array.isArray(p.solved) ? p.solved : [] };
};
const hmSolved = (i: number, p = handmadeProgress()) => p.solved.includes(HANDMADE[i].seed);
const hmOpen = (i: number, p = handmadeProgress()) => i === 0 || hmSolved(i - 1, p);

const introDone = (p = handmadeProgress()) => HANDMADE.slice(0, HANDMADE_INTRO).every((_, i) => hmSolved(i, p));
const allHandmadeSolved = (p = handmadeProgress()) => HANDMADE.every((_, i) => hmSolved(i, p));

/**
 * Every hand-made puzzle solved earns the Handcrafted award, which carries the custom-colors
 * reward (skin:thermo_colors, see ui/colors.ts). Awards.unlock skips repeats and holds it for
 * a signed-out player until they sign in.
 */
function checkHandmadeAward(p = handmadeProgress()) {
  if (allHandmadeSolved(p)) window.Awards?.unlock('thermo_handmade_all');
}

/** Set once a signed-in player's account turns out to have a daily solve (any device). */
let accountHasDaily = false;

/** True once this player has completed a daily: on this device, or on their account. */
function hasCompletedDaily(): boolean {
  if (accountHasDaily) return true;
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith('thermo_daily_') && load<DailyLocal>(key, {}).done) return true;
    }
  } catch {
    /* no storage */
  }
  return false;
}

/** A signed-in player who solved a daily on another device has the daily comment perk. */
async function checkAccountDaily() {
  if (hasCompletedDaily()) return;
  try {
    accountHasDaily = !!(await window.Unlocks?.has('perk:comment_thermo_daily'));
  } catch {
    /* treat as no */
  }
  if (accountHasDaily) renderStartHere();
}

/** The pulsing "start here" on the Hand-made button, until the player completes a daily. */
function renderStartHere() {
  $('#start-here').hidden = mode === 'handmade' || hasCompletedDaily();
}

function openHandmade(index?: number) {
  const my = ++epoch;
  document.body.classList.remove('is-daily');
  after();
  message('');
  showComments('thermo_free', 'freeplay');

  const p = handmadeProgress();
  let i = index ?? HANDMADE.findIndex((_, j) => !hmSolved(j, p));
  if (i < 0) i = HANDMADE.length - 1; // all solved: stay on the last one
  if (!hmOpen(i, p)) return;
  const puzzle = HANDMADE[i];
  applyName(puzzle.size);
  setMeta(`Hand-made ${i + 1}/${HANDMADE.length} · ${puzzle.name}`);
  cover(null);
  showControls(true);
  const t = handmadeTools(i);
  const tools: Tool[] = ['red', 'x'];
  if (t.blue) tools.push('blue', 'xr', 'xb');
  if (t.either) tools.push('any');
  applyToolset({ tools: new Set(tools), whole: t.whole });
  startGame(puzzle, (g) => my === epoch && finishHandmade(i, g));
  renderHandmadeList(i);
  announceNewTools(i);
}

/** On the puzzle where a tool first appears, the new buttons glow for a moment (no words). */
function announceNewTools(i: number) {
  const now = handmadeTools(i);
  const before = handmadeTools(i - 1);
  let glow: string[] = [];
  if (now.blue && !before.blue) glow = ['.tool[data-tool="blue"]', '.tool[data-tool="xr"]', '.tool[data-tool="xb"]'];
  else if (now.either && !before.either) glow = ['.tool[data-tool="any"]', '#btn-whole'];
  document.querySelectorAll('.hm-new').forEach((b) => b.classList.remove('hm-new')); // a glow left from the last puzzle
  for (const sel of glow) {
    const b = $(sel);
    b.classList.remove('hm-new');
    void b.offsetWidth; // restart the animation
    b.classList.add('hm-new');
    b.addEventListener('animationend', () => b.classList.remove('hm-new'), { once: true });
  }
}

function finishHandmade(i: number, g: Game) {
  showControls(false);
  const p = handmadeProgress();
  const seed = HANDMADE[i].seed;
  const replay = p.solved.includes(seed);
  insertHandmadeTime(seed, g.elapsedMs, g.hints, replay);
  const wasIntroDone = introDone(p);
  if (!replay) p.solved.push(seed);
  save(HANDMADE_PROGRESS, p);
  checkHandmadeAward(p);
  // Finishing the introduction reveals the advanced levels, with a little show.
  renderHandmadeList(i, !wasIntroDone && introDone(p));

  const box = div('daily-recap');
  const last = i === HANDMADE.length - 1;
  box.append(div('recap-solved', last ? `All ${HANDMADE.length} hand-made puzzles solved!` : 'solved!'));
  if (!last) box.append(button('start-btn', 'NEXT', () => openHandmade(i + 1)));
  else box.append(button('pill', 'Free Play', () => setMode('free')));
  // The colors reward arrives a moment after the award, so offer the picker once it does.
  if (last) {
    const pick = button('pill', '🎨 Pick colors', () => openPicker());
    pick.hidden = !ownsColors();
    document.addEventListener('thermo:colors', () => (pick.hidden = !ownsColors()));
    box.append(pick);
  }
  after(box);
  message('');
}

/**
 * The level list in the side column. current = the puzzle on the board. Until the
 * introduction is done it shows only those levels, with no labels; after that, two
 * bracketed groups: introduction and advanced. reveal = animate that change.
 */
function renderHandmadeList(current: number, reveal = false) {
  const lb = $('#leaderboard');
  lb.innerHTML = '';
  lb.appendChild(div('lb-title', 'hand-made puzzles'));
  const p = handmadeProgress();
  const grouped = introDone(p);
  const list = div(`hm-list${reveal ? ' hm-reveal' : ''}`);

  const row = (i: number, delay: number) => {
    const puz = HANDMADE[i];
    const open = hmOpen(i, p);
    const solved = hmSolved(i, p);
    const r = div(`hm-row ${open ? 'hm-open' : 'hm-locked'}${solved ? ' hm-solved' : ''}${i === current ? ' hm-current' : ''}`);
    r.style.setProperty('--d', `${delay}ms`);
    r.append(div('hm-num', String(i + 1)), div('hm-name', open ? puz.name : '???'), div('hm-status', !open ? '🔒' : solved ? '✓' : i === current ? '▶' : ''));
    if (open) {
      r.addEventListener('click', () => {
        if (i === current && game && !game.solved) return;
        if (game && !game.solved && game.states.some((st) => st.level > 0) && !confirm('Switch puzzles? This board will be lost.')) return;
        openHandmade(i);
      });
    }
    return r;
  };
  const group = (label: string, cls: string, from: number, to: number, delay0: number) => {
    const rows = div('hm-rows');
    for (let i = from; i < to; i++) rows.append(row(i, delay0 + (i - from) * 90));
    if (!grouped) return rows;
    const g = div(`hm-group ${cls}`);
    g.append(div('hm-label', label), div('hm-bracket'), rows);
    return g;
  };

  list.append(group('introduction', 'hm-intro', 0, Math.min(HANDMADE_INTRO, HANDMADE.length), 0));
  if (grouped && HANDMADE.length > HANDMADE_INTRO) list.append(group('advanced', 'hm-adv', HANDMADE_INTRO, HANDMADE.length, 500));
  lb.appendChild(list);
  lb.appendChild(div('lb-note', 'solve one to open the next'));
  // Narrower screens have no left column for #note-col, so the note goes under the list.
  const note = $('#note-col .hm-logic').cloneNode(true) as HTMLElement;
  note.classList.add('hm-logic-narrow');
  lb.appendChild(note);
}

// ---- mode toggle + free settings ------------------------------------------------

function setMode(m: Mode) {
  mode = m;
  $('#mode-daily').classList.toggle('active', m === 'daily');
  $('#mode-free').classList.toggle('active', m === 'free');
  $('#mode-handmade').classList.toggle('active', m === 'handmade');
  $('#free-bar').hidden = m !== 'free';
  document.body.classList.toggle('is-handmade', m === 'handmade');
  renderStartHere();
  game = null;
  applyToolset(null);
  stopGenerating();
  history.replaceState(null, '', m === 'daily' ? location.pathname : `?${m}`);
  if (m === 'daily') openDaily();
  else if (m === 'free') openFree();
  else openHandmade();
}
$('#mode-daily').addEventListener('click', () => mode !== 'daily' && setMode('daily'));
$('#mode-free').addEventListener('click', () => mode !== 'free' && setMode('free'));
$('#mode-handmade').addEventListener('click', () => mode !== 'handmade' && setMode('handmade'));

function readFreeBar() {
  save(FREE_KEY, { size: Number($<HTMLSelectElement>('#free-size').value), diff: $<HTMLSelectElement>('#free-diff').value });
}
$('#free-size').addEventListener('change', () => {
  readFreeBar();
  stopGenerating();
  openFree();
});
$('#free-diff').addEventListener('change', () => {
  readFreeBar();
  stopGenerating();
  openFree();
});
$('#free-new').addEventListener('click', () => {
  if (game && !game.solved && game.states.some((st) => st.level > 0) && !confirm('Start a new puzzle? This one will be lost.')) return;
  openFree();
});

// ---- toolbar -----------------------------------------------------------------------

function setTool(t: Tool) {
  if (toolset && !toolset.tools.has(t)) return;
  tool = t;
  if (game) game.tool = t;
  document.querySelectorAll<HTMLButtonElement>('.tool[data-tool]').forEach((b) => b.classList.toggle('active', b.dataset.tool === t));
}
document.querySelectorAll<HTMLButtonElement>('.tool[data-tool]').forEach((b) => b.addEventListener('click', () => setTool(b.dataset.tool as Tool)));
function setWhole(on: boolean) {
  if (on && toolset && !toolset.whole) return;
  wholeMode = on;
  if (game) game.wholeMode = on;
  const b = $('#btn-whole');
  b.classList.toggle('active', on);
  b.setAttribute('aria-pressed', String(on));
}
$('#btn-whole').addEventListener('click', () => setWhole(!wholeMode));

/** Show only the tools on offer, and drop a picked tool that's no longer there. */
function applyToolset(ts: typeof toolset) {
  toolset = ts;
  document.querySelectorAll<HTMLButtonElement>('.tool[data-tool]').forEach((b) => (b.hidden = !!ts && !ts.tools.has(b.dataset.tool as Tool)));
  $('#btn-whole').hidden = !!ts && !ts.whole;
  if (ts && !ts.tools.has(tool)) setTool('red');
  if (ts && !ts.whole) setWhole(false);
  if (game) {
    game.tools = ts?.tools ?? null;
    game.allowWhole = ts?.whole ?? true;
  }
}
$('#btn-undo').addEventListener('click', () => game?.undo());
$('#btn-redo').addEventListener('click', () => game?.redo());
$('#btn-reset').addEventListener('click', () => game?.reset());
$('#btn-check').addEventListener('click', () => game?.check());
$('#btn-hint').addEventListener('click', () => hint());
$('#btn-reveal').addEventListener('click', () => reveal());

function hint() {
  if (!game || game.solved || mode === 'handmade') return; // no hints in hand-made puzzles
  game.hint();
  if (mode === 'daily') {
    // Save the count now: a hint doesn't change the board, so it wouldn't be saved otherwise.
    const k = dayKey();
    save(dailyKey(k), { ...load<DailyLocal>(dailyKey(k), {}), hints: game.hints });
    message(`${lastMessage} (+30s)`, 'info');
  }
}

function reveal() {
  const g = game;
  if (!g || g.solved) return;
  if (mode === 'daily') {
    if (!confirm('Reveal the solution? Your daily run ends with no score.')) return;
    const k = dayKey();
    save(dailyKey(k), { ...load<DailyLocal>(dailyKey(k), {}), revealed: true, board: undefined });
    g.reveal();
    showControls(false);
    after(div('recap-solved recap-revealed', 'solution revealed · no score today'), nextDailyCountdown());
    renderLeaderboard($('#leaderboard'), true);
    showComments('thermo_daily', String(k));
  } else {
    if (!confirm('Reveal the solution?')) return;
    g.reveal();
    showControls(false);
    const box = div('daily-recap');
    // A revealed hand-made puzzle isn't solved, so it doesn't open the next one.
    const hm = mode === 'handmade';
    const again = hm ? HANDMADE.findIndex((h) => h.seed === g.puzzle.seed) : -1;
    box.append(div('recap-stats', 'revealed'), hm ? button('start-btn', 'TRY AGAIN', () => openHandmade(again)) : button('start-btn', 'NEXT', () => openFree()));
    after(box);
  }
}

svg.addEventListener('pointerdown', (e) => game?.pointerDown(e));
svg.addEventListener('pointermove', (e) => game?.pointerMove(e));
svg.addEventListener('pointerup', () => game?.pointerUp());
svg.addEventListener('pointercancel', () => game?.pointerUp());
svg.addEventListener('contextmenu', (e) => e.preventDefault());

window.addEventListener('keydown', (e) => {
  if ((e.target as HTMLElement).closest('input, textarea, select') || document.querySelector('.arcade-overlay')) return;
  if ($('#controls').hidden) return;
  const k = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && k === 'z') {
    e.preventDefault();
    if (e.shiftKey) game?.redo();
    else game?.undo();
  } else if ((e.ctrlKey || e.metaKey) && k === 'y') {
    e.preventDefault();
    game?.redo();
  } else if (e.ctrlKey || e.metaKey || e.altKey) return;
  else if (k === '1') setTool('red');
  else if (k === '2') setTool('blue');
  else if (k === '3') setTool('any');
  else if (k === '4') setTool('x');
  else if (k === '5') setTool('xr');
  else if (k === '6') setTool('xb');
  else if (k === 'w') setWhole(!wholeMode);
  else if (k === 'h') hint();
});

setInterval(() => {
  $('#timer').textContent = game && !$('#controls').hidden ? formatTime(shownMs(game)).replace(/\.\d$/, '') : '';
}, 250);

// ---- start -------------------------------------------------------------------------

const startParams = new URLSearchParams(location.search);
// ?tutorial is the old tutorial's link; the introduction levels replace it.
setMode(startParams.has('free') ? 'free' : startParams.has('handmade') || startParams.has('tutorial') ? 'handmade' : 'daily');
checkAccountDaily();
checkHandmadeAward(); // for players who finished every hand-made puzzle before the award existed
initColors($('#btn-colors'));

// A daily solved signed out has no account on it. Once signed in, claim it so the
// name links to the profile, then redraw the board (times only if today is finished).
async function claimScores() {
  if (!(await claimDeviceScores()) || mode !== 'daily') return;
  const local = load<DailyLocal>(dailyKey(dayKey()), {});
  renderLeaderboard($('#leaderboard'), !!(local.done || local.revealed));
}
claimScores();
window.MonthBoard?.announce('thermo');
window.Auth?.onAuthStateChange?.((session) => {
  if (session) {
    claimScores();
    checkAccountDaily();
  }
});

// Local testing only: lets a browser script read the current puzzle.
if (location.hostname === 'localhost' || location.hostname === '127.0.0.1') (window as unknown as { __thermo: () => Game | null }).__thermo = () => game;

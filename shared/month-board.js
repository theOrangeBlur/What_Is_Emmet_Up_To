// Weekly and monthly standings for the daily puzzles (supabase/leaderboards.sql).
// Load after auth.js and auth-widget.js. Pages call:
//   MonthBoard.mount(root, game, drawDay)  day/week/month toggle with ‹ › arrows to step back through
//                                          past periods; drawDay(el, dayKey, isToday) draws that day's
//                                          board into el (dayKey is YYYYMMDD; isToday tells it whether
//                                          to hide times from players who haven't solved yet)
//   MonthBoard.marks(game)                 { month, week, day }: the user ids of last month's champion,
//                                          last week's champion and yesterday's winner (each may be null)
//   MonthBoard.badges(userId, marks)       the gold crown / silver crown / hat to put after that player's name
//   MonthBoard.announce(game)              once a month, a card naming last month's champion
//   MonthBoard.championId(game), crown()   the older monthly-only calls, still used by cached pages
// Every redraw fires 'monthboard:change' on root, detail { view, key, isToday, label },
// label being what the arrows show ('yesterday', 'mon, dec 7', 'this week').
// game is 'wordle' or 'thermo'. Everything fails quietly: no network, no board.
// Weeks run Monday to Sunday. They have no announcement card.

window.MonthBoard = (function () {
  const cache = new Map(); // `${rpc}:${game}` -> Promise<row|null>

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  // Same EST day boundary as the puzzles' getDayKey / dayKey.
  function estNow() {
    return new Date(Date.now() - 5 * 60 * 60 * 1000);
  }

  function currentMonth() {
    const d = estNow();
    return d.getUTCFullYear() * 100 + d.getUTCMonth() + 1;
  }

  function monthName(month) {
    const d = new Date(Date.UTC(Math.floor(month / 100), (month % 100) - 1, 1));
    return d.toLocaleString('en-US', { month: 'long', timeZone: 'UTC' }).toLowerCase();
  }

  // A week key (its Monday, 20261102) as "nov 2".
  function weekName(week) {
    const d = new Date(Date.UTC(Math.floor(week / 10000), Math.floor(week / 100) % 100 - 1, week % 100));
    return d.toLocaleString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }).toLowerCase();
  }

  // ── Period keys ───────────────────────────────────────────────────────
  // day: YYYYMMDD, week: its Monday's YYYYMMDD, month: YYYYMM.
  // Daily scores before Nov 2026 were wiped (supabase/reset-2026-11.sql),
  // so the arrows stop there.
  const FIRST_DAY = 20261101;

  function keyToDate(day) {
    return new Date(Date.UTC(Math.floor(day / 10000), Math.floor(day / 100) % 100 - 1, day % 100));
  }

  function dateToKey(d) {
    return d.getUTCFullYear() * 10000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate();
  }

  function addDays(day, n) {
    const d = keyToDate(day);
    d.setUTCDate(d.getUTCDate() + n);
    return dateToKey(d);
  }

  function weekOf(day) {
    return addDays(day, -((keyToDate(day).getUTCDay() + 6) % 7));
  }

  function addMonths(month, n) {
    const i = Math.floor(month / 100) * 12 + (month % 100) - 1 + n;
    return Math.floor(i / 12) * 100 + (i % 12) + 1;
  }

  function today() {
    return dateToKey(estNow());
  }

  const PERIODS = {
    day: {
      current: () => today(),
      first: FIRST_DAY,
      step: (k, n) => addDays(k, n),
      label(k) {
        const t = today();
        if (k === t) return 'today';
        if (k === addDays(t, -1)) return 'yesterday';
        const d = keyToDate(k);
        const opts = { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' };
        if (Math.floor(k / 10000) !== Math.floor(t / 10000)) opts.year = 'numeric';
        return d.toLocaleString('en-US', opts).toLowerCase();
      },
    },
    week: {
      current: () => weekOf(today()),
      first: weekOf(FIRST_DAY),
      step: (k, n) => addDays(k, 7 * n),
      label(k) {
        const cur = weekOf(today());
        if (k === cur) return 'this week';
        if (k === addDays(cur, -7)) return 'last week';
        return 'week of ' + weekName(k);
      },
    },
    month: {
      current: () => currentMonth(),
      first: Math.floor(FIRST_DAY / 100),
      step: (k, n) => addMonths(k, n),
      label(k) {
        const yr = Math.floor(k / 100);
        return monthName(k) + (yr === Math.floor(currentMonth() / 100) ? '' : ' ' + yr);
      },
    },
  };

  function daysLeftInMonth() {
    const now = estNow();
    const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
    return Math.max(1, Math.ceil((next - now.getTime()) / 86400000));
  }

  function daysLeftInWeek() {
    const now = estNow();
    const sinceMonday = (now.getUTCDay() + 6) % 7;
    const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - sinceMonday + 7);
    return Math.max(1, Math.ceil((next - now.getTime()) / 86400000));
  }

  async function call(name, args) {
    if (!window.SUPABASE_URL || !window.SUPABASE_ANON_KEY) return null;
    try {
      if (window.Auth && window.Auth.rpc) {
        const { data, error } = await window.Auth.rpc(name, args);
        return error ? null : data;
      }
      const res = await fetch(`${window.SUPABASE_URL}/rest/v1/rpc/${name}`, {
        method: 'POST',
        headers: {
          apikey: window.SUPABASE_ANON_KEY,
          Authorization: `Bearer ${window.SUPABASE_ANON_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(args),
      });
      return res.ok ? await res.json() : null;
    } catch {
      return null;
    }
  }

  // One row from a per-game RPC, fetched once per page.
  function cachedRow(rpc, game) {
    const key = rpc + ':' + game;
    if (!cache.has(key)) {
      cache.set(key, call(rpc, { p_game: game }).then((rows) => (rows && rows[0]) || null));
    }
    return cache.get(key);
  }

  const champion = (game) => cachedRow('get_monthly_champion', game);
  const weekChampion = (game) => cachedRow('get_weekly_champion', game);
  const dailyWinner = (game) => cachedRow('get_daily_winner', game);

  async function myUserId() {
    if (!window.Auth) return null;
    try {
      const s = await window.Auth.getSession();
      return s ? s.user.id : null;
    } catch {
      return null;
    }
  }

  async function usernames(ids) {
    if (!window.Auth || !window.Auth.usernamesFor) return new Map();
    try {
      return await window.Auth.usernamesFor(ids);
    } catch {
      return new Map();
    }
  }

  // Standings views go by the account's username, not the arcade name typed on
  // a given day (one account can post as several names). The arcade name is
  // only a fallback for an account that hasn't picked a username.
  function nameNode(name, userId, names) {
    const username = userId ? names.get(userId) : null;
    const label = username || name;
    return window.AuthWidget ? window.AuthWidget.profileLink(username, label) : document.createTextNode(label);
  }

  // True when a #rrggbb color would be hard to read on the dark card.
  function isDark(hex) {
    const lin = (i) => {
      const c = parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * lin(1) + 0.7152 * lin(3) + 0.0722 * lin(5) < 0.12;
  }

  // ── Marks next to names ───────────────────────────────────────────────
  async function marks(game) {
    const [m, w, d] = await Promise.all([champion(game), weekChampion(game), dailyWinner(game)]);
    return {
      month: m ? m.user_id : null,
      week: w ? w.user_id : null,
      day: d ? d.user_id : null,
    };
  }

  async function championId(game) {
    return (await marks(game)).month;
  }

  // A pixel-art mark from media/badges; month-board.css supplies the image.
  function badge(cls, label) {
    const b = el('span', 'mb-badge ' + cls);
    b.setAttribute('role', 'img');
    b.setAttribute('aria-label', label);
    b.title = label;
    return b;
  }

  function crown() {
    return badge('mb-crown', "last month's champion");
  }

  function weekCrown() {
    return badge('mb-crown-week', "last week's champion");
  }

  function hat() {
    return badge('mb-hat', 'won yesterday');
  }

  function badges(userId, m) {
    const f = document.createDocumentFragment();
    if (!userId || !m) return f;
    if (m.month === userId) f.appendChild(crown());
    if (m.week === userId) f.appendChild(weekCrown());
    if (m.day === userId) f.appendChild(hat());
    return f;
  }

  // ── Standings views ───────────────────────────────────────────────────
  function banner(mark, label, champ, names) {
    const b = el('div', 'mb-champ');
    b.appendChild(mark);
    b.appendChild(el('span', 'mb-champ-label', label));
    const who = el('span', 'mb-champ-name');
    who.appendChild(nameNode(champ.name, champ.user_id, names));
    b.appendChild(who);
    b.appendChild(el('span', 'mb-champ-pts', `${champ.points} pts`));
    return b;
  }

  // Shared by the week and month views. period is 'week' or 'month'; key is
  // the week's Monday or the month (see PERIODS). A past period is final, so
  // it drops the reigning-champion banner and the reset countdown.
  async function renderStandings(root, period, game, key) {
    root.innerHTML = '<div class="lb-loading">loading standings...</div>';
    const isWeek = period === 'week';
    const isCurrent = key === PERIODS[period].current();
    const [rows, champ, m, me] = await Promise.all([
      isWeek
        ? call('get_weekly_standings', { p_game: game, p_week: isCurrent ? null : key })
        : call('get_monthly_standings', { p_game: game, p_month: isCurrent ? null : key }),
      isCurrent ? (isWeek ? weekChampion(game) : champion(game)) : null,
      marks(game),
      myUserId(),
    ]);
    const standings = rows || [];
    const names = await usernames([...standings.map((r) => r.user_id), champ && champ.user_id]);
    root.innerHTML = '';
    if (champ) {
      root.appendChild(isWeek
        ? banner(weekCrown(), `week of ${weekName(champ.week)} champion`, champ, names)
        : banner(crown(), `${monthName(champ.month)} champion`, champ, names));
    }
    const label = PERIODS[period].label(key);
    root.appendChild(el('div', 'lb-title', isCurrent && isWeek ? "this week's standings" : `${label} standings`));
    if (isCurrent) {
      const left = isWeek ? daysLeftInWeek() : daysLeftInMonth();
      root.appendChild(el('div', 'mb-sub', `resets in ${left} day${left === 1 ? '' : 's'} · sign in to compete`));
    } else {
      root.appendChild(el('div', 'mb-sub', 'final standings'));
    }
    if (!standings.length) {
      const empty = isCurrent ? `no signed-in scores yet this ${period}` : `no signed-in scores that ${period}`;
      root.appendChild(el('div', 'lb-empty', rows ? empty : "couldn't load standings"));
      return;
    }
    const table = el('table', 'lb-table mb-table');
    const head = el('tr', 'lb-header');
    ['#', 'NAME', 'DAYS', 'WINS', 'PTS'].forEach((h) => head.appendChild(el('th', '', h)));
    table.appendChild(head);
    standings.forEach((r, i) => {
      const tr = el('tr', 'lb-row' + (me && r.user_id === me ? ' mine' : ''));
      tr.appendChild(el('td', '', String(i + 1)));
      const nameTd = el('td');
      nameTd.appendChild(nameNode(r.name, r.user_id, names));
      nameTd.appendChild(badges(r.user_id, m));
      tr.appendChild(nameTd);
      tr.appendChild(el('td', '', String(r.days_played)));
      tr.appendChild(el('td', '', String(r.wins)));
      tr.appendChild(el('td', 'mb-pts', String(r.points)));
      table.appendChild(tr);
    });
    root.appendChild(table);
  }

  // Whether today is the first day this browser has opened p_game's board this
  // month. The first visit of a month records today's date, so the line under
  // the board stays up for the rest of that day, then goes until next month.
  function isFirstVisitDayOfMonth(game) {
    const d = estNow();
    const today = d.getUTCFullYear() * 10000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate();
    const key = 'month_first_visit_' + game;
    try {
      let first = Number(localStorage.getItem(key)) || 0;
      if (Math.floor(first / 100) !== Math.floor(today / 100)) {
        first = today;
        localStorage.setItem(key, String(today));
      }
      return first === today;
    } catch {
      return false;
    }
  }

  // ‹ label › under the toggle. Steps through past periods, back to the first
  // one with scores and forward no further than the current one.
  function periodNav(root, view, key) {
    const p = PERIODS[view];
    const nav = el('div', 'mb-nav');
    const go = (n) => {
      const next = p.step(key, n);
      root._mbKeys[view] = next >= p.current() ? null : next;
      mount(root, root.dataset.mbGame, root._mbDrawDay);
    };
    const arrow = (text, label, n, disabled) => {
      const b = el('button', 'mb-nav-btn', text);
      b.type = 'button';
      b.setAttribute('aria-label', label);
      b.disabled = disabled;
      b.addEventListener('click', () => go(n));
      return b;
    };
    nav.append(
      arrow('‹', 'previous ' + view, -1, key <= p.first),
      el('span', 'mb-nav-label', p.label(key)),
      arrow('›', 'next ' + view, 1, key >= p.current())
    );
    return nav;
  }

  // The view ('day' | 'week' | 'month') and the period picked in each live on
  // the root, so a page redrawing its daily board after a solve stays where
  // the visitor was. A null key means the current period, so a page left open
  // past midnight rolls over to the new day.
  function mount(root, game, drawDay) {
    if (!root) return Promise.resolve();
    root.dataset.mbGame = game;
    root._mbDrawDay = drawDay;
    root._mbKeys = root._mbKeys || { day: null, week: null, month: null };
    const view = root.dataset.mbView || 'day';
    const key = root._mbKeys[view] || PERIODS[view].current();
    root.innerHTML = '';
    const toggle = el('div', 'lb-view-toggle');
    [['day', 'day'], ['week', 'week'], ['month', 'month']].forEach(([v, label]) => {
      const b = el('button', 'lb-view-btn' + (view === v ? ' active' : ''), label);
      b.type = 'button';
      b.addEventListener('click', () => {
        if ((root.dataset.mbView || 'day') === v) return;
        root.dataset.mbView = v;
        mount(root, root.dataset.mbGame, root._mbDrawDay);
      });
      toggle.appendChild(b);
    });
    const body = el('div', 'mb-body');
    root.append(toggle, periodNav(root, view, key), body);
    // Lets the page follow along, e.g. to show the comments from the day on screen.
    root.dispatchEvent(new CustomEvent('monthboard:change', {
      bubbles: true,
      detail: { view, key, isToday: view === 'day' && key === today(), label: PERIODS[view].label(key) },
    }));
    if (isFirstVisitDayOfMonth(game)) root.appendChild(el('div', 'mb-newmonth', 'A new game has begun. Who will take the crown?'));
    return view === 'day'
      ? Promise.resolve(drawDay(body, key, key === today()))
      : renderStandings(body, view, game, key);
  }

  // ── Fanfare (monthly only) ────────────────────────────────────────────
  function seenKey(game) {
    return 'month_champ_seen_' + game;
  }

  async function announce(game) {
    const champ = await champion(game);
    if (!champ) return;
    try {
      if (localStorage.getItem(seenKey(game)) === String(champ.month)) return;
      localStorage.setItem(seenKey(game), String(champ.month));
    } catch {
      return; // no storage: skip rather than show it on every visit
    }
    const [names, me] = await Promise.all([usernames([champ.user_id]), myUserId()]);
    const overlay = el('div', 'arcade-overlay mb-overlay');
    const card = el('div', 'arcade-card mb-card');
    const confetti = el('div', 'mb-confetti');
    const colors = ['#d4b94a', '#6aaf63', '#6ec6ff', '#f0675d', '#e5e0d8'];
    for (let i = 0; i < 36; i++) {
      const p = el('i');
      p.style.left = Math.random() * 100 + '%';
      p.style.background = colors[i % colors.length];
      p.style.animationDelay = (Math.random() * 1.2).toFixed(2) + 's';
      p.style.animationDuration = (1.8 + Math.random() * 1.4).toFixed(2) + 's';
      confetti.appendChild(p);
    }
    const who = el('div', 'mb-card-name');
    if (/^#[0-9a-f]{6}$/i.test(champ.color || '')) {
      who.style.color = champ.color; // else the gold default
      if (isDark(champ.color)) who.classList.add('mb-card-name-outline');
    }
    // Their chosen name font; with none picked, the card keeps its own Syne.
    if (champ.name_font && window.NameFonts) window.NameFonts.applyTo(who, champ.name_font);
    who.appendChild(nameNode(champ.name, champ.user_id, names));
    const mine = me && me === champ.user_id;
    const ok = el('button', 'arcade-btn arcade-btn-primary', mine ? "it's good to be king" : 'mad respect, dawg');
    ok.type = 'button';
    const close = () => overlay.remove();
    ok.addEventListener('click', close);
    overlay.addEventListener('click', (e) => e.target === overlay && close());
    const btns = el('div', 'arcade-btns');
    btns.appendChild(ok);
    card.append(
      confetti,
      el('div', 'arcade-heading', `${monthName(champ.month)} champion`),
      el('div', 'mb-card-crown'),
      el('div', 'arcade-inscribe-text', 'The Enquirer proudly exalts'),
      who,
      el('div', 'mb-card-stats', `${champ.points} pts · ${champ.wins} win${champ.wins === 1 ? '' : 's'} · ${champ.days_played} day${champ.days_played === 1 ? '' : 's'}`),
      btns
    );
    overlay.appendChild(card);
    document.body.appendChild(overlay);
  }

  return { mount, marks, badges, championId, crown, announce };
})();

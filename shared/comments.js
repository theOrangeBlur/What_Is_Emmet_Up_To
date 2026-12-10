// Comment threads (supabase/comments.sql). A thread is a (page, item) pair:
// page is one of the comment unlocks' names (movies, projects, wordle_daily,
// ...) and item is whatever that page threads on.
//
// Static markup mounts itself when it scrolls near view:
//   <div data-comments="hexdoku" data-comments-item="page"></div>
// Pages whose items come and go mount from script instead:
//   Comments.mount(container, 'movies', card.id)
// Mounting the same container again with a new item swaps the thread.
// An optional { label } goes after the heading ("comments · yesterday").
//
// Comments nest one level, Slack-style: replies hide behind an "N replies"
// link under their comment and open in place, with their own composer.
//
// Signed out, a thread is a knock-on-the-door prompt. Signed in, anyone can
// read; posting takes the page's perk:comment_<page> unlock, and until then
// the composer is a lock that doesn't let on how to open it.
//
// Tagging: any username in a comment (with or without an @) links to that
// person's profile, as do the nicknames in shared/people.js ("Jamie").
// While typing, a name (2+ letters, or 1 after an @) pops up matching
// usernames: arrows pick, Tab or Enter fills it in, Esc closes.
// Depends on window.Auth, window.Unlocks and (for buttons and names)
// window.AuthWidget.
window.Comments = (function () {
  const MAX_LEN = 2000;
  const MAX_SUGGESTIONS = 6;
  const mounted = new Set();   // containers with a live thread
  let tagNames = null;         // loadNames() result, once it's in

  // ── Tagging ──────────────────────────────────────────────────────────────
  // Every username (list_usernames in supabase/public_profiles.sql), fetched
  // once per page load and shared by every thread.
  let namesPromise = null;
  function loadNames() {
    if (!namesPromise) {
      namesPromise = window.Auth.rpc('list_usernames').then(({ data, error }) => {
        if (error || !Array.isArray(data)) { namesPromise = null; return buildNames([]); }
        return buildNames(data);
      }, () => { namesPromise = null; return buildNames([]); });
    }
    return namesPromise;
  }

  // usernames: sorted list for suggestions. pattern: finds tags in a comment.
  // lookup(text): the username a match belongs to.
  function buildNames(list) {
    const usernames = new Map();                 // lowercase -> username
    const people = window.PEOPLE || [];
    list.concat(people.map(p => p.username)).forEach(u => {
      if (u && !usernames.has(u.toLowerCase())) usernames.set(u.toLowerCase(), u);
    });
    const nicknames = new Map();                 // exact nickname -> username
    people.forEach(p => (p.names || []).forEach(n => nicknames.set(n, p.username)));

    const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Longest first, so "Jamie Simon" wins over "Jamie".
    const alts = [...nicknames.keys(), ...usernames.keys()].sort((a, b) => b.length - a.length).map(escapeRe);
    const pattern = alts.length
      ? new RegExp('(?<![\\w@])@?(?:' + alts.join('|') + ')(?!\\w)', 'gi')
      : null;
    function lookup(text) {
      const bare = text.replace(/^@/, '');
      if (usernames.has(bare.toLowerCase())) return usernames.get(bare.toLowerCase());
      if (nicknames.has(bare)) return nicknames.get(bare);
      // Nicknames are matched case-insensitively too ("jamie").
      for (const [n, u] of nicknames) if (n.toLowerCase() === bare.toLowerCase()) return u;
      return null;
    }
    const sorted = [...usernames.values()].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
    return { usernames: sorted, pattern, lookup };
  }

  // A comment's text with every tagged name turned into a profile link.
  function taggedBody(text, names) {
    const frag = document.createDocumentFragment();
    if (!names || !names.pattern) { frag.appendChild(document.createTextNode(text)); return frag; }
    const re = names.pattern;
    re.lastIndex = 0;
    let last = 0, m;
    while ((m = re.exec(text))) {
      const username = names.lookup(m[0]);
      if (!username) continue;
      if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)));
      frag.appendChild(window.AuthWidget
        ? window.AuthWidget.profileLink(username, m[0])
        : document.createTextNode(m[0]));
      last = m.index + m[0].length;
    }
    if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
    return frag;
  }

  // Threads inherit their page's colors; the popup floats over text, so it
  // borrows the first solid background behind it.
  function pageBackground(node) {
    for (let n = node; n && n.nodeType === Node.ELEMENT_NODE; n = n.parentElement) {
      const bg = getComputedStyle(n).backgroundColor;
      // Opaque colors compute to rgb(); tints (rgba, color-mix) are see-through.
      if (/^rgb\(/.test(bg)) return bg;
    }
    return 'Canvas';
  }

  // The suggestion popup under a comment box.
  function attachSuggestions(form, box) {
    const list = el('ul', 'cmt-suggest');
    list.setAttribute('role', 'listbox');
    list.hidden = true;
    form.appendChild(list);
    let names = null, matches = [], active = -1, token = null;

    loadNames().then(n => { names = n; });

    // The name being typed just before the caret, if any.
    function currentToken() {
      if (box.selectionStart !== box.selectionEnd) return null;
      const before = box.value.slice(0, box.selectionStart);
      const m = /(?:^|[^\w@])(@?)(\w{0,16})$/.exec(before);
      if (!m) return null;
      const at = m[1], prefix = m[2];
      if (prefix.length < (at ? 1 : 2)) return null;
      const after = box.value.slice(box.selectionStart);
      if (/^\w/.test(after)) return null;          // caret is mid-word
      return { start: box.selectionStart - at.length - prefix.length, end: box.selectionStart, at, prefix };
    }

    function close() {
      list.hidden = true; matches = []; active = -1; token = null;
      box.removeAttribute('aria-activedescendant');
    }

    function draw() {
      list.replaceChildren();
      matches.forEach((u, i) => {
        const li = el('li', 'cmt-suggest-item' + (i === active ? ' cmt-suggest-active' : ''));
        li.id = 'cmt-sg-' + u;
        li.setAttribute('role', 'option');
        li.setAttribute('aria-selected', i === active ? 'true' : 'false');
        const n = token.prefix.length;
        const b = el('b', null, u.slice(0, n));
        li.appendChild(b);
        li.appendChild(document.createTextNode(u.slice(n)));
        li.addEventListener('mousedown', e => { e.preventDefault(); accept(i); });
        list.appendChild(li);
      });
      if (active >= 0) box.setAttribute('aria-activedescendant', 'cmt-sg-' + matches[active]);
      list.style.top = (box.offsetTop + box.offsetHeight + 2) + 'px';
      list.style.backgroundColor = pageBackground(form);
      list.hidden = false;
    }

    function update() {
      if (!names) return close();
      token = currentToken();
      if (!token) return close();
      const p = token.prefix.toLowerCase();
      matches = names.usernames.filter(u => u.toLowerCase().startsWith(p)).slice(0, MAX_SUGGESTIONS);
      // Already typed in full: nothing left to suggest.
      if (!matches.length || (matches.length === 1 && matches[0].toLowerCase() === p)) return close();
      active = 0;
      draw();
    }

    function accept(i) {
      const u = matches[i];
      if (!u || !token) return;
      const v = box.value;
      const insert = token.at + u + ' ';
      const rest = v.slice(token.end).replace(/^ /, '');
      box.value = (v.slice(0, token.start) + insert + rest).slice(0, MAX_LEN);
      const caret = Math.min(token.start + insert.length, box.value.length);
      box.setSelectionRange(caret, caret);
      close();
      box.focus();
    }

    box.addEventListener('input', update);
    box.addEventListener('click', update);
    box.addEventListener('keyup', e => {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') update();
    });
    box.addEventListener('blur', close);
    box.addEventListener('keydown', e => {
      if (list.hidden) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const step = e.key === 'ArrowDown' ? 1 : -1;
        active = (active + step + matches.length) % matches.length;
        draw();
      } else if (e.key === 'Tab' || e.key === 'Enter') {
        e.preventDefault();
        accept(active < 0 ? 0 : active);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        close();
      }
    });
  }

  const REASONS = {
    locked: "you haven't unlocked comments here yet",
    no_username: 'pick a username first',
    too_fast: 'easy there — give it a few seconds',
    too_many: "that's plenty for today",
    empty: 'say something first',
    unknown_page: "comments aren't open here",
    no_parent: 'that comment is gone'
  };

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function unlockKey(page) { return 'perk:comment_' + page; }

  async function getSession() {
    if (!window.Auth) return null;
    try { return await window.Auth.getSession(); } catch { return null; }
  }

  function formatWhen(iso) {
    const d = new Date(iso);
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) + ' · ' +
           d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  }

  function renderSignedOut(section) {
    const lock = el('div', 'cmt-lock');
    lock.appendChild(el('p', 'cmt-lock-text', '🔒 The comments are behind the door.'));
    const btn = el('button', 'cmt-btn', 'knock on the door');
    btn.type = 'button';
    btn.addEventListener('click', () => window.AuthWidget && window.AuthWidget.showAuthModal('login'));
    lock.appendChild(btn);
    section.appendChild(lock);
  }

  function formatDay(iso) {
    return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  }

  function renderComment(c, onDelete, onReply) {
    const li = el('li', 'cmt-item' + (c.mine ? ' cmt-mine' : ''));
    if (c.deleted) {
      li.classList.add('cmt-deleted');
      li.appendChild(el('div', 'cmt-body', 'this comment was deleted'));
      return li;
    }
    const head = el('div', 'cmt-head');
    const url = c.avatar_path && window.Auth.avatarUrl && window.Auth.avatarUrl(c.avatar_path, c.profile_updated_at);
    if (url) {
      const img = el('img', 'cmt-avatar');
      img.src = url; img.alt = ''; img.loading = 'lazy';
      head.appendChild(img);
    } else {
      head.appendChild(el('span', 'cmt-avatar cmt-avatar-blank', (c.username || '?')[0].toUpperCase()));
    }
    const name = el('span', 'cmt-name');
    name.appendChild(window.AuthWidget
      ? window.AuthWidget.profileLink(c.username, c.username || 'A MYSTERY GUEST')
      : document.createTextNode(c.username || 'A MYSTERY GUEST'));
    head.appendChild(name);
    head.appendChild(el('time', 'cmt-when', formatWhen(c.created_at)));
    const actions = el('span', 'cmt-actions');
    if (onReply) {
      const reply = el('button', 'cmt-link', 'reply');
      reply.type = 'button';
      reply.addEventListener('click', onReply);
      actions.appendChild(reply);
    }
    if (c.can_delete) {
      const del = el('button', 'cmt-link', c.mine ? 'delete' : 'remove');
      del.type = 'button';
      del.addEventListener('click', async () => {
        if (!confirm(c.mine ? 'Delete your comment?' : 'Remove this comment?')) return;
        del.disabled = true;
        const { data } = await window.Auth.rpc('delete_comment', { p_id: c.id });
        if (data) onDelete(); else del.disabled = false;
      });
      actions.appendChild(del);
    }
    if (actions.firstChild) head.appendChild(actions);
    li.appendChild(head);
    // people.js would link the short nickname list here too; tagging does it all.
    const body = el('div', 'cmt-body');
    body.dataset.noPeople = '';
    body.appendChild(taggedBody(c.body, tagNames));
    li.appendChild(body);
    return li;
  }

  // Just the sparkle by the heading, the same mark the trophy case uses for
  // awards that unlock something. How to open a thread up is for visitors to
  // discover. Focusable, so a tap shows the tooltip on touch screens too.
  function renderLock(section) {
    const text = 'that feature is locked, but Emmet wants you to find its key!';
    const mark = el('span', 'cmt-sparkle', '✦');
    mark.tabIndex = 0;
    mark.setAttribute('role', 'img');
    mark.setAttribute('aria-label', text);
    mark.dataset.tip = text;
    section.firstChild.appendChild(mark);
  }

  // The page's composer, or with parentId, a thread's reply box.
  function renderComposer(parentEl, page, item, onPosted, parentId) {
    const form = el('form', 'cmt-form' + (parentId ? ' cmt-form-reply' : ''));
    const box = el('textarea', 'cmt-input');
    box.maxLength = MAX_LEN;
    box.rows = parentId ? 2 : 3;
    box.placeholder = parentId ? 'reply in thread' : 'say your piece';
    const row = el('div', 'cmt-form-row');
    const msg = el('span', 'cmt-msg');
    const btn = el('button', 'cmt-btn', parentId ? 'reply' : 'post');
    btn.type = 'submit';
    row.appendChild(msg); row.appendChild(btn);
    form.appendChild(box); form.appendChild(row);
    attachSuggestions(form, box);
    form.addEventListener('submit', async e => {
      e.preventDefault();
      const body = box.value.trim();
      if (!body) { msg.textContent = REASONS.empty; return; }
      btn.disabled = true; msg.textContent = '';
      const args = { p_page: page, p_item: item, p_body: body };
      if (parentId) args.p_parent = parentId;
      const { data, error } = await window.Auth.rpc('post_comment', args);
      btn.disabled = false;
      if (error || !data) { msg.textContent = "couldn't post that — try again in a bit"; return; }
      if (!data.ok) {
        msg.textContent = REASONS[data.reason] || "couldn't post that";
        if (data.reason === 'no_username' && window.AuthWidget) window.AuthWidget.showUsernameModal();
        return;
      }
      box.value = '';
      onPosted();
    });
    parentEl.appendChild(form);
    return form;
  }

  // A top-level comment plus its thread: an "N replies" toggle and, when
  // open, the replies and a reply box. Open threads are remembered in
  // container._cmt.open so a redraw after posting keeps them open.
  function renderThread(container, c, replies, canPost, again) {
    const { page, item, open } = container._cmt;
    const resized = () => container.dispatchEvent(new CustomEvent('comments:rendered', { bubbles: true }));
    let thread, toggle, form;

    function setOpen(on) {
      if (on) open.add(c.id); else open.delete(c.id);
      thread.hidden = !on;
      if (toggle) toggle.textContent = on ? 'hide replies' : repliesLabel();
      resized();
    }
    function repliesLabel() {
      const last = replies[replies.length - 1];
      return replies.length + (replies.length === 1 ? ' reply' : ' replies') +
             ' · last reply ' + formatDay(last.created_at);
    }

    const onReply = canPost && !c.deleted ? () => {
      setOpen(true);
      if (form) form.querySelector('textarea').focus();
    } : null;
    const li = renderComment(c, again, onReply);

    if (replies.length) {
      toggle = el('button', 'cmt-link cmt-thread-toggle');
      toggle.type = 'button';
      toggle.addEventListener('click', () => setOpen(thread.hidden));
      li.appendChild(toggle);
    }
    thread = el('div', 'cmt-thread');
    if (replies.length) {
      const list = el('ol', 'cmt-list cmt-replies');
      replies.forEach(r => list.appendChild(renderComment(r, again)));
      thread.appendChild(list);
    }
    if (canPost) form = renderComposer(thread, page, item, again, c.id);
    li.appendChild(thread);

    thread.hidden = !open.has(c.id);
    if (toggle) toggle.textContent = thread.hidden ? repliesLabel() : 'hide replies';
    return li;
  }

  async function render(container) {
    const { page, item } = container._cmt;
    const token = container._cmt.token = (container._cmt.token || 0) + 1;
    const stale = () => container._cmt.token !== token || container._cmt.page !== page || container._cmt.item !== item;

    const section = el('section', 'cmt');
    const label = container._cmt.label;
    section.appendChild(el('h3', 'cmt-heading', label ? 'comments · ' + label : 'comments'));

    const session = await getSession();
    if (stale()) return;
    if (!session) {
      renderSignedOut(section);
      container.replaceChildren(section);
      return;
    }

    const key = unlockKey(page);
    const [{ data, error }, canPost, names] = await Promise.all([
      window.Auth.rpc('get_comments', { p_page: page, p_item: item }),
      window.Unlocks ? window.Unlocks.has(key) : Promise.resolve(false),
      loadNames()
    ]);
    if (stale()) return;
    tagNames = names;

    const comments = error || !Array.isArray(data) ? [] : data;
    const live = comments.filter(c => !c.deleted).length;
    if (live) section.firstChild.appendChild(el('span', 'cmt-count', ' (' + live + ')'));
    const top = [], replies = new Map();
    comments.forEach(c => {
      if (c.parent_id == null) top.push(c);
      else (replies.get(c.parent_id) || replies.set(c.parent_id, []).get(c.parent_id)).push(c);
    });
    const again = () => render(container);
    if (error) {
      section.appendChild(el('p', 'cmt-empty', 'the comments are stuck — try again in a bit'));
    } else if (!top.length) {
      section.appendChild(el('p', 'cmt-empty', canPost ? 'nobody has said anything yet — be the first' : 'nobody has said anything yet'));
    } else {
      const list = el('ol', 'cmt-list');
      top.forEach(c => list.appendChild(renderThread(container, c, replies.get(c.id) || [], canPost, again)));
      section.appendChild(list);
    }
    if (canPost) renderComposer(section, page, item, again);
    else renderLock(section);
    container.replaceChildren(section);
    container.dispatchEvent(new CustomEvent('comments:rendered', { bubbles: true }));
  }

  function mount(container, page, item, opts) {
    if (!container || !page || !item) return;
    item = String(item).slice(0, 120);
    const label = (opts && opts.label) || '';
    if (!container._cmt) {
      container._cmt = {};
      container.classList.add('cmt-host');
      // The thread lives inside clickable cards and keyboard-driven puzzles;
      // keep its clicks and typing to itself.
      ['click', 'keydown', 'keyup', 'keypress'].forEach(type =>
        container.addEventListener(type, e => e.stopPropagation()));
    }
    const same = container._cmt.page === page && container._cmt.item === item && container.firstChild;
    const relabel = container._cmt.label !== label;
    if (!same) container._cmt.open = new Set();
    container._cmt.page = page;
    container._cmt.item = item;
    container._cmt.label = label;
    mounted.add(container);
    if (!same || relabel) render(container);
  }

  function refreshAll() {
    mounted.forEach(c => { if (c.isConnected) render(c); else mounted.delete(c); });
  }

  function mountDeclared() {
    const nodes = document.querySelectorAll('[data-comments]');
    if (!nodes.length) return;
    const go = n => mount(n, n.dataset.comments, n.dataset.commentsItem || 'page');
    if (!('IntersectionObserver' in window)) { nodes.forEach(go); return; }
    const io = new IntersectionObserver(entries => entries.forEach(e => {
      if (e.isIntersecting) { io.unobserve(e.target); go(e.target); }
    }), { rootMargin: '400px 0px' });
    nodes.forEach(n => io.observe(n));
  }

  function init() {
    mountDeclared();
    // Composer vs. lock depends on unlocks; the whole thread on being signed in.
    let wasUnlocked = null;
    document.addEventListener('unlocks:changed', e => {
      const keys = (e.detail || []).filter(u => u.key.startsWith('perk:comment_')).map(u => u.key).sort().join();
      if (wasUnlocked !== null && keys !== wasUnlocked) refreshAll();
      wasUnlocked = keys;
    });
    // Token refreshes fire this too; only redraw (and lose a half-typed
    // comment) when the account actually changes.
    let lastUid;
    getSession().then(s => { if (lastUid === undefined) lastUid = s ? s.user.id : null; });
    if (window.Auth) window.Auth.onAuthStateChange(session => {
      const uid = session ? session.user.id : null;
      if (lastUid !== undefined && uid === lastUid) return;
      lastUid = uid;
      refreshAll();
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  return { mount };
})();

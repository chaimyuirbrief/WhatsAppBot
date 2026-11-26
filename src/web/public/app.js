/* Control panel front-end. Vanilla JS on purpose: no build step, no toolchain
   to maintain on the server, and it stays fast on a small box. */

const $ = (id) => document.getElementById(id);
const api = async (method, url, body) => {
  const res = await fetch(`/api${url}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }

  if (!res.ok) {
    // A lapsed session must not be reported as "unauthorized" against
    // whatever button was pressed - that reads as the credentials being
    // wrong when the real problem is simply being logged out.
    if (res.status === 401 && !url.startsWith('/auth/')) {
      sessionExpired(data?.expired ? data.error : '');
      throw Object.assign(new Error('Your session expired — please sign in again'),
                          { status: 401, handled: true });
    }
    throw Object.assign(new Error(data?.error ?? res.statusText), { status: res.status, data });
  }
  return data;
};

let gateShownForExpiry = false;
function sessionExpired(why) {
  if (gateShownForExpiry) return;
  gateShownForExpiry = true;
  SETUP_MODE = false;
  clearTimeout(sessionTimer);
  $('session-left').className = 'pill hidden';
  $('gate-title').textContent = 'Signed out';
  // The server says whether this was the timeout, a removed account or just a
  // lapsed session. "Unauthorized" for all three is how people conclude the
  // panel is broken.
  $('gate-sub').textContent = why || 'Your session ended. Sign in to continue.';
  $('password').value = '';
  // Pre-fill who was signed in, so the manager only has to supply the password.
  if (CURRENT_USER?.username && !$('username').value) $('username').value = CURRENT_USER.username;
  $('gate-err').textContent = '';
  showGate();
}

let CONFIG = null;
let GROUPS = [];
let SETUP_MODE = false;

/* ----------------------- numbers and times ------------------------ */
/* A MIRROR of src/util/format.js. The panel is plain browser JavaScript with
   no build step, so it cannot import the server's copy; test/format.test.mjs
   runs the same table of inputs through both and fails if they ever disagree.
   Change one, change the other.

   The rule both enforce: a phone number is always `+<country><area><number>`
   with nothing else in it, and a time is always 24-hour. */

const MIN_NUMBER_DIGITS = 7;
const MAX_NUMBER_DIGITS = 15;

/**
 * The digits of a SEARCH query, but only when the query is plausibly a phone
 * number: all digits once the punctuation people paste in is removed, and at
 * least three of them. Otherwise ''.
 *
 * Without this, searching the roster for a group called "Shiur 2" reduces to
 * the digit "2" and matches every member whose number contains a 2, which is
 * most of them - the group-name match is buried under the whole roster.
 */
function searchDigits(query) {
  const raw = String(query ?? '').trim();
  if (!raw || /[^0-9+\-().\s]/.test(raw)) return '';
  const d = numberDigits(raw);
  return d.length >= 3 ? d : '';
}

/** Digits only, country code first. Lenient: it has to recognise the same
    person however they were typed in. */
function numberDigits(value) {
  const d = String(value ?? '').replace(/[^0-9]/g, '');
  return d.startsWith('00') ? d.slice(2) : d;
}

/** The one way a number is ever shown. Empty if there is none. */
function fmtNumber(value) {
  const d = numberDigits(value);
  return d ? `+${d}` : '';
}

/** Why this is not a usable number, as a sentence, or null if it is fine. */
function numberProblem(value) {
  if (!String(value ?? '').trim()) return 'Enter a phone number.';
  const d = numberDigits(value);
  if (!d) return 'That has no digits in it.';
  if (d.startsWith('0')) {
    return 'Start with the country code rather than a 0 — +1 for the US and Canada, +44 for the UK, +972 for Israel.';
  }
  if (d.length < MIN_NUMBER_DIGITS) {
    return `That is only ${d.length} digits — include the country code, like +12015550123.`;
  }
  if (d.length > MAX_NUMBER_DIGITS) {
    return `That is ${d.length} digits; a phone number is at most ${MAX_NUMBER_DIGITS}.`;
  }
  return null;
}

/** 24-hour pieces of an instant, in `timeZone` or this browser's own zone. */
function timeParts(when, timeZone) {
  if (when === null || when === undefined || when === '') return null;
  const d = when instanceof Date ? when : new Date(when);
  if (Number.isNaN(d.getTime())) return null;
  let parts;
  try {
    parts = new Intl.DateTimeFormat('en-GB', {
      ...(timeZone ? { timeZone } : {}),
      hourCycle: 'h23',
      weekday: 'short',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(d);
  } catch {
    return null;
  }
  const p = {};
  for (const { type, value } of parts) p[type] = value;
  return p;
}

const fmtTime = (when, tz) => { const p = timeParts(when, tz); return p ? `${p.hour}:${p.minute}` : ''; };
const fmtDate = (when, tz) => { const p = timeParts(when, tz); return p ? `${p.year}-${p.month}-${p.day}` : ''; };
const fmtDateTime = (when, tz) => { const p = timeParts(when, tz); return p ? `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}` : ''; };
const fmtDateTimeSec = (when, tz) => { const p = timeParts(when, tz); return p ? `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}` : ''; };
const fmtDayTime = (when, tz) => { const p = timeParts(when, tz); return p ? `${p.weekday} ${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}` : ''; };

/** A wall-clock time typed into a form, as 24-hour `HH:MM`, or '' if it
    cannot be read as one. Only digits and a separator, which is what refuses
    `7pm`: read as 07:00 it would unlock the groups twelve hours early. */
function parseClock(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  const sep = /^(\d{1,2})\s*[:.]\s*(\d{1,2})$/.exec(raw);
  const bare = /^(\d{1,4})$/.exec(raw);
  if (!sep && !bare) return '';
  const whole = bare ? bare[1] : '';
  const hh = Number(sep ? sep[1] : (whole.length <= 2 ? whole : whole.slice(0, -2)));
  const mi = Number(sep ? sep[2] : (whole.length <= 2 ? 0 : whole.slice(-2)));
  if (hh > 23 || mi > 59) return '';
  return `${String(hh).padStart(2, '0')}:${String(mi).padStart(2, '0')}`;
}

/* ------------------------------ toast ------------------------------ */
let toastTimer;
function toast(msg, bad = false) {
  const el = $('toast');
  el.textContent = msg;
  el.className = `toast show${bad ? ' bad' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = 'toast'; }, 3200);
}

/* ------------------------------ gate ------------------------------- */
let CURRENT_USER = null;

async function boot() {
  applySigninResult();
  const status = await api('GET', '/auth/status');
  if (status.setupRequired) {
    SETUP_MODE = true;
    $('gate-title').textContent = 'Set a super-admin password';
    $('gate-sub').textContent = 'First run — create the super-admin login (username is "superadmin"). At least 8 characters.';
    // Swap the sign-in form for the first-run one rather than reshaping it:
    // one form, one purpose, is what lets managers classify it.
    $('gate-form').replaceWith($('tpl-setup').content.cloneNode(true));
    $('setup-form').addEventListener('submit', onSetupSubmit);
    showGate();
  } else if (!status.authed) {
    showGate();
  } else {
    CURRENT_USER = status.user;
    $('gate').classList.add('hidden');   // shown by default; see index.html
    await enterApp();
  }
}

function showGate() {
  $('gate').classList.remove('hidden');
  $('app').classList.add('hidden');
  // Focus the first empty field. Never steal focus from a field the user (or
  // their password manager's inline menu) is already in.
  setTimeout(() => {
    if (document.activeElement?.tagName === 'INPUT') return;
    const first = SETUP_MODE ? $('setup-pw') : ($('username').value ? $('password') : $('username'));
    first?.focus();
  }, 60);
}

/** Tell the browser directly that this is a login to keep, for sign-ins that
    happen in the background (re-sign-in after a timeout, first-run setup, a
    password change). Chrome, Edge, Opera and Samsung Internet act on it on
    every platform; elsewhere it does nothing, and the fresh sign-in's real
    form post is what those browsers save from. */
async function rememberLogin(id, password) {
  if (!id || !password) return;
  try {
    if (window.PasswordCredential && navigator.credentials?.store) {
      await navigator.credentials.store(new window.PasswordCredential({ id, password, name: id }));
    }
  } catch { /* a browser that declines is not an error */ }
}

const SIGNIN_USER_KEY = 'signin-user';
const SIGNIN_MESSAGES = {
  wrong: 'Wrong username or password',
  limited: 'Too many attempts. Wait 15 minutes.',
  refused: 'That sign-in did not come from this page. Try again here.',
  error: 'Signing in failed on the server. Try again.',
};

/** After the form post comes back to /?signin=<result>: say what happened,
    drop the parameter so a reload does not repeat it, and put back the
    username that was typed (never sent in the URL). */
function applySigninResult() {
  let result = null;
  try {
    const url = new URL(window.location.href);
    result = url.searchParams.get('signin');
    if (result !== null) {
      url.searchParams.delete('signin');
      window.history?.replaceState(null, '', url.pathname + url.search + url.hash);
    }
  } catch { /* no URL to read */ }
  if (result) $('gate-err').textContent = SIGNIN_MESSAGES[result] ?? SIGNIN_MESSAGES.error;
  try {
    const kept = window.sessionStorage?.getItem(SIGNIN_USER_KEY);
    if (kept && !$('username').value) $('username').value = kept;
    window.sessionStorage?.removeItem(SIGNIN_USER_KEY);
  } catch { /* storage blocked - the user retypes it */ }
}

$('gate-form').addEventListener('submit', async (e) => {
  const username = $('username').value.trim();
  // A fresh sign-in is the browser's own form post: no preventDefault().
  if (!gateShownForExpiry) {
    try { window.sessionStorage?.setItem(SIGNIN_USER_KEY, username); } catch { /* optional */ }
    $('gate-btn').textContent = 'Signing in…';
    return;
  }
  // Re-sign-in after a timeout stays on the page so nothing on screen is lost.
  e.preventDefault();
  const password = $('password').value;
  $('gate-err').textContent = '';
  $('gate-btn').disabled = true;
  try {
    const r = await api('POST', '/auth/login', { username, password });
    await rememberLogin(username, password);
    CURRENT_USER = r.user ?? null;
    $('gate').classList.add('hidden');
    gateShownForExpiry = false;
    await enterApp();
  } catch (err) {
    $('gate-err').textContent = err.message;
  } finally {
    $('gate-btn').disabled = false;
  }
});

async function onSetupSubmit(e) {
  e.preventDefault();
  const pw = $('setup-pw').value;
  $('setup-err').textContent = '';
  if (pw !== $('setup-pw2').value) { $('setup-err').textContent = 'Passwords do not match'; return; }
  try {
    await api('POST', '/auth/setup', { password: pw });
    await rememberLogin($('setup-user').value, pw);
    window.location.replace(window.location.pathname);
  } catch (err) {
    $('setup-err').textContent = err.message;
  }
}

$('btn-logout').addEventListener('click', async () => {
  await api('POST', '/auth/logout');
  location.reload();
});

async function enterApp() {
  $('app').classList.remove('hidden');
  applyUser();
  await loadConfig();
  loadAdmins();
  loadAudit();
  loadBackup();
  refreshSessionBadge();
  loadLockdown();
  loadBanned();
  loadMembersRoster();
  loadArchiveStatus();
  loadExportChats();
  setTimeout(initPortalNav, 120);
  await Promise.all([loadGroups(), loadDiagnostics(), loadQueue(), loadLogs(), loadLogFiles(), loadGroupActivity()]);
  connectEvents();
}

/* ------------------------------ tabs ------------------------------- */
/** Switch tabs programmatically, used by the "open full log →" links. */
function goTab(name) {
  const btn = document.querySelector(`.tab[data-tab="${name}"]`);
  if (btn) btn.click();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

document.addEventListener('click', (e) => {
  const link = e.target.closest('.card-link');
  if (!link) return;
  e.preventDefault();
  goTab(link.dataset.goto);
});

$('tabs').addEventListener('click', (e) => {
  const btn = e.target.closest('.tab');
  if (!btn) return;
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === btn));
  document.querySelectorAll('.panel').forEach((p) => {
    p.classList.toggle('active', p.id === `tab-${btn.dataset.tab}`);
  });
});

/* ----------------------------- config ------------------------------ */
async function loadConfig() {
  CONFIG = await api('GET', '/config');
  fillForm(CONFIG);
}

/** Announcement events, in the order they appear in the settings card. */
const ANNOUNCE_EVENTS = ['join', 'leave', 'remove', 'promote', 'demote', 'lock', 'unlock'];
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/* Working copies of the two repeatable lists. The rendered rows are what gets
   saved; these hold what was last loaded, so a row can be added or removed
   without losing edits made to the others. */
let RULE_SETS = [];
let LOCK_WINDOWS = [];

function fillForm(c) {
  const wa = c.whatsapp ?? {};
  const gr = c.groupRules ?? {};
  const an = c.announce ?? {};

  $('f-phone').value = fmtNumber(wa.phoneNumber);
  $('f-loginmethod').value = wa.loginMethod ?? 'qr';
  $('f-autoreconnect').checked = !!wa.autoReconnect;
  $('f-markonline').checked = !!wa.markOnline;
  $('f-mindelay').value = wa.minActionDelayMs;
  $('f-maxdelay').value = wa.maxActionDelayMs;

  $('f-rules').value = gr.rules ?? '';
  $('f-rules-cmd').value = gr.rulesCommand ?? '#rules';
  $('f-rules-delchat').checked = gr.deleteChatAfterRules !== false;
  RULE_SETS = (gr.ruleSets ?? []).map((s) => ({
    command: s.command ?? '', label: s.label ?? '', text: s.text ?? '',
  }));
  renderRuleSets();
  renderRuleAssign();

  // The auto-moderation card lives on the Members tab, next to the other
  // things that act on people, but it is saved with the rest of the settings.
  fillModeration(c.moderation ?? {});

  // Announcements. The group picker is filled once the group list arrives.
  $('f-ann-tagactor').checked = an.tagActor !== false;
  $('f-ann-taggroup').checked = an.tagGroup !== false;
  $('f-ann-notag').value = (an.noTag ?? []).map(fmtNumber).filter(Boolean).join('\n');
  const ev = an.events ?? {};
  for (const k of ANNOUNCE_EVENTS) $(`f-ann-ev-${k}`).checked = ev[k] !== false;

  // Lockdown - card on the Members tab, same deal as moderation.
  $('f-lock-enabled').checked = !!c.lockdown?.enabled;
  $('f-lock-tz').value = c.lockdown?.timezone ?? '';
  fillShabbosForm(c.lockdown?.shabbos ?? {});
  LOCK_WINDOWS = (c.lockdown?.windows ?? []).map(normalizeWindow);
  renderLockWindows();

  $('f-queue-concurrency').value = c.queue?.concurrency ?? 1;
  $('f-queue-maxlength').value = c.queue?.maxLength ?? 50;

  $('f-port').value = c.web.port;
  $('f-bind').value = c.web.bindAddress;
  $('f-loglevel').value = c.logging.level;

  const em = c.email ?? {};
  $('f-em-enabled').checked = !!em.enabled;
  $('f-em-provider').value = em.provider ?? 'gmail';
  $('f-em-host').value = em.host ?? '';
  $('f-em-port').value = em.port ?? 587;
  $('f-em-secure').checked = !!em.secure;
  $('f-em-user').value = em.user ?? '';
  $('f-em-pass').value = em.appPassword ?? '';
  $('f-em-to').value = em.to ?? '';
  $('f-em-onerror').checked = !!em.onError;
  $('f-em-throttle').value = em.errorThrottleMinutes ?? 30;
  syncEmailSections();
  $('f-plugins').value = (c.plugins?.enabled ?? []).join('\n');
}

/* -------------------------- auto-moderation ------------------------- */
function fillModeration(m) {
  $('f-mod-enabled').checked = !!m.enabled;
  $('f-mod-admins').checked = m.exemptAdmins !== false;
  $('f-mod-media').checked = !!m.deleteMedia;
  $('f-mod-links').checked = !!m.deleteLinks;
  $('f-mod-offformat').checked = !!m.deleteOffFormat;
  $('f-mod-requireprefix').checked = !!m.requirePrefix;
  $('f-mod-prefix').value = m.prefix ?? '';
  $('f-mod-minlength').value = m.minLength ?? 0;
  $('f-mod-dm').checked = !!m.warnByDm;
  $('f-mod-reply').checked = !!m.replyOnAction;
  $('f-mod-example').value = m.formatExample ?? '';
  $('f-mod-cooldown').value = m.cooldownSecondsPerUser ?? 0;
}

function collectModeration() {
  const m = {
    enabled: $('f-mod-enabled').checked,
    exemptAdmins: $('f-mod-admins').checked,
    deleteMedia: $('f-mod-media').checked,
    deleteLinks: $('f-mod-links').checked,
    deleteOffFormat: $('f-mod-offformat').checked,
    requirePrefix: $('f-mod-requireprefix').checked,
    prefix: $('f-mod-prefix').value,
    minLength: +$('f-mod-minlength').value,
    warnByDm: $('f-mod-dm').checked,
    replyOnAction: $('f-mod-reply').checked,
    formatExample: $('f-mod-example').value,
    cooldownSecondsPerUser: +$('f-mod-cooldown').value,
  };
  // Only send the group list when the picker actually rendered. A save made
  // while the group list was unavailable must not wipe the configured groups.
  if (document.querySelectorAll('#group-checks input').length) {
    m.groups = [...document.querySelectorAll('#group-checks input:checked')].map((i) => i.value);
  }
  return m;
}

/* ----------------------------- rule sets ---------------------------- */
function renderRuleSets() {
  const box = $('rule-sets');
  if (!box) return;
  box.innerHTML = RULE_SETS.length ? RULE_SETS.map((s, i) => `
    <div class="item rs-row">
      <div class="row gap wrap">
        <label class="flex1">Command<input class="rs-cmd" value="${esc(s.command)}" placeholder="#rules-support"></label>
        <label class="flex1">Name<input class="rs-label" value="${esc(s.label)}" placeholder="Support groups"></label>
      </div>
      <label>Rules text<textarea class="rs-text" rows="5" placeholder="(rules for these groups)">${esc(s.text)}</textarea></label>
      <button class="btn tiny danger" onclick="removeRuleSet(${i})">Remove this set</button>
    </div>`).join('') : '<div class="empty">No extra rule sets.</div>';
}

/** The rendered rows are authoritative - they carry any unsaved edits. */
function collectRuleSets() {
  return [...document.querySelectorAll('#rule-sets .rs-row')].map((row) => ({
    command: row.querySelector('.rs-cmd').value.trim(),
    label: row.querySelector('.rs-label').value.trim(),
    text: row.querySelector('.rs-text').value,
  }));
}

window.removeRuleSet = (i) => {
  RULE_SETS = collectRuleSets();
  RULE_SETS.splice(i, 1);
  renderRuleSets();
  renderRuleAssign();
};

$('btn-ruleset-add')?.addEventListener('click', () => {
  RULE_SETS = collectRuleSets();
  RULE_SETS.push({ command: '', label: '', text: '' });
  renderRuleSets();
});

/** Which rule set answers `#rules` inside each group. */
function renderRuleAssign() {
  const box = $('rule-assign');
  if (!box) return;
  if (!GROUPS.length) { box.innerHTML = '<div class="empty">Connect WhatsApp to load groups.</div>'; return; }
  const assigned = CONFIG?.groupRules?.groupRuleSet ?? {};
  const sets = collectRuleSets().filter((s) => s.command);
  box.innerHTML = GROUPS.map((g) => {
    const cur = assigned[g.jid] ?? '';
    let opts = '<option value="">— master rules —</option>' +
      sets.map((s) => `<option value="${esc(s.command)}" ${s.command === cur ? 'selected' : ''}>${esc(s.label || s.command)}</option>`).join('');
    // A set that was renamed or removed must not silently drop the assignment.
    if (cur && !sets.some((s) => s.command === cur)) {
      opts += `<option value="${esc(cur)}" selected>${esc(cur)} (saved)</option>`;
    }
    return `<label>${esc(g.subject)}<select class="rs-assign" data-jid="${esc(g.jid)}">${opts}</select></label>`;
  }).join('');
}

function collectRuleAssign() {
  const out = { ...(CONFIG?.groupRules?.groupRuleSet ?? {}) };
  document.querySelectorAll('#rule-assign select').forEach((sel) => {
    const jid = sel.dataset.jid;
    if (!jid) return;
    // Sending back to the master rules writes an empty string rather than
    // dropping the key: the server merges this object into the stored one, so
    // a deleted key would simply keep its old value. An empty assignment reads
    // as "no set" everywhere it is used.
    out[jid] = sel.value || '';
  });
  return out;
}

function collectGroupRules() {
  return {
    rules: $('f-rules').value,
    rulesCommand: $('f-rules-cmd').value.trim() || '#rules',
    deleteChatAfterRules: $('f-rules-delchat').checked,
    ruleSets: collectRuleSets().filter((s) => s.command),
    groupRuleSet: collectRuleAssign(),
  };
}

/* ------------------------- lockdown windows ------------------------- */
/**
 * A plain text box rather than a native time input: that widget renders a
 * 12-hour picker wherever the browser's locale says so, and this bot is
 * 24-hour everywhere. Tidies what was typed as soon as the box loses focus,
 * so `9`, `900` and `9.00` all settle to `09:00`.
 */
window.normalizeClockBox = (el) => {
  const tidy = parseClock(el.value);
  el.value = tidy || el.value;
  el.classList.toggle('bad-input', !tidy && !!el.value.trim());
};

function normalizeWindow(w) {
  // An unreadable start time is KEPT AS TYPED, not quietly replaced. Defaulting
  // it to 09:00 would turn "6pm" into a lock nine hours early and report it as
  // saved; `badClockBoxes()` stops the save instead, and the box still shows
  // what was typed so it can be corrected. Only a genuinely new row, with
  // nothing in the box at all, gets the 09:00 starting point.
  const typed = typeof w?.start === 'string' ? w.start.trim() : '';
  // Only a BRAND-NEW row - one with no start key at all - gets the 09:00
  // starting point. A box somebody emptied is left empty and flagged, because
  // "" and "I meant nine in the morning" are not the same statement.
  const isNew = w?.start === undefined || w?.start === null;
  return {
    id: w?.id || `w${Math.random().toString(36).slice(2, 8)}`,
    label: w?.label ?? '',
    day: Number.isFinite(+w?.day) ? +w.day : 0,
    start: parseClock(typed) || (isNew ? '09:00' : typed),
    durationMinutes: +w?.durationMinutes > 0 ? +w.durationMinutes : 60,
    enabled: w?.enabled !== false,
  };
}

/**
 * The windows whose start time cannot be read as 24-hour HH:MM, flagged in
 * place. Both save paths check this: a time the bot cannot read must never
 * reach the config, because every outcome of guessing at it - defaulting,
 * rounding, dropping the window - locks the groups at an hour nobody chose.
 */
function badClockBoxes() {
  const bad = [];
  for (const row of document.querySelectorAll('#lock-windows .win-row')) {
    const box = row.querySelector('.w-start');
    const okNow = !!parseClock(box.value);
    box.classList.toggle('bad-input', !okNow);
    if (!okNow) bad.push(box.value.trim() || '(empty)');
  }
  return bad;
}

/** The message to show when a save is refused for an unreadable time. */
const clockRefusal = (bad) =>
  `Not saved — ${bad.length === 1 ? 'a lockdown window has' : `${bad.length} lockdown windows have`}`
  + ` a start time the bot cannot read: ${bad.join(', ')}.`
  + ' Use 24-hour HH:MM, e.g. 18:00 for 6pm.';

function renderLockWindows() {
  const box = $('lock-windows');
  if (!box) return;
  box.innerHTML = LOCK_WINDOWS.length ? LOCK_WINDOWS.map((w, i) => `
    <div class="item win-row" data-id="${esc(w.id)}">
      <label class="check"><input type="checkbox" class="w-on" ${w.enabled ? 'checked' : ''}> Active</label>
      <div class="row gap wrap">
        <label class="flex1">Day
          <select class="w-day">${DAY_NAMES.map((d, n) => `<option value="${n}" ${n === w.day ? 'selected' : ''}>${d}</option>`).join('')}</select>
        </label>
        <label class="flex1">Starts <span class="hint">24-hour, HH:MM</span>
          <input class="w-start" type="text" inputmode="numeric" pattern="[0-2][0-9]:[0-5][0-9]"
                 placeholder="18:00" value="${esc(w.start)}" onblur="normalizeClockBox(this)"></label>
        <label class="flex1">Lasts (minutes)<input class="w-dur" type="number" min="1" value="${w.durationMinutes}"></label>
      </div>
      <label>Label <span class="hint">optional - shown in the log and the announcement</span>
        <input class="w-label" value="${esc(w.label)}" placeholder="Weekly quiet hours">
      </label>
      <button class="btn tiny danger" onclick="removeLockWindow(${i})">Remove this window</button>
    </div>`).join('') : '<div class="empty">No windows yet.</div>';
}

function collectLockWindows() {
  return [...document.querySelectorAll('#lock-windows .win-row')].map((row) => normalizeWindow({
    id: row.dataset.id,
    label: row.querySelector('.w-label').value.trim(),
    day: +row.querySelector('.w-day').value,
    start: row.querySelector('.w-start').value,
    durationMinutes: +row.querySelector('.w-dur').value,
    enabled: row.querySelector('.w-on').checked,
  }));
}

window.removeLockWindow = (i) => {
  LOCK_WINDOWS = collectLockWindows();
  LOCK_WINDOWS.splice(i, 1);
  renderLockWindows();
};

$('btn-lockwin-add')?.addEventListener('click', () => {
  LOCK_WINDOWS = collectLockWindows();
  LOCK_WINDOWS.push(normalizeWindow({}));
  renderLockWindows();
});

function collectLockdown() {
  const out = {
    enabled: $('f-lock-enabled').checked,
    timezone: $('f-lock-tz').value.trim(),
    windows: collectLockWindows(),
    shabbos: collectShabbos(),
  };
  // Same guard as the group picker: never blank a list the page never drew.
  if (document.querySelectorAll('.al-g').length) {
    out.alwaysLocked = [...document.querySelectorAll('.al-g:checked')].map((i) => i.value);
  }
  return out;
}

/* ------------------- automatic Shabbos / Yom Tov lock ------------------- */
/* Every time shown here comes from the server, which computes it with
   KosherJava's zmanim. The panel never works a time out for itself, so what
   an admin checks against their luach is exactly what the bot will do. */
let SH_LOCATIONS = [];
let ZMAN_OPTIONS = [];
let SH_UPCOMING = [];
let SH_DRAWN = false;        // have the location rows been rendered yet?

/** A number, or '' - never the 0 that `+''` would hand back, because a blank
    latitude silently becoming 0 puts the groups on Greenwich. */
const numOrBlank = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : '';
  const s = String(v ?? '').trim();
  return s !== '' && Number.isFinite(+s) ? +s : '';
};

/** Coordinates for places whoever sets this up is likely to want, so the
    common case is one pick rather than hunting for a latitude. Static data on
    purpose: there is no geocoding service to call, and the bot has to work on
    a box with no internet. Candle-lighting minutes are the widely published
    ones for each city and are editable per location. */
const SH_PRESETS = [
  { name: 'Brooklyn, NY', latitude: 40.6329, longitude: -73.9949, elevation: 15, timezone: 'America/New_York' },
  { name: 'Manhattan, NY', latitude: 40.7831, longitude: -73.9712, elevation: 10, timezone: 'America/New_York' },
  { name: 'Monsey, NY', latitude: 41.1112, longitude: -74.0682, elevation: 150, timezone: 'America/New_York' },
  { name: 'Monroe / Kiryas Joel, NY', latitude: 41.3413, longitude: -74.1690, elevation: 150, timezone: 'America/New_York' },
  { name: 'Lakewood, NJ', latitude: 40.0978, longitude: -74.2176, elevation: 15, timezone: 'America/New_York' },
  { name: 'Baltimore, MD', latitude: 39.3641, longitude: -76.7003, elevation: 130, timezone: 'America/New_York' },
  { name: 'Miami Beach, FL', latitude: 25.7907, longitude: -80.1300, elevation: 2, timezone: 'America/New_York' },
  { name: 'Chicago, IL', latitude: 41.9990, longitude: -87.7100, elevation: 180, timezone: 'America/Chicago' },
  { name: 'Los Angeles, CA', latitude: 34.0619, longitude: -118.3839, elevation: 60, timezone: 'America/Los_Angeles' },
  { name: 'Toronto, ON', latitude: 43.7226, longitude: -79.4400, elevation: 160, timezone: 'America/Toronto' },
  { name: 'Montreal, QC', latitude: 45.5175, longitude: -73.6400, elevation: 50, timezone: 'America/Toronto' },
  { name: 'London (Golders Green)', latitude: 51.5762, longitude: -0.1936, elevation: 60, timezone: 'Europe/London' },
  { name: 'Manchester, UK', latitude: 53.5100, longitude: -2.2500, elevation: 60, timezone: 'Europe/London' },
  { name: 'Gateshead, UK', latitude: 54.9500, longitude: -1.6000, elevation: 50, timezone: 'Europe/London' },
  { name: 'Antwerp, BE', latitude: 51.2100, longitude: 4.4200, elevation: 10, timezone: 'Europe/Brussels' },
  { name: 'Jerusalem', latitude: 31.7683, longitude: 35.2137, elevation: 754, timezone: 'Asia/Jerusalem', candleOffsetMinutes: 40 },
  { name: 'Bnei Brak', latitude: 32.0853, longitude: 34.8349, elevation: 40, timezone: 'Asia/Jerusalem', candleOffsetMinutes: 20 },
  { name: 'Beit Shemesh', latitude: 31.7461, longitude: 34.9885, elevation: 300, timezone: 'Asia/Jerusalem', candleOffsetMinutes: 20 },
  { name: 'Tel Aviv', latitude: 32.0853, longitude: 34.7818, elevation: 20, timezone: 'Asia/Jerusalem', candleOffsetMinutes: 20 },
  { name: 'Haifa', latitude: 32.8191, longitude: 34.9983, elevation: 250, timezone: 'Asia/Jerusalem', candleOffsetMinutes: 30 },
  { name: 'Melbourne, AU', latitude: -37.8700, longitude: 145.0000, elevation: 30, timezone: 'Australia/Melbourne' },
  { name: 'Johannesburg, ZA', latitude: -26.1400, longitude: 28.0500, elevation: 1700, timezone: 'Africa/Johannesburg' },
];

function shLocation(raw) {
  return {
    id: raw?.id || `l${Math.random().toString(36).slice(2, 8)}`,
    name: raw?.name ?? '',
    latitude: numOrBlank(raw?.latitude),
    longitude: numOrBlank(raw?.longitude),
    elevation: numOrBlank(raw?.elevation) === '' ? 0 : numOrBlank(raw?.elevation),
    timezone: raw?.timezone ?? '',
    candleOffsetMinutes: numOrBlank(raw?.candleOffsetMinutes) === '' ? 18 : numOrBlank(raw?.candleOffsetMinutes),
  };
}

/**
 * Which clock a lock time belongs on. `lockBy` is only set when the window in
 * hand is a zmanim one, and then each end belongs to its own place; otherwise
 * it is a weekly window in the configured zone. Either beats the browser's own
 * zone, which is just wherever the admin's laptop happens to be.
 */
/** "Asia/Jerusalem" -> "Jerusalem". Each time in the status line is labelled
 *  with its OWN zone, because the two ends of a Shabbos lock may be in two
 *  different places and one shared label would be wrong for one of them. */
function shortZone(tz) {
  return String(tz ?? '').split('/').pop().replace(/_/g, ' ');
}

function lockZone(st, side) {
  const zmanWindow = !!st?.shabbos?.lockBy;
  return (zmanWindow && st?.shabbos?.[side]?.timezone) || st?.timezone || 'UTC';
}

function renderShLocations(seed = null) {
  const box = $('sh-locations');
  if (!box) return;
  box.innerHTML = SH_LOCATIONS.length ? SH_LOCATIONS.map((l, i) => `
    <div class="item sh-loc-row" data-id="${esc(l.id)}">
      <label>Name <input class="sl-name" value="${esc(l.name)}" placeholder="Brooklyn, NY"></label>
      <div class="row gap wrap">
        <label class="flex1">Latitude <input class="sl-lat" type="number" step="0.0001" value="${esc(String(l.latitude))}"></label>
        <label class="flex1">Longitude <input class="sl-lon" type="number" step="0.0001" value="${esc(String(l.longitude))}"></label>
        <label class="flex1">Elevation (m) <input class="sl-elev" type="number" step="1" value="${esc(String(l.elevation))}"></label>
      </div>
      <div class="row gap wrap">
        <label class="flex1">Time zone <input class="sl-tz" value="${esc(l.timezone)}" placeholder="America/New_York" autocapitalize="off" spellcheck="false"></label>
        <label class="flex1">Candle lighting <span class="hint">minutes before sunset</span>
          <input class="sl-cl" type="number" min="0" max="120" step="1" value="${esc(String(l.candleOffsetMinutes))}"></label>
      </div>
      <div class="row gap wrap">
        <button class="btn tiny" onclick="shCheckTimes(${i})">Check the times here</button>
        <button class="btn tiny danger" onclick="removeShLocation(${i})">Remove</button>
      </div>
      <div class="sl-times muted small"></div>
    </div>`).join('') : '<div class="empty">No location yet.</div>';
  SH_DRAWN = true;
  renderShPickers(seed);
}

function collectShLocations() {
  return [...document.querySelectorAll('#sh-locations .sh-loc-row')].map((row) => ({
    id: row.dataset.id,
    name: row.querySelector('.sl-name').value.trim(),
    latitude: numOrBlank(row.querySelector('.sl-lat').value),
    longitude: numOrBlank(row.querySelector('.sl-lon').value),
    elevation: numOrBlank(row.querySelector('.sl-elev').value),
    timezone: row.querySelector('.sl-tz').value.trim(),
    candleOffsetMinutes: numOrBlank(row.querySelector('.sl-cl').value),
  }));
}

/**
 * Fill the four pickers. With a `seed` (the saved config) the saved choice
 * wins; without one, whatever is selected now is kept - adding a location
 * must not quietly reassign which place the lock is read from.
 */
function renderShPickers(seed = null) {
  const locs = collectShLocations();
  fillShLoc($('f-sh-start-loc'), locs, seed?.start?.locationId);
  fillShLoc($('f-sh-end-loc'), locs, seed?.end?.locationId);
  fillShZman($('f-sh-start-zman'), 'start', seed?.start?.zman, 'candleLighting');
  fillShZman($('f-sh-end-zman'), 'end', seed?.end?.zman, 'tzais8.5');
}

function fillShLoc(sel, locs, want) {
  if (!sel) return;
  const has = (id) => !!id && locs.some((l) => l.id === id);
  const pick = has(want) ? want : (has(sel.value) ? sel.value : (locs[0]?.id ?? ''));
  sel.innerHTML = locs.length
    ? locs.map((l) => `<option value="${esc(l.id)}"${l.id === pick ? ' selected' : ''}>${esc(l.name || 'unnamed')}</option>`).join('')
    : '<option value="">— add a location first —</option>';
}

function fillShZman(sel, side, want, def) {
  if (!sel) return;
  const known = (k) => !!k && ZMAN_OPTIONS.some((z) => z.key === k);
  // Before the catalogue has arrived, keep whatever was asked for and render
  // it as a single option, so a saved choice is never silently downgraded.
  const pick = (want && (known(want) || !ZMAN_OPTIONS.length)) ? want
    : (known(sel.value) ? sel.value : (sel.value || def));
  const list = ZMAN_OPTIONS.length ? ZMAN_OPTIONS : [{ key: pick, label: pick, side }];
  // Everything is offered at both ends - somebody may genuinely want to
  // unlock at sunset - but the ones that end is usually read from come first.
  const mine = list.filter((z) => z.side === side || z.side === 'both');
  const rest = list.filter((z) => !(z.side === side || z.side === 'both'));
  const opt = (z) => `<option value="${esc(z.key)}"${z.key === pick ? ' selected' : ''}>${esc(z.label)}</option>`;
  sel.innerHTML = mine.map(opt).join('')
    + (rest.length ? `<optgroup label="Other zmanim">${rest.map(opt).join('')}</optgroup>` : '');
}

function renderShPresets() {
  const sel = $('f-sh-preset');
  if (!sel) return;
  sel.innerHTML = '<option value="">Choose a place…</option>'
    + SH_PRESETS.map((p) => `<option value="${esc(p.name)}">${esc(p.name)}</option>`).join('');
}

function fillShabbosForm(sh = {}) {
  $('f-sh-enabled').checked = !!sh.enabled;
  $('f-sh-yomtov').checked = sh.includeYomTov !== false;
  $('f-sh-israel').checked = !!sh.inIsrael;
  $('f-sh-lead').value = typeof sh.leadMinutes === 'number' ? sh.leadMinutes : '';
  $('f-sh-start-off').value = typeof sh.start?.offsetMinutes === 'number' ? sh.start.offsetMinutes : 0;
  $('f-sh-end-off').value = typeof sh.end?.offsetMinutes === 'number' ? sh.end.offsetMinutes : 0;
  SH_LOCATIONS = (Array.isArray(sh.locations) ? sh.locations : []).map(shLocation);
  renderShLocations(sh);
}

function collectShabbos() {
  const lead = String($('f-sh-lead').value ?? '').trim();
  const out = {
    enabled: $('f-sh-enabled').checked,
    includeYomTov: $('f-sh-yomtov').checked,
    inIsrael: $('f-sh-israel').checked,
    start: {
      locationId: $('f-sh-start-loc').value,
      zman: $('f-sh-start-zman').value || 'candleLighting',
      offsetMinutes: numOrBlank($('f-sh-start-off').value) || 0,
    },
    end: {
      locationId: $('f-sh-end-loc').value,
      zman: $('f-sh-end-zman').value || 'tzais8.5',
      offsetMinutes: numOrBlank($('f-sh-end-off').value) || 0,
    },
    // Blank is not zero: blank means "work it out from how many groups there
    // are", while zero means "start exactly at the zman", which finishes late.
    leadMinutes: lead === '' ? null : Math.max(0, Math.round(numOrBlank(lead) || 0)),
  };
  // Same guard as the group pickers: never blank a list the page never drew.
  // A half-filled row is KEPT: dropping it would throw away the coordinates
  // somebody typed while one of the ends still points at its id, and the
  // panel would show nothing wrong. Only a row with nothing in it at all goes.
  if (SH_DRAWN) {
    out.locations = collectShLocations()
      .filter((l) => l.name || l.timezone || l.latitude !== '' || l.longitude !== ''
        || l.id === out.start.locationId || l.id === out.end.locationId);
  }
  return out;
}

/** The catalogue of zmanim, and what the saved schedule works out to. */
async function loadZmanim() {
  try {
    const r = await api('GET', '/lockdown/zmanim');
    ZMAN_OPTIONS = Array.isArray(r.options) ? r.options : [];
    SH_UPCOMING = Array.isArray(r.upcoming) ? r.upcoming : [];
    renderShPickers();
    renderShUpcoming(r.error ?? '');
  } catch (err) {
    renderShUpcoming(err.message);
  }
}

function renderShUpcoming(error = '') {
  const box = $('sh-upcoming');
  if (!box) return;
  if (error) { box.innerHTML = `<div class="verdict bad">${esc(error)}</div>`; return; }
  if (!SH_UPCOMING.length) {
    box.innerHTML = $('f-sh-enabled').checked
      ? '<div class="empty">Nothing worked out yet — add a location, pick the two zmanim, and save.</div>'
      : '';
    return;
  }
  box.innerHTML = '<div style="margin-bottom:6px">The next few, exactly as the bot will run them:</div>'
    + SH_UPCOMING.slice(0, 8).map((w) => `
      <div class="item">
        <b>${esc(w.label)}</b>
        <div>🔒 ${esc(w.start.zmanLabel)} at ${esc(w.start.location)} is
          <b>${fmtDayTime(w.start.at, w.start.timezone)}</b>${w.start.fallback ? ' <span class="warn">(approximated from sunset at this latitude)</span>' : ''}
          ${w.leadMinutes ? `— locking starts ${w.leadMinutes} min earlier so the last group is shut in time` : ''}</div>
        <div>🔓 ${esc(w.end.zmanLabel)} at ${esc(w.end.location)} is
          <b>${fmtDayTime(w.end.at, w.end.timezone)}</b>${w.end.fallback ? ' <span class="warn">(approximated from sunset at this latitude)</span>' : ''}</div>
      </div>`).join('');
}

function renderShProblems(problems) {
  const box = $('sh-problems');
  if (!box) return;
  const list = Array.isArray(problems) ? problems : [];
  box.innerHTML = list.length
    ? `<div class="verdict bad" style="margin-top:10px">${list.map(esc).join('<br>')}</div>`
    : '';
}

window.removeShLocation = (i) => {
  SH_LOCATIONS = collectShLocations();
  SH_LOCATIONS.splice(i, 1);
  renderShLocations();
};

/** Check one location's zmanim before trusting it with the groups. Uses the
    row as it is being typed, so a mistake shows up before it is saved. */
window.shCheckTimes = async (i) => {
  const row = [...document.querySelectorAll('#sh-locations .sh-loc-row')][i];
  if (!row) return;
  const out = row.querySelector('.sl-times');
  out.textContent = 'checking…';
  try {
    const l = collectShLocations()[i];
    const q = new URLSearchParams({
      name: l.name, latitude: String(l.latitude), longitude: String(l.longitude),
      elevation: String(l.elevation), timezone: l.timezone,
      candleOffsetMinutes: String(l.candleOffsetMinutes),
    });
    const r = await api('GET', `/lockdown/zmanim/preview?${q}`);
    const keys = Object.keys(r.times).filter((k) => r.times[k]);
    const day = `${r.date.y}-${String(r.date.m).padStart(2, '0')}-${String(r.date.d).padStart(2, '0')}`;
    out.innerHTML = `<div style="margin-top:6px">${esc(day)}, ${esc(r.timezone)}:</div>`
      + keys.map((k) => `<div>${esc(r.times[k].label)} — <b>${fmtTime(r.times[k].at, r.timezone)}</b>`
        + `${r.times[k].fallback ? ' <span class="warn">(approximated from sunset)</span>' : ''}</div>`).join('');
  } catch (err) {
    out.innerHTML = `<span style="color:var(--danger)">${esc(err.message)}</span>`;
  }
};

$('btn-shloc-add')?.addEventListener('click', () => {
  SH_LOCATIONS = collectShLocations();
  SH_LOCATIONS.push(shLocation({}));
  renderShLocations();
});

$('f-sh-preset')?.addEventListener('change', (e) => {
  const chosen = SH_PRESETS.find((p) => p.name === e.target.value);
  e.target.value = '';
  if (!chosen) return;
  SH_LOCATIONS = collectShLocations();
  SH_LOCATIONS.push(shLocation(chosen));
  renderShLocations();
});

renderShPresets();

function collectForm() {
  const lines = (v) => v.split('\n').map((s) => s.trim()).filter(Boolean);

  return {
    whatsapp: {
      phoneNumber: numberDigits($('f-phone').value),
      loginMethod: $('f-loginmethod').value,
      autoReconnect: $('f-autoreconnect').checked,
      markOnline: $('f-markonline').checked,
      minActionDelayMs: +$('f-mindelay').value,
      maxActionDelayMs: +$('f-maxdelay').value,
    },
    groupRules: collectGroupRules(),
    moderation: collectModeration(),
    announce: {
      group: $('f-ann-group').value,
      tagActor: $('f-ann-tagactor').checked,
      tagGroup: $('f-ann-taggroup').checked,
      noTag: $('f-ann-notag').value.split(/[\n,]/).map(numberDigits).filter(Boolean),
      events: Object.fromEntries(ANNOUNCE_EVENTS.map((k) => [k, $(`f-ann-ev-${k}`).checked])),
    },
    queue: {
      concurrency: +$('f-queue-concurrency').value,
      maxLength: +$('f-queue-maxlength').value,
    },
    lockdown: collectLockdown(),
    web: { port: +$('f-port').value, bindAddress: $('f-bind').value },
    logging: { level: $('f-loglevel').value },
    email: {
      enabled: $('f-em-enabled').checked,
      provider: $('f-em-provider').value,
      host: $('f-em-host').value,
      port: +$('f-em-port').value,
      secure: $('f-em-secure').checked,
      user: $('f-em-user').value,
      appPassword: $('f-em-pass').value,
      to: $('f-em-to').value,
      onError: $('f-em-onerror').checked,
      errorThrottleMinutes: +$('f-em-throttle').value,
    },
    plugins: { enabled: lines($('f-plugins').value) },
  };
}

$('btn-save').addEventListener('click', async () => {
  try {
    // This button also serialises the lockdown card, which lives on another
    // tab - so an unreadable window start has to stop it here too, loudly,
    // rather than being written away where nobody is looking.
    const badClocks = badClockBoxes();
    if (badClocks.length) {
      $('save-note').innerHTML = `<span style="color:var(--danger)">${esc(clockRefusal(badClocks))}</span>`;
      toast(clockRefusal(badClocks), true);
      return;
    }
    const form = collectForm();
    // The server refuses to blank a working group list, because a form saved
    // while the list was unavailable would otherwise wipe it. If the boxes
    // are on screen and you have genuinely unticked them all, say so.
    const listWasRendered = document.querySelectorAll('#group-checks input').length > 0;
    const deliberate = listWasRendered && (form.moderation.groups ?? []).length === 0;
    CONFIG = await api('PUT', `/config${deliberate ? '?allowEmptyGroups=1' : ''}`, form);
    fillForm(CONFIG);
    $('save-note').textContent = `Saved ${fmtTime(Date.now())}`;
    toast('Settings saved');
    loadDiagnostics();
  } catch (err) {
    toast(err.message, true);
  }
});

/* ----------------------------- groups ------------------------------ */
/** The API may answer with a bare array (SSE) or a wrapper object. */
function unwrapGroups(payload) {
  return Array.isArray(payload) ? payload : (payload?.groups ?? []);
}

async function loadGroups(refresh = false) {
  try {
    GROUPS = unwrapGroups(await api('GET', `/wa/groups${refresh ? '?refresh=1' : ''}`));
  } catch { GROUPS = []; }
  renderGroups();
}

function describeAge(ms) {
  if (!isFinite(ms)) return 'never fetched';
  const s = Math.round(ms / 1000);
  if (s < 60) return `updated ${s}s ago`;
  return `updated ${Math.round(s / 60)}m ago`;
}

function renderGroups() {
  renderGroupsList();
  renderMxGroups();
  const box = $('group-checks');
  const chosen = CONFIG?.moderation?.groups ?? [];

  // Any group that is configured but missing from the fetched list still gets
  // a checked row. Without this, saving while the list is unavailable (it is
  // rate-limited for a while after reconnecting) would submit zero checkboxes
  // and silently wipe the configuration.
  const known = new Set(GROUPS.map((g) => g.jid));
  const rows = [
    ...GROUPS.map((g) => ({ jid: g.jid, label: esc(g.subject), size: g.size, known: true })),
    ...chosen.filter((j) => !known.has(j)).map((j) => ({ jid: j, label: '(not in the fetched list)', known: false })),
  ];

  if (!rows.length) {
    box.innerHTML = '<div class="empty">No groups loaded. Connect WhatsApp, then hit Refresh.</div>';
    $('groups-note').textContent = '';
  } else {
    box.innerHTML = rows.map((g) => `
      <label class="check">
        <input type="checkbox" value="${esc(g.jid)}" ${chosen.includes(g.jid) ? 'checked' : ''}>
        <span>${g.known ? `${g.label} <span class="muted small">(${g.size})</span>` : `<span class="muted">${g.label}</span>`}
          <br><span class="gjid">${esc(g.jid)}</span></span>
      </label>`).join('');
    const missing = rows.length - GROUPS.length;
    $('groups-note').textContent = GROUPS.length
      ? `${GROUPS.length} groups${missing ? ` (+${missing} configured but not listed)` : ''}`
      : `${missing} configured group(s); list not loaded yet`;
  }

  renderAnnounceGroup();
  renderRuleAssign();
  // The lockdown card renders before the group list has arrived. Fill it in
  // once the groups are known, but never redraw over ticks already on screen.
  if (!document.querySelector('.al-g')) renderAlwaysLocked();
}

/** The announcements group picker, kept in step with the fetched group list. */
function renderAnnounceGroup() {
  const sel = $('f-ann-group');
  if (!sel) return;
  const cur = CONFIG?.announce?.group ?? '';
  sel.innerHTML = '<option value="">— none —</option>' +
    GROUPS.map((g) => `<option value="${esc(g.jid)}" ${g.jid === cur ? 'selected' : ''}>${esc(g.subject)}</option>`).join('');
  if (cur && !GROUPS.find((g) => g.jid === cur)) {
    sel.insertAdjacentHTML('beforeend', `<option value="${esc(cur)}" selected>${esc(cur)} (saved)</option>`);
  }
}

$('btn-refresh-groups').addEventListener('click', async () => {
  const btn = $('btn-refresh-groups');
  btn.disabled = true;
  $('groups-note').textContent = 'refreshing…';
  try {
    const r = await api('GET', '/wa/groups?refresh=1');
    GROUPS = unwrapGroups(r);
    renderGroups();
    // A cached answer is a normal outcome, not a failure worth alarming about.
    const detail = r.refreshed ? 'refreshed just now' : (r.note ?? describeAge(r.ageMs));
    $('groups-note').innerHTML = `${GROUPS.length} groups <span class="muted">· ${esc(detail)}</span>`;
    toast(r.refreshed ? `${GROUPS.length} groups refreshed` : `${GROUPS.length} groups · ${detail}`);
  } catch (err) {
    if (err.data?.groups?.length) { GROUPS = err.data.groups; renderGroups(); }
    $('groups-note').innerHTML = `<span style="color:var(--warn)">${esc(err.message)}</span>`;
  } finally {
    btn.disabled = false;
  }
});

/* ---------------------------- connection --------------------------- */
function renderStatus(s) {
  const dot = $('conn-dot'), pill = $('conn-pill');
  const map = {
    connected: ['ok', 'Connected'],
    connecting: ['warn', 'Connecting…'],
    'awaiting-pairing': ['warn', 'Waiting for pairing'],
    'awaiting-qr': ['warn', 'Waiting for QR scan'],
    conflict: ['bad', 'Session taken over'],
    error: ['bad', 'Error'],
    stopped: ['', 'Not connected'],
  };
  const [cls, label] = map[s.state] ?? ['', s.state];
  dot.className = `dot ${cls}`;
  pill.className = `pill ${cls}`;
  pill.textContent = label;
  $('conn-state').textContent = label;
  $('conn-detail').textContent = s.me?.id
    ? `${s.me.name ?? ''} · ${s.me.id.split(':')[0]} · ${s.groupCount} groups`
    : (s.lastError ?? '');

  const area = $('link-area');
  if (s.pairingCode) {
    area.innerHTML = `
      <div class="pair-box">
        <div class="muted small">Enter this code on your phone</div>
        <div class="pair-code">${esc(s.pairingCode)}</div>
        <ol class="pair-steps">
          <li>Open WhatsApp on the phone for this number</li>
          <li>Settings → Linked devices → Link a device</li>
          <li>Tap <strong>Link with phone number instead</strong></li>
          <li>Type the code above</li>
        </ol>
      </div>`;
  } else if (s.qr) {
    area.innerHTML = `
      <div class="pair-box">
        <div class="muted small">Scan with WhatsApp → Linked devices</div>
        <img src="${s.qr}" alt="QR code">
      </div>`;
  } else {
    area.innerHTML = '';
  }
}

$('btn-start').addEventListener('click', async () => {
  try { await api('POST', '/wa/start'); toast('Connecting…'); }
  catch (err) { toast(err.message, true); }
});
$('btn-stop').addEventListener('click', async () => {
  await api('POST', '/wa/stop'); toast('Disconnected');
});
$('btn-wipe').addEventListener('click', async () => {
  if (!confirm('Unlink this number and delete the saved session?\n\nYou will need to link again from scratch.')) return;
  await api('POST', '/wa/logout');
  toast('Session wiped');
});

/* ---------------------------- job queue ---------------------------- */
/* The shared serial queue every plugin hands background work to. Nothing
   here knows what a job does - it only shows what is running and waiting. */
async function loadQueue() {
  try { renderQueue(await api('GET', '/queue')); } catch { /* not fatal */ }
}

/* Which job a skip has been asked for, so the button can say so straight away
   instead of looking like nothing happened until the queue next reports in.
   `lastQueue` is the snapshot on screen, so it can be redrawn without asking
   the server for one it has already sent. */
let pendingSkip = null;
let lastQueue = null;

function renderQueue(q) {
  lastQueue = q ?? lastQueue;
  const active = q?.active ?? [];
  const pending = q?.pending ?? [];
  if (pendingSkip && !active.some((j) => j.id === pendingSkip)) pendingSkip = null;
  $('queue-count').textContent = active.length + pending.length;

  const box = $('queue-list');
  if (!box) return;
  if (!active.length && !pending.length) {
    box.innerHTML = `<div class="empty">${q?.paused ? 'Queue paused — nothing waiting.' : 'Nothing queued.'}</div>`;
    return;
  }

  const running = active.map((j) => {
    const pct = j.progress?.pct ?? 0;
    const note = j.progress?.text ?? '';
    return `
      <div class="item">
        <div class="item-top">
          <span class="item-title">${esc(j.label)}</span>
          <span class="tag running">running</span>
        </div>
        ${note ? `<div class="item-sub">${esc(note)}</div>` : ''}
        ${pct ? `<div class="bar"><i style="width:${pct}%"></i></div>` : ''}
        <div class="row gap" style="margin-top:9px">
          ${pendingSkip === j.id
            ? '<button class="btn tiny warn" disabled>Skipping…</button>'
            : `<button class="btn tiny warn" title="Stop this job and move on to the next one" onclick="skipJob('${j.id}')">Skip${pending.length ? ` (${pending.length} waiting)` : ''}</button>`}
          <button class="btn tiny danger" onclick="cancelJob('${j.id}')">Cancel</button>
        </div>
      </div>`;
  }).join('');

  const waiting = pending.map((j, i) => `
      <div class="item">
        <div class="item-top">
          <span class="item-title">${i + 1}. ${esc(j.label)}</span>
          <span class="tag pending">waiting</span>
        </div>
        <div class="row gap" style="margin-top:9px">
          <button class="btn tiny" title="Move up"   onclick="moveJob('${j.id}','up')"   ${i === 0 ? 'disabled' : ''}>▲</button>
          <button class="btn tiny" title="Move down" onclick="moveJob('${j.id}','down')" ${i === pending.length - 1 ? 'disabled' : ''}>▼</button>
          <button class="btn tiny" title="Run next"  onclick="moveJob('${j.id}','top')"  ${i === 0 ? 'disabled' : ''}>⤒ next</button>
          <button class="btn tiny danger" onclick="cancelJob('${j.id}')">Cancel</button>
        </div>
      </div>`).join('');

  box.innerHTML = running + waiting +
    (q?.paused ? '<div class="item-sub" style="margin-top:8px">Queue paused — waiting jobs stay put until you resume.</div>' : '');
}

window.cancelJob = async (id) => {
  await api('DELETE', `/queue/${id}`);
  toast('Cancelled');
};

window.moveJob = async (id, dir) => {
  try { await api('POST', `/queue/${id}/move`, { dir }); }
  catch (err) { toast(err.message, true); }
};

/* Skip abandons the running job so the queue advances; cancel drops it
   outright. The distinction matters in the history - a skipped job is
   recorded as skipped rather than silently disappearing. */
window.skipJob = async (id) => {
  pendingSkip = id;
  if (lastQueue) renderQueue(lastQueue);   // show "Skipping…" at once
  toast('Skipping — stopping this job…');
  try {
    await api('POST', `/queue/${id}/skip`);
  } catch (err) {
    pendingSkip = null;
    if (!err.handled) toast(err.message, true);
    loadQueue();
  }
  // pendingSkip clears itself in renderQueue once the job leaves the active set.
};

/* ---------------------------- group rules --------------------------- */
$('btn-rules-save')?.addEventListener('click', async () => {
  $('rules-note').textContent = 'saving…';
  try {
    CONFIG = await api('PUT', '/config', { groupRules: collectGroupRules() });
    RULE_SETS = (CONFIG.groupRules?.ruleSets ?? []).map((s) => ({
      command: s.command ?? '', label: s.label ?? '', text: s.text ?? '',
    }));
    renderRuleSets();
    renderRuleAssign();
    $('rules-note').innerHTML = '<span style="color:var(--accent)">saved</span>';
    toast('Rules updated');
  } catch (err) { $('rules-note').innerHTML = `<span style="color:var(--danger)">${esc(err.message)}</span>`; }
});

$('btn-pause').addEventListener('click', () => api('POST', '/queue/pause').then(() => toast('Paused')));
$('btn-resume').addEventListener('click', () => api('POST', '/queue/resume').then(() => toast('Resumed')));
$('btn-clearq').addEventListener('click', async () => {
  const r = await api('POST', '/queue/clear');
  toast(`Cleared ${r.cleared} waiting job(s)`);
});

/* --------------------------- diagnostics --------------------------- */
async function loadDiagnostics() {
  try {
    const d = await api('GET', '/diagnostics');
    $('diag').innerHTML = `
      <span class="k">node</span><span class="v">${esc(d.node)}</span>
      <span class="k">uptime</span><span class="v">${fmtDur(d.uptimeSec)}</span>
      <span class="k">memory</span><span class="v">${esc(d.memory?.rssHuman ?? '?')}</span>
      <span class="k">disk free</span><span class="v">${esc(d.disk?.freeHuman ?? '?')}</span>`;
    $('plugin-list').innerHTML = d.plugins.length
      ? d.plugins.map((p) => `<span class="k">${esc(p.name)}</span><span class="v">${esc(p.description)}</span>`).join('')
      : '<span class="k">none loaded</span><span class="v"></span>';
  } catch (err) {
    $('diag').innerHTML = `<span class="k">error</span><span class="v">${esc(err.message)}</span>`;
  }
}
$('btn-diag').addEventListener('click', loadDiagnostics);

/* ------------------------ connectivity check ----------------------- */
async function runConnCheck() {
  const box = $('conncheck');
  box.innerHTML = '<div class="empty">Checking…</div>';
  try {
    const d = await api('GET', '/test/connectivity');
    box.innerHTML = d.results.map((r) => `
      <div class="item">
        <div class="item-top">
          <span class="item-title">${esc(r.name)}</span>
          <span class="tag ${r.ok ? 'done' : 'failed'}">${r.ok ? `HTTP ${r.status}` : 'failed'}</span>
        </div>
        <div class="item-sub">${r.ok ? `${r.ms} ms` : esc(r.error)}${r.hint ? `<br><strong>${esc(r.hint)}</strong>` : ''}</div>
      </div>`).join('') +
      (d.anyCertProblem
        ? `<div class="verdict bad" style="margin-top:10px">TLS interception detected — see certs/README.txt</div>`
        : '') +
      (d.extraCaLoaded
        ? `<div class="item-sub" style="margin-top:8px">Extra CA bundle loaded: <code>${esc(d.extraCaLoaded)}</code></div>`
        : '');
  } catch (err) {
    box.innerHTML = `<div class="verdict bad">${esc(err.message)}</div>`;
  }
}
$('btn-conncheck').addEventListener('click', runConnCheck);

/* ------------------------------- logs ------------------------------ */
async function loadLogs() {
  try {
    logLines = await api('GET', '/logs?n=300');
    renderLog();
  } catch { /* not fatal */ }
}
function logLine(l) {
  const t = fmtDateTimeSec(l.ts).slice(11);        // HH:MM:SS; the date is in the file name

  return `<span class="lg-${l.level}"><span class="lg-ts">${t}</span> [${l.level}] (${esc(l.scope)}) ${esc(l.msg)}</span>\n`;
}
function scrollLog() {
  if ($('log-follow').checked) { const b = $('log-out'); b.scrollTop = b.scrollHeight; }
}
$('btn-log-clear').addEventListener('click', () => { logLines = []; renderLog(); });

/* --------------------------- password ------------------------------ */
$('chpw-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const next = $('f-pw-new').value;
    await api('POST', '/auth/password', { current: $('f-pw-cur').value, next });
    await rememberLogin(CURRENT_USER?.username, next);
    $('f-pw-cur').value = ''; $('f-pw-new').value = '';
    $('pw-result').innerHTML = '<span style="color:var(--accent)">updated</span>';
    toast('Password updated');
  } catch (err) {
    $('pw-result').innerHTML = `<span style="color:var(--danger)">${esc(err.message)}</span>`;
  }
});

/* ------------------------------ email ------------------------------ */
$('f-em-provider').addEventListener('change', syncEmailSections);
function syncEmailSections() {
  $('em-custom').classList.toggle('hidden', $('f-em-provider').value !== 'custom');
}

function emailBody() {
  return {
    provider: $('f-em-provider').value,
    host: $('f-em-host').value,
    port: +$('f-em-port').value,
    secure: $('f-em-secure').checked,
    user: $('f-em-user').value,
    appPassword: $('f-em-pass').value,
    to: $('f-em-to').value,
    enabled: true,
  };
}

async function emailAction(btn, url, body, okMsg) {
  const el = $('em-result');
  const b = $(btn);
  b.disabled = true;
  el.innerHTML = '<span class="muted">working…</span>';
  try {
    const r = await api('POST', url, body);
    el.innerHTML = r.ok
      ? `<span style="color:var(--accent)">${esc(okMsg)}${r.detail ? ` — ${esc(r.detail)}` : ''}</span>`
      : `<span style="color:var(--danger)">${esc(r.error)}</span>`;
    if (r.ok) toast(okMsg);
  } catch (err) {
    if (!err.handled) el.innerHTML = `<span style="color:var(--danger)">${esc(err.message)}</span>`;
  } finally {
    b.disabled = false;
  }
}

$('btn-em-verify').addEventListener('click', () =>
  emailAction('btn-em-verify', '/email/verify', emailBody(), 'Credentials accepted'));
$('btn-em-test').addEventListener('click', () =>
  emailAction('btn-em-test', '/email/test', emailBody(), 'Test email sent'));
$('btn-em-sendlog').addEventListener('click', () =>
  emailAction('btn-em-sendlog', '/email/send-log', {}, "Log emailed"));

/* --------------------------- saved log files ----------------------- */
async function loadLogFiles() {
  const box = $('logfiles');
  try {
    const files = await api('GET', '/logs/files');
    if (!files.length) { box.innerHTML = '<div class="empty">No log files yet.</div>'; return; }
    box.innerHTML = files.map((f) => `
      <div class="item">
        <div class="item-top">
          <span class="item-title">${esc(f.name)}</span>
          <span class="muted small">${fmtBytes(f.size)}${f.gzipped ? ' · gzipped' : ''}</span>
        </div>
        <div class="item-sub">${fmtDateTime(f.mtime)}</div>
        <div class="row gap" style="margin-top:8px">
          <button class="btn small" onclick="viewLogFile('${esc(f.name)}')">View</button>
          <a class="btn small" href="/api/logs/download/${encodeURIComponent(f.name)}">Download</a>
        </div>
      </div>`).join('');
  } catch (err) {
    box.innerHTML = `<div class="verdict bad">${esc(err.message)}</div>`;
  }
}

window.viewLogFile = async (name) => {
  const view = $('logfile-view');
  view.classList.remove('hidden');
  view.textContent = 'loading…';
  try {
    const res = await fetch(`/api/logs/file/${encodeURIComponent(name)}`);
    view.textContent = await res.text();
    view.scrollTop = view.scrollHeight;
  } catch (err) {
    view.textContent = `error: ${err.message}`;
  }
};

$('btn-logfiles-refresh').addEventListener('click', loadLogFiles);
$('btn-logfiles-email').addEventListener('click', () =>
  emailAction('btn-logfiles-email', '/email/send-log', { label: "today's debug log" }, 'Log emailed'));

/* --------------------------- live log filter ----------------------- */
const LEVEL_RANK = { debug: 0, info: 1, warn: 2, error: 3 };
let logLines = [];

/** Compact mirror of the live log, shown on the dashboard. */
function renderDashMirrors() {
  const dl = $('dash-log');
  if (dl) {
    dl.innerHTML = logLines.slice(-40).map(logLine).join('');
    dl.scrollTop = dl.scrollHeight;
  }
}

function renderLog() {
  const q = $('log-filter').value.toLowerCase();
  const min = $('log-level').value;
  const minRank = min ? LEVEL_RANK[min] : -1;
  const shown = logLines.filter((l) => {
    if (minRank >= 0 && LEVEL_RANK[l.level] < minRank) return false;
    if (min === 'error' && l.level !== 'error') return false;
    if (q && !(`${l.scope} ${l.msg}`.toLowerCase().includes(q))) return false;
    return true;
  });
  $('log-out').innerHTML = shown.map(logLine).join('');
  $('log-count').textContent = `${shown.length} of ${logLines.length} lines`;
  scrollLog();
  renderDashMirrors();
}

$('log-filter').addEventListener('input', renderLog);
$('log-level').addEventListener('change', renderLog);

function fmtBytes(n) {
  if (!n) return '0 B';
  const u = ['B','KB','MB','GB'];
  const i = Math.min(u.length-1, Math.floor(Math.log(n)/Math.log(1024)));
  return `${(n/1024**i).toFixed(i?1:0)} ${u[i]}`;
}

/* --------------------------- members / lockdown -------------------- */
let lockPollTimer = null;

/** Seconds the server leaves between groups during a bulk lock/unlock. */
function lockPaceSeconds(st) {
  const ms = Number(st?.paceMs ?? CONFIG?.lockdown?.paceMs);
  return Number.isFinite(ms) && ms > 0 ? Math.round(ms / 1000) : 5;
}

/**
 * A lock/unlock walks the groups one at a time, seconds apart, so it is still
 * running long after the button click returns. Render how far along it is.
 */
function renderLockRun(run, paceSecs) {
  if (!run) return '';
  const verb = run.action === 'lock' ? 'Locking' : 'Unlocking';
  const total = Number.isFinite(run.total) ? run.total : null;
  const pct = total ? Math.round((run.done / Math.max(1, total)) * 100) : 0;
  const left = total ? Math.max(0, total - run.done) * paceSecs : null;
  const eta = left === null ? '' : ` · about ${left < 60 ? `${left}s` : `${Math.ceil(left / 60)} min`} left`;
  return `
    <div class="muted small" style="margin-top:8px">
      ⏳ ${verb} groups one at a time, ${paceSecs}s apart — ${run.done}${total === null ? '' : `/${total}`} done${eta}
      ${run.current ? `<br>last done: ${esc(run.current)}` : ''}
    </div>
    <div class="bar" style="margin-top:6px"><i style="width:${pct}%"></i></div>`;
}

/**
 * `statusOnly` refreshes just the status panel. The 3s poll that follows a
 * paced run uses it: re-seeding the form from CONFIG on every tick would throw
 * away whatever the admin is part-way through typing into the schedule.
 */
async function loadLockdown({ statusOnly = false } = {}) {
  const box = $('lock-status');
  if (!box) return;
  try {
    const st = await api('GET', '/lockdown/status');
    const paceSecs = lockPaceSeconds(st);
    box.innerHTML = `
      <div class="status-row">
        <span class="dot ${st.locked ? 'bad' : 'ok'}"></span>
        <div>
          <div class="status-title">${st.locked ? '🔒 Groups are LOCKED' : '🔓 Groups are open'}${st.source ? ` <span class="muted small">(${esc(st.source)})</span>` : ''}</div>
          <div class="muted small">
            ${st.enabled ? 'Weekly schedule ON' : 'Weekly schedule off'}
            ${st.shabbos?.enabled ? ` · Shabbos lock ON${st.shabbos.includeYomTov ? ' + Yom Tov' : ''}` : ' · Shabbos lock off'}
            ${st.windowLabel ? ` · next: ${esc(st.windowLabel)}` : ''}
            ${st.nextLockAt ? ` · lock ${esc(fmtDayTime(st.nextLockAt, lockZone(st, 'start')))} ${esc(shortZone(lockZone(st, 'start')))}` : ''}
            ${st.nextUnlockAt ? ` · unlock ${esc(fmtDayTime(st.nextUnlockAt, lockZone(st, 'end')))} ${esc(shortZone(lockZone(st, 'end')))}` : ''}
          </div>
          ${renderLockRun(st.run, paceSecs)}
          ${!st.run && st.lastRun?.error ? `<div class="muted small" style="margin-top:8px">last ${esc(st.lastRun.action)} failed: ${esc(st.lastRun.error)}</div>` : ''}
        </div>
      </div>`;
    renderShProblems(st.shabbos?.problems);
    if (!statusOnly) {
      $('f-lock-enabled').checked = !!CONFIG?.lockdown?.enabled;
      $('f-lock-tz').value = CONFIG?.lockdown?.timezone ?? '';
      LOCK_WINDOWS = (CONFIG?.lockdown?.windows ?? []).map(normalizeWindow);
      renderLockWindows();
      renderAlwaysLocked();
      fillShabbosForm(CONFIG?.lockdown?.shabbos ?? {});
      // The zmanim catalogue and the worked-out dates come from the server.
      loadZmanim();
    }
    // Keep refreshing while a paced run is still walking the groups.
    clearTimeout(lockPollTimer);
    if (st.run) lockPollTimer = setTimeout(() => loadLockdown({ statusOnly: true }), 3000);
  } catch (err) { box.innerHTML = `<div class="verdict bad">${esc(err.message)}</div>`; }
}

function renderAlwaysLocked() {
  const box = $('always-locked');
  if (!box) return;
  const set = new Set(CONFIG?.lockdown?.alwaysLocked ?? []);
  if (!GROUPS.length) { box.innerHTML = '<div class="empty">No groups loaded.</div>'; return; }
  box.innerHTML = GROUPS.map((g) => `
    <label class="check"><input type="checkbox" class="al-g" value="${esc(g.jid)}" ${set.has(g.jid) ? 'checked' : ''}>
      <span>${esc(g.subject)} <span class="muted small">(${g.size})</span></span></label>`).join('');
}

// A refused run is flagged as a warning, not a success - nothing was queued,
// so the admin has to ask again once the run in flight has finished.
const lockRunToast = (r, verb) => (r?.started
  ? toast(`${verb} groups one at a time, ${lockPaceSeconds(r)}s apart — this runs in the background`)
  : toast('A lockdown run is already in progress — try again once it has finished', true));

$('lock-now')?.addEventListener('click', async () => {
  if (!confirm('Lock ALL groups now? Only admins will be able to post until you unlock.\n\n'
    + 'Groups are locked one at a time with a pause between each so WhatsApp is not flooded, '
    + 'so this takes a few minutes to work through them all.')) return;
  // statusOnly: pressing the button is not a request to discard settings edits.
  try { lockRunToast(await api('POST', '/lockdown/lock'), 'Locking'); loadLockdown({ statusOnly: true }); }
  catch (err) { toast(err.message, true); }
});
$('unlock-now')?.addEventListener('click', async () => {
  try { lockRunToast(await api('POST', '/lockdown/unlock'), 'Unlocking'); loadLockdown({ statusOnly: true }); }
  catch (err) { toast(err.message, true); }
});
$('lock-save')?.addEventListener('click', async () => {
  const bad = badClockBoxes();
  if (bad.length) {
    $('lock-save-note').innerHTML = `<span style="color:var(--danger)">${esc(clockRefusal(bad))}</span>`;
    return;
  }
  $('lock-save-note').textContent = 'saving…';
  try {
    CONFIG = await api('PUT', '/config', { lockdown: collectLockdown() });
    $('lock-save-note').innerHTML = '<span style="color:var(--accent)">saved</span>';
    loadLockdown();
  } catch (err) { $('lock-save-note').innerHTML = `<span style="color:var(--danger)">${esc(err.message)}</span>`; }
});

function renderMxGroups() {
  const box = $('mx-groups');
  if (!box) return;
  if (!GROUPS.length) { box.innerHTML = '<div class="empty">No groups loaded.</div>'; return; }
  box.innerHTML = GROUPS.map((g) => `
    <label class="check"><input type="checkbox" class="mx-g" value="${esc(g.jid)}">
      <span>${esc(g.subject)} <span class="muted small">(${g.size})</span></span></label>`).join('');
}
function mxSelected() { return [...document.querySelectorAll('.mx-g:checked')].map((i) => i.value); }
$('mx-all')?.addEventListener('click', () => document.querySelectorAll('.mx-g').forEach((i) => (i.checked = true)));
$('mx-none')?.addEventListener('click', () => document.querySelectorAll('.mx-g').forEach((i) => (i.checked = false)));

async function mxAcross(action, verb) {
  const problem = numberProblem($('mx-num').value);
  if (problem) return toast(problem, true);
  const number = numberDigits($('mx-num').value);
  $('mx-num').value = fmtNumber(number);          // show it back the one way
  const groupJids = mxSelected();
  if (!groupJids.length) return toast('Select at least one group', true);
  if ((action === 'demote') && !confirm(`Remove admin from ${fmtNumber(number)} on ${groupJids.length} group(s)?`)) return;
  $('mx-note').textContent = `${verb}…`;
  try {
    const r = await api('POST', '/members/across', { number, groupJids, action });
    const okc = r.results.filter((x) => !x.error).length;
    $('mx-note').innerHTML = `<span style="color:var(--accent)">${verb} done on ${okc}/${r.results.length} group(s)</span>` +
      r.results.filter((x) => x.error).map((x) => `<br><span class="muted">${esc(x.subject)}: ${esc(x.error)}</span>`).join('');
  } catch (err) { $('mx-note').innerHTML = `<span style="color:var(--danger)">${esc(err.message)}</span>`; }
}
$('mx-add')?.addEventListener('click', () => mxAcross('add', 'Adding'));
$('mx-promote')?.addEventListener('click', () => mxAcross('promote', 'Promoting'));
$('mx-demote')?.addEventListener('click', () => mxAcross('demote', 'Demoting'));

$('mx-banall')?.addEventListener('click', async () => {
  const problem = numberProblem($('mx-num').value);
  if (problem) return toast(problem, true);
  const number = numberDigits($('mx-num').value);
  $('mx-num').value = fmtNumber(number);
  if (!confirm(`BAN ${fmtNumber(number)} from ALL groups and add to the banned list? This removes them everywhere.`)) return;
  $('mx-note').textContent = 'banning from all groups…';
  try {
    const r = await api('POST', '/members/ban-all', { number });
    const w = r.wiped || {};
    $('mx-note').innerHTML = `<span style="color:var(--accent)">removed from ${r.results.length} group(s) and added to the banned list</span>` +
      (w.deleted ? `<br><span class="muted small">🧹 deleted ${w.deleted} recent message(s)${w.failed ? ` — ${w.failed} were too old or the bot isn't admin there` : ''}</span>` : '');
    loadBanned();
  } catch (err) { $('mx-note').innerHTML = `<span style="color:var(--danger)">${esc(err.message)}</span>`; }
});

async function loadBanned() {
  const box = $('banned-list');
  if (!box) return;
  try {
    const list = await api('GET', '/banned');
    $('banned-count').textContent = list.length;
    box.innerHTML = list.length ? list.map((n) => `
      <div class="item compact">
        <div class="item-top">
          <span class="item-title">${esc(fmtNumber(n))}</span>
          <button class="btn tiny" onclick="unban('${esc(n)}')">Remove from list</button>
        </div>
      </div>`).join('') : '<div class="empty">No banned numbers.</div>';
  } catch { /* ignore */ }
}
window.unban = async (n) => { await api('DELETE', `/banned/${encodeURIComponent(n)}`); toast(`${fmtNumber(n)} removed from banned list`); loadBanned(); };
$('ban-add')?.addEventListener('click', async () => {
  const problem = numberProblem($('ban-add-num').value);
  if (problem) return toast(problem, true);
  const n = numberDigits($('ban-add-num').value);
  // banning locally only (no group removal) — just add to the list
  try {
    const cur = await api('GET', '/banned');
    if (!cur.includes(n)) { CONFIG = await api('PUT', '/config', { bannedNumbers: [...cur, n] }); }
    $('ban-add-num').value = ''; loadBanned();
  } catch (err) { toast(err.message, true); }
});

/* ------------------------ session countdown ------------------------ */
let sessionTimer = null;
let SESSION_EXPIRES_AT = null;

/**
 * Show how long is left before the panel signs you out.
 *
 * Without this the timeout is indistinguishable from a bug: you click
 * something, it fails, and the sign-in screen appears. Warns at five minutes
 * so there is time to finish, and signs you out on the dot rather than
 * leaving a dead page that only fails on the next click.
 */
function renderSessionBadge() {
  const el = $('session-left');
  if (!el) return;
  if (!SESSION_EXPIRES_AT) { el.className = 'pill hidden'; el.textContent = ''; return; }

  const leftMs = SESSION_EXPIRES_AT - Date.now();
  if (leftMs <= 0) { sessionExpired('Your session timed out. Sign in to continue.'); return; }

  const mins = Math.ceil(leftMs / 60_000);
  el.className = `pill ${mins <= 5 ? 'warn' : ''}`;
  el.textContent = mins <= 5 ? `signs out in ${Math.ceil(leftMs / 1000)}s` : `${fmtMins(mins)} left`;

  clearTimeout(sessionTimer);
  // Tick every second in the last five minutes, once a minute before that.
  sessionTimer = setTimeout(renderSessionBadge, mins <= 5 ? 1000 : 30_000);
}

async function refreshSessionBadge() {
  try {
    const st = await api('GET', '/auth/status');
    SESSION_EXPIRES_AT = st.sessionExpiresAt ?? null;
    renderSessionBadge();
  } catch { /* the api() helper already handles a lapsed session */ }
}

/* ------------------------- backup & restore ------------------------ */
let BK_PREVIEW = null;

async function loadBackup() {
  const box = $('bk-sections');
  if (!box || CURRENT_USER?.role !== 'superadmin') return;
  try {
    const r = await api('GET', '/backup/preview');
    BK_PREVIEW = r;
    box.innerHTML = r.sections.map((sec) => `
      <label class="check">
        <input type="checkbox" class="bk-sec" value="${esc(sec.key)}" checked ${sec.always ? 'disabled' : ''}>
        <span>${esc(sec.label)}
          <span class="muted small">${sec.files} file${sec.files === 1 ? '' : 's'}${sec.always ? ' · always included' : ''}</span>
          ${sec.sensitive ? '<span class="tag failed">sensitive</span>' : ''}
        </span>
      </label>`).join('')
      + (r.hasMasterKey ? '' : `<div class="verdict bad">No MASTER_KEY found on this machine — encrypted
         settings would not survive a restore. Check that .env exists next to the app.</div>`);
    $('bk-pass').placeholder = `at least ${r.minPassphrase} characters`;
  } catch (err) { box.innerHTML = `<div class="verdict bad">${esc(err.message)}</div>`; }
}

$('bk-create')?.addEventListener('click', async () => {
  const pass = $('bk-pass').value;
  const note = $('bk-note');
  const min = BK_PREVIEW?.minPassphrase ?? 12;
  if (pass !== $('bk-pass2').value) { note.innerHTML = '<span style="color:var(--danger)">The two passphrases do not match.</span>'; return; }
  if ((pass ?? '').length < min) { note.innerHTML = `<span style="color:var(--danger)">Use at least ${min} characters.</span>`; return; }

  const sections = [...document.querySelectorAll('.bk-sec:checked')].map((i) => i.value);
  note.textContent = 'building…';
  try {
    // Not through api(): the response is a file, not JSON.
    const res = await fetch('/api/backup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passphrase: pass, sections }),
    });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? res.statusText);

    const blob = await res.blob();
    const name = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') ?? '')?.[1]
      ?? 'whatsapp-bot-backup.wabak';
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);

    note.innerHTML = `<span style="color:var(--accent)">saved ${esc(name)} (${fmtBytes(blob.size)})</span>`;
    $('bk-pass').value = ''; $('bk-pass2').value = '';
  } catch (err) { note.innerHTML = `<span style="color:var(--danger)">${esc(err.message)}</span>`; }
});

/** POST a chosen file to one of the backup endpoints as raw bytes. */
async function bkSend(path, extraHeaders = {}) {
  const file = $('bk-file').files?.[0];
  if (!file) throw new Error('Choose a backup file first');
  const res = await fetch(`/api${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', ...extraHeaders },
    body: await file.arrayBuffer(),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error ?? res.statusText);
  return data;
}

/**
 * Describe an uploaded backup. Everything here comes from the file's PLAINTEXT
 * header, which anyone handing over a .wabak controls, so it is escaped even
 * though the server also filters it — this string goes into innerHTML.
 */
function bkDescribe(m) {
  return `made ${m.createdAt ? fmtDateTime(m.createdAt) : 'unknown'}`
    + ` · ${esc(m.fileCount ?? '?')} files · ${(m.sections ?? []).map(esc).join(', ')}`
    + (m.hasMasterKey ? '' : ' · <span style="color:var(--danger)">no master key</span>');
}

$('bk-check')?.addEventListener('click', async () => {
  const out = $('bk-preview');
  out.textContent = 'reading…';
  try {
    const m = await bkSend('/backup/inspect');
    out.innerHTML = `<span class="muted">${bkDescribe(m)}</span>`;
  } catch (err) { out.innerHTML = `<span style="color:var(--danger)">${esc(err.message)}</span>`; }
});

$('bk-restore')?.addEventListener('click', async () => {
  const out = $('bk-result');
  const pass = $('bk-rpass').value;
  if (!pass) { out.innerHTML = '<span style="color:var(--danger)">Enter the passphrase for this backup.</span>'; return; }

  // Dry run first, so the confirmation can say what is actually about to happen
  // rather than asking the operator to trust a filename.
  out.textContent = 'checking…';
  let plan;
  try {
    plan = await bkSend('/backup/restore', { 'x-backup-passphrase': pass, 'x-backup-dry-run': '1' });
  } catch (err) { out.innerHTML = `<span style="color:var(--danger)">${esc(err.message)}</span>`; return; }

  if (!confirm(`Restore ${plan.restored.length} file(s) from a backup made `
    + `${plan.manifest?.createdAt ? fmtDateTime(plan.manifest.createdAt) : 'at an unknown time'}?\n\n`
    + 'This replaces the settings, admin accounts and WhatsApp link on this machine. '
    + 'The current contents are copied aside first.\n\n'
    + 'The bot must be restarted afterwards.')) { out.textContent = ''; return; }

  out.textContent = 'restoring…';
  try {
    const r = await bkSend('/backup/restore', { 'x-backup-passphrase': pass });
    $('bk-rpass').value = '';
    out.innerHTML = `<div class="verdict good">Restored ${r.restored.length} file(s).</div>`
      + `<div class="muted small" style="margin-top:6px">`
      + (r.movedAside ? `Previous contents kept at <code>${esc(r.movedAside)}</code>.<br>` : '')
      + (r.masterKey ? 'MASTER_KEY written to .env.<br>' : '')
      + `<b>Restart the bot now</b> — settings were read into memory at startup and none of this is in effect until it comes back up.</div>`;
  } catch (err) { out.innerHTML = `<span style="color:var(--danger)">${esc(err.message)}</span>`; }
});

/* --------------------------- accounts / audit ---------------------- */
function applyUser() {
  const u = CURRENT_USER;
  $('who').textContent = u ? `${u.username}${u.role === 'superadmin' ? ' · super-admin' : ''}` : '';
  $('chpw-user').value = u?.username ?? '';   // which saved login a password change updates
  const isSuper = u?.role === 'superadmin';
  document.querySelectorAll('.superadmin-only').forEach((el) => el.classList.toggle('hidden', !isSuper));
}

/** Which admin's trail is open, so a reload does not collapse it. */
let ADMIN_OPEN = null;
let adminTrailReq = 0;
let SESSION_LIMITS = { defaultMinutes: 240, maxMinutes: 43200 };

/** "no timeout" / "45 min" / "4h 0m" — however it reads most plainly. */
function fmtMins(m) {
  if (!m) return 'no timeout';
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60), r = m % 60;
  return r ? `${h}h ${r}m` : `${h}h`;
}

async function loadAdmins() {
  const box = $('admins-list');
  if (!box) return;
  try {
    const r = await api('GET', '/admins');
    if (r.sessionLimits) SESSION_LIMITS = r.sessionLimits;
    const isSuper = CURRENT_USER?.role === 'superadmin';
    box.innerHTML = r.admins.map((a) => {
      const u = esc(a.username);
      const js = jsStr(a.username);
      const id = cssId(a.username);
      return `
      <div class="item compact clickable" onclick="adminToggle(${js})" title="Show what this admin has done">
        <div class="item-top">
          <span class="item-title">${u} ${a.role === 'superadmin' ? '<span class="tag done">super-admin</span>' : '<span class="tag">admin</span>'}</span>
          ${CURRENT_USER?.role === 'superadmin' ? `
            <span class="row gap" onclick="event.stopPropagation()">
              <button class="btn tiny" onclick="adminReset(${js})">Reset password</button>
              ${a.username !== CURRENT_USER.username ? `<button class="btn tiny danger" onclick="adminRemove(${js})">Remove</button>` : ''}
            </span>` : ''}
        </div>
        <div class="item-sub">${a.lastLogin ? 'last login ' + fmtDateTime(a.lastLogin) : 'never signed in'}
          · signed-in limit ${esc(fmtMins(a.sessionMinutes))}${a.sessionMinutesSet ? '' : ' <span class="muted">(default)</span>'}
        </div>
        ${isSuper ? `
        <div class="row gap wrap" style="margin-top:6px;align-items:center" onclick="event.stopPropagation()">
          <label class="muted small" style="margin:0">Sign-out after
            <input id="sm-${id}" type="number" min="0" max="${SESSION_LIMITS.maxMinutes}" value="${a.sessionMinutes}"
                   style="width:90px;margin:0 6px" title="Minutes. 0 = no timeout (super-admins only).">
            minutes
          </label>
          <button class="btn tiny" onclick="adminSetSession(${js})">Save</button>
          ${a.role === 'superadmin' ? '<span class="muted small">0 = never</span>'
            : `<span class="muted small">min 1 · default ${SESSION_LIMITS.defaultMinutes}</span>`}
          <span id="sm-note-${id}" class="muted small"></span>
        </div>` : ''}
        <div class="admin-trail" id="trail-${cssId(a.username)}" style="display:none"
             onclick="event.stopPropagation()"></div>
      </div>`;
    }).join('');
    // Re-open whatever was open before this reload.
    if (ADMIN_OPEN && r.admins.some((a) => a.username === ADMIN_OPEN)) {
      const who = ADMIN_OPEN; ADMIN_OPEN = null; adminToggle(who);
    } else {
      ADMIN_OPEN = null;
    }
  } catch { /* non-super admins can still see their own via /admins */ }
}

/** Open (or close) one admin's audit trail underneath their row. */
window.adminToggle = async (username) => {
  const el = $(`trail-${cssId(username)}`);
  if (!el) return;
  if (ADMIN_OPEN === username) {           // clicking the open one closes it
    el.style.display = 'none';
    el.innerHTML = '';
    ADMIN_OPEN = null;
    return;
  }
  // Only one open at a time - two trails side by side is just the Logs tab.
  if (ADMIN_OPEN) {
    const prev = $(`trail-${cssId(ADMIN_OPEN)}`);
    if (prev) { prev.style.display = 'none'; prev.innerHTML = ''; }
  }
  ADMIN_OPEN = username;
  el.style.display = '';
  el.innerHTML = '<div class="muted small">loading…</div>';
  const mine = ++adminTrailReq;
  try {
    const r = await api('GET', `/admins/${encodeURIComponent(username)}/audit?limit=25`);
    // Toggling the same admin twice starts two fetches at one element; only
    // the newest may render, and only while that admin is still the open one.
    if (mine !== adminTrailReq || ADMIN_OPEN !== username) return;
    const busiest = r.summary.categories.filter((c) => c.count).sort((a, b) => b.count - a.count);
    el.innerHTML = `
      <div class="row gap wrap" style="justify-content:space-between;align-items:baseline">
        <span class="muted small">
          ${r.summary.total} action${r.summary.total === 1 ? '' : 's'} on record${r.summary.lastAt ? ` · last ${fmtDateTime(r.summary.lastAt)}` : ''}
        </span>
        ${r.summary.total ? `<button class="btn tiny" onclick="event.stopPropagation();auditShowUser(${jsStr(username)})">Open in Logs →</button>` : ''}
      </div>
      ${busiest.length ? `<div class="chips" style="margin:8px 0">${busiest
        .map((c) => `<button class="empty-cat" style="cursor:default">${esc(c.icon)} ${esc(c.label)}<span class="n">${c.count}</span></button>`)
        .join('')}</div>` : ''}
      ${r.events.length
        ? r.events.map((e) => `
            <div class="trail-row">
              <span>${esc((AUDIT_CAT_LABELS[e.category] ?? { icon: '•' }).icon)} ${esc(e.action)}</span>
              <span class="trail-when">${fmtDateTime(e.ts)}</span>
            </div>`).join('')
        : '<div class="empty">This admin has not done anything yet.</div>'}`;
  } catch (err) {
    if (mine === adminTrailReq) el.innerHTML = `<div class="verdict bad">${esc(err.message)}</div>`;
  }
};

$('na-add')?.addEventListener('click', async () => {
  const username = $('na-user').value.trim(), password = $('na-pass').value, role = $('na-role').value;
  const mins = $('na-mins').value.trim();
  $('na-note').textContent = 'adding…';
  try {
    await api('POST', '/admins', { username, password, role, sessionMinutes: mins === '' ? null : Number(mins) });
    $('na-user').value = ''; $('na-pass').value = ''; $('na-mins').value = '';
    $('na-note').innerHTML = '<span style="color:var(--accent)">added</span>';
    loadAdmins();
  } catch (err) { $('na-note').innerHTML = `<span style="color:var(--danger)">${esc(err.message)}</span>`; }
});
window.adminRemove = async (u) => {
  if (!confirm(`Remove admin "${u}"? They will no longer be able to sign in.`)) return;
  try { await api('DELETE', `/admins/${encodeURIComponent(u)}`); toast(`Removed ${u}`); loadAdmins(); }
  catch (err) { toast(err.message, true); }
};
/** Set how long one account may stay signed in. Super-admin only. */
window.adminSetSession = async (u) => {
  const id = cssId(u);
  const note = $(`sm-note-${id}`);
  const minutes = Number($(`sm-${id}`).value);
  note.textContent = 'saving…';
  try {
    const r = await api('POST', `/admins/${encodeURIComponent(u)}/session`, { minutes });
    // The reload re-renders the row, so confirm AFTER it - writing the note
    // first would show it for a moment and then throw the element away.
    await loadAdmins();
    const fresh = $(`sm-note-${id}`);
    if (fresh) fresh.innerHTML = `<span style="color:var(--accent)">saved · ${esc(fmtMins(r.minutes))}</span>`;
    // Changing your own cap changes when you get signed out.
    if (u === CURRENT_USER?.username) refreshSessionBadge();
  } catch (err) { note.innerHTML = `<span style="color:var(--danger)">${esc(err.message)}</span>`; }
};

window.adminReset = async (u) => {
  const pw = prompt(`New password for "${u}" (8+ chars):`);
  if (!pw) return;
  try { await api('POST', `/admins/${encodeURIComponent(u)}/reset`, { password: pw }); toast(`Password reset for ${u}`); }
  catch (err) { toast(err.message, true); }
};

/* The audit log's current filter. `category` is a key from core/audit.js. */
const AUDIT_FILTER = { category: 'all', user: '', search: '', order: 'newest' };
let auditSearchTimer = null;

/** One audit entry, shared by the log list and an admin's own trail. */
function auditRow(e) {
  const cat = AUDIT_CAT_LABELS[e.category] ?? { icon: '•', label: 'Other' };
  return `
    <div class="item compact">
      <div class="item-top">
        <span class="item-title">${esc(e.user)} <span class="muted">${e.role === 'superadmin' ? '(super)' : ''}</span></span>
        <span class="muted small">${fmtDateTime(e.ts)}</span>
      </div>
      <div class="item-sub"><span title="${esc(cat.label)}">${esc(cat.icon)}</span> ${esc(e.action)}${e.detail && e.detail !== e.action ? ` · ${esc(e.detail)}` : ''}</div>
    </div>`;
}

/** Filled from the server's summary so the two never drift apart. */
let AUDIT_CAT_LABELS = {};

function renderAuditChips(summary) {
  const box = $('audit-cats');
  if (!box || !summary) return;
  AUDIT_CAT_LABELS = Object.fromEntries(summary.categories.map((c) => [c.key, c]));
  // jsStr, not esc: this is a JS string literal inside an HTML attribute, and
  // category keys are derived from request paths now rather than a fixed list.
  const chip = (key, label, icon, count, always) => (count || always
    ? `<button class="${AUDIT_FILTER.category === key ? 'on' : ''}${count ? '' : ' empty-cat'}"
         onclick="auditFilterBy(${jsStr(key)})">${esc(icon)} ${esc(label)}<span class="n">${count}</span></button>`
    : '');
  box.innerHTML = [
    chip('all', 'Everything', '📜', summary.total, true),
    // Only offer a kind of action that has actually happened - a wall of
    // zero-count chips is noise, not a filter. The one exception is the
    // category currently selected, which must stay visible to be unselected.
    ...summary.categories.map((c) => chip(c.key, c.label, c.icon, c.count, AUDIT_FILTER.category === c.key)),
  ].join('');
}

function renderAuditUsers(summary) {
  const sel = $('audit-user');
  if (!sel || !summary) return;
  const want = AUDIT_FILTER.user;
  // The scheduler files its own events under "lockdown:schedule". Those are
  // not people, so they go in their own group rather than being offered as
  // admins to filter by.
  const people = summary.users.filter((u) => !u.system);
  const system = summary.users.filter((u) => u.system);
  const opt = (u) => `<option value="${esc(u.user)}"${u.user === want ? ' selected' : ''}>${esc(u.user)} (${u.count})</option>`;
  // A selected admin with nothing on record is not in `users`; keep an option
  // for them or the select silently blanks and reads as "all admins".
  const missing = want && !summary.users.some((u) => u.user === want)
    ? `<option value="${esc(want)}" selected>${esc(want)} (0)</option>` : '';

  sel.innerHTML = `<option value="">all admins (${summary.total})</option>`
    + missing
    + (people.length ? `<optgroup label="admins">${people.map(opt).join('')}</optgroup>` : '')
    + (system.length ? `<optgroup label="automatic">${system.map(opt).join('')}</optgroup>` : '');
  sel.value = want;
}

let auditReq = 0;

async function loadAudit() {
  const box = $('audit-list');
  if (!box) return;
  // Every control funnels through here, so a slow earlier response could land
  // after a newer one and put the wrong list on screen. Only the newest
  // request is allowed to render.
  const mine = ++auditReq;
  try {
    const qs = new URLSearchParams({
      category: AUDIT_FILTER.category,
      user: AUDIT_FILTER.user,
      search: AUDIT_FILTER.search,
      order: AUDIT_FILTER.order,
      limit: '200',
    });
    const r = await api('GET', `/audit?${qs}`);
    if (mine !== auditReq) return;          // a newer filter already won
    renderAuditChips(r.summary);
    renderAuditUsers(r.summary);

    // Say plainly how much of the log is on screen: how many matched, how many
    // exist, and whether the page was truncated. "2 actions" on its own reads
    // like the whole log is two actions long.
    const filtered = AUDIT_FILTER.category !== 'all' || !!AUDIT_FILTER.user || !!AUDIT_FILTER.search;
    const whole = r.summary?.total ?? r.total;
    const n = (x) => `${x} action${x === 1 ? '' : 's'}`;
    $('audit-count').textContent = !whole ? ''
      : r.shown < r.total ? `showing ${r.shown} of ${n(r.total)}${filtered ? ` matching, out of ${whole}` : ''}`
      : filtered ? `${r.total} of ${n(whole)} match this filter`
      : n(whole);
    box.innerHTML = r.events.length
      ? r.events.map(auditRow).join('')
      : `<div class="empty">${filtered ? 'No actions match this filter.' : 'No actions recorded yet.'}</div>`;
  } catch (err) {
    if (mine === auditReq) box.innerHTML = `<div class="verdict bad">${esc(err.message)}</div>`;
  }
}

window.auditFilterBy = (key) => {
  AUDIT_FILTER.category = AUDIT_FILTER.category === key ? 'all' : key;
  loadAudit();
};
/** Jump to the Logs tab already filtered to one admin. */
window.auditShowUser = (user) => {
  AUDIT_FILTER.user = user;
  AUDIT_FILTER.category = 'all';
  AUDIT_FILTER.search = '';
  if ($('audit-search')) $('audit-search').value = '';
  goTab('logs');
  loadAudit();
};

$('btn-audit-refresh')?.addEventListener('click', loadAudit);
$('audit-user')?.addEventListener('change', (ev) => { AUDIT_FILTER.user = ev.target.value; loadAudit(); });
$('audit-order')?.addEventListener('change', (ev) => { AUDIT_FILTER.order = ev.target.value; loadAudit(); });
$('audit-search')?.addEventListener('input', (ev) => {
  AUDIT_FILTER.search = ev.target.value;
  clearTimeout(auditSearchTimer);
  auditSearchTimer = setTimeout(loadAudit, 250);
});
$('btn-audit-clear')?.addEventListener('click', async () => {
  await api('DELETE', '/audit'); loadAudit(); toast('Audit log cleared');
});

/* --------------------------- groups admin -------------------------- */
let gaCurrent = null;   // jid of the group being edited

function renderGroupsList() {
  const box = $('ga-list');
  if (!GROUPS.length) { box.innerHTML = '<div class="empty">No groups loaded. Connect WhatsApp, then Refresh.</div>'; return; }
  box.innerHTML = GROUPS.map((g) => `
    <div class="item">
      <div class="item-top">
        <span class="item-title">${esc(g.subject)} <span class="muted small">(${g.size})</span></span>
        <button class="btn small" onclick="gaOpen('${esc(g.jid)}','${esc(g.subject)}')">Manage</button>
      </div>
      <div class="gjid">${esc(g.jid)}</div>
    </div>`).join('');
}

window.gaOpen = async (jid, name) => {
  gaCurrent = jid;
  $('ga-detail').classList.remove('hidden');
  $('ga-name').textContent = name;
  $('ga-subject').value = name;
  $('ga-desc').value = ''; $('ga-members').innerHTML = '<div class="empty">Loading…</div>';
  $('ga-desc-note').textContent = ''; $('ga-add-note').textContent = '';
  $('ga-subject-note').textContent = '';
  $('ga-detail').scrollIntoView({ behavior: 'smooth' });
  try {
    const d = await api('GET', `/groups/${encodeURIComponent(jid)}/details`);
    $('ga-desc').value = d.desc || '';
    $('ga-count').textContent = d.members.length;
    $('ga-adminwarn').innerHTML = d.botIsAdmin
      ? '<span style="color:var(--accent)">✓ the bot is an admin here — edits and member actions will work</span>'
      : '<span style="color:var(--warn)">⚠ the bot is NOT an admin here — description/member changes will be rejected by WhatsApp</span>';
    renderMembers(d.members);
  } catch (err) {
    $('ga-members').innerHTML = `<div class="verdict bad">${esc(err.message)}</div>`;
  }
};

function renderMembers(members) {
  window._gaMembers = members;
  const q = $('ga-member-filter').value.toLowerCase();
  // Searching by number works whether or not the '+' was typed - but only
  // when the query is actually a number, not a name that happens to have a
  // digit in it.
  const qDigits = searchDigits(q);
  const shown = members.filter((m) => !q
    || (qDigits && (m.number || '').includes(qDigits))
    || (m.id || '').toLowerCase().includes(q));
  const box = $('ga-members');
  // Is the group being managed the announcements group? If so, offer a
  // per-member tag mute so specific people opt out of being @-pinged.
  const announceJid = CONFIG?.announce?.group ?? '';
  const isAnnounceGroup = gaCurrent && gaCurrent === announceJid;
  const muted = new Set((CONFIG?.announce?.noTag ?? []).map(numberDigits));

  box.innerHTML = shown.map((m) => {
    const label = m.number ? esc(fmtNumber(m.number)) : `<span class="muted">${esc(m.id)}</span>`;
    const badge = m.admin === 'superadmin' ? '<span class="tag done">owner</span>'
                : m.admin === 'admin' ? '<span class="tag done">admin</span>' : '';
    const who = m.number || m.id;
    const isMuted = m.number && muted.has(m.number);
    const tagBtn = (isAnnounceGroup && m.number)
      ? (isMuted
          ? `<button class="btn tiny" onclick="gaTag('${esc(m.number)}',false)">🔔 Tag again</button>`
          : `<button class="btn tiny warn" onclick="gaTag('${esc(m.number)}',true)">🔕 Don't tag</button>`)
      : '';
    return `
      <div class="item">
        <div class="item-top">
          <span class="item-title">${label} ${badge} ${isMuted ? '<span class="tag">not tagged</span>' : ''}</span>
        </div>
        <div class="row gap wrap" style="margin-top:8px">
          ${tagBtn}
          ${m.admin
            ? `<button class="btn tiny" onclick="gaAct('demote','${esc(who)}')">Remove admin</button>`
            : `<button class="btn tiny" onclick="gaAct('promote','${esc(who)}')">Make admin</button>`}
          <button class="btn tiny danger" onclick="gaAct('remove','${esc(who)}')">Remove from group</button>
        </div>
      </div>`;
  }).join('') || '<div class="empty">No members match.</div>';
}

window.gaTag = async (number, muted) => {
  try {
    const r = await api('POST', '/notify/no-tag', { number, muted });
    // keep the local config in sync so the toggle reflects immediately
    if (CONFIG?.announce) CONFIG.announce.noTag = r.noTag;
    if ($('f-ann-notag')) $('f-ann-notag').value = (r.noTag ?? []).map(fmtNumber).filter(Boolean).join('\n');
    toast(muted ? `${fmtNumber(number)} will no longer be tagged` : `${fmtNumber(number)} will be tagged again`);
    renderMembers(window._gaMembers || []);
  } catch (err) { toast(err.message, true); }
};

window.gaAct = async (action, who) => {
  const verb = { remove:'remove', promote:'make admin', demote:'remove admin from' }[action];
  if ((action === 'remove' || action === 'demote') &&
      !confirm(`Really ${verb} ${who}? This affects a real person in the group.`)) return;
  try {
    const r = await api('POST', `/groups/${encodeURIComponent(gaCurrent)}/participants`, { action, numbers: [who] });
    const st = r.results?.[0]?.status;
    toast(st && st !== '200' ? `WhatsApp said: ${st}` : `Done: ${verb} ${who}`);
    gaOpen(gaCurrent, $('ga-name').textContent);   // reload
  } catch (err) { toast(err.message, true); }
};

$('ga-close').addEventListener('click', () => { $('ga-detail').classList.add('hidden'); gaCurrent = null; });
$('ga-member-filter').addEventListener('input', () => renderMembers(window._gaMembers || []));

$('ga-subject-save').addEventListener('click', async () => {
  const subject = $('ga-subject').value.trim();
  if (!subject) { $('ga-subject-note').innerHTML = '<span style="color:var(--danger)">a group must have a name</span>'; return; }
  $('ga-subject-note').textContent = 'renaming…';
  try {
    await api('PUT', `/groups/${encodeURIComponent(gaCurrent)}/subject`, { subject });
    $('ga-subject-note').innerHTML = '<span style="color:var(--accent)">renamed</span>';
    $('ga-name').textContent = subject;
    // Keep the cached list (and every picker built from it) in step.
    const g = GROUPS.find((x) => x.jid === gaCurrent);
    if (g) { g.subject = subject; renderGroups(); }
    toast('Group renamed');
  } catch (err) {
    $('ga-subject-note').innerHTML = `<span style="color:var(--danger)">${esc(err.message)}</span>`;
  }
});

$('ga-desc-save').addEventListener('click', async () => {
  $('ga-desc-note').textContent = 'saving…';
  try {
    await api('PUT', `/groups/${encodeURIComponent(gaCurrent)}/description`, { description: $('ga-desc').value });
    $('ga-desc-note').innerHTML = '<span style="color:var(--accent)">saved</span>';
    toast('Description updated');
  } catch (err) {
    $('ga-desc-note').innerHTML = `<span style="color:var(--danger)">${esc(err.message)}</span>`;
  }
});

$('ga-add-btn').addEventListener('click', async () => {
  const problem = numberProblem($('ga-add-num').value);
  if (problem) { $('ga-add-note').innerHTML = `<span style="color:var(--danger)">${esc(problem)}</span>`; return; }
  const num = numberDigits($('ga-add-num').value);
  $('ga-add-num').value = fmtNumber(num);
  $('ga-add-note').textContent = 'adding…';
  try {
    const r = await api('POST', `/groups/${encodeURIComponent(gaCurrent)}/participants`, { action: 'add', numbers: [num] });
    const st = r.results?.[0]?.status;
    $('ga-add-note').innerHTML = st && st !== '200'
      ? `<span style="color:var(--warn)">WhatsApp returned ${esc(st)} (they may need to be invited, or privacy settings block it)</span>`
      : '<span style="color:var(--accent)">added</span>';
    $('ga-add-num').value = '';
    if (!st || st === '200') gaOpen(gaCurrent, $('ga-name').textContent);
  } catch (err) {
    $('ga-add-note').innerHTML = `<span style="color:var(--danger)">${esc(err.message)}</span>`;
  }
});

async function loadGroupActivity() {
  const box = $('ga-activity');
  if (!box) return;
  try {
    const evs = await api('GET', '/group-activity');
    if (!evs.length) { box.innerHTML = '<div class="empty">No activity recorded yet.</div>'; return; }
    const verb = { add:'joined/added', remove:'left/removed', promote:'promoted to admin', demote:'demoted', 'join-request':'requested to join' };
    box.innerHTML = evs.map((e) => {
      const tgt = (e.targets || []).map((t) => fmtNumber(t.number) || t.jid).filter(Boolean).join(', ');
      const by = e.actorNumber ? ` · by ${fmtNumber(e.actorNumber)}` : '';
      return `
        <div class="item compact">
          <div class="item-top">
            <span class="item-title">${esc(verb[e.action] || e.action)}: ${esc(tgt || '?')}</span>
            <span class="muted small">${fmtDateTime(e.ts)}</span>
          </div>
          <div class="item-sub">${esc(e.groupName)}${by}</div>
        </div>`;
    }).join('');
  } catch (err) { box.innerHTML = `<div class="verdict bad">${esc(err.message)}</div>`; }
}

$('btn-ga-refresh').addEventListener('click', async () => {
  try { GROUPS = unwrapGroups(await api('GET', '/wa/groups?refresh=1')); } catch {}
  renderGroupsList();
});
$('btn-ga-activity-refresh').addEventListener('click', loadGroupActivity);
$('btn-ga-activity-clear').addEventListener('click', async () => {
  await api('DELETE', '/group-activity'); loadGroupActivity(); toast('Activity cleared');
});

/* ------------------------------ SSE -------------------------------- */
let eventSource = null;
function connectEvents() {
  // Re-entering the app after a re-login must not leave the previous stream
  // open, or every update arrives twice.
  if (eventSource) { try { eventSource.close(); } catch {} }
  const es = new EventSource('/events');
  eventSource = es;
  es.addEventListener('status', (e) => renderStatus(JSON.parse(e.data)));
  es.addEventListener('queue', (e) => renderQueue(JSON.parse(e.data)));
  es.addEventListener('groups', (e) => { GROUPS = unwrapGroups(JSON.parse(e.data)); renderGroups(); });
  es.addEventListener('groupevent', () => loadGroupActivity());
  es.addEventListener('log', (e) => {
    logLines.push(JSON.parse(e.data));
    if (logLines.length > 600) logLines.shift();
    renderLog();
  });
  es.onerror = () => { /* EventSource retries on its own */ };
}

/* ----------------------------- helpers ----------------------------- */
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/**
 * A value as a quoted JS string literal safe to sit inside an inline
 * onclick="..." attribute. Two encodings, in this order: JSON.stringify makes
 * it a valid JS literal, esc then makes it survive the HTML attribute.
 * Interpolating a bare value into a handler is how a name with an apostrophe
 * breaks the page (or worse).
 */
function jsStr(v) {
  return esc(JSON.stringify(String(v ?? '')));
}

/**
 * A username as a DOM id fragment. Injective on purpose - mapping every odd
 * character to '_' would collide "a.b" with "a_b", and two admins would then
 * share one panel.
 */
function cssId(v) {
  return String(v ?? '').replace(/[^a-zA-Z0-9-]/g, (c) => `_${c.charCodeAt(0)}_`);
}
function fmtDur(sec) {
  const d = Math.floor(sec / 86400), h = Math.floor(sec % 86400 / 3600), m = Math.floor(sec % 3600 / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
}

boot().catch((err) => {
  document.body.innerHTML = `<pre style="padding:24px;color:#f0553c">Failed to start: ${esc(err.message)}</pre>`;
});

/* ----------------------- members roster (all groups) ---------------- */
let ROSTER = [];
let ROSTER_SHOWN = 100;

const fmtWhen = (ts) => {
  if (!ts) return '—';
  const d = new Date(ts);
  const days = Math.floor((Date.now() - ts) / 86400000);
  if (days === 0) return `today ${fmtTime(d)}`;
  if (days === 1) return 'yesterday';
  if (days < 30) return `${days} days ago`;
  return fmtDate(d);
};

const memberLabel = (m) =>
  m.name || fmtNumber(m.number) || (m.id || '').split('@')[0];

async function loadMembersRoster() {
  const box = $('mr-list');
  if (!box) return;
  try {
    const d = await api('GET', '/members');
    ROSTER = d.members || [];
    $('mr-count').textContent = ROSTER.length;
    renderRoster();
  } catch (err) {
    box.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
  }
}

function renderRoster() {
  const box = $('mr-list');
  if (!box) return;
  const q = ($('mr-filter').value || '').toLowerCase().trim();
  const sort = $('mr-sort').value;

  // A number matches however it was typed: with the '+', without it, or with
  // the spaces and dashes somebody pasted in from their contacts. A query
  // with letters in it is a name or a group, not a number.
  const qDigits = searchDigits(q);
  let list = ROSTER.filter((m) => !q
    || memberLabel(m).toLowerCase().includes(q)
    || (qDigits && (m.number || '').includes(qDigits))
    || (m.id || '').toLowerCase().includes(q)
    || m.groups.some((g) => g.subject.toLowerCase().includes(q)));

  const cmp = {
    active: (a, b) => b.msgCount - a.msgCount || b.groupCount - a.groupCount,
    groups: (a, b) => b.groupCount - a.groupCount || b.msgCount - a.msgCount,
    admin: (a, b) => b.adminCount - a.adminCount || b.groupCount - a.groupCount,
    recent: (a, b) => (b.lastSeen || 0) - (a.lastSeen || 0),
    name: (a, b) => memberLabel(a).localeCompare(memberLabel(b)),
  }[sort] || ((a, b) => b.msgCount - a.msgCount);
  list = [...list].sort(cmp);

  const shown = list.slice(0, ROSTER_SHOWN);
  box.innerHTML = shown.length ? shown.map((m) => `
    <div class="item compact member-row" onclick="openMember('${esc(m.key)}')" style="cursor:pointer">
      <div class="item-top">
        <span class="item-title">${esc(memberLabel(m))}${m.adminCount ? ` <span class="pill ok">admin ×${m.adminCount}</span>` : ''}</span>
        <span class="muted small">${m.msgCount} msg${m.msgCount === 1 ? '' : 's'}</span>
      </div>
      <div class="item-sub">
        ${m.groupCount} group${m.groupCount === 1 ? '' : 's'}
        ${m.number ? ` · ${esc(fmtNumber(m.number))}` : ' · no phone number visible'}
        ${m.lastSeen ? ` · last seen ${esc(fmtWhen(m.lastSeen))}` : ''}
      </div>
    </div>`).join('') : '<div class="empty">Nobody matches that search.</div>';

  $('mr-more').innerHTML = list.length > ROSTER_SHOWN
    ? `<button class="btn small" onclick="moreRoster()">Show ${Math.min(100, list.length - ROSTER_SHOWN)} more (${list.length - ROSTER_SHOWN} hidden)</button>`
    : '';
}

window.moreRoster = () => { ROSTER_SHOWN += 100; renderRoster(); };

window.openMember = async (key) => {
  const box = $('mr-detail');
  box.classList.remove('hidden');
  box.innerHTML = '<div class="empty">Loading…</div>';
  box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  try {
    const d = await api('GET', `/members/${encodeURIComponent(key)}/detail`);
    const admin = d.groups.filter((g) => g.admin);
    const plain = d.groups.filter((g) => !g.admin);
    const per = d.perGroup || {};

    const groupLine = (g) => {
      const a = per[g.jid];
      return `<div class="item-sub">• ${esc(g.subject)}${g.admin ? ` <span class="pill ok">${esc(g.admin)}</span>` : ''}${a ? ` <span class="muted">— ${a.count} msg${a.count === 1 ? '' : 's'}, last ${esc(fmtWhen(a.lastSeen))}</span>` : ''}</div>`;
    };

    const timeline = (d.timeline || []).length
      ? d.timeline.map((t) => `<div class="item-sub">${esc(fmtDateTime(t.ts))} — <b>${esc(t.action)}</b> in ${esc(t.groupName)}${t.by ? ` <span class="muted">by ${esc(t.by)}</span>` : ''}</div>`).join('')
      : '<div class="item-sub muted">No join/leave events recorded — they were already in these groups before the bot started watching. WhatsApp doesn\'t expose historical join dates.</div>';

    box.innerHTML = `
      <div class="card" style="margin-bottom:14px;border:1px solid var(--accent)">
        <div class="row gap" style="justify-content:space-between;align-items:flex-start">
          <div>
            <h3 style="margin:0">${esc(memberLabel(d))}</h3>
            <div class="muted small">${d.number ? esc(fmtNumber(d.number)) : 'no phone number visible (LID-only)'}${d.banned ? ' · <span class="pill bad">banned</span>' : ''}${d.noTag ? ' · <span class="pill warn">never tagged</span>' : ''}</div>
          </div>
          <button class="btn tiny" onclick="closeMember()">✕ close</button>
        </div>

        <div class="row gap wrap" style="margin:12px 0">
          <span class="pill">${d.groupCount} group${d.groupCount === 1 ? '' : 's'}</span>
          <span class="pill ${d.adminCount ? 'ok' : ''}">${d.adminCount} admin role${d.adminCount === 1 ? '' : 's'}</span>
          <span class="pill">${d.msgCount} message${d.msgCount === 1 ? '' : 's'}</span>
          <span class="pill">first seen ${esc(fmtWhen(d.firstSeen))}</span>
          <span class="pill">last seen ${esc(fmtWhen(d.lastSeen))}</span>
        </div>

        ${admin.length ? `<h4 style="margin:10px 0 4px">Admin in ${admin.length} group${admin.length === 1 ? '' : 's'}</h4>${admin.map(groupLine).join('')}` : ''}
        <h4 style="margin:12px 0 4px">Member of ${plain.length} other group${plain.length === 1 ? '' : 's'}</h4>
        ${plain.map(groupLine).join('') || '<div class="item-sub muted">none</div>'}

        <h4 style="margin:14px 0 4px">How they joined / left</h4>
        ${timeline}

        ${memberAuditHtml(d.audit)}
        ${memberMessagesHtml(d.archive)}

        <div class="row gap wrap" style="margin-top:14px">
          <button class="btn tiny" onclick="useMemberNumber('${esc(d.number || '')}')">Use this number below ↓</button>
        </div>
      </div>`;
  } catch (err) {
    box.innerHTML = `<div class="verdict bad">${esc(err.message)}</div>`;
  }
};

/* ----------------------------- audits ------------------------------ */
const LINKS_TIER_LABEL = {
  clear: 'Clear',
  likely: 'Likely',
  weak: 'Weak',
  member: 'Only a member',
};
const LINKS_TIER_HINT = {
  clear: 'asked for files in the links group too',
  likely: 'wrote there two or more times',
  weak: 'wrote there once',
  member: 'never wrote there',
};
let LINKS_RUN = null;

function renderLinksGroups(r) {
  const chosen = new Set(r.configured ? r.chosen : []);
  const auto = new Set(r.configured ? [] : r.chosen);
  $('la-groups').innerHTML = (r.groups || []).length
    ? r.groups.map((g) => `<label class="check"><input type="checkbox" class="la-g" value="${esc(g.jid)}"${chosen.has(g.jid) ? ' checked' : ''}> ${esc(g.subject)}${auto.has(g.jid) ? ' <span class="pill">picked by name</span>' : ''}</label>`).join('')
    : '<div class="empty">No groups loaded.</div>';
}

function renderLinksRun(r) {
  const s = r.summary || {};
  $('la-summary').innerHTML = r.chosen.length
    ? ['clear', 'likely', 'weak', 'member'].map((t) => `<span class="pill" title="${esc(LINKS_TIER_HINT[t])}">${esc(LINKS_TIER_LABEL[t])}: ${s[t] || 0}</span>`).join('')
    : '<div class="verdict warn">No links group found. Tick one above and save.</div>';
  $('la-list').innerHTML = r.people.length
    ? r.people.map((p, i) => `
      <details class="item">
        <summary><span class="pill ${p.tier === 'clear' ? 'bad' : p.tier === 'member' ? '' : 'warn'}">${esc(LINKS_TIER_LABEL[p.tier])}</span>
          <b>${esc(fmtNumber(p.number) || p.id || '')}</b> <span class="muted">${p.files} file${p.files === 1 ? '' : 's'}, ${p.linksMessages} message${p.linksMessages === 1 ? '' : 's'} in the links group</span></summary>
        <div class="item-sub">${esc(p.why)}</div>
        <div class="item-sub muted">In: ${esc(p.groups.map((g) => g.subject).join(', '))}</div>
        <div class="row gap" style="margin-top:6px"><button class="btn tiny" onclick="openLinksMember(${i})">Open member card</button></div>
      </details>`).join('')
    : (r.chosen.length ? '<div class="empty">Nobody in the links group has had files sent elsewhere.</div>' : '');
}

async function runLinks() {
  $('la-list').innerHTML = '<div class="empty">Working…</div>';
  try {
    LINKS_RUN = await api('GET', '/audits/links');
    renderLinksGroups(LINKS_RUN);
    renderLinksRun(LINKS_RUN);
  } catch (err) {
    $('la-list').innerHTML = `<div class="verdict bad">${esc(err.message)}</div>`;
  }
}

window.openLinksMember = (i) => {
  const p = LINKS_RUN?.people?.[i];
  if (!p) return;
  goTab('members');
  openMember(p.key);
};

$('la-run').addEventListener('click', runLinks);
$('la-save').addEventListener('click', async () => {
  const groups = [...document.querySelectorAll('.la-g:checked')].map((c) => c.value);
  try {
    await api('PUT', '/audits/links/groups', { groups });
    toast(groups.length ? `${groups.length} links group${groups.length === 1 ? '' : 's'} saved` : 'Cleared, groups are picked by name');
    runLinks();
  } catch (err) { toast(err.message, true); }
});

async function loadArchiveStatus() {
  try {
    const r = await api('GET', '/archive/status');
    const a = r.archive;
    const b = r.backup;
    const lines = [];
    if (a) {
      lines.push(`<div class="item-sub"><b>On this machine:</b> ${a.files} hour file${a.files === 1 ? '' : 's'}, ${esc(fmtBytes(a.bytes))}${a.oldest ? `, from ${esc(a.oldest)} to ${esc(a.newest)} UTC` : ''}. ${a.written} record${a.written === 1 ? '' : 's'} written since start${a.errors ? `, <span class="pill bad">${a.errors} failed</span>` : ''}.</div>`);
    } else {
      lines.push('<div class="item-sub muted">The archive is not running.</div>');
    }
    if (b) {
      if (!b.enabled) {
        lines.push('<div class="verdict bad">Not backed up: BACKUP_PASSPHRASE is missing from .env, so the archive stays on this machine only.</div>');
      } else {
        lines.push(`<div class="item-sub"><b>Backup:</b> ${b.onBranch} hour${b.onBranch === 1 ? '' : 's'} on the <code>${esc(b.branch)}</code> branch${b.pending ? `, ${b.pending} waiting` : ''}. Last good push ${esc(b.lastOkAt ? fmtDateTime(b.lastOkAt) : 'never')}${b.nextRunAt ? `, next ${esc(fmtDateTime(b.nextRunAt))}` : ''}.</div>`);
        if (b.lastError) lines.push(`<div class="verdict bad">${esc(b.lastError)}</div>`);
      }
    }
    $('ar-status').innerHTML = lines.join('');
  } catch (err) {
    $('ar-status').innerHTML = `<div class="verdict bad">${esc(err.message)}</div>`;
  }
}

function archiveLine(r) {
  const names = Object.fromEntries((GROUPS || []).map((g) => [g.jid, g.subject]));
  const where = r.chat ? (names[r.chat] || (r.chat.endsWith('@g.us') ? 'a group' : 'direct message')) : '';
  const who = fmtNumber(r.number) || r.pushName || r.from || '';
  let what = '';
  if (r.kind === 'message') what = r.mode === 'r' ? `reacted ${r.reaction || ''}` : r.mode === 'e' ? `edited to: ${r.edit || ''}` : (r.text || `[${r.type || 'message'}]`);
  else if (r.kind === 'deleted') what = 'deleted a message';
  else if (r.kind === 'bot') what = `bot ${r.op}${r.ok ? '' : ' (failed)'}: ${r.text || ''}`;
  else if (r.kind === 'group-event') what = `${r.action || 'group event'} in ${r.groupName || ''}`;
  else if (r.kind === 'snapshot') what = `snapshot of ${r.name}`;
  else if (r.kind === 'request') what = `request ${r.store}/${r.rowId} is now ${r.row?.status || 'changed'}`;
  else what = r.kind;
  return `<div class="item-sub">${esc(fmtDateTime(r.at || r.ts))} · <span class="muted">${esc(where)}</span> ${esc(who)} — ${esc(what)}</div>`;
}

$('ar-search').addEventListener('click', async () => {
  const qs = new URLSearchParams();
  if ($('ar-q').value.trim()) qs.set('q', $('ar-q').value.trim());
  if ($('ar-who').value.trim()) qs.set('who', $('ar-who').value.trim());
  if ($('ar-kind').value) qs.set('kind', $('ar-kind').value);
  $('ar-results').innerHTML = '<div class="empty">Searching…</div>';
  try {
    const r = await api('GET', `/archive/search?${qs}`);
    $('ar-results').innerHTML = r.results.length
      ? r.results.map(archiveLine).join('') + (r.count >= r.limit ? `<div class="item-sub muted">Showing the newest ${r.limit}. Narrow the search to see older ones.</div>` : '')
      : '<div class="empty">Nothing matches.</div>';
  } catch (err) {
    $('ar-results').innerHTML = `<div class="verdict bad">${esc(err.message)}</div>`;
  }
});

/* --------------------------- chat export --------------------------- */
function exportQuery() {
  const qs = new URLSearchParams();
  try { qs.set('tz', Intl.DateTimeFormat().resolvedOptions().timeZone || ''); } catch { /* the server's zone then */ }
  if ($('ex-from').value) qs.set('from', $('ex-from').value);
  if ($('ex-to').value) qs.set('to', $('ex-to').value);
  if (!$('ex-avatars').checked) qs.set('avatars', '0');
  return qs;
}

async function loadExportChats() {
  try {
    const r = await api('GET', `/export/chats?${exportQuery()}`);
    $('ex-chat').innerHTML = '<option value="">All chats (JSON only)</option>' + r.chats.map((c) =>
      `<option value="${esc(c.jid)}">${esc(c.title)}${c.isGroup ? '' : ' (direct)'} · ${c.count} message${c.count === 1 ? '' : 's'}</option>`).join('');
    $('ex-note').textContent = r.chats.length ? `${r.chats.length} chat${r.chats.length === 1 ? '' : 's'} in the archive` : 'Nothing archived yet.';
  } catch (err) {
    $('ex-chat').innerHTML = '<option value="">No chats</option>';
    $('ex-note').textContent = err.message;
  }
}

$('ex-reload').addEventListener('click', loadExportChats);
$('ex-go').addEventListener('click', () => {
  const qs = exportQuery();
  const chat = $('ex-chat').value;
  const format = $('ex-format').value;
  if (!chat && format !== 'json') return toast('Pick a chat, or choose JSON to get every chat at once.', true);
  if (chat) qs.set('chat', chat);
  qs.set('format', format);
  const a = document.createElement('a');
  a.href = `/api/export/chat?${qs}`;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  $('ex-note').textContent = 'Download started.';
});

/** The links-group check for one member, when they appear in it. */
function memberAuditHtml(a) {
  if (!a) return '';
  return `<h4 style="margin:14px 0 4px">Links group: also taking files</h4>
    <div class="item-sub"><span class="pill ${a.tier === 'clear' ? 'bad' : a.tier === 'member' ? '' : 'warn'}">${esc(LINKS_TIER_LABEL[a.tier] || a.tier)}</span> ${esc(a.why)}</div>
    <div class="item-sub muted">This is a list, not a verdict. There can be an innocent reason for any of it.</div>`;
}

/** The latest messages the archive holds from this member. */
function memberMessagesHtml(list) {
  if (!Array.isArray(list)) return '';
  const names = Object.fromEntries((GROUPS || []).map((g) => [g.jid, g.subject]));
  const rows = list.map((m) => `<div class="item-sub">${esc(fmtDateTime(m.at || m.ts))} · <span class="muted">${esc(names[m.chat] || (m.chat && m.chat.endsWith('@g.us') ? 'a group' : 'direct message'))}</span> — ${m.mode === 'r' ? `reacted ${esc(m.reaction || '')}` : m.mode === 'e' ? `edited to: ${esc(m.edit || '')}` : esc(m.text || `[${m.type || 'message'}]`)}</div>`).join('');
  return `<h4 style="margin:14px 0 4px">Recent messages <span class="muted small">${list.length} most recent from the data archive</span></h4>
    ${rows || '<div class="item-sub muted">Nothing archived from them yet.</div>'}`;
}

window.closeMember = () => { $('mr-detail').classList.add('hidden'); $('mr-detail').innerHTML = ''; };
window.useMemberNumber = (n) => {
  if (!n) return toast('This person has no visible phone number — WhatsApp only exposes their internal id.', true);
  $('mx-num').value = fmtNumber(n);
  $('mx-num').scrollIntoView({ behavior: 'smooth', block: 'center' });
  toast(`${fmtNumber(n)} filled in below`);
};

$('mr-filter')?.addEventListener('input', () => { ROSTER_SHOWN = 100; renderRoster(); });
$('mr-sort')?.addEventListener('change', renderRoster);
$('mr-refresh')?.addEventListener('click', loadMembersRoster);

/* --------------------------- auto-moderation ------------------------ */
/* The fields themselves are filled by fillModeration() and collected by
   collectModeration(), so this card and the Settings tab never disagree. */
$('mod-save')?.addEventListener('click', async () => {
  $('mod-note').textContent = 'saving…';
  try {
    CONFIG = await api('PUT', '/config', { moderation: collectModeration() });
    $('mod-note').innerHTML = '<span style="color:var(--accent)">saved</span>';
    toast('Moderation settings saved');
  } catch (err) { $('mod-note').innerHTML = `<span style="color:var(--danger)">${esc(err.message)}</span>`; }
});

/* ================= portal navigation: search, jump-nav, collapse =========
   The index is built from the live DOM rather than a hand-kept list, so it
   can never drift out of sync as cards and settings are added. */

const TAB_LABEL = () => Object.fromEntries(
  [...document.querySelectorAll('.tab')].map((t) => [t.dataset.tab, t.textContent.trim()]));

function buildSearchIndex() {
  const labels = TAB_LABEL();
  const idx = [];

  document.querySelectorAll('.panel').forEach((panel) => {
    const tab = panel.id.replace(/^tab-/, '');
    if (panel.classList.contains('superadmin-only') && panel.classList.contains('hidden')) return;

    panel.querySelectorAll('.card').forEach((card) => {
      const h2 = card.querySelector('h2');
      const section = h2 ? h2.textContent.replace(/\s+/g, ' ').trim() : '';
      if (section) idx.push({ kind: 'section', what: section, tab, tabLabel: labels[tab], card });

      // Sub-headings inside a card.
      card.querySelectorAll('h3').forEach((h3) => {
        const t = h3.textContent.replace(/\s+/g, ' ').trim();
        if (t) idx.push({ kind: 'section', what: t, sub: section, tab, tabLabel: labels[tab], card, el: h3 });
      });

      // Every labelled field becomes searchable.
      card.querySelectorAll('label').forEach((lab) => {
        const field = lab.querySelector('input, select, textarea');
        const text = [...lab.childNodes]
          .filter((n) => n.nodeType === 3 || (n.nodeType === 1 && !['INPUT', 'SELECT', 'TEXTAREA'].includes(n.tagName)))
          .map((n) => n.textContent).join(' ').replace(/\s+/g, ' ').trim();
        if (text && text.length < 90) {
          idx.push({ kind: 'setting', what: text, sub: section, tab, tabLabel: labels[tab], card, el: field || lab });
        }
      });

      card.querySelectorAll('button[id]').forEach((b) => {
        const t = b.textContent.replace(/\s+/g, ' ').trim();
        if (t && t.length < 40) idx.push({ kind: 'action', what: t, sub: section, tab, tabLabel: labels[tab], card, el: b });
      });
    });
  });
  return idx;
}

let SEARCH_IDX = [];
let SEARCH_SEL = 0;

function refreshSearchIndex() { SEARCH_IDX = buildSearchIndex(); }

/** Fold punctuation, emoji and case away so "auto moderation" finds "Auto-moderation 🧹". */
function normalizeSearch(v) {
  return String(v || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function scoreHit(hay, query) {
  // Normalise both sides here rather than trusting every caller to do it.
  const h = normalizeSearch(hay);
  const q = normalizeSearch(query);
  if (!h || !q) return 0;
  if (h === q) return 100;
  if (h.startsWith(q)) return 80;
  if (h.includes(q)) return 60;
  // all query words present, in any order
  const words = q.split(' ').filter(Boolean);
  if (words.length > 1 && words.every((w) => h.includes(w))) return 40;
  return 0;
}

function runSearch(q) {
  const box = $('gsearch-results');
  q = (q || '').trim().toLowerCase();
  if (!q) { box.classList.add('hidden'); box.innerHTML = ''; return; }
  if (!SEARCH_IDX.length) refreshSearchIndex();

  // Live data: groups and members are searchable too.
  const extra = [];
  const labels = TAB_LABEL();
  for (const g of (GROUPS || [])) {
    const sc = scoreHit(g.subject, q);
    if (sc) extra.push({ kind: 'group', what: g.subject, sub: `${g.size} members`, tab: 'groups', tabLabel: labels.groups, score: sc, jid: g.jid });
  }
  for (const m of (ROSTER || [])) {
    const name = memberLabel(m);
    const qDigits = searchDigits(q);
    const sc = Math.max(scoreHit(name, q), qDigits && (m.number || '').includes(qDigits) ? 70 : 0);
    if (sc) extra.push({ kind: 'member', what: name, sub: `${m.groupCount} groups`, tab: 'members', tabLabel: labels.members, score: sc, mkey: m.key });
  }

  const hits = [
    ...SEARCH_IDX.map((e) => ({ ...e, score: Math.max(scoreHit(e.what, q), e.sub ? scoreHit(e.sub, q) * 0.5 : 0) })),
    ...extra,
  ].filter((e) => e.score > 0)
    .sort((a, b) => b.score - a.score || a.what.length - b.what.length)
    .slice(0, 14);

  if (!hits.length) {
    box.innerHTML = '<div class="sr-empty">Nothing matches that.</div>';
    box.classList.remove('hidden');
    return;
  }

  const icon = { section: '▤', setting: '⚙', action: '▸', group: '👥', member: '👤' };
  SEARCH_SEL = 0;
  window._searchHits = hits;
  box.innerHTML = hits.map((h, i) => `
    <div class="sr-item ${i === 0 ? 'sel' : ''}" data-i="${i}">
      <span>${icon[h.kind] || '•'}</span>
      <span class="sr-what">${esc(h.what)}${h.sub ? ` <span class="muted small">— ${esc(h.sub)}</span>` : ''}</span>
      <span class="sr-tab">${esc(h.tabLabel || h.tab)}</span>
    </div>`).join('');
  box.classList.remove('hidden');
  box.querySelectorAll('.sr-item').forEach((el) => {
    el.addEventListener('click', () => gotoHit(hits[+el.dataset.i]));
  });
}

function gotoHit(hit) {
  if (!hit) return;
  $('gsearch-results').classList.add('hidden');
  $('gsearch').value = '';
  goTab(hit.tab);

  setTimeout(() => {
    if (hit.kind === 'group' && hit.jid) { gaOpen(hit.jid, hit.what); return; }
    if (hit.kind === 'member' && hit.mkey) { openMember(hit.mkey); return; }
    const card = hit.card;
    if (card) {
      card.classList.remove('collapsed');
      saveCollapse(card, false);
      card.scrollIntoView({ behavior: 'smooth', block: 'start' });
      card.classList.remove('flash'); void card.offsetWidth; card.classList.add('flash');
    }
    if (hit.el) {
      hit.el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      hit.el.classList.remove('flash-field'); void hit.el.offsetWidth; hit.el.classList.add('flash-field');
      if (typeof hit.el.focus === 'function' && hit.el.tagName !== 'BUTTON') hit.el.focus({ preventScroll: true });
    }
  }, 60);
}

$('gsearch')?.addEventListener('input', (e) => runSearch(e.target.value));
$('gsearch')?.addEventListener('keydown', (e) => {
  const hits = window._searchHits || [];
  const box = $('gsearch-results');
  if (e.key === 'Escape') { box.classList.add('hidden'); e.target.blur(); return; }
  if (!hits.length || box.classList.contains('hidden')) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    SEARCH_SEL = (SEARCH_SEL + (e.key === 'ArrowDown' ? 1 : hits.length - 1)) % hits.length;
    box.querySelectorAll('.sr-item').forEach((el, i) => el.classList.toggle('sel', i === SEARCH_SEL));
    box.querySelector('.sr-item.sel')?.scrollIntoView({ block: 'nearest' });
  }
  if (e.key === 'Enter') { e.preventDefault(); gotoHit(hits[SEARCH_SEL]); }
});
document.addEventListener('click', (e) => {
  if (!e.target.closest('.searchwrap')) $('gsearch-results')?.classList.add('hidden');
});
// "/" focuses search, the way most tools do it.
document.addEventListener('keydown', (e) => {
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '');
  if (e.key === '/' && !typing) { e.preventDefault(); $('gsearch')?.focus(); }
  if ((e.ctrlKey || e.metaKey) && e.key === 'k') { e.preventDefault(); $('gsearch')?.focus(); }
});

/* ------------------------- collapsible cards ------------------------ */
const COLLAPSE_KEY = 'botpanel.collapsed';
const collapsedSet = () => {
  try { return new Set(JSON.parse(localStorage.getItem(COLLAPSE_KEY) || '[]')); } catch { return new Set(); }
};
const cardId = (card) => {
  const panel = card.closest('.panel');
  const h2 = card.querySelector('h2');
  return `${panel ? panel.id : '?'}::${h2 ? h2.textContent.replace(/\s+/g, ' ').trim() : '?'}`;
};
function saveCollapse(card, isCollapsed) {
  const set = collapsedSet();
  const id = cardId(card);
  if (isCollapsed) set.add(id); else set.delete(id);
  try { localStorage.setItem(COLLAPSE_KEY, JSON.stringify([...set])); } catch { /* private mode */ }
}

function setupCollapsibles() {
  const saved = collapsedSet();
  document.querySelectorAll('.card').forEach((card) => {
    const h2 = card.querySelector('h2');
    if (!h2 || h2.dataset.collapseHooked) return;
    h2.dataset.collapseHooked = '1';
    if (saved.has(cardId(card))) card.classList.add('collapsed');
    h2.addEventListener('click', (e) => {
      if (e.target.closest('a, button, input, select, .card-link')) return;
      card.classList.toggle('collapsed');
      saveCollapse(card, card.classList.contains('collapsed'));
    });
  });
}

/* --------------------------- per-tab jump nav ----------------------- */
function renderJumpNav() {
  const nav = $('jumpnav');
  if (!nav) return;
  const panel = document.querySelector('.panel.active');
  const cards = panel ? [...panel.querySelectorAll('.card')] : [];
  // Only worth showing when there is enough on the page to get lost in.
  if (cards.length < 3) { nav.innerHTML = ''; return; }
  nav.innerHTML = cards.map((c, i) => {
    const h2 = c.querySelector('h2');
    const name = h2 ? h2.textContent.replace(/\s+/g, ' ').trim() : `Section ${i + 1}`;
    return `<button data-i="${i}">${esc(name)}</button>`;
  }).join('') + '<button data-all="1">⇕ expand / collapse all</button>';

  nav.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
    if (b.dataset.all) {
      const anyOpen = cards.some((c) => !c.classList.contains('collapsed'));
      cards.forEach((c) => { c.classList.toggle('collapsed', anyOpen); saveCollapse(c, anyOpen); });
      return;
    }
    const card = cards[+b.dataset.i];
    card.classList.remove('collapsed');
    saveCollapse(card, false);
    card.scrollIntoView({ behavior: 'smooth', block: 'start' });
    card.classList.remove('flash'); void card.offsetWidth; card.classList.add('flash');
  }));
}

function initPortalNav() {
  setupCollapsibles();
  renderJumpNav();
  refreshSearchIndex();
}
$('tabs')?.addEventListener('click', () => setTimeout(() => { renderJumpNav(); setupCollapsibles(); }, 30));

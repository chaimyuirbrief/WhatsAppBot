import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fmtNumber, numberDigits, fmtDateTime, fmtDate, fmtTime } from '../util/format.js';

/**
 * Chat export: readable HTML, JSON and text copies of the bot's chats.
 *
 * Modelled on what a phone-backup exporter does (an index page, one page per
 * chat, replies, reactions, edits and deletions shown, date and chat filters,
 * JSON and plain text alongside the HTML), but built for a bot, which changes
 * where the data comes from and what it is allowed to cost:
 *
 *  - The source is the bot's own data archive (and, optionally, WhatsApp's
 *    "Export chat" .txt files). Building an export makes NO WhatsApp calls.
 *    A phone exporter can render avatars and media because they are already
 *    on the phone; a bot would have to ask WhatsApp for every profile picture
 *    and download every attachment one by one - hundreds of calls in a burst,
 *    exactly the pattern that gets a number restricted. So:
 *      avatars  -> initials on a colour worked out from the number, locally
 *      media    -> a labelled placeholder with the file name, type and size
 *                  the message already carried; nothing is downloaded
 *      names    -> the push names and group subjects the archive already
 *                  recorded (and the bot's cached group list), never a lookup
 *  - No update check, no fonts or scripts from a CDN: every page is one
 *    self-contained file that opens offline.
 *  - Times are the bot's one format, 24-hour, in the configured zone.
 *
 * This module is pure: records in, files or strings out. It never imports
 * the bot, so it cannot reach the socket even by accident.
 */

export const FORMATS = ['html', 'json', 'txt'];
export const DEFAULT_MAX_PAGE_BYTES = 2 * 1024 * 1024;

/* ------------------------------ building ------------------------------ */

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const isGroupJid = (jid) => String(jid ?? '').endsWith('@g.us');
const localPart = (jid) => String(jid ?? '').split('@')[0].split(':')[0];
/** Who a record is from: their number when it can be read, else their jid. */
const personOf = (r) => numberDigits(r.number)
  || (r.from && !String(r.from).endsWith('@lid') ? numberDigits(localPart(r.from)) : '')
  || r.from || '?';

/** The media a message carried, from what the archive kept of it. No download. */
export function mediaOf(raw) {
  const m = raw?.message ?? {};
  const inner = m.ephemeralMessage?.message ?? m.viewOnceMessage?.message ?? m.viewOnceMessageV2?.message
    ?? m.documentWithCaptionMessage?.message ?? m;
  for (const [type, label] of [['imageMessage', 'photo'], ['videoMessage', 'video'], ['audioMessage', 'voice note'],
    ['documentMessage', 'document'], ['stickerMessage', 'sticker'], ['contactMessage', 'contact'],
    ['locationMessage', 'location'], ['pollCreationMessage', 'poll'], ['pollCreationMessageV3', 'poll']]) {
    const x = inner[type];
    if (!x) continue;
    return {
      kind: type === 'audioMessage' && !x.ptt ? 'audio' : label,
      fileName: x.fileName ?? null,
      mimetype: x.mimetype ?? null,
      bytes: Number(x.fileLength) || null,
      seconds: Number(x.seconds) || null,
      name: x.displayName ?? x.name ?? null,
      lat: x.degreesLatitude ?? null,
      lng: x.degreesLongitude ?? null,
      options: Array.isArray(x.options) ? x.options.map((o) => o.optionName).filter(Boolean) : null,
    };
  }
  return null;
}

/**
 * Fold archive records into chats.
 *
 *   records   what DataArchive.search() returns (raw may be left in)
 *   names     { [jid]: subject } for groups, e.g. from the bot's cached list
 *   from, to  ms, inclusive; messages outside are left out
 *   include   chat jids or phone numbers to keep (empty = all)
 *   exclude   chat jids or phone numbers to drop
 *   keepEmpty keep chats that have no messages left after filtering
 */
export function buildChats(records = [], { names = {}, from = null, to = null, include = [], exclude = [], keepEmpty = false } = {}) {
  const chats = new Map();
  const subjects = { ...names };
  const people = new Map();       // number or jid -> best name seen

  const matches = (jid, list) => list.some((x) => {
    const s = String(x ?? '').trim();
    if (!s) return false;
    if (s === jid) return true;
    const d = numberDigits(s);
    return !!d && !isGroupJid(jid) && localPart(jid) === d;
  });
  const wanted = (jid) => jid
    && jid !== 'status@broadcast'
    && (!include.length || matches(jid, include))
    && !matches(jid, exclude);
  const inRange = (ts) => (from == null || ts >= from) && (to == null || ts <= to);
  const chatOf = (jid) => {
    let c = chats.get(jid);
    if (!c) {
      c = { jid, isGroup: isGroupJid(jid), byId: new Map(), events: [], pending: [] };
      chats.set(jid, c);
    }
    return c;
  };

  // Names first, from every record, so a filter never hides a name.
  for (const r of records) {
    if (r.kind === 'snapshot' && r.name === 'rosters' && Array.isArray(r.data)) {
      for (const g of r.data) if (g?.jid && g.subject && !names[g.jid]) subjects[g.jid] = g.subject;
    }
    if (r.kind === 'group-event' && r.groupJid && r.groupName && r.groupName !== r.groupJid && !names[r.groupJid]) subjects[r.groupJid] = r.groupName;
    if (r.kind === 'message' && r.pushName && !r.fromMe) {
      if (r.number) people.set(numberDigits(r.number), r.pushName);
      if (r.from) people.set(r.from, r.pushName);
    }
  }

  const ordered = [...records].sort((a, b) => (a.at || a.ts || 0) - (b.at || b.ts || 0));
  for (const r of ordered) {
    const ts = r.at || r.ts || 0;
    if (r.kind === 'message') {
      if (!wanted(r.chat)) continue;
      const c = chatOf(r.chat);
      if (r.mode === 'm' || !r.mode) {
        if (!inRange(ts)) continue;
        if (c.byId.has(r.id)) continue;
        const media = mediaOf(r.raw) ?? r.media ?? null;
        c.byId.set(r.id, {
          id: r.id, ts, fromMe: !!r.fromMe,
          from: r.fromMe ? null : (r.from ?? null),
          number: r.fromMe ? null : (numberDigits(r.number) || (r.from && !String(r.from).endsWith('@lid') ? localPart(r.from) : null)),
          name: r.fromMe ? null : (r.pushName ?? null),
          // The archive files a document's name as its text; show it once.
          text: media?.fileName && r.text === media.fileName ? '' : (r.text ?? ''), type: r.type ?? null, media,
          replyTo: r.replyTo ?? null, mentions: r.mentions ?? null,
          reactions: {}, edits: [], deleted: null, failed: false, system: false,
        });
      } else {
        c.pending.push(r);       // reactions and edits apply once every message is in
      }
    } else if (r.kind === 'deleted') {
      if (!wanted(r.chat)) continue;
      chatOf(r.chat).pending.push(r);
    } else if (r.kind === 'bot' && (r.op === 'send' || r.op === 'edit')) {
      if (!wanted(r.chat) || !inRange(ts)) continue;
      const c = chatOf(r.chat);
      if (r.op === 'edit') { c.pending.push({ ...r, mode: 'e', fromMe: true }); continue; }
      // WhatsApp echoes the bot's own messages back as messages; keep one copy.
      if (r.id && c.byId.has(r.id)) continue;
      const id = r.id ?? `bot-${ts}-${crypto.createHash('sha1').update(String(r.text)).digest('hex').slice(0, 8)}`;
      c.byId.set(id, {
        id, ts, fromMe: true, from: null, number: null, name: null,
        text: r.text ?? '', type: 'bot', media: null, replyTo: null, mentions: null,
        reactions: {}, edits: [], deleted: null, failed: r.ok === false, error: r.error ?? null, system: false,
      });
    } else if (r.kind === 'group-event') {
      if (!wanted(r.groupJid) || !inRange(ts)) continue;
      chatOf(r.groupJid).events.push({ ts, action: r.action, actor: r.actorNumber ?? r.actor ?? null, targets: (r.targets ?? []).map((t) => t.number ?? t.jid).filter(Boolean) });
    }
  }

  const out = [];
  for (const c of chats.values()) {
    for (const p of c.pending) {
      const target = c.byId.get(p.target);
      if (!target) continue;
      if (p.kind === 'deleted') {
        target.deleted = { ts: p.at || p.ts, by: p.fromMe ? 'me' : personOf(p) };
      } else if (p.mode === 'r') {
        const who = p.fromMe ? 'me' : personOf(p);
        if (p.reaction) target.reactions[who] = p.reaction; else delete target.reactions[who];
      } else if (p.mode === 'e') {
        const text = p.edit ?? p.text ?? '';
        target.edits.push({ ts: p.at || p.ts, text });
      }
    }
    const messages = [...c.byId.values()];
    for (const e of c.events) {
      messages.push({ id: `ev-${e.ts}-${e.action}`, ts: e.ts, system: true, text: describeEvent(e), fromMe: false, reactions: {}, edits: [] });
    }
    messages.sort((a, b) => (a.ts - b.ts) || String(a.id).localeCompare(String(b.id)));
    const real = messages.filter((m) => !m.system);
    if (!real.length && !keepEmpty) continue;
    const dmNumber = c.isGroup ? null : localPart(c.jid);
    const title = c.isGroup
      ? (subjects[c.jid] || 'Unnamed group')
      : (people.get(c.jid) || people.get(dmNumber) || fmtNumber(dmNumber) || c.jid);
    // Names in this chat come from the newest push name each person used.
    for (const m of messages) {
      if (!m.fromMe && !m.system && !m.name) m.name = people.get(m.number) ?? people.get(m.from) ?? null;
    }
    out.push({
      jid: c.jid, isGroup: c.isGroup, title, number: c.isGroup ? null : (numberDigits(dmNumber) || null),
      messages, count: real.length,
      first: real[0]?.ts ?? null, last: real.at(-1)?.ts ?? null,
    });
  }
  out.sort((a, b) => (b.last ?? 0) - (a.last ?? 0) || a.title.localeCompare(b.title));
  return out;
}

function describeEvent(e) {
  const t = e.targets.map((x) => fmtNumber(x) || x).join(', ');
  const by = e.actor ? fmtNumber(e.actor) || e.actor : null;
  switch (e.action) {
    case 'add': return `${t} joined${by && !e.targets.includes(e.actor) ? ` (added by ${by})` : ''}`;
    case 'remove': return by && !e.targets.includes(e.actor) ? `${by} removed ${t}` : `${t} left`;
    case 'leave': return `${t} left`;
    case 'promote': return `${t} is now an admin${by ? ` (by ${by})` : ''}`;
    case 'demote': return `${t} is no longer an admin${by ? ` (by ${by})` : ''}`;
    case 'join-request': return `${t} asked to join`;
    default: return `${e.action}${t ? ` ${t}` : ''}${by ? ` (by ${by})` : ''}`;
  }
}

/* ------------------------------ WhatsApp .txt -------------------------- */

const TXT_LINE = /^‎?\[?(\d{1,4})[./-](\d{1,2})[./-](\d{1,4}),?\s+(\d{1,2})[:.](\d{2})(?:[:.](\d{2}))?\]?\s*(?:-\s+)?(.*)$/;
const TXT_TWELVE = /^‎?\[?\d{1,4}[./-]\d{1,2}[./-]\d{1,4},?\s+\d{1,2}[:.]\d{2}(?:[:.]\d{2})?[\s ]*[ap]\.?\s?m\.?/i;

/**
 * A chat from WhatsApp's own "Export chat" file, so a conversation from before
 * the bot was there can be exported alongside the archive.
 *
 * Only 24-hour exports are read. A 12-hour export is refused rather than
 * guessed at, for the same reason the bot refuses "7pm" everywhere else.
 *
 *   dayFirst   true for 31/12/2026, false for 12/31/2026; null = work it out
 *   firstIsMe  treat the first sender as the account that exported it
 *   timeZone   the zone the phone was in (default: this machine's)
 */
export function parseExportedTxt(text, { jid = null, title = null, dayFirst = null, firstIsMe = false, timeZone = null } = {}) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  if (lines.some((l) => TXT_TWELVE.test(l))) {
    throw new Error('This export uses a 12-hour clock. Set the phone to 24-hour time, export the chat again, and use that file.');
  }
  const heads = lines.map((l) => TXT_LINE.exec(l));
  if (dayFirst === null) {
    dayFirst = true;
    for (const m of heads) {
      if (!m) continue;
      if (Number(m[1]) > 12 && m[1].length <= 2) { dayFirst = true; break; }
      if (Number(m[2]) > 12) { dayFirst = false; break; }
    }
  }
  const toTs = (m) => {
    let [, a, b, c, hh, mm, ss] = m;
    let y; let mo; let d;
    if (a.length === 4) { y = a; mo = b; d = c; } else { y = c; d = dayFirst ? a : b; mo = dayFirst ? b : a; }
    if (y.length === 2) y = `20${y}`;
    const local = Date.UTC(+y, +mo - 1, +d, +hh, +mm, +(ss ?? 0));
    if (!timeZone) return new Date(+y, +mo - 1, +d, +hh, +mm, +(ss ?? 0)).getTime();
    // Shift a wall-clock time in `timeZone` to the instant it names.
    const probe = new Intl.DateTimeFormat('en-GB', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
      .formatToParts(new Date(local)).reduce((o, p) => ({ ...o, [p.type]: p.value }), {});
    const shown = Date.UTC(+probe.year, +probe.month - 1, +probe.day, +probe.hour, +probe.minute, +probe.second);
    return local - (shown - local);
  };

  const messages = [];
  let me = null;
  let n = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = heads[i];
    if (!m) {
      const last = messages.at(-1);
      if (last && lines[i] !== '') last.text += `\n${lines[i]}`;
      else if (last && lines[i] === '' && i < lines.length - 1) last.text += '\n';
      continue;
    }
    const ts = toTs(m);
    const rest = m[7];
    const sep = rest.indexOf(': ');
    const id = `txt-${++n}`;
    if (sep < 0) {
      messages.push({ id, ts, system: true, text: rest, fromMe: false, reactions: {}, edits: [] });
      continue;
    }
    const sender = rest.slice(0, sep).replace(/^‎/, '').trim();
    let body = rest.slice(sep + 2);
    if (firstIsMe && me === null) me = sender;
    const msg = {
      id, ts, fromMe: sender === me, name: sender === me ? null : sender,
      number: numberDigits(sender).length >= 7 && /^[+\d\s()-]+$/.test(sender) ? numberDigits(sender) : null,
      from: null, text: body, type: 'conversation', media: null, replyTo: null, mentions: null,
      reactions: {}, edits: [], deleted: null, failed: false, system: false,
    };
    if (/^<(media omitted|attached: .*)>$/i.test(body.trim()) || /\(file attached\)$/i.test(body.trim())) {
      const file = /attached: (.*)>$/i.exec(body.trim())?.[1] ?? /^(.*) \(file attached\)$/i.exec(body.trim())?.[1] ?? null;
      msg.media = { kind: 'attachment', fileName: file };
      msg.text = '';
    } else if (/^(this message was deleted|you deleted this message)$/i.test(body.trim())) {
      msg.deleted = { ts, by: msg.fromMe ? 'me' : msg.number };
      msg.text = '';
    } else if (/<this message was edited>$/i.test(body)) {
      msg.text = body.replace(/\s*<this message was edited>$/i, '');
      msg.edits.push({ ts, text: msg.text });
    }
    messages.push(msg);
  }
  const real = messages.filter((x) => !x.system);
  const senders = new Set(real.filter((x) => !x.fromMe).map((x) => x.name));
  return {
    jid: jid ?? `txt:${crypto.createHash('sha1').update(String(text)).digest('hex').slice(0, 12)}`,
    isGroup: senders.size > 1,
    title: title ?? ([...senders][0] || 'Imported chat'),
    number: null, messages, count: real.length,
    first: real[0]?.ts ?? null, last: real.at(-1)?.ts ?? null, imported: true,
  };
}

/* ------------------------------- rendering ------------------------------ */

const PALETTE = ['#1f7a5c', '#3b6fb6', '#8a4fb0', '#b5533c', '#a17a12', '#2f8a99', '#b0436d', '#5a6b2f'];
const colourOf = (key) => PALETTE[parseInt(crypto.createHash('sha1').update(String(key ?? '')).digest('hex').slice(0, 6), 16) % PALETTE.length];
const initialsOf = (name) => {
  const s = String(name ?? '').replace(/^\+/, '').trim();
  if (!s) return '?';
  if (/^\d/.test(s)) return s.slice(-2);
  return s.split(/\s+/).slice(0, 2).map((w) => [...w][0]).join('').toUpperCase();
};
const senderLabel = (m) => (m.fromMe ? 'Me' : (m.name || fmtNumber(m.number) || m.from || 'Unknown'));
const fmtBytes = (n) => (!n ? '' : n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(1)} MB`);

function mediaLine(media) {
  if (!media) return '';
  const bits = [media.fileName, media.name, media.mimetype, fmtBytes(media.bytes), media.seconds ? `${media.seconds}s` : null,
    media.lat != null ? `${media.lat}, ${media.lng}` : null].filter(Boolean);
  const opts = media.options?.length ? ` — ${media.options.join(' / ')}` : '';
  return `[${media.kind}${bits.length ? `: ${bits.join(', ')}` : ''}${opts}]`;
}

/** One message as a plain-text line, the way WhatsApp's own export writes it. */
export function txtLine(m, timeZone) {
  const when = fmtDateTime(m.ts, timeZone);
  if (m.system) return `${when} - ${m.text}`;
  const said = [mediaLine(m.media), m.text].filter(Boolean).join(' ');
  let body = m.deleted ? `[deleted] ${said}`.trim() : said;
  if (m.edits?.length) body += `\n    [edited to] ${m.edits.at(-1).text}`;
  if (m.failed) body += ' [not delivered]';
  const reacts = Object.entries(m.reactions ?? {});
  if (reacts.length) body += `\n    [reactions] ${reacts.map(([who, e]) => `${e} ${who === 'me' ? 'Me' : fmtNumber(who) || who}`).join(', ')}`;
  return `${when} - ${senderLabel(m)}: ${body}`;
}

export function renderTxt(chat, { timeZone = null } = {}) {
  return `${chat.messages.map((m) => txtLine(m, timeZone)).join('\n')}\n`;
}

export function chatJson(chat) {
  return {
    jid: chat.jid, title: chat.title, isGroup: chat.isGroup, number: chat.number,
    count: chat.count, first: chat.first, last: chat.last,
    messages: chat.messages.map((m) => ({
      id: m.id, ts: m.ts, system: !!m.system, fromMe: !!m.fromMe,
      sender: m.system ? null : senderLabel(m), number: m.number ?? null,
      text: m.text ?? '', media: m.media ?? null, replyTo: m.replyTo ?? null, mentions: m.mentions ?? null,
      reactions: m.reactions ?? {}, edits: m.edits ?? [], deleted: m.deleted ?? null, failed: !!m.failed,
    })),
  };
}

const CSS = `
:root{--bg:#efeae2;--panel:#fff;--in:#fff;--out:#d9fdd3;--ink:#111b21;--muted:#667781;--line:#e9edef;--sys:#fff5c4;--del:#fde2e1;--accent:#1f7a5c}
@media (prefers-color-scheme:dark){:root{--bg:#0b141a;--panel:#111b21;--in:#202c33;--out:#005c4b;--ink:#e9edef;--muted:#8696a0;--line:#2a3942;--sys:#3b3a2a;--del:#4a2626;--accent:#53bdeb}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.4 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
header{position:sticky;top:0;background:var(--panel);border-bottom:1px solid var(--line);padding:10px 16px;display:flex;gap:12px;align-items:center;z-index:2}
header h1{font-size:17px;margin:0;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
header a,.nav a{color:var(--accent);text-decoration:none}
main{max-width:860px;margin:0 auto;padding:12px 16px 40px}
.day{text-align:center;margin:14px 0 8px}.day span{background:var(--panel);color:var(--muted);font-size:12px;padding:3px 10px;border-radius:8px}
.row{display:flex;gap:8px;margin:3px 0;align-items:flex-end}.row.me{flex-direction:row-reverse}
.av{flex:0 0 32px;height:32px;border-radius:50%;color:#fff;font-size:12px;font-weight:600;display:flex;align-items:center;justify-content:center}
.b{max-width:min(78%,620px);background:var(--in);border-radius:8px;padding:6px 9px 4px;box-shadow:0 1px .5px rgba(0,0,0,.13);overflow-wrap:anywhere}
.me .b{background:var(--out)}.b.del{background:var(--del)}
.who{font-size:13px;font-weight:600;margin-bottom:2px}.t{white-space:pre-wrap}
.meta{font-size:11px;color:var(--muted);text-align:right;margin-top:2px}
.q{border-left:3px solid var(--accent);background:rgba(0,0,0,.05);padding:3px 7px;border-radius:4px;font-size:13px;margin-bottom:4px;display:block;color:inherit;text-decoration:none}
.media{font-size:13px;color:var(--muted);font-style:italic}.tag{font-size:11px;font-weight:600;color:#b3261e;text-transform:uppercase;letter-spacing:.03em}
.ed{font-size:13px;color:var(--muted);margin-top:3px}.re{font-size:13px;margin-top:3px}
.sys{text-align:center;margin:6px 0}.sys span{background:var(--sys);font-size:12.5px;padding:3px 10px;border-radius:8px;display:inline-block}
.nav{display:flex;justify-content:space-between;gap:12px;margin:18px 0;font-size:14px}
.list a{display:flex;gap:12px;align-items:center;padding:10px 4px;border-bottom:1px solid var(--line);color:inherit;text-decoration:none}
.list .av{flex-basis:42px;height:42px;font-size:14px}.list .s{flex:1;min-width:0}.list .n{font-weight:600}.list .m{color:var(--muted);font-size:13px}
:target .b{outline:2px solid var(--accent)}
`;

const page = (title, body) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>${CSS}</style></head><body>${body}</body></html>
`;

function avatar(key, label, show) {
  return show ? `<div class="av" style="background:${colourOf(key)}" aria-hidden="true">${esc(initialsOf(label))}</div>` : '';
}

function messageHtml(m, chat, byId, { timeZone, avatars, pageOf }) {
  if (m.system) return `<div class="sys"><span>${esc(m.text)} · ${esc(fmtTime(m.ts, timeZone))}</span></div>`;
  const label = senderLabel(m);
  let quote = '';
  if (m.replyTo?.id) {
    const q = byId.get(m.replyTo.id);
    const href = q ? `${pageOf(q.id)}#m-${encodeURIComponent(q.id)}` : null;
    const qText = q ? (q.text || mediaLine(q.media) || '') : 'a message from before this export';
    const qWho = q ? senderLabel(q) : (fmtNumber(localPart(m.replyTo.from)) || '');
    quote = `<${href ? `a href="${esc(href)}"` : 'span'} class="q"><b>${esc(qWho)}</b><br>${esc(String(qText).slice(0, 160))}</${href ? 'a' : 'span'}>`;
  }
  const body = [
    m.deleted ? '<div class="tag">deleted</div>' : '',
    m.media ? `<div class="media">${esc(mediaLine(m.media))}</div>` : '',
    m.text ? `<div class="t">${esc(m.text)}</div>` : '',
    ...(m.edits ?? []).map((e) => `<div class="ed">edited ${esc(fmtTime(e.ts, timeZone))}: ${esc(e.text)}</div>`),
  ].join('');
  const reacts = Object.entries(m.reactions ?? {});
  const re = reacts.length
    ? `<div class="re" title="${esc(reacts.map(([w]) => (w === 'me' ? 'Me' : fmtNumber(w) || w)).join(', '))}">${esc(reacts.map(([, e]) => e).join(' '))}</div>` : '';
  const who = chat.isGroup && !m.fromMe ? `<div class="who" style="color:${colourOf(m.number || m.from || m.name)}">${esc(label)}${m.name && m.number ? ` <span class="meta">${esc(fmtNumber(m.number))}</span>` : ''}</div>` : '';
  const meta = `<div class="meta">${m.failed ? '<span class="tag">not delivered</span> ' : ''}${esc(fmtTime(m.ts, timeZone))}</div>`;
  return `<div class="row${m.fromMe ? ' me' : ''}" id="m-${esc(encodeURIComponent(m.id))}">${m.fromMe ? '' : avatar(m.number || m.from || m.name, label, avatars && chat.isGroup)}<div class="b${m.deleted ? ' del' : ''}">${who}${quote}${body}${re}${meta}</div></div>`;
}

/**
 * A chat as one or more HTML pages, each under roughly maxBytes.
 * Returns [{ name, html }]; the first is `${base}.html`, the rest `${base}-2.html`...
 */
export function renderChatHtml(chat, { base = 'chat', timeZone = null, avatars = true, headline = null, maxBytes = DEFAULT_MAX_PAGE_BYTES, indexHref = 'index.html' } = {}) {
  const byId = new Map(chat.messages.map((m) => [m.id, m]));
  const pageName = (i) => (i === 0 ? `${base}.html` : `${base}-${i + 1}.html`);
  // First pass: which page each message lands on, so replies can link across pages.
  const pages = [[]];
  const where = new Map();
  let size = 0;
  const probe = (m) => messageHtml(m, chat, byId, { timeZone, avatars, pageOf: () => '' }).length;
  for (const m of chat.messages) {
    const n = probe(m) + 80;
    if (maxBytes > 0 && size + n > maxBytes && pages.at(-1).length) { pages.push([]); size = 0; }
    pages.at(-1).push(m);
    where.set(m.id, pages.length - 1);
    size += n;
  }
  const pageOf = (id) => pageName(where.get(id) ?? 0);
  const title = headline ? String(headline).replace(/\?\?/g, chat.title) : chat.title;
  return pages.map((list, i) => {
    let day = '';
    const rows = list.map((m) => {
      const d = fmtDate(m.ts, timeZone);
      const sep = d !== day ? `<div class="day"><span>${esc(d)}</span></div>` : '';
      day = d;
      return sep + messageHtml(m, chat, byId, { timeZone, avatars, pageOf });
    }).join('\n');
    const nav = pages.length > 1
      ? `<div class="nav"><span>${i ? `<a href="${esc(pageName(i - 1))}">← earlier</a>` : ''}</span><span>page ${i + 1} of ${pages.length}</span><span>${i < pages.length - 1 ? `<a href="${esc(pageName(i + 1))}">later →</a>` : ''}</span></div>` : '';
    const sub = [chat.isGroup ? 'group' : (fmtNumber(chat.number) || ''), `${chat.count} message${chat.count === 1 ? '' : 's'}`].filter(Boolean).join(' · ');
    const back = indexHref ? `<a href="${esc(indexHref)}">← all chats</a>` : '';
    return {
      name: pageName(i),
      html: page(title, `<header>${back}<h1>${esc(title)}</h1><span class="meta">${esc(sub)}</span></header><main>${nav}${rows || '<div class="sys"><span>No messages</span></div>'}${nav}</main>`),
    };
  });
}

export function renderIndexHtml(chats, files, { timeZone = null, avatars = true, title = 'Chats', generatedAt = Date.now() } = {}) {
  const rows = chats.map((c) => {
    const last = [...c.messages].reverse().find((m) => !m.system);
    const preview = last ? `${last.fromMe ? 'Me: ' : c.isGroup ? `${senderLabel(last)}: ` : ''}${last.text || mediaLine(last.media) || (last.deleted ? 'deleted' : '')}` : '';
    return `<a href="${esc(files.get(c.jid))}">${avatar(c.jid, c.title, avatars)}<div class="s"><div class="n">${esc(c.title)}</div><div class="m">${esc(preview.slice(0, 120))}</div></div><div class="m">${esc(c.last ? fmtDateTime(c.last, timeZone) : '')}<br>${c.count}</div></a>`;
  }).join('\n');
  return page(title, `<header><h1>${esc(title)}</h1><span class="meta">${chats.length} chat${chats.length === 1 ? '' : 's'} · made ${esc(fmtDateTime(generatedAt, timeZone))}</span></header><main><div class="list">${rows || '<p>No chats match.</p>'}</div></main>`);
}

/** A file name from a chat that is safe on every filesystem and never collides. */
export function fileBase(chat) {
  const slug = String(chat.title).normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-').slice(0, 40).toLowerCase() || 'chat';
  return `${slug}-${crypto.createHash('sha1').update(chat.jid).digest('hex').slice(0, 8)}`;
}

/**
 * Write an export to `outDir`.
 *   formats   any of html, json, txt
 *   perChat   JSON as one file per chat instead of one result.json
 * Returns { dir, chats, files: [relative paths] }.
 */
export function writeExport(chats, outDir, { formats = ['html'], perChat = false, pretty = false, timeZone = null, avatars = true, headline = null, maxBytes = DEFAULT_MAX_PAGE_BYTES, now = Date.now() } = {}) {
  const bad = formats.filter((f) => !FORMATS.includes(f));
  if (bad.length) throw new Error(`unknown format: ${bad.join(', ')} (use ${FORMATS.join(', ')})`);
  fs.mkdirSync(outDir, { recursive: true });
  const written = [];
  const put = (rel, data) => {
    const file = path.join(outDir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
    written.push(rel);
  };
  const bases = new Map(chats.map((c) => [c.jid, fileBase(c)]));
  if (formats.includes('html')) {
    const first = new Map();
    for (const c of chats) {
      const pages = renderChatHtml(c, { base: bases.get(c.jid), timeZone, avatars, headline, maxBytes, indexHref: '../index.html' });
      for (const p of pages) put(`chats/${p.name}`, p.html);
      first.set(c.jid, `chats/${pages[0].name}`);
    }
    put('index.html', renderIndexHtml(chats, first, { timeZone, avatars, generatedAt: now }));
  }
  if (formats.includes('json')) {
    const space = pretty ? 2 : 0;
    if (perChat) for (const c of chats) put(`json/${bases.get(c.jid)}.json`, JSON.stringify(chatJson(c), null, space));
    else put('result.json', JSON.stringify({ generatedAt: now, chats: chats.map(chatJson) }, null, space));
  }
  if (formats.includes('txt')) {
    for (const c of chats) put(`txt/${bases.get(c.jid)}.txt`, renderTxt(c, { timeZone }));
  }
  return { dir: outDir, chats: chats.length, files: written };
}

/**
 * A single chat as one self-contained file, for a download from the panel.
 * HTML is never split here: a download is one file.
 */
export function singleFile(chat, format, { timeZone = null, avatars = true, headline = null } = {}) {
  const base = fileBase(chat);
  if (format === 'json') return { name: `${base}.json`, type: 'application/json', body: JSON.stringify(chatJson(chat), null, 2) };
  if (format === 'txt') return { name: `${base}.txt`, type: 'text/plain; charset=utf-8', body: renderTxt(chat, { timeZone }) };
  if (format === 'html') {
    const [p] = renderChatHtml(chat, { base, timeZone, avatars, headline, maxBytes: 0, indexHref: null });
    return { name: p.name, type: 'text/html; charset=utf-8', body: p.html };
  }
  throw new Error(`unknown format: ${format} (use ${FORMATS.join(', ')})`);
}

/* ------------------------------ the archive ------------------------------ */

const EXPORT_KINDS = new Set(['message', 'deleted', 'bot', 'group-event', 'snapshot']);

/**
 * Every record an export needs from a DataArchive, oldest first. Reads files on
 * this machine only. All of them, whatever the date filter: an edit, reaction
 * or deletion inside the window can point at a message, and a name can come
 * from a record, outside it. buildChats() applies the dates.
 */
export function archiveRecords(archive) {
  return archive.search({
    keep: (r) => EXPORT_KINDS.has(r.kind) && (r.kind !== 'snapshot' || r.name === 'rosters'),
    limit: 100_000_000,
    oldestFirst: true,
  });
}

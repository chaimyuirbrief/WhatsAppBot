/* Chat export: archive -> HTML / JSON / text, WhatsApp .txt import, the CLI,
   the panel routes, and that none of it calls WhatsApp.
   Run: node test/chat-export.test.mjs */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { DataArchive } from '../src/core/data-archive.js';
import {
  buildChats, renderChatHtml, renderIndexHtml, renderTxt, parseExportedTxt, writeExport,
  singleFile, archiveRecords, mediaOf, chatJson, fileBase,
} from '../src/core/chat-export.js';
import { parseArgs, run } from '../bin/export-chats.js';
import { createApiRouter } from '../src/web/api.js';
import { hashPassword } from '../src/util/crypto.js';

let pass = 0, fail = 0;
const ok = (c, m) => { c ? (pass++, console.log(`  ok   ${m}`)) : (fail++, console.log(`  FAIL ${m}`)); };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wa-export-'));

const T0 = Date.UTC(2026, 0, 5, 10, 15, 0);
const G = '120363000000000001@g.us';
const A = '15550000001@s.whatsapp.net';
const B = '15550000002@s.whatsapp.net';
const DM = '15550000003@s.whatsapp.net';
const sec = (t) => Math.floor(t / 1000);

/** A small archive with one of everything, written the way the bot writes it. */
function seed(dir) {
  let now = T0;
  const a = new DataArchive({ dataDir: dir, now: () => now });
  const m = (chat, id, from, message, t, extra = {}) => a.recordMessage({
    key: { remoteJid: chat, id, participant: chat.endsWith('@g.us') ? from : undefined, fromMe: from === 'me' },
    pushName: extra.pushName, messageTimestamp: sec(t), message,
  });
  m(G, 'M1', A, { conversation: 'first <script>alert(1)</script>' }, T0, { pushName: 'Alice' });
  m(G, 'M2', B, { extendedTextMessage: { text: 'a reply', contextInfo: { stanzaId: 'M1', participant: A } } }, T0 + 60_000, { pushName: 'Bob' });
  m(G, 'M3', A, { imageMessage: { caption: 'look', mimetype: 'image/jpeg', fileLength: 20480, jpegThumbnail: Buffer.alloc(500) } }, T0 + 120_000, { pushName: 'Alice' });
  m(G, 'R1', B, { reactionMessage: { text: '👍', key: { id: 'M1' } } }, T0 + 130_000);
  m(G, 'R2', A, { reactionMessage: { text: '😂', key: { id: 'M2' } } }, T0 + 131_000);
  m(G, 'R3', A, { reactionMessage: { text: '', key: { id: 'M2' } } }, T0 + 132_000);     // took it back
  m(G, 'E1', B, { protocolMessage: { type: 14, key: { id: 'M2' }, editedMessage: { conversation: 'a better reply' } } }, T0 + 140_000);
  m(G, 'D1', A, { protocolMessage: { type: 0, key: { id: 'M3' } } }, T0 + 150_000);
  // The bot's own message, echoed back by WhatsApp, and its send record.
  now = T0 + 160_000;
  a.recordBot({ jid: G, content: { text: 'bot says hi' }, result: { key: { id: 'BOT1' } } });
  m(G, 'BOT1', 'me', { conversation: 'bot says hi' }, T0 + 160_000);
  a.recordBot({ jid: G, content: { text: 'never arrived' }, error: new Error('connection closed') });
  a.recordGroupEvent({ ts: T0 + 170_000, groupJid: G, groupName: 'Test group', action: 'add', actor: null, targets: [{ jid: DM, number: '15550000003' }] });
  // A direct message, a day later.
  now = T0 + 86_400_000;
  m(DM, 'P1', DM, { conversation: 'hello in private' }, now, { pushName: 'Carol' });
  return a;
}

console.log('=== archive -> chats ===');
const dir = tmp();
const archive = seed(dir);
const records = archiveRecords(archive);
{
  const chats = buildChats(records, {});
  ok(chats.length === 2, `two chats (${chats.length})`);
  const g = chats.find((c) => c.jid === G);
  const dm = chats.find((c) => c.jid === DM);
  ok(g.title === 'Test group', 'group title from the archived group events');
  ok(buildChats(records, { names: { [G]: 'Cached name' } }).find((c) => c.jid === G).title === 'Cached name', "the bot's cached group list wins");
  ok(dm.title === 'Carol' && dm.number === '15550000003', 'a direct chat is titled by the push name, with its number');
  ok(chats[0].jid === DM, 'newest chat first');
  const by = Object.fromEntries(g.messages.filter((x) => !x.system).map((x) => [x.id, x]));
  ok(by.M1.name === 'Alice' && by.M1.number === '15550000001', 'sender name and number');
  ok(by.M2.replyTo?.id === 'M1', 'reply kept');
  ok(by.M1.reactions['15550000002'] === '👍', 'reaction applied to its target');
  ok(Object.keys(by.M2.reactions).length === 0, 'a reaction taken back is gone');
  ok(by.M2.edits.at(-1)?.text === 'a better reply' && by.M2.text === 'a reply', 'edit shown with the original kept');
  ok(by.M3.deleted && by.M3.text === 'look', 'a deleted message is marked, and what it said is kept');
  ok(by.M3.media?.kind === 'photo' && by.M3.media.bytes === 20480 && by.M3.media.mimetype === 'image/jpeg', 'media described from the message, not downloaded');
  ok(g.messages.filter((x) => x.text === 'bot says hi').length === 1, "the bot's echoed message appears once");
  const failed = g.messages.find((x) => x.text === 'never arrived');
  ok(failed?.fromMe && failed.failed, 'a failed send is shown as not delivered');
  ok(g.messages.some((x) => x.system && /\+15550000003 joined/.test(x.text)), 'joins appear as system lines');
  ok(g.count === 5, `system lines are not counted as messages (${g.count})`);

  const day1 = buildChats(records, { to: T0 + 3_600_000 });
  ok(day1.length === 1 && day1[0].jid === G, 'a date range drops chats with nothing in it');
  ok(buildChats(records, { to: T0 + 3_600_000, keepEmpty: true }).length === 2, 'keepEmpty keeps them');
  ok(buildChats(records, { from: T0 + 1000 }).find((c) => c.jid === G).messages.every((x) => x.id !== 'M1'), 'from leaves out earlier messages');
  ok(buildChats(records, { include: ['+1 555 000 0003'] }).map((c) => c.jid).join() === DM, 'include by number, however it is typed');
  ok(buildChats(records, { include: [G] }).map((c) => c.jid).join() === G, 'include by group id');
  ok(buildChats(records, { exclude: ['15550000003'] }).map((c) => c.jid).join() === G, 'exclude by number');
  ok(mediaOf({ message: { audioMessage: { ptt: true, seconds: 4 } } }).kind === 'voice note', 'voice notes are labelled');
  ok(mediaOf({ message: { conversation: 'x' } }) === null, 'text has no media');
}

console.log('=== HTML ===');
{
  const [g] = buildChats(records, { include: [G] });
  const [p] = renderChatHtml(g, { base: 'g', timeZone: 'UTC' });
  const html = p.html;
  ok(html.startsWith('<!doctype html>') && /<style>/.test(html), 'a complete page with its styles inline');
  ok(!/<script/i.test(html), 'no scripts, and message text cannot inject one');
  ok(html.includes('first &lt;script&gt;alert(1)&lt;/script&gt;'), 'text is escaped');
  ok(!/(src|href)=["']?(https?:)?\/\//i.test(html) && !/@import|url\(/i.test(html), 'nothing is loaded from the network: opens offline');
  ok(/href="g\.html#m-M1"/.test(html) && /id="m-M1"/.test(html), 'a reply links to the message it answers');
  ok(/class="tag">deleted/.test(html) && /not delivered/.test(html), 'deleted and undelivered are marked');
  ok(/edited 10:17: a better reply/.test(html), 'edits are shown with their 24-hour time');
  ok(/\[photo: image\/jpeg, 20 KB\]/.test(html), 'the photo is a labelled placeholder');
  ok(/<div class="av"[^>]*>A<\/div>/.test(html), 'initials stand in for profile pictures');
  ok(!/class="av"/.test(renderChatHtml(g, { timeZone: 'UTC', avatars: false })[0].html), 'and can be turned off');
  ok(/<span>2026-01-05<\/span>/.test(html) && !/\b[AP]M\b/.test(html), 'day headers, 24-hour clock only');
  ok(/<title>Group: Test group<\/title>/.test(renderChatHtml(g, { headline: 'Group: ??' })[0].html), 'headline with ?? replaced by the chat name');

  const pages = renderChatHtml(g, { base: 'g', timeZone: 'UTC', maxBytes: 700 });
  ok(pages.length > 1 && pages[1].name === 'g-2.html', `split into pages under the size (${pages.length})`);
  ok(pages[0].html.includes('href="g-2.html"') && pages[1].html.includes('href="g.html"'), 'pages link to each other');
  const replyPage = pages.find((x) => x.html.includes('id="m-M2"'));
  const m1Page = pages.find((x) => x.html.includes('id="m-M1"'));
  ok(replyPage && m1Page && replyPage !== m1Page && replyPage.html.includes(`href="${m1Page.name}#m-M1"`), 'a reply links across pages');

  const idx = renderIndexHtml(buildChats(records), new Map([[G, 'chats/g.html'], [DM, 'chats/d.html']]), { timeZone: 'UTC' });
  ok(idx.includes('href="chats/g.html"') && idx.includes('Carol') && idx.includes('2 chats'), 'index lists every chat');
}

console.log('=== text and JSON ===');
{
  const [g] = buildChats(records, { include: [G] });
  const txt = renderTxt(g, { timeZone: 'UTC' });
  ok(txt.split('\n')[0] === '2026-01-05 10:15 - Alice: first <script>alert(1)</script>', 'WhatsApp-style lines, 24-hour');
  ok(/\[reactions\] 👍 \+15550000002/.test(txt), 'reactions in the text');
  ok(/\[deleted\] \[photo/.test(txt) && /\[not delivered\]/.test(txt), 'deleted and undelivered in the text');
  const j = chatJson(g);
  ok(j.messages.length === g.messages.length && j.messages.every((m) => !('raw' in m)), 'JSON has every message and no raw payloads');
  ok(fileBase(g) !== fileBase({ ...g, jid: 'other@g.us' }) && /^test-group-[0-9a-f]{8}$/.test(fileBase(g)), 'file names are safe and never collide');
}

console.log('=== WhatsApp .txt import ===');
{
  const sample = [
    '31/12/2025, 21:15 - Messages and calls are end-to-end encrypted.',
    '31/12/2025, 21:16 - Dana: happy new year',
    'second line',
    '31/12/2025, 21:17 - Eli: <Media omitted>',
    '01/01/2026, 00:01 - Dana: This message was deleted',
    '01/01/2026, 00:02 - Eli: fixed it <This message was edited>',
  ].join('\n');
  const c = parseExportedTxt(sample, { timeZone: 'UTC', firstIsMe: true });
  const real = c.messages.filter((m) => !m.system);
  ok(c.messages[0].system, 'lines without a sender are system lines');
  ok(real[0].fromMe && real[0].text === 'happy new year\nsecond line', 'first sender is me, continuation lines are joined');
  ok(real[0].ts === Date.UTC(2025, 11, 31, 21, 16), 'day-first worked out from 31/12, in the given zone');
  ok(real[1].media?.kind === 'attachment' && real[1].name === 'Eli', 'media omitted becomes a placeholder');
  ok(real[2].deleted, 'deleted');
  ok(real[3].text === 'fixed it' && real[3].edits.length === 1, 'edited marker');
  ok(parseExportedTxt('1/13/26, 09:00 - Dana: hi', { timeZone: 'UTC' }).messages[0].ts === Date.UTC(2026, 0, 13, 9), 'month-first worked out from 1/13');
  ok(parseExportedTxt('[2026-01-05 10:15:30] Dana: hi', { timeZone: 'America/New_York' }).messages[0].ts === Date.UTC(2026, 0, 5, 15, 15, 30), 'year-first with seconds, in a zone with an offset');
  let e = null;
  try { parseExportedTxt('31/12/2025, 9:16 pm - Dana: hi'); } catch (err) { e = err; }
  ok(/12-hour clock/.test(e?.message ?? ''), 'a 12-hour export is refused, not guessed at');

  // What the bot writes, it can read back.
  const [g] = buildChats(records, { include: [G] });
  const back = parseExportedTxt(renderTxt(g, { timeZone: 'UTC' }), { timeZone: 'UTC' });
  ok(back.messages.filter((m) => !m.system).length >= 5 && back.messages[0].ts === T0, 'its own text export imports back');
}

console.log('=== writing an export, and the CLI ===');
{
  const out = path.join(tmp(), 'out');
  const r = writeExport(buildChats(records), out, { formats: ['html', 'json', 'txt'], perChat: true, timeZone: 'UTC' });
  ok(fs.existsSync(path.join(out, 'index.html')), 'index.html');
  ok(r.files.filter((f) => f.startsWith('chats/')).length === 2 && r.files.filter((f) => f.startsWith('json/')).length === 2 && r.files.filter((f) => f.startsWith('txt/')).length === 2, 'a page, a JSON and a text file per chat');
  const page = fs.readFileSync(path.join(out, r.files.find((f) => f.startsWith('chats/'))), 'utf8');
  ok(page.includes('href="../index.html"'), 'chat pages link back to the index');
  const one = writeExport(buildChats(records), path.join(tmp(), 'o2'), { formats: ['json'] });
  ok(one.files.join() === 'result.json' && JSON.parse(fs.readFileSync(path.join(one.dir, 'result.json'))).chats.length === 2, 'one result.json without --per-chat');
  let bad = null;
  try { writeExport([], tmp(), { formats: ['pdf'] }); } catch (err) { bad = err; }
  ok(/unknown format/.test(bad?.message ?? ''), 'unknown formats are refused');

  const o = parseArgs(['--json', '--txt', '--include', G, '+15550000003', '--to', '2026-01-10', '--no-avatar', '--tz', 'UTC']);
  ok(o.formats.join() === 'json,txt' && o.include.length === 2 && !o.avatars && o.tz === 'UTC', 'options parse');
  ok(parseArgs([]).formats.join() === 'html', 'HTML by default');
  for (const [args, re] of [[['--from', '5/1/2026'], /YYYY-MM-DD/], [['--tz', 'Nowhere/City'], /time zone/], [['--zip'], /unknown option/]]) {
    let x = null;
    try { parseArgs(args); } catch (err) { x = err; }
    ok(re.test(x?.message ?? ''), `refuses ${args.join(' ')}`);
  }
  const txtFile = path.join(tmp(), 'WhatsApp Chat with Dana.txt');
  fs.writeFileSync(txtFile, '31/12/2025, 21:16 - Dana: from the phone\n');
  const res = run({ ...parseArgs(['--html', '--json', '-o', path.join(tmp(), 'cli'), '--tz', 'UTC']), importTxt: [txtFile] }, { dataDir: dir });
  const json = JSON.parse(fs.readFileSync(path.join(res.dir, 'result.json')));
  ok(res.chats === 3 && json.chats.some((c) => c.title === 'Dana' && c.messages[0].text === 'from the phone'), 'the CLI exports the archive plus an imported .txt chat');
  const def = run(parseArgs(['--json']), { dataDir: dir, now: T0 });
  ok(def.dir.startsWith(path.join(dir, 'exports')), 'by default it writes under data/exports');
}

console.log('=== no WhatsApp calls ===');
{
  const src = fs.readFileSync(new URL('../src/core/chat-export.js', import.meta.url), 'utf8')
    + fs.readFileSync(new URL('../bin/export-chats.js', import.meta.url), 'utf8');
  const imports = [...src.matchAll(/from '([^']+)'/g)].map((m) => m[1]);
  ok(imports.every((i) => i.startsWith('node:fs') || i.startsWith('node:path') || i.startsWith('node:crypto') || i.startsWith('node:url') || /util\/format|data-archive|chat-export/.test(i)),
    `imports only the filesystem, crypto and local helpers (${imports.join(', ')})`);
  ok(!/\bfetch\(|https?\.request|sendMessage|profilePictureUrl|downloadMedia|groupMetadata|onWhatsApp/.test(src), 'no network, no socket, no profile or media calls');
}

console.log('=== panel routes ===');
{
  const cfg = { web: { admins: [{ username: 'alice', passwordHash: hashPassword('averylongpassword'), role: 'admin', createdAt: T0 }], adminPasswordHash: '' }, whatsapp: {}, lockdown: { timezone: 'UTC' }, logging: {}, email: {}, announce: {}, moderation: {}, audits: { linksGroups: [] } };
  const data = {};
  const stateStore = {
    namespace: (ns) => ({
      get: (k, fb = null) => (data[ns]?.[k] ?? fb),
      set: (k, v) => { (data[ns] ??= {})[k] = v; },
      push: (k, v) => { ((data[ns] ??= {})[k] ??= []).unshift(v); },
      all: () => ({ ...data[ns] }),
      delete: (k) => { delete data[ns]?.[k]; },
    }),
  };
  // A bot whose socket blows up if anything touches it.
  const bot = {
    archive,
    groups: () => [{ jid: G, subject: 'Cached group' }],
    status: () => ({}), isConnected: () => true, groupCacheAge: () => 0,
  };
  let touched = 0;
  Object.defineProperty(bot, 'sock', { get() { touched++; throw new Error('the export touched the socket'); } });
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.session = { user: { username: 'alice', role: 'admin' } }; next(); });
  app.use('/api', createApiRouter({
    configStore: { get: () => cfg, update: () => cfg }, bot,
    queue: { snapshot: () => ({}) }, pluginManager: { list: () => [] }, stateStore,
    fileLogger: { tail: () => [], files: () => [] }, alerts: {}, lockScheduler: { status: () => ({}) },
  }));
  const srv = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const get = async (p) => {
    const r = await fetch(`http://127.0.0.1:${srv.address().port}/api${p}`);
    return { status: r.status, type: r.headers.get('content-type'), disp: r.headers.get('content-disposition'), text: await r.text() };
  };
  const list = await get('/export/chats');
  const body = JSON.parse(list.text);
  ok(list.status === 200 && body.chats.length === 2 && body.chats.some((c) => c.title === 'Cached group') && !('messages' in body.chats[0]), 'GET /export/chats lists chats, with cached names, without the messages');
  const h = await get(`/export/chat?chat=${encodeURIComponent(G)}&format=html`);
  ok(h.status === 200 && /text\/html/.test(h.type) && /attachment; filename="cached-group-[0-9a-f]{8}\.html"/.test(h.disp), 'a chat downloads as one HTML file');
  ok(h.text.includes('a better reply') && !h.text.includes('href="index.html"'), 'the download is self-contained');
  const t = await get(`/export/chat?chat=15550000003&format=txt&tz=UTC`);
  ok(t.status === 200 && t.text.startsWith('2026-01-06 10:15 - Carol: hello in private'), 'a direct chat by number, as text, in the asked zone');
  const all = await get('/export/chat?format=json');
  ok(all.status === 200 && JSON.parse(all.text).chats.length === 2, 'every chat at once as JSON');
  ok((await get('/export/chat?format=html')).status === 400, 'every chat at once only as JSON');
  ok((await get('/export/chat?chat=nope@g.us&format=html')).status === 404, 'an unknown chat is a 404');
  ok((await get(`/export/chat?chat=${encodeURIComponent(G)}&format=pdf`)).status === 400, 'an unknown format is refused');
  ok((await get('/export/chats?from=5/1/2026')).status === 400, 'a bad date is refused');
  const ranged = JSON.parse((await get('/export/chats?to=2026-01-05&tz=UTC')).text);
  ok(ranged.chats.length === 1, 'date range on the list');
  ok(data.audit?.events?.some((e) => e.action === 'exported chats'), 'downloads are in the portal log');
  ok(touched === 0, 'the WhatsApp socket was never touched');
  srv.close();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

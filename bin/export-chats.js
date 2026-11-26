#!/usr/bin/env node
/**
 * Export chats from the bot's data archive as HTML, JSON and/or text.
 *
 *   node bin/export-chats.js [-o DIR] [--html] [--json] [--txt] [--per-chat]
 *        [--pretty] [--from YYYY-MM-DD] [--to YYYY-MM-DD]
 *        [--include JID|NUMBER ...] [--exclude JID|NUMBER ...]
 *        [--keep-empty] [--no-avatar] [--headline "Chat: ??"]
 *        [--split BYTES] [--tz Zone/Name]
 *        [--import-txt FILE ...] [--day-first|--month-first] [--first-is-me]
 *
 * Reads data/archive on this machine. It never connects to WhatsApp and
 * makes no network calls at all: no avatars are fetched, no media is
 * downloaded, nothing checks for updates. It can run while the bot runs.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DataArchive } from '../src/core/data-archive.js';
import { buildChats, writeExport, archiveRecords, parseExportedTxt, FORMATS, DEFAULT_MAX_PAGE_BYTES } from '../src/core/chat-export.js';
import { fmtDateTime } from '../src/util/format.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');

export function parseArgs(argv) {
  const o = { formats: [], include: [], exclude: [], importTxt: [], perChat: false, pretty: false, keepEmpty: false, avatars: true, dayFirst: null, firstIsMe: false, maxBytes: DEFAULT_MAX_PAGE_BYTES, out: null, from: null, to: null, tz: null, headline: null };
  const list = (key) => { while (argv.length && !argv[0].startsWith('--')) o[key].push(argv.shift()); };
  const day = (s, end) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s))) throw new Error(`dates are YYYY-MM-DD, not "${s}"`);
    const t = new Date(`${s}T${end ? '23:59:59.999' : '00:00:00'}`).getTime();
    if (Number.isNaN(t)) throw new Error(`not a date: ${s}`);
    return t;
  };
  argv = [...argv];
  while (argv.length) {
    const a = argv.shift();
    if (a === '-o' || a === '--output') o.out = argv.shift();
    else if (a === '--html' || a === '--json' || a === '--txt') o.formats.push(a.slice(2));
    else if (a === '--per-chat') o.perChat = true;
    else if (a === '--pretty') o.pretty = true;
    else if (a === '--from') o.from = day(argv.shift(), false);
    else if (a === '--to') o.to = day(argv.shift(), true);
    else if (a === '--include') list('include');
    else if (a === '--exclude') list('exclude');
    else if (a === '--import-txt') list('importTxt');
    else if (a === '--keep-empty') o.keepEmpty = true;
    else if (a === '--no-avatar') o.avatars = false;
    else if (a === '--headline') o.headline = argv.shift();
    else if (a === '--split') o.maxBytes = Math.max(0, Number(argv.shift()) || 0);
    else if (a === '--tz') o.tz = argv.shift();
    else if (a === '--day-first') o.dayFirst = true;
    else if (a === '--month-first') o.dayFirst = false;
    else if (a === '--first-is-me') o.firstIsMe = true;
    else if (a === '-h' || a === '--help') o.help = true;
    else throw new Error(`unknown option: ${a}`);
  }
  if (!o.formats.length) o.formats = ['html'];
  for (const f of o.formats) if (!FORMATS.includes(f)) throw new Error(`unknown format ${f}`);
  if (o.tz) {
    try { new Intl.DateTimeFormat('en-GB', { timeZone: o.tz }); } catch { throw new Error(`unknown time zone: ${o.tz}`); }
  }
  return o;
}

export function run(o, { dataDir = DATA_DIR, now = Date.now() } = {}) {
  const archive = new DataArchive({ dataDir });
  const chats = buildChats(archiveRecords(archive), {
    from: o.from, to: o.to, include: o.include, exclude: o.exclude, keepEmpty: o.keepEmpty,
  });
  for (const file of o.importTxt) {
    const c = parseExportedTxt(fs.readFileSync(file, 'utf8'), {
      title: path.basename(file).replace(/\.txt$/i, '').replace(/^WhatsApp Chat (with|-) /i, ''),
      dayFirst: o.dayFirst, firstIsMe: o.firstIsMe, timeZone: o.tz,
    });
    c.messages = c.messages.filter((m) => (o.from == null || m.ts >= o.from) && (o.to == null || m.ts <= o.to));
    c.count = c.messages.filter((m) => !m.system).length;
    if (c.count || o.keepEmpty) chats.push(c);
  }
  const stamp = fmtDateTime(now, o.tz).replace(/[ :]/g, '-');
  const out = o.out ?? path.join(dataDir, 'exports', stamp);
  return writeExport(chats, out, { formats: o.formats, perChat: o.perChat, pretty: o.pretty, timeZone: o.tz, avatars: o.avatars, headline: o.headline, maxBytes: o.maxBytes, now });
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('export-chats.js')) {
  try {
    const o = parseArgs(process.argv.slice(2));
    if (o.help) {
      console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').match(/\/\*\*([\s\S]*?)\*\//)[1].replace(/^ \* ?/gm, ''));
      process.exit(0);
    }
    const r = run(o);
    console.log(`exported ${r.chats} chat${r.chats === 1 ? '' : 's'} (${r.files.length} file${r.files.length === 1 ? '' : 's'}) to ${r.dir}`);
    if (o.formats.includes('html')) console.log(`open ${path.join(r.dir, 'index.html')}`);
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
}

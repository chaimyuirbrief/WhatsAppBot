import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import log from '../util/logger.js';
import { MASK } from '../config/store.js';
import { verifyEmail, sendTestEmail, PRESETS } from '../util/mailer.js';
import {
  needsSetup, setupSuperAdmin, authenticate, requireAuth, requireSuperAdmin,
  migrateIfNeeded, listAdmins, addAdmin, removeAdmin, resetPassword, findAdmin,
  isRateLimited, recordFailure, clearFailures,
  startSession, setSessionMinutes, sessionMinutesFor, sessionExpiresAt,
  DEFAULT_ADMIN_SESSION_MINUTES, MAX_SESSION_MINUTES,
} from './auth.js';
import { verifyPassword } from '../util/crypto.js';
import { fmtBytes, numberDigits, numberProblem, fmtNumber } from '../util/format.js';
import { aggregateMembers, memberDetail } from '../core/members.js';
import { linksAudit, linksGroupsOf } from '../core/links-audit.js';
import { buildChats, archiveRecords, singleFile, chatJson, FORMATS } from '../core/chat-export.js';
import { queryAudit, summarize, classify } from '../core/audit.js';
import {
  collectBackup, packBackup, unpackBackup, inspectBackup, restoreBackup,
  backupFilename, safeManifest, SECTIONS, MIN_PASSPHRASE,
} from '../core/backup.js';
import { zmanOptions, previewZmanim, locationError, normalizeLocation } from '../core/zmanim.js';
import { upcomingShabbosWindows, nextFridayIn } from '../core/lockdown.js';

const logger = log.scope('api');

// Only a fallback: index.js passes the real paths in. Kept so the router can
// still be mounted standalone (tests, a future embedding) without blowing up.
const APP_ROOT_FALLBACK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * A page size from a query string: `fallback` when absent or nonsense, clamped
 * to [1, max] otherwise. Never returns 0 - callers read that as "unlimited".
 */
/** A form POST came from this panel's own page. No Origin header (an old
    browser, or a non-browser client) is allowed: the CSRF risk is a browser
    on another site, and every current browser sends Origin on a POST. Behind a
    reverse proxy or tunnel, the public host arrives as X-Forwarded-Host. */
export function sameOriginPost(req) {
  const origin = req.get('origin');
  if (origin === undefined) return true;
  let host;
  try { host = new URL(origin).host.toLowerCase(); } catch { return false; }   // includes "null"
  const own = [req.get('host'), req.get('x-forwarded-host')?.split(',')[0]]
    .filter(Boolean).map((h) => h.trim().toLowerCase());
  return own.includes(host);
}

function clampPage(raw, fallback, max) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(max, Math.floor(n));
}

export function createApiRouter({ configStore, bot, queue, pluginManager, stateStore, fileLogger, alerts, lockScheduler, dataDir, appRoot }) {
  const router = express.Router();
  // Where this install keeps its data and its .env. Passed in rather than
  // recomputed so the API agrees with index.js about DATA_DIR, including when
  // it has been overridden by the environment.
  const DATA_DIR = dataDir ?? path.join(APP_ROOT_FALLBACK, 'data');
  const APP_ROOT = appRoot ?? APP_ROOT_FALLBACK;
  const guard = requireAuth(configStore);
  const superGuard = requireSuperAdmin(configStore);
  migrateIfNeeded(configStore);

  // Audit trail: every successful mutating request is recorded with the acting
  // admin, so each action is attributable. Sensitive body fields are dropped.
  const auditStore = stateStore.namespace('audit');
  function audit(req, action, detail) {
    // Tells the catch-all below that this request has described itself, so it
    // does not also file a bare "POST /admins" beside "add admin \"bob\"".
    req._audited = true;
    auditStore.push('events', {
      ts: Date.now(),
      user: req.session?.user?.username ?? '?',
      role: req.session?.user?.role ?? '?',
      ip: req.ip,
      action,
      detail: detail ?? `${req.method} ${req.path}`,
    }, 2000);
  }
  // Catch-all so nothing goes unrecorded: any mutating request that did not
  // describe itself is filed by method and path. Routes that DID call audit()
  // are skipped - recording both produced two entries for one action, which
  // doubled every count and filled each admin's trail with a shadow copy.
  router.use((req, res, next) => {
    if (['POST', 'PUT', 'DELETE'].includes(req.method) && req.session?.user
        && !req.path.startsWith('/auth/')) {
      res.on('finish', () => {
        if (res.statusCode < 400 && !req._audited) audit(req, `${req.method} ${req.path}`);
      });
    }
    next();
  });

  /* ----------------------------- auth ----------------------------- */

  router.get('/auth/status', (req, res) => {
    const me = req.session?.user ? findAdmin(configStore, req.session.user.username) : null;
    res.json({
      setupRequired: needsSetup(configStore),
      // Not behind `guard` — the sign-in page polls this. So the account is
      // resolved from config here too: a session whose account was removed or
      // whose role changed must not keep reporting what it said at sign-in.
      authed: !!req.session?.user && !!me,
      user: me ? { username: me.username, role: me.role } : null,
      // So the panel can warn before it happens rather than failing a click.
      sessionMinutes: me ? sessionMinutesFor(me) : null,
      sessionExpiresAt: me ? sessionExpiresAt(me, req.session?.loginAt) : null,
    });
  });

  router.post('/auth/setup', (req, res) => {
    if (!needsSetup(configStore)) return res.status(409).json({ error: 'already-configured' });
    try {
      setupSuperAdmin(configStore, req.body?.password);
      startSession(configStore, req, { username: 'superadmin', role: 'superadmin' });
      audit(req, 'setup super-admin');
      res.json({ ok: true, user: req.session.user });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  router.post('/auth/login', (req, res) => {
    if (isRateLimited(req)) return res.status(429).json({ error: 'Too many attempts. Wait 15 minutes.' });
    const user = authenticate(configStore, req.body?.username, req.body?.password);
    if (user) {
      clearFailures(req);
      startSession(configStore, req, user);
      const me = findAdmin(configStore, user.username);
      audit(req, 'login');
      return res.json({
        ok: true, user,
        sessionMinutes: sessionMinutesFor(me),
        sessionExpiresAt: sessionExpiresAt(me, req.session.loginAt),
      });
    }
    recordFailure(req);
    res.status(401).json({ error: 'Wrong username or password' });
  });

  /* The sign-in form's own POST (application/x-www-form-urlencoded).
     A password manager offers to save a login when it sees a form really
     submitted and the page move on; a fetch() behind preventDefault() is
     invisible to Safari, Firefox and Samsung Internet. So a fresh sign-in is
     the browser's form post, answered with a 303 back to the panel. The JSON
     route above stays for re-sign-in after a timeout (which must not reload
     the page) and for anything scripted. */
  router.post('/auth/signin', express.urlencoded({ extended: false, limit: '4kb' }), (req, res) => {
    const back = (result) => res.redirect(303, result ? `/?signin=${result}` : '/');
    // Login CSRF: another site must not be able to sign this browser in to an
    // account of its choosing. Browsers send Origin on every form POST.
    if (!sameOriginPost(req)) return back('refused');
    if (isRateLimited(req)) return back('limited');
    const user = authenticate(configStore, req.body?.username, req.body?.password);
    if (!user) { recordFailure(req); return back('wrong'); }
    clearFailures(req);
    startSession(configStore, req, user);
    audit(req, 'login');
    // Saved before redirecting, or the panel can load before the session exists.
    req.session.save((err) => (err ? res.redirect(303, '/?signin=error') : back(null)));
  });

  router.post('/auth/logout', (req, res) => {
    audit(req, 'logout');
    req.session.destroy(() => res.json({ ok: true }));
  });

  /* ---------------------- admin account management ---------------- */

  router.get('/admins', guard, (req, res) => {
    res.json({
      admins: listAdmins(configStore),
      me: req.session.user,
      // The form needs the same limits the server enforces.
      sessionLimits: {
        defaultMinutes: DEFAULT_ADMIN_SESSION_MINUTES,
        maxMinutes: MAX_SESSION_MINUTES,
      },
    });
  });

  router.post('/admins', guard, superGuard, (req, res) => {
    try {
      addAdmin(configStore, req.body?.username, req.body?.password, req.body?.role || 'admin', req.body?.sessionMinutes);
      audit(req, `add admin "${req.body?.username}" (${req.body?.role || 'admin'})`);
      res.json({ ok: true, admins: listAdmins(configStore) });
    } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
  });

  router.delete('/admins/:username', guard, superGuard, (req, res) => {
    try {
      removeAdmin(configStore, req.params.username);
      audit(req, `remove admin "${req.params.username}"`);
      res.json({ ok: true, admins: listAdmins(configStore) });
    } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
  });

  /**
   * How long an account may stay signed in. Super-admin only, and it takes
   * effect on any session that account already has - requireAuth re-reads
   * this on every request.
   */
  router.post('/admins/:username/session', guard, superGuard, (req, res) => {
    try {
      const mins = setSessionMinutes(configStore, req.params.username, req.body?.minutes);
      audit(req, `set session timeout for "${req.params.username}" to ${mins === 0 ? 'no timeout' : `${mins} min`}`);
      res.json({ ok: true, minutes: mins, admins: listAdmins(configStore) });
    } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
  });

  router.post('/admins/:username/reset', guard, superGuard, (req, res) => {
    try {
      resetPassword(configStore, req.params.username, req.body?.password);
      audit(req, `reset password for "${req.params.username}"`);
      res.json({ ok: true });
    } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
  });

  /** Any signed-in admin can change THEIR OWN password. */
  router.post('/auth/password', guard, (req, res) => {
    const { current, next } = req.body ?? {};
    const me = findAdmin(configStore, req.session.user.username);
    if (!me || !verifyPassword(current, me.passwordHash)) {
      return res.status(401).json({ error: 'Current password is wrong' });
    }
    try {
      resetPassword(configStore, me.username, next);
      audit(req, 'changed own password');
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  /* ------------------------------ audit --------------------------- */

  /**
   * The audit log, filtered.
   *
   * `?user=` narrows to one admin, `?category=` to one kind of action (see
   * core/audit.js), `?search=` is free text, `?order=oldest` flips it.
   * The response carries counts for EVERY category and user across the
   * unfiltered log, so the filter controls can show totals without a second
   * request and without the chips changing as you click them.
   */
  router.get('/audit', guard, (req, res) => {
    const all = auditStore.get('events', []);
    // Clamp, don't coerce: `Number('-5') || 200` keeps -5, which then collapses
    // to 0, which queryAudit reads as "no limit at all" - the opposite of what
    // a caller asking for a small page meant.
    const limit = clampPage(req.query.limit, 200, 1000);
    const { events, total } = queryAudit(all, {
      user: req.query.user ?? '',
      category: req.query.category ?? 'all',
      search: req.query.search ?? '',
      order: req.query.order === 'oldest' ? 'oldest' : 'newest',
      limit,
      offset: Math.max(0, Number(req.query.offset) || 0),
    });
    res.json({
      events: events.map((e) => ({ ...e, category: classify(e) })),
      total,
      shown: events.length,
      summary: summarize(all),
    });
  });

  /**
   * One admin's own trail. Same data as `/audit?user=`, but it also reports
   * which account it belongs to, so the caller can tell "this admin has done
   * nothing" apart from "no such admin".
   */
  router.get('/admins/:username/audit', guard, (req, res) => {
    const account = findAdmin(configStore, req.params.username);
    if (!account) return res.status(404).json({ error: 'no such account' });
    const all = auditStore.get('events', []);
    const mine = queryAudit(all, { user: account.username }).events;
    const { events } = queryAudit(mine, {
      category: req.query.category ?? 'all',
      search: req.query.search ?? '',
      limit: clampPage(req.query.limit, 50, 500),
    });
    res.json({
      user: account.username,
      role: account.role,
      lastLogin: account.lastLogin ?? null,
      createdAt: account.createdAt ?? null,
      events: events.map((e) => ({ ...e, category: classify(e) })),
      summary: summarize(mine),
    });
  });

  router.delete('/audit', guard, superGuard, (req, res) => {
    audit(req, 'cleared the audit log');
    auditStore.set('events', auditStore.get('events', []).slice(0, 1));
    res.json({ ok: true });
  });

  /* ---------------------------- config ---------------------------- */

  router.get('/config', guard, (req, res) => {
    res.json(configStore.redacted());
  });

  router.put('/config', guard, async (req, res) => {
    try {
      const patch = req.body ?? {};
      // The password hash is managed through /auth/password only.
      if (patch.web) delete patch.web.adminPasswordHash;

      // Guard against a form submitted while the group list was unavailable
      // clearing a working configuration. Clearing it deliberately is still
      // possible via ?allowEmptyGroups=1.
      const current = configStore.get();
      if (patch.moderation
          && Array.isArray(patch.moderation.groups)
          && patch.moderation.groups.length === 0
          && (current.moderation?.groups?.length ?? 0) > 0
          && req.query.allowEmptyGroups !== '1') {
        logger.warn('ignored an empty moderation.groups update - kept the existing configuration');
        delete patch.moderation.groups;
      }
      const updated = configStore.update(patch);
      await pluginManager.notifyConfigChange(updated);
      logger.info('configuration updated');
      res.json(configStore.redacted());
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  /* --------------------------- whatsapp --------------------------- */

  router.get('/wa/status', guard, (req, res) => {
    res.json(bot.status());
  });

  router.post('/wa/start', guard, async (req, res) => {
    try {
      bot.start().catch((err) => logger.error(`start failed: ${err.message}`));
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  router.post('/wa/stop', guard, async (req, res) => {
    await bot.stop();
    res.json({ ok: true });
  });

  router.post('/wa/logout', guard, async (req, res) => {
    await bot.logout({ wipe: true });
    res.json({ ok: true });
  });

  // WhatsApp throttles groupFetchAllParticipating() aggressively, so a forced
  // fetch soon after a successful one is guaranteed to be rejected. Below this
  // age, Refresh simply reports the cached list instead of making a call that
  // can only fail.
  const GROUP_REFRESH_COOLDOWN_MS = 120_000;

  router.get('/wa/groups', guard, async (req, res) => {
    const age = bot.groupCacheAge();
    const wantRefresh = req.query.refresh === '1' && bot.isConnected();

    try {
      if (wantRefresh && age >= GROUP_REFRESH_COOLDOWN_MS) {
        await bot.refreshGroups({ force: true });
        return res.json({ groups: bot.groups(), refreshed: true, ageMs: 0 });
      }
      // Either no refresh was asked for, or the list is too fresh to be
      // worth re-fetching. Both are successes, not errors.
      res.json({
        groups: bot.groups(),
        refreshed: false,
        ageMs: bot.groupCacheAge(),
        note: wantRefresh ? 'already up to date' : undefined,
      });
    } catch (err) {
      const rateLimited = /rate.?overlimit|429|too many/i.test(err.message ?? '');
      const cached = bot.groups();

      if (rateLimited) {
        logger.info(`group refresh rate-limited by WhatsApp; serving ${cached.length} cached group(s)`);
      } else {
        logger.warn(`group refresh failed: ${err.message}`);
      }

      // Having a cached list means nothing is actually broken - say so
      // rather than raising an alarm the operator cannot act on.
      if (cached.length) {
        return res.json({
          groups: cached,
          refreshed: false,
          ageMs: bot.groupCacheAge(),
          note: rateLimited
            ? 'WhatsApp declined another lookup just now — showing the list from a moment ago'
            : `could not refresh (${err.message}) — showing the last known list`,
        });
      }

      res.status(rateLimited ? 429 : 500).json({
        error: rateLimited
          ? 'WhatsApp is rate-limiting the group list. The bot keeps retrying in the background — try again shortly.'
          : err.message,
        groups: [],
      });
    }
  });

  /* -------------------------- lockdown ---------------------------- */

  router.get('/lockdown/status', guard, (req, res) => {
    res.json(lockScheduler ? lockScheduler.status() : { enabled: false });
  });
  // Lock/unlock walks the groups one at a time, seconds apart, so the run
  // outlives this request by minutes. Answer as soon as it has started and let
  // the portal follow along on /lockdown/status.
  router.post('/lockdown/lock', guard, (req, res) => {
    try {
      const { started } = lockScheduler.manualLock();
      audit(req, started ? 'locked all groups (manual)' : 'lock ignored — a lockdown run was already in progress');
      res.json({ ok: true, started, ...lockScheduler.status() });
    } catch (err) { res.status(400).json({ ok: false, error: friendlyGroupError(err) }); }
  });
  router.post('/lockdown/unlock', guard, (req, res) => {
    try {
      const { started } = lockScheduler.manualUnlock();
      audit(req, started ? 'unlocked all groups (manual)' : 'unlock ignored — a lockdown run was already in progress');
      res.json({ ok: true, started, ...lockScheduler.status() });
    } catch (err) { res.status(400).json({ ok: false, error: friendlyGroupError(err) }); }
  });

  /**
   * The zmanim on offer, plus what the saved schedule actually works out to
   * over the next few weeks. A Shabbos lock is the one feature nobody wants
   * to discover is wrong by finding the groups open, so the panel shows the
   * real minutes and lets the admin check them against their own luach.
   */
  router.get('/lockdown/zmanim', guard, (req, res) => {
    // The group count is not config, but the head-start before candle lighting
    // is worked out from it. Without it the panel would promise a shorter
    // early start than the scheduler actually takes.
    const live = configStore.get();
    const cfg = {
      ...(live.lockdown ?? {}),
      groupCount: bot?.groups?.().length ?? 0,
      jitterMs: live.whatsapp?.pacing?.jitterMs,
    };
    const days = clampPage(req.query.days, 28, 120);
    try {
      res.json({ options: zmanOptions(), upcoming: upcomingShabbosWindows(new Date(), cfg, days) });
    } catch (err) {
      logger.warn(`zmanim preview failed: ${err.message}`);
      res.json({ options: zmanOptions(), upcoming: [], error: err.message });
    }
  });

  /**
   * Check one location - usually one the admin is still typing, before it is
   * saved - and show what the zmanim come out as there. The reason a location
   * is unusable is the whole value of this endpoint, so it is returned as a
   * sentence rather than a bare 400.
   */
  // A GET, because it computes and changes nothing: the catch-all audit
  // middleware records every POST, and an admin pressing "check the times"
  // half a dozen times while typing a latitude is not an action worth
  // recording six times.
  router.get('/lockdown/zmanim/preview', guard, (req, res) => {
    const q = req.query ?? {};
    const asked = {
      name: q.name, latitude: q.latitude, longitude: q.longitude,
      elevation: q.elevation, timezone: q.timezone, candleOffsetMinutes: q.candleOffsetMinutes,
    };
    const problem = locationError(asked);
    if (problem) return res.status(400).json({ ok: false, error: problem });
    const loc = normalizeLocation(asked);

    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(q.date ?? '').trim());
    const day = m ? { y: +m[1], m: +m[2], d: +m[3] } : null;
    // A date that matches the shape but is not a real day (2026-13-45) would
    // reach the calendar as an invalid instant and come back as a page of nulls.
    const real = day && day.m >= 1 && day.m <= 12 && day.d >= 1 && day.d <= 31
      && day.y >= 1900 && day.y <= 2999;
    try {
      res.json({ ok: true, ...previewZmanim({ date: real ? day : nextFridayIn(loc.timezone), location: loc }) });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  /* ------------------------------ backup -------------------------- */

  /**
   * Everything needed to rebuild this bot elsewhere, in one encrypted file.
   * Super-admin only, and audited: the file contains the WhatsApp session and
   * the key to every stored secret, so who took one is worth recording.
   */
  router.post('/backup', guard, superGuard, (req, res) => {
    try {
      const sections = Array.isArray(req.body?.sections) && req.body.sections.length
        ? req.body.sections.filter((x) => Object.keys(SECTIONS).includes(x))
        : null;
      const payload = collectBackup({ dataDir: DATA_DIR, root: APP_ROOT, sections });
      const buf = packBackup(payload, req.body?.passphrase);
      const name = backupFilename();

      audit(req, `downloaded a backup (${payload.manifest.fileCount} files: ${payload.manifest.sections.join(', ')})`);
      res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
      res.type('application/octet-stream').send(buf);
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  /** What is in this file, and when was it made. No passphrase needed. */
  router.post('/backup/inspect', guard, superGuard, express.raw({ type: '*/*', limit: '64mb' }), (req, res) => {
    try {
      const { header } = inspectBackup(req.body);
      // The header is plaintext and unauthenticated: anyone who hands over a
      // file controls every value in it. Filter to known fields of known
      // types rather than spreading it into the response.
      res.json({ ok: true, ...safeManifest(header.manifest), format: Number(header.format) || 0 });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  /**
   * Restore onto THIS machine.
   *
   * Refused while WhatsApp is connected: the session files are open, and
   * writing over them corrupts the link this backup exists to preserve. The
   * passphrase travels in a header rather than the URL so it stays out of
   * access logs and browser history.
   */
  router.post('/backup/restore', guard, superGuard, express.raw({ type: '*/*', limit: '64mb' }), async (req, res) => {
    if (bot.isConnected()) {
      return res.status(409).json({
        ok: false,
        error: 'Disconnect WhatsApp first — restoring over a live session corrupts it.',
      });
    }
    try {
      const payload = unpackBackup(req.body, req.get('x-backup-passphrase'));
      const dryRun = req.get('x-backup-dry-run') === '1';
      const result = restoreBackup({ payload, dataDir: DATA_DIR, root: APP_ROOT, dryRun });
      if (!dryRun) {
        audit(req, `restored a backup (${result.restored.length} files from ${new Date(payload.manifest?.createdAt ?? 0).toISOString().slice(0, 10)})`);
        logger.warn(`RESTORED from backup: ${result.restored.length} files. A restart is required.`);
      }
      res.json({
        ok: true, dryRun, ...result,
        manifest: safeManifest(payload.manifest),
        // Config and state were read into memory at boot; the process has to
        // come back up before any of this is actually in effect.
        restartRequired: !dryRun,
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  /** What a backup would contain right now, for the portal to show up front. */
  router.get('/backup/preview', guard, superGuard, (req, res) => {
    try {
      const payload = collectBackup({ dataDir: DATA_DIR, root: APP_ROOT });
      res.json({
        ok: true,
        ...payload.manifest,
        sections: Object.entries(SECTIONS).map(([key, spec]) => ({
          key, label: spec.label, always: !!spec.always, sensitive: !!spec.sensitive,
          files: payload.manifest.counts[key] ?? 0,
        })),
        minPassphrase: MIN_PASSPHRASE,
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  /* ------------------------ data archive + audits ----------------- */

  const withoutRaw = ({ raw, ...rest }) => rest;
  const requestRows = () => (bot.archive?.requestStores ?? []).flatMap((st) => {
    try { return (st.rows() ?? []).map((r) => ({ plugin: st.name, ...r })); } catch { return []; }
  });

  function runLinksAudit() {
    const groups = bot.groupsWithMembers();
    const chosen = linksGroupsOf(configStore.get(), groups);
    const links = new Set(chosen);
    const messages = links.size && bot.archive
      ? bot.archive.search({ keep: (r) => r.kind === 'message' && links.has(r.chat), pick: withoutRaw, limit: 100_000 })
      : [];
    const result = linksAudit({
      groups,
      activity: bot.memberActivity?.all() ?? {},
      history: requestRows(),
      msgIndex: bot.messageIndex?.entries ?? [],
      messages,
      linksGroups: chosen,
    });
    return {
      ...result,
      chosen,
      configured: (configStore.get().audits?.linksGroups ?? []).length > 0,
      groups: groups.map((g) => ({ jid: g.jid, subject: g.subject })).sort((a, b) => String(a.subject).localeCompare(String(b.subject))),
    };
  }

  /** People in a links group who also have files sent to them. Lists only. */
  router.get('/audits/links', guard, (req, res) => {
    try { res.json(runLinksAudit()); }
    catch (err) { res.status(bot.isConnected() ? 400 : 503).json({ error: err.message }); }
  });

  /** Choose the links groups ([] = pick by name). */
  router.put('/audits/links/groups', guard, (req, res) => {
    const list = req.body?.groups;
    if (!Array.isArray(list) || list.some((j) => typeof j !== 'string' || !j.endsWith('@g.us'))) {
      return res.status(400).json({ error: 'groups must be a list of group ids' });
    }
    const groups = [...new Set(list)];
    configStore.update({ audits: { linksGroups: groups } });
    audit(req, 'set links groups', groups.length ? `${groups.length} chosen` : 'cleared (pick by name)');
    res.json({ ok: true, linksGroups: groups });
  });

  router.get('/archive/status', guard, (req, res) => {
    res.json({
      archive: bot.archive?.status() ?? null,
      backup: bot.archiveBackup?.status() ?? null,
    });
  });

  /** Search the archive. q = text, who = number or jid, kind, chat. Raw payloads are dropped. */
  router.get('/archive/search', guard, (req, res) => {
    if (!bot.archive) return res.status(503).json({ error: 'the data archive is not running' });
    const q = String(req.query.q ?? '').trim().toLowerCase();
    const whoRaw = String(req.query.who ?? '').trim();
    const whoNum = numberDigits(whoRaw);
    const kind = String(req.query.kind ?? '').trim();
    const chat = String(req.query.chat ?? '').trim();
    const limit = clampPage(req.query.limit, 200, 1000);
    const results = bot.archive.search({
      keep: (r) => {
        if (kind && r.kind !== kind) return false;
        if (chat && r.chat !== chat) return false;
        if (whoRaw) {
          const hit = (whoNum && numberDigits(r.number) === whoNum)
            || r.from === whoRaw
            || (whoNum && String(r.from ?? '').startsWith(`${whoNum}@`));
          if (!hit) return false;
        }
        if (q) {
          const hay = `${r.text ?? ''} ${r.edit ?? ''} ${r.pushName ?? ''} ${r.reaction ?? ''}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      },
      pick: withoutRaw,
      limit,
    });
    res.json({ results, count: results.length, limit });
  });

  /* ---------------------------- chat export ------------------------- */
  // Built from the archive on this machine only. None of these routes touches
  // the WhatsApp socket: no avatars, no media downloads, no name lookups.
  // Group names come from the bot's cached group list and the archive.

  const exportOpts = (req) => {
    const day = (v, end) => {
      if (!v) return null;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v))) throw new Error('dates are YYYY-MM-DD');
      return Date.parse(`${v}T${end ? '23:59:59.999' : '00:00:00.000'}Z`);
    };
    let timeZone = String(req.query.tz ?? '').trim() || configStore.get().lockdown?.timezone || null;
    try { new Intl.DateTimeFormat('en-GB', { timeZone: timeZone ?? undefined }); } catch { timeZone = null; }
    // Dates are read in the same zone the pages are shown in.
    const shift = (t) => {
      if (t == null || !timeZone) return t;
      const p = new Intl.DateTimeFormat('en-GB', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
        .formatToParts(new Date(t)).reduce((o, x) => ({ ...o, [x.type]: x.value }), {});
      return t - (Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(t / 1000) * 1000);
    };
    return {
      timeZone,
      from: shift(day(req.query.from, false)),
      to: shift(day(req.query.to, true)),
      avatars: req.query.avatars !== '0',
    };
  };
  const exportChats = (o, extra = {}) => {
    const names = Object.fromEntries((bot.groups?.() ?? []).map((g) => [g.jid, g.subject]));
    return buildChats(archiveRecords(bot.archive), { names, from: o.from, to: o.to, ...extra });
  };

  /** Every chat the archive holds, for the export picker. */
  router.get('/export/chats', guard, (req, res) => {
    if (!bot.archive) return res.status(503).json({ error: 'the data archive is not running' });
    try {
      const chats = exportChats(exportOpts(req));
      res.json({ chats: chats.map(({ messages, ...c }) => c), formats: FORMATS });
    } catch (err) { res.status(400).json({ error: err.message }); }
  });

  /** One chat (or, for JSON, every chat) as a download. */
  router.get('/export/chat', guard, (req, res) => {
    if (!bot.archive) return res.status(503).json({ error: 'the data archive is not running' });
    try {
      const o = exportOpts(req);
      const format = String(req.query.format ?? 'html');
      if (!FORMATS.includes(format)) return res.status(400).json({ error: `format must be one of ${FORMATS.join(', ')}` });
      const jid = String(req.query.chat ?? '').trim();
      let file;
      if (!jid) {
        if (format !== 'json') return res.status(400).json({ error: 'pick a chat, or use JSON for all of them' });
        const chats = exportChats(o);
        file = { name: 'chats.json', type: 'application/json', body: JSON.stringify({ generatedAt: Date.now(), chats: chats.map(chatJson) }, null, 2) };
      } else {
        const [chat] = exportChats(o, { include: [jid], keepEmpty: true });
        if (!chat) return res.status(404).json({ error: 'no such chat in the archive' });
        file = singleFile(chat, format, { timeZone: o.timeZone, avatars: o.avatars });
      }
      audit(req, 'exported chats', `${jid || 'all chats'} as ${format}`);
      res.set('Content-Type', file.type);
      res.set('Content-Disposition', `attachment; filename="${file.name.replace(/[^\w.-]/g, '_')}"`);
      res.send(file.body);
    } catch (err) { res.status(400).json({ error: err.message }); }
  });

  /* ------------------------ cross-group members ------------------- */

  /** The combined roster: every member of every group, deduplicated. */
  router.get('/members', guard, (req, res) => {
    try {
      const activity = bot.memberActivity?.all() ?? {};
      const list = aggregateMembers(bot.groupsWithMembers(), activity);
      res.json({
        members: list,
        groupCount: bot.groups().length,
        trackingSince: Object.values(activity).reduce(
          (min, e) => (e.firstSeen && (!min || e.firstSeen < min) ? e.firstSeen : min), null),
      });
    } catch (err) {
      res.status(bot.isConnected() ? 400 : 503).json({ error: err.message });
    }
  });

  /** One member: their groups, where they're admin, activity and join history. */
  router.get('/members/:key/detail', guard, (req, res) => {
    try {
      const activity = bot.memberActivity?.all() ?? {};
      const list = aggregateMembers(bot.groupsWithMembers(), activity);
      const member = list.find((m) => m.key === req.params.key);
      if (!member) return res.status(404).json({ error: 'member not found' });
      const events = stateStore.namespace('group-activity').get('events', []) ?? [];
      const detail = memberDetail({ member, events, activity });
      // Decorate per-group activity with the group's name for display.
      const names = Object.fromEntries(bot.groups().map((g) => [g.jid, g.subject]));
      detail.perGroup = Object.fromEntries(Object.entries(detail.perGroup)
        .map(([jid, v]) => [jid, { ...v, subject: names[jid] ?? jid }]));
      detail.banned = (configStore.get().bannedNumbers ?? [])
        .some((n) => numberDigits(n) === member.number);
      detail.noTag = (configStore.get().announce?.noTag ?? [])
        .some((n) => numberDigits(n) === member.number);
      // Where they stand in the links-group check, and what they last wrote.
      try {
        const run = runLinksAudit();
        detail.audit = run.people.find((p) => p.key === member.key
          || (member.number && p.number === member.number)
          || (member.id && p.id === member.id)) ?? null;
      } catch { detail.audit = null; }
      detail.archive = bot.archive
        ? bot.archive.search({
          keep: (r) => r.kind === 'message' && !r.fromMe
            && ((member.number && numberDigits(r.number) === member.number) || (member.id && r.from === member.id)),
          pick: withoutRaw,
          limit: 100,
        })
        : [];
      res.json(detail);
    } catch (err) {
      res.status(bot.isConnected() ? 400 : 503).json({ error: err.message });
    }
  });

  router.post('/members/ban-all', guard, async (req, res) => {
    const problem = numberProblem(req.body?.number);
    if (problem) return res.status(400).json({ error: problem });
    const num = numberDigits(req.body?.number);
    try {
      const results = await bot.banFromAllGroups(num);
      const wiped = results.wiped ?? { deleted: 0, failed: 0 };
      // add to the local banned list, stored the one way so it matches later
      const banned = new Set((configStore.get().bannedNumbers ?? []).map(numberDigits).filter(Boolean));
      banned.add(num);
      configStore.update({ bannedNumbers: [...banned] });
      audit(req, `banned ${fmtNumber(num)} from all groups (${results.length} affected` +
        `${wiped.deleted ? `, ${wiped.deleted} message(s) deleted` : ''})`);
      res.json({ ok: true, results, wiped });
    } catch (err) { res.status(400).json({ ok: false, error: friendlyGroupError(err) }); }
  });

  /** action: add | promote | demote across selected groups */
  router.post('/members/across', guard, async (req, res) => {
    const problem = numberProblem(req.body?.number);
    if (problem) return res.status(400).json({ error: problem });
    const num = numberDigits(req.body?.number);
    const jids = Array.isArray(req.body?.groupJids) ? req.body.groupJids : [];
    const action = req.body?.action;
    if (!jids.length) return res.status(400).json({ error: 'groupJids required' });
    if (!['add', 'promote', 'demote'].includes(action)) return res.status(400).json({ error: 'bad action' });
    try {
      const results = await bot.participantAcrossGroups(num, jids, action);
      audit(req, `${action} ${fmtNumber(num)} across ${jids.length} group(s)`);
      res.json({ ok: true, results });
    } catch (err) { res.status(400).json({ ok: false, error: friendlyGroupError(err) }); }
  });

  router.get('/banned', guard, (req, res) => {
    res.json(configStore.get().bannedNumbers ?? []);
  });
  router.delete('/banned/:number', guard, (req, res) => {
    const num = numberDigits(req.params.number);
    configStore.update({ bannedNumbers: (configStore.get().bannedNumbers ?? []).filter((x) => numberDigits(x) !== num) });
    audit(req, `removed ${fmtNumber(num)} from the banned list`);
    res.json({ ok: true });
  });

  /* ------------------------- group admin -------------------------- */

  router.get('/groups/:jid/details', guard, async (req, res) => {
    try {
      res.json(await bot.groupDetails(req.params.jid));
    } catch (err) {
      res.status(bot.isConnected() ? 400 : 503).json({ error: err.message });
    }
  });

  router.put('/groups/:jid/description', guard, async (req, res) => {
    try {
      await bot.setGroupDescription(req.params.jid, String(req.body?.description ?? ''));
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ ok: false, error: friendlyGroupError(err) });
    }
  });

  router.put('/groups/:jid/subject', guard, async (req, res) => {
    try {
      await bot.setGroupSubject(req.params.jid, String(req.body?.subject ?? ''));
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ ok: false, error: friendlyGroupError(err) });
    }
  });

  /** action: add | remove | promote | demote ; numbers: [] */
  router.post('/groups/:jid/participants', guard, async (req, res) => {
    const { action, numbers } = req.body ?? {};
    if (!Array.isArray(numbers) || !numbers.length) {
      return res.status(400).json({ error: 'no numbers given' });
    }
    try {
      const results = await bot.modifyParticipants(req.params.jid, numbers, action);
      res.json({ ok: true, results });
    } catch (err) {
      res.status(400).json({ ok: false, error: friendlyGroupError(err) });
    }
  });

  router.get('/group-activity', guard, (req, res) => {
    res.json(stateStore.namespace('group-activity').get('events', []));
  });

  router.delete('/group-activity', guard, (req, res) => {
    stateStore.namespace('group-activity').set('events', []);
    res.json({ ok: true });
  });

  function friendlyGroupError(err) {
    const m = err.message ?? String(err);
    if (/not-authorized|forbidden|403/i.test(m)) {
      return 'The bot must be an admin of that group to do this.';
    }
    if (/not connected/i.test(m)) return 'WhatsApp is not connected.';
    return m;
  }

  /* ----------------------------- queue ---------------------------- */

  router.get('/queue', guard, (req, res) => res.json(queue.snapshot()));

  router.post('/queue/pause', guard, (req, res) => { queue.pause(); res.json({ ok: true }); });
  router.post('/queue/resume', guard, (req, res) => { queue.resume(); res.json({ ok: true }); });
  router.post('/queue/clear', guard, (req, res) => {
    const n = queue.clearPending();
    res.json({ ok: true, cleared: n });
  });
  router.delete('/queue/:id', guard, (req, res) => {
    const ok = queue.cancel(req.params.id);
    res.status(ok ? 200 : 404).json({ ok });
  });

  // Skip = abandon the current job so the queue advances. Distinct from
  // cancel so the job is reported as skipped, not silently dropped.
  router.post('/queue/:id/skip', guard, (req, res) => {
    const ok = queue.skip(req.params.id);
    res.status(ok ? 200 : 404).json({ ok });
  });

  router.post('/queue/:id/move', guard, (req, res) => {
    const dir = req.body?.dir;
    const ok = dir === 'top' ? queue.moveTop(req.params.id)
             : queue.move(req.params.id, dir === 'down' ? 'down' : 'up');
    res.status(ok ? 200 : 404).json({ ok });
  });

  /* ------------------------- announcements ------------------------ */

  /** Mute/unmute a number from being @-tagged in the announcements group. */
  router.post('/notify/no-tag', guard, (req, res) => {
    const problem = numberProblem(req.body?.number);
    if (problem) return res.status(400).json({ error: problem });
    const num = numberDigits(req.body?.number);
    const cur = new Set((configStore.get().announce?.noTag ?? []).map(numberDigits).filter(Boolean));
    if (req.body?.muted) cur.add(num); else cur.delete(num);
    configStore.update({ announce: { noTag: [...cur] } });
    audit(req, `${req.body?.muted ? 'muted' : 'unmuted'} announcement tag for ${fmtNumber(num)}`);
    res.json({ ok: true, noTag: [...cur] });
  });

  /* ----------------------------- logs ----------------------------- */

  router.get('/logs', guard, (req, res) => {
    res.json(log.recent(Number(req.query.n) || 200));
  });

  /* ----------------------------- debug log ------------------------ */

  /** Rotated log files on disk, newest first. */
  router.get('/logs/files', guard, (req, res) => {
    try {
      res.json(fileLogger.list());
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  /** Read one log file back into the viewer. */
  router.get('/logs/file/:name', guard, (req, res) => {
    try {
      res.type('text/plain').send(fileLogger.read(req.params.name));
    } catch (err) {
      res.status(404).json({ error: err.message });
    }
  });

  /** Download a log file. */
  router.get('/logs/download/:name', guard, (req, res) => {
    try {
      const body = fileLogger.read(req.params.name, { maxBytes: 64 * 1024 * 1024 });
      res.setHeader('Content-Disposition', `attachment; filename="${req.params.name.replace(/\.gz$/, '')}"`);
      res.type('text/plain').send(body);
    } catch (err) {
      res.status(404).json({ error: err.message });
    }
  });

  /* ------------------------------- email -------------------------- */

  router.get('/email/presets', guard, (req, res) => {
    res.json(Object.fromEntries(Object.entries(PRESETS).map(([k, v]) => [k, v ?? {}])));
  });

  /** Check the SMTP credentials without sending anything. */
  router.post('/email/verify', guard, async (req, res) => {
    const cfg = mergeEmailBody(req.body);
    res.json(await verifyEmail(cfg));
  });

  /** Send a test message. */
  router.post('/email/test', guard, async (req, res) => {
    const cfg = mergeEmailBody(req.body);
    res.json(await sendTestEmail(cfg));
  });

  /** Email the current debug log on demand. */
  router.post('/email/send-log', guard, async (req, res) => {
    try {
      const r = await alerts.sendNow({
        label: req.body?.label || 'debug log',
        note: req.body?.note || '',
      });
      res.json({ ok: true, messageId: r.messageId });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  /**
   * Let the settings form test credentials it has not saved yet, while
   * still falling back to the stored app password when the field is masked.
   */
  function mergeEmailBody(body) {
    const stored = configStore.get().email;
    const out = { ...stored, ...(body ?? {}) };
    if (!out.appPassword || out.appPassword === MASK) out.appPassword = stored.appPassword;
    return out;
  }

  /* --------------------------- diagnostics ------------------------ */

  router.get('/diagnostics', guard, async (req, res) => {
    const cfg = configStore.get();
    // Free space on the volume holding the bot's data directory - config,
    // state and the debug logs all live there.
    const dataDir = configStore.dataDir ?? process.env.DATA_DIR ?? process.cwd();
    let disk = null;
    try {
      const st = fs.statfsSync(dataDir);
      disk = {
        free: st.bavail * st.bsize,
        total: st.blocks * st.bsize,
        freeHuman: fmtBytes(st.bavail * st.bsize),
      };
    } catch { /* statfs is not critical */ }

    res.json({
      node: process.version,
      uptimeSec: Math.floor(process.uptime()),
      memory: {
        rssHuman: fmtBytes(process.memoryUsage().rss),
      },
      disk,
      dataDir,
      plugins: pluginManager.list(),
      whatsapp: bot.status(),
      logs: {
        dir: fileLogger.dir,
        files: fileLogger.list().length,
        totalBytes: fileLogger.list().reduce((n, f) => n + f.size, 0),
      },
      email: {
        enabled: !!cfg.email.enabled,
        configured: !!cfg.email.appPassword,
        onError: !!cfg.email.onError,
      },
    });
  });

  /**
   * Outbound connectivity check. This network runs a TLS-intercepting filter,
   * so the most common failure by far is an untrusted certificate rather than
   * an unreachable host - this names that explicitly instead of leaving a
   * cryptic "unable to get local issuer certificate" in the logs.
   */
  router.get('/test/connectivity', guard, async (req, res) => {
    const targets = [
      { name: 'WhatsApp', url: 'https://web.whatsapp.com/', required: true },
    ];

    const results = await Promise.all(targets.map(async (t) => {
      const started = Date.now();
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 12_000);
        // A 401/404 still proves the TLS handshake and routing worked.
        const r = await fetch(t.url, { signal: ctrl.signal, redirect: 'manual' });
        clearTimeout(timer);
        return { ...t, ok: true, status: r.status, ms: Date.now() - started };
      } catch (err) {
        const msg = err.cause?.message ?? err.message ?? String(err);
        const isCert = /certificate|self-signed|SELF_SIGNED|UNABLE_TO_GET_ISSUER|unable to verify/i.test(msg);
        return {
          ...t,
          ok: false,
          ms: Date.now() - started,
          error: msg,
          certProblem: isCert,
          hint: isCert
            ? 'A TLS-intercepting filter is on this network. Put its root CA in the certs/ folder and restart - see certs/README.txt.'
            : undefined,
        };
      }
    }));

    const certBundle = process.env.NODE_EXTRA_CA_CERTS ?? null;
    res.json({
      results,
      extraCaLoaded: certBundle,
      anyCertProblem: results.some((r) => r.certProblem),
    });
  });

  return router;
}

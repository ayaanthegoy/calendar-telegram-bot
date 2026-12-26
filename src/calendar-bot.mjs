// Calendar call reminders.
// Reads a Google Calendar through its private iCal link and sends messages to Telegram and/or WhatsApp:
//   - a morning overview of tomorrow's calls (default 9:00 AM, your timezone)
//   - a reminder 1 day before and 1 hour before every timed event
// Runs from cron every 5 minutes on Namecheap. Settings: config.json next to this file (see config.example.json).
//   node calendar-bot.mjs              normal run
//   node calendar-bot.mjs --dry-run    print what it would send; nothing is sent or saved
//   node calendar-bot.mjs --test       send one test message to every configured channel
//   node calendar-bot.mjs --upcoming   list the calls it can see in the next 7 days

import { readFileSync, writeFileSync, appendFileSync, renameSync, openSync, closeSync, unlinkSync, statSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import IcalExpander from 'ical-expander';

const HOUR = 3600_000;
const DAY = 24 * HOUR;
export const REMINDERS = [
  { key: '1d', before: DAY },
  { key: '1h', before: HOUR },
];
const MAX_ATTEMPTS = 6;

/* ---------------------------------------------------------------- calendar */

/** Every timed (not all-day), not-cancelled, not-declined call overlapping [from, to]. Sorted by start. */
/** Your addresses (a list, or one string with commas): never listed as guests; their declines hide a call. */
function ownerSet(owner) {
  return new Set((Array.isArray(owner) ? owner : String(owner || '').split(','))
    .map((e) => String(e).trim().toLowerCase().replace(/^mailto:/, '')).filter(Boolean));
}

export function callsBetween(ics, from, to, ownerEmail = '') {
  const owners = ownerSet(ownerEmail);
  const expander = new IcalExpander({ ics, maxIterations: 20000, skipInvalidDates: true });
  const { events, occurrences } = expander.between(from, to);
  const items = [
    ...events.map((e) => ({ ev: e, start: e.startDate, end: e.endDate })),
    ...occurrences.map((o) => ({ ev: o.item, start: o.startDate, end: o.endDate })),
  ];
  // Moved occurrences of repeating events whose original time was outside the window.
  for (const ev of expander.events) {
    if (ev.isRecurrenceException()) items.push({ ev, start: ev.startDate, end: ev.endDate });
  }

  const seen = new Set();
  const calls = [];
  for (const { ev, start, end } of items) {
    if (start.isDate) continue; // all-day
    const startMs = start.toJSDate().getTime();
    const endMs = end ? end.toJSDate().getTime() : startMs;
    if (endMs < from.getTime() || startMs > to.getTime()) continue;
    const status = String(ev.component.getFirstPropertyValue('status') || '').toUpperCase();
    if (status === 'CANCELLED') continue;
    if (declinedBy(ev, owners)) continue;
    const key = `${ev.uid}|${new Date(startMs).toISOString()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    calls.push({ key, start: startMs, end: endMs, ...details(ev, owners) });
  }
  return calls.sort((a, b) => a.start - b.start);
}

const emailOf = (prop) => String(prop.getFirstValue()).replace(/^mailto:/i, '');

function declinedBy(ev, owners) {
  return ev.component.getAllProperties('attendee').some((a) =>
    owners.has(emailOf(a).toLowerCase()) &&
    String(a.getParameter('partstat') || '').toUpperCase() === 'DECLINED');
}

const LINK_RE = /https?:\/\/(?:[\w-]+\.)*(?:meet\.google\.com|zoom\.us|teams\.microsoft\.com|teams\.live\.com|webex\.com|whereby\.com)\/[^\s<>"')\]]+/i;

function details(ev, owners) {
  const title = (ev.summary || '(no title)').trim();
  const location = (ev.location || '').trim();
  const rawDesc = String(ev.description || '');
  const conf = String(ev.component.getFirstPropertyValue('x-google-conference') || '');
  const link = (conf.match(LINK_RE) || location.match(LINK_RE) || rawDesc.match(LINK_RE) || [])[0] || '';

  const with_ = ev.component.getAllProperties('attendee')
    .map((a) => ({ email: emailOf(a), name: a.getParameter('cn') || '' }))
    .filter((a) => !owners.has(a.email.toLowerCase()))
    .filter((a) => !/calendar\.google\.com$|resource\.calendar/i.test(a.email))
    .map((a) => (a.name && a.name !== a.email ? a.name : a.email));
  const organizer = ev.component.getFirstProperty('organizer');
  if (!with_.length && organizer) {
    const email = emailOf(organizer);
    if (!owners.has(email.toLowerCase())) with_.push(organizer.getParameter('cn') || email);
  }

  return { title, location: location === link ? '' : location, link, with: with_, note: cleanDescription(rawDesc, link) };
}

/** Plain text, without Google's "Join with Google Meet" boilerplate. Max 200 characters. */
export function cleanDescription(desc, link = '') {
  let t = desc.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  t = t.split(/-::~:~::~/)[0]; // Google appends conferencing details after this marker
  t = t.split('\n').map((l) => l.trim())
    .filter((l) => l && (!link || !l.includes(link)) && !/support\.google\.com|^Join (with Google Meet|by phone)|^Learn more about Meet/i.test(l)).join(' ');
  return t.length > 200 ? `${t.slice(0, 199)}…` : t;
}

/* ---------------------------------------------------------------- wording */

function fmt(ms, tz, opts) {
  return new Intl.DateTimeFormat('en-NZ', { timeZone: tz, ...opts }).format(new Date(ms)).replace(/\s?([ap])\.?m\.?/i, (m, p) => ` ${p.toUpperCase()}M`);
}
const fmtTime = (ms, tz) => fmt(ms, tz, { hour: 'numeric', minute: '2-digit', hour12: true });
const fmtDay = (ms, tz) => fmt(ms, tz, { weekday: 'short', day: 'numeric', month: 'short' }).replace(',', '');
export const localDate = (ms, tz) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
const localHour = (ms, tz) => Number(new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' }).format(new Date(ms)));

function untilText(ms) {
  const mins = Math.max(1, Math.round(ms / 60000));
  if (mins < 55) return `in ${mins} min`;
  if (mins < 90) return 'in 1 hour';
  const hours = Math.round(mins / 60);
  if (hours < 20) return `in ${hours} hours`;
  if (hours <= 30) return 'tomorrow';
  return `in ${Math.round(hours / 24)} days`;
}

function whenLine(c, tz) {
  const end = c.end > c.start ? `–${fmtTime(c.end, tz)}` : '';
  return `🕐 ${fmtDay(c.start, tz)}, ${fmtTime(c.start, tz)}${end}`;
}

export function reminderText(c, now, tz) {
  const lines = [`📞 Call ${untilText(c.start - now)}: ${c.title}`, whenLine(c, tz)];
  if (c.with.length) lines.push(`👥 With: ${c.with.slice(0, 5).join(', ')}${c.with.length > 5 ? ` +${c.with.length - 5} more` : ''}`);
  if (c.link) lines.push(`🔗 ${c.link}`);
  if (c.location) lines.push(`📍 ${c.location}`);
  if (c.note) lines.push(`📝 ${c.note}`);
  return lines.join('\n');
}

/** The overview of one day's calls; `day` is any moment on that day. */
export function summaryText(calls, day, tz) {
  const head = `📅 Your calls tomorrow, ${fmtDay(day, tz)}`;
  if (!calls.length) return `${head}\nNo calls scheduled. ✅`;
  const lines = calls.map((c) => {
    const who = c.with.length ? ` (with ${c.with.slice(0, 3).join(', ')}${c.with.length > 3 ? ' …' : ''})` : '';
    return `• ${fmtTime(c.start, tz)} ${c.title}${who}${c.link ? `\n   ${c.link}` : ''}`;
  });
  return [`${head}: ${calls.length} call${calls.length === 1 ? '' : 's'}`, ...lines].join('\n');
}

/* ---------------------------------------------------------------- planning */

/**
 * Decides what to send now. Mutates state (marks skipped reminders) and returns [{ id, text }].
 * `ids` are what to record in state.sent once delivered.
 */
export function plan(calls, state, now, cfg) {
  const tz = cfg.timezone;
  const out = [];
  const firstRun = !state.initialised;

  // Morning overview of tomorrow's calls: once per local day, from summary_hour until noon.
  const today = localDate(now, tz);
  const hour = localHour(now, tz);
  if (state.summary !== today && hour >= cfg.summary_hour && hour < 12) {
    const tomorrowMs = now + DAY; // at 9-12 AM this is always tomorrow's date, DST included
    const tomorrow = localDate(tomorrowMs, tz);
    const tomorrows = calls.filter((c) => localDate(c.start, tz) === tomorrow);
    out.push({ id: `summary|${today}`, summary: today, text: summaryText(tomorrows, tomorrowMs, tz) });
  }

  for (const c of calls) {
    if (c.start <= now) continue;
    const due = REMINDERS.filter((r) => !state.sent[`${c.key}|${r.key}`] && c.start - r.before <= now);
    if (!due.length) continue;
    const last = due.pop(); // the one closest to the call
    for (const r of due) state.sent[`${c.key}|${r.key}`] = 'skipped';
    if (firstRun) {
      state.sent[`${c.key}|${last.key}`] = 'skipped'; // don't fire a burst when the bot is first switched on
      continue;
    }
    out.push({ id: `${c.key}|${last.key}`, text: reminderText(c, now, tz) });
  }
  state.initialised = true;
  return out;
}

/** Forget calls that finished more than 2 days ago. */
export function prune(state, now) {
  for (const id of Object.keys(state.sent)) {
    const iso = id.split('|')[1];
    if (iso && Date.parse(iso) < now - 2 * DAY) delete state.sent[id];
  }
  for (const id of Object.keys(state.fails)) if (!(id in state.sent) && !id.startsWith('summary') && Date.parse(id.split('|')[1]) < now - 2 * DAY) delete state.fails[id];
}

/* ---------------------------------------------------------------- sending */

async function sendTelegram(cfg, text) {
  const res = await fetch(`https://api.telegram.org/bot${cfg.telegram_bot_token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: cfg.telegram_chat_id, text, disable_web_page_preview: true }),
    signal: AbortSignal.timeout(20000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok !== true) throw new Error(`Telegram HTTP ${res.status}: ${data.description || ''}`);
}

async function sendWhatsApp(cfg, text) {
  const q = new URLSearchParams({ phone: cfg.whatsapp_phone.replace(/[^\d+]/g, ''), text, apikey: cfg.callmebot_key });
  const res = await fetch(`https://api.callmebot.com/whatsapp.php?${q}`, { signal: AbortSignal.timeout(20000) });
  const body = (await res.text()).replace(/<[^>]+>/g, ' ');
  const ok = res.ok && (/queued/i.test(body) || !/error|invalid/i.test(body));
  if (!ok) throw new Error(`WhatsApp HTTP ${res.status}: ${body.replace(/\s+/g, ' ').trim().slice(0, 200)}`);
}

/** True if at least one configured channel delivered it (a broken channel never causes duplicates on a working one). */
async function sendAll(cfg, text, log) {
  const channels = [];
  if (cfg.telegram_bot_token && cfg.telegram_chat_id) channels.push(['Telegram', sendTelegram]);
  if (cfg.whatsapp_phone && cfg.callmebot_key) channels.push(['WhatsApp', sendWhatsApp]);
  let ok = false;
  for (const [name, fn] of channels) {
    try { await fn(cfg, text); ok = true; } catch (e) { log(`${name} not sent: ${e.message}`); }
  }
  return ok;
}

/* ---------------------------------------------------------------- run */

async function main() {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const args = new Set(process.argv.slice(2));
  const dryRun = args.has('--dry-run');
  const logFile = path.join(dir, 'bot.log');
  const log = (msg) => {
    const line = `${new Date().toISOString()} ${msg}\n`;
    if (dryRun || args.has('--upcoming')) process.stdout.write(line);
    else appendFileSync(logFile, line);
  };

  const cfg = { timezone: 'Pacific/Auckland', summary_hour: 9, owner_email: '', ...JSON.parse(readFileSync(path.join(dir, 'config.json'), 'utf8')) };
  const now = process.env.BOT_NOW ? Date.parse(process.env.BOT_NOW) : Date.now();

  if (args.has('--test')) {
    const ok = await sendAll(cfg, '✅ Calendar bot test: messages from your calendar reminders will arrive here.', (m) => console.log(m));
    console.log(ok ? 'Test message sent.' : 'Test message failed.');
    process.exitCode = ok ? 0 : 1;
    return;
  }

  // One run at a time (a slow run must not overlap the next cron tick).
  const lockFile = path.join(dir, '.lock');
  if (!dryRun) {
    try {
      if (existsSync(lockFile) && Date.now() - statSync(lockFile).mtimeMs > 15 * 60_000) unlinkSync(lockFile);
      closeSync(openSync(lockFile, 'wx'));
    } catch { return; }
  }

  const stateFile = path.join(dir, 'state.json');
  let state = {};
  try { state = JSON.parse(readFileSync(stateFile, 'utf8')); } catch { /* first run */ }
  state = { sent: {}, fails: {}, ...state };
  const save = () => {
    if (dryRun) return;
    writeFileSync(`${stateFile}.tmp`, JSON.stringify(state, null, 1));
    renameSync(`${stateFile}.tmp`, stateFile);
  };

  try {
    let ics;
    try {
      const res = await fetch(cfg.ics_url, { signal: AbortSignal.timeout(30000), headers: { 'User-Agent': 'calendar-bot/1.0' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      ics = await res.text();
      if (!ics.includes('BEGIN:VCALENDAR')) throw new Error('the link did not return a calendar');
      state.fetch_failing_since = null;
      state.fetch_alerted = false;
    } catch (e) {
      log(`Calendar not read: ${e.message}`);
      state.fetch_failing_since ??= now;
      if (!state.fetch_alerted && now - state.fetch_failing_since > 2 * HOUR && !dryRun) {
        state.fetch_alerted = await sendAll(cfg, "⚠️ Calendar bot: I haven't been able to read your Google Calendar for 2 hours, so reminders are paused. The private calendar link may have been reset.", log);
      }
      save();
      return;
    }

    const calls = callsBetween(ics, new Date(now - HOUR), new Date(now + (args.has('--upcoming') ? 7 : 2) * DAY), cfg.owner_email);
    if (args.has('--upcoming')) {
      for (const c of calls) console.log(`${fmtDay(c.start, cfg.timezone)} ${fmtTime(c.start, cfg.timezone)}  ${c.title}${c.with.length ? `  (with ${c.with.join(', ')})` : ''}`);
      console.log(`${calls.length} calls in the next 7 days.`);
      return;
    }

    const messages = plan(calls, state, now, cfg);
    let sent = 0;
    for (const m of messages) {
      if (dryRun) { console.log(`---- would send ----\n${m.text}\n`); continue; }
      if (sent) await new Promise((r) => setTimeout(r, 2000));
      if (await sendAll(cfg, m.text, log)) {
        sent++;
        if (m.summary) state.summary = m.summary; else state.sent[m.id] = new Date().toISOString();
        delete state.fails[m.id];
      } else {
        state.fails[m.id] = (state.fails[m.id] || 0) + 1;
        if (state.fails[m.id] >= MAX_ATTEMPTS) {
          log(`Gave up on ${m.id} after ${MAX_ATTEMPTS} attempts.`);
          if (m.summary) state.summary = m.summary; else state.sent[m.id] = 'failed';
        }
      }
    }
    if (dryRun) console.log(`Dry run: ${calls.length} calls in the next 2 days, ${messages.length} message(s) due, nothing sent or saved.`);
    prune(state, now);
    save();
  } finally {
    if (!dryRun) try { unlinkSync(lockFile); } catch { /* already gone */ }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(e.stack || e);
    try { appendFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'bot.log'), `${new Date().toISOString()} Crashed: ${e.stack || e}\n`); } catch { /* ignore */ }
    process.exitCode = 1;
  });
}

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callsBetween, plan, summaryText, reminderText, cleanDescription, prune } from '../src/calendar-bot.mjs';

const TZ = 'Pacific/Auckland';
const OWNER = 'owner@example.com';
const cfg = { timezone: TZ, summary_hour: 9 };

// Times are NZ daylight time (UTC+13) in December.
const ICS = [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:test',
  // One-off call, 10 Dec 15:00-15:30 NZ, with a Meet link and two attendees (one is the owner).
  'BEGIN:VEVENT', 'UID:one@test', 'DTSTART;TZID=Pacific/Auckland:20261210T150000', 'DTEND;TZID=Pacific/Auckland:20261210T153000',
  'SUMMARY:Call with Sara', 'DESCRIPTION:Discuss pricing<br>-::~:~::~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~:~::~:~::-<br>Join with Google Meet: https://meet.google.com/abc-defg-hij',
  'ATTENDEE;CN=Sara Ahmed;PARTSTAT=ACCEPTED:mailto:sara@clinic.com', `ATTENDEE;CN=owner;PARTSTAT=ACCEPTED:mailto:${OWNER}`,
  'END:VEVENT',
  // Weekly Monday 09:00 stand-up, skipped on 14 Dec, 21 Dec moved to 10:30, 28 Dec cancelled.
  'BEGIN:VEVENT', 'UID:weekly@test', 'DTSTART;TZID=Pacific/Auckland:20261130T090000', 'DTEND;TZID=Pacific/Auckland:20261130T091500',
  'RRULE:FREQ=WEEKLY;BYDAY=MO', 'EXDATE;TZID=Pacific/Auckland:20261214T090000', 'SUMMARY:Stand-up', 'END:VEVENT',
  'BEGIN:VEVENT', 'UID:weekly@test', 'RECURRENCE-ID;TZID=Pacific/Auckland:20261221T090000',
  'DTSTART;TZID=Pacific/Auckland:20261221T103000', 'DTEND;TZID=Pacific/Auckland:20261221T104500', 'SUMMARY:Stand-up (moved)', 'END:VEVENT',
  'BEGIN:VEVENT', 'UID:weekly@test', 'RECURRENCE-ID;TZID=Pacific/Auckland:20261228T090000', 'STATUS:CANCELLED',
  'DTSTART;TZID=Pacific/Auckland:20261228T090000', 'DTEND;TZID=Pacific/Auckland:20261228T091500', 'SUMMARY:Stand-up', 'END:VEVENT',
  // All-day: ignored.
  'BEGIN:VEVENT', 'UID:allday@test', 'DTSTART;VALUE=DATE:20261210', 'DTEND;VALUE=DATE:20261211', 'SUMMARY:Holiday', 'END:VEVENT',
  // Declined by the owner: ignored.
  'BEGIN:VEVENT', 'UID:declined@test', 'DTSTART:20261210T040000Z', 'DTEND:20261210T050000Z', 'SUMMARY:Declined call',
  `ATTENDEE;PARTSTAT=DECLINED:mailto:${OWNER}`, 'END:VEVENT',
  // UTC time with a Zoom link in the location.
  'BEGIN:VEVENT', 'UID:zoom@test', 'DTSTART:20261210T220000Z', 'DTEND:20261210T230000Z', 'SUMMARY:Investor call',
  'LOCATION:https://us02web.zoom.us/j/123456789', 'ORGANIZER;CN=Tom:mailto:tom@fund.com', 'END:VEVENT',
  'END:VCALENDAR',
].join('\r\n');

const at = (iso) => Date.parse(iso);

test('reads one-off calls with the right time, link, people and note', () => {
  const calls = callsBetween(ICS, new Date(at('2026-12-09T00:00:00Z')), new Date(at('2026-12-11T00:00:00Z')), OWNER);
  assert.deepEqual(calls.map((c) => c.title), ['Call with Sara', 'Investor call']);
  const sara = calls[0];
  assert.equal(new Date(sara.start).toISOString(), '2026-12-10T02:00:00.000Z'); // 15:00 NZDT
  assert.equal(sara.link, 'https://meet.google.com/abc-defg-hij');
  assert.deepEqual(sara.with, ['Sara Ahmed']);
  assert.equal(sara.note, 'Discuss pricing');
  assert.equal(calls[1].link, 'https://us02web.zoom.us/j/123456789');
  assert.equal(calls[1].location, '');
  assert.deepEqual(calls[1].with, ['Tom']);
});

test('repeating events: skipped, moved and cancelled weeks', () => {
  const calls = callsBetween(ICS, new Date(at('2026-12-06T00:00:00Z')), new Date(at('2027-01-06T00:00:00Z')), OWNER)
    .filter((c) => c.key.startsWith('weekly'));
  assert.deepEqual(calls.map((c) => c.title), ['Stand-up', 'Stand-up (moved)', 'Stand-up']);
  assert.deepEqual(calls.map((c) => new Date(c.start).toISOString()), [
    '2026-12-06T20:00:00.000Z', // Mon 7 Dec 09:00 NZ (14 Dec skipped)
    '2026-12-20T21:30:00.000Z', // Mon 21 Dec moved to 10:30 NZ
    '2027-01-03T20:00:00.000Z', // Mon 4 Jan 09:00 NZ (28 Dec cancelled)
  ]);
});

test('a moved occurrence is found even when its original time is outside the window', () => {
  const calls = callsBetween(ICS, new Date(at('2026-12-20T21:00:00Z')), new Date(at('2026-12-20T22:00:00Z')), OWNER);
  assert.deepEqual(calls.map((c) => c.title), ['Stand-up (moved)']);
});

test('first run never fires a burst; later runs send 1 day and 1 hour reminders once', () => {
  const calls = callsBetween(ICS, new Date(at('2026-12-09T00:00:00Z')), new Date(at('2026-12-12T00:00:00Z')), OWNER);
  const state = { sent: {}, fails: {} };
  // First run 2 hours before Sara's call, 23:00 NZ (no summary): nothing sent, due reminders skipped.
  assert.deepEqual(plan(calls, state, at('2026-12-10T00:00:00Z'), cfg), []);
  // 1 hour before: the 1h reminder.
  const out = plan(calls, state, at('2026-12-10T01:01:00Z'), cfg);
  assert.equal(out.length, 1);
  assert.match(out[0].text, /^📞 Call in 1 hour: Call with Sara/);
  assert.match(out[0].text, /With: Sara Ahmed/);
  assert.match(out[0].text, /meet\.google\.com/);
  state.sent[out[0].id] = 'x';
  assert.deepEqual(plan(calls, state, at('2026-12-10T01:06:00Z'), cfg), []);
  // Investor call (22:00Z): the 1d reminder at 22:00Z the day before... already past, so 1d skipped and 1h at 21:00Z.
  const later = plan(calls, state, at('2026-12-10T21:01:00Z'), cfg).filter((m) => !m.summary); // 10:01 NZ: the morning summary also goes out
  assert.equal(later.length, 1);
  assert.match(later[0].text, /Investor call/);
});

test('1 day reminder fires a day ahead; missed runs collapse to the nearest reminder', () => {
  const calls = callsBetween(ICS, new Date(at('2026-12-08T00:00:00Z')), new Date(at('2026-12-12T00:00:00Z')), OWNER);
  const state = { sent: {}, fails: {}, initialised: true };
  const dayBefore = plan(calls, state, at('2026-12-09T02:01:00Z'), cfg).filter((m) => m.text.includes('Sara'));
  assert.equal(dayBefore.length, 1);
  assert.match(dayBefore[0].text, /^📞 Call tomorrow: Call with Sara/);
  // A fresh state with both due (30 min before): only the 1h one.
  const s2 = { sent: {}, fails: {}, initialised: true };
  const both = plan(calls, s2, at('2026-12-10T01:30:00Z'), cfg).filter((m) => m.text.includes('Sara'));
  assert.equal(both.length, 1);
  assert.match(both[0].text, /in 30 min/);
});

test('morning overview at 9: once a day, until noon, listing only tomorrow', () => {
  const calls = callsBetween(ICS, new Date(at('2026-12-08T00:00:00Z')), new Date(at('2026-12-12T00:00:00Z')), OWNER);
  const state = { sent: {}, fails: {}, initialised: true };
  assert.deepEqual(plan(calls, state, at('2026-12-08T19:55:00Z'), cfg).filter((m) => m.summary), []); // 8:55 NZ
  const s = plan(calls, state, at('2026-12-08T20:02:00Z'), cfg).filter((m) => m.summary); // 9:02 NZ on Wed 9 Dec
  assert.equal(s.length, 1);
  assert.match(s[0].text, /Your calls tomorrow, Thu 10 Dec: 1 call/);
  assert.match(s[0].text, /3:00 PM Call with Sara \(with Sara Ahmed\)/);
  assert.doesNotMatch(s[0].text, /Investor/); // that's Fri 11 Dec, 11:00 AM NZ
  state.summary = s[0].summary;
  assert.deepEqual(plan(calls, state, at('2026-12-08T20:30:00Z'), cfg).filter((m) => m.summary), []);
  assert.deepEqual(plan(calls, { sent: {}, fails: {}, initialised: true }, at('2026-12-08T23:30:00Z'), cfg).filter((m) => m.summary), []); // 12:30 NZ
  // Thursday's overview is about Friday.
  const thu = plan(calls, { sent: {}, fails: {}, initialised: true }, at('2026-12-09T20:02:00Z'), cfg).filter((m) => m.summary);
  assert.match(thu[0].text, /tomorrow, Fri 11 Dec: 1 call\n• 11:00 AM Investor call/);
});

test('empty day summary and wording', () => {
  assert.match(summaryText([], at('2026-12-09T19:00:00Z'), TZ), /No calls scheduled/);
  const c = { title: 'X', start: at('2026-12-10T02:00:00Z'), end: at('2026-12-10T02:30:00Z'), with: [], link: '', location: 'Office', note: '' };
  assert.match(reminderText(c, at('2026-12-10T01:00:00Z'), TZ), /🕐 Thu 10 Dec, 3:00 PM–3:30 PM\n📍 Office/);
  assert.equal(cleanDescription('<b>Hi</b> there'), 'Hi there');
});

test('prune drops calls that ended over 2 days ago', () => {
  const state = { sent: { 'a|2026-12-01T00:00:00.000Z|1h': 'x', 'b|2026-12-09T00:00:00.000Z|1h': 'x' }, fails: {} };
  prune(state, at('2026-12-10T00:00:00Z'));
  assert.deepEqual(Object.keys(state.sent), ['b|2026-12-09T00:00:00.000Z|1h']);
});

test('several owner addresses: none listed as a guest, any of them declining hides the call', () => {
  const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:t',
    'BEGIN:VEVENT', 'UID:a@t', 'DTSTART:20261210T040000Z', 'DTEND:20261210T050000Z', 'SUMMARY:Demo',
    'ORGANIZER:mailto:work@me.com', 'ATTENDEE:mailto:work@me.com', 'ATTENDEE;CN=Bob:mailto:bob@x.com', 'ATTENDEE:mailto:me@gmail.com', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:b@t', 'DTSTART:20261210T060000Z', 'DTEND:20261210T070000Z', 'SUMMARY:Nope',
    'ATTENDEE;PARTSTAT=DECLINED:mailto:work@me.com', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
  const calls = callsBetween(ics, new Date(at('2026-12-10T00:00:00Z')), new Date(at('2026-12-11T00:00:00Z')), 'me@gmail.com, Work@me.com');
  assert.deepEqual(calls.map((c) => c.title), ['Demo']);
  assert.deepEqual(calls[0].with, ['Bob']);
});

test('Google Meet boilerplate is dropped from the note', () => {
  assert.equal(cleanDescription('Learn more about Meet at: https://support.google.com/a/users/answer/9282720'), '');
  assert.equal(cleanDescription('Agenda: pricing<br>Learn more about Meet at: https://support.google.com/x'), 'Agenda: pricing');
});

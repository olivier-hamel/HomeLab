import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { validateEvent } from '../src/lib/calendar/events.ts';
import { notificationOccurrences, planNotifications, torontoInstant } from '../src/lib/calendar/notification-plan.ts';
import { ntfyConfig, publishNtfy, TempoNotifications } from '../src/lib/calendar/ntfy.ts';

const day = '2026-11-05';
const config = { username: 'oli', server: 'https://ntfy.sh', topic: 'test-topic', token: '', reminderMinutes: 60 };
const at = (time, date = day) => new Date(torontoInstant(date, time));
function event(patch = {}) {
  return { ...validateEvent({ title: 'Cours', description: '', date: day, endDate: day, startTime: '09:00', endTime: '10:00', allDay: false, recurrence: null, ...patch }),
    id: randomUUID(), createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z' };
}
function task(patch = {}) { return event({ kind: 'task', completed: false, title: 'Remise', deadline: { date: day, time: '11:00' }, ...patch }); }
const daily = { frequency: 'daily', interval: 1, weekdays: [], count: null, until: null };

function fixture(initial = []) {
  const rows = [], sent = []; let events = initial, failAt = -1, attempts = 0;
  const matches = (row, filter) => Object.entries(filter).every(([key, value]) => value && typeof value === 'object' && '$lte' in value ? row[key] <= value.$lte : row[key] === value);
  const collection = {
    updateOne: async (filter, update, options) => {
      let row = rows.find(row => matches(row, filter));
      if (!row && options?.upsert) { row = structuredClone(update.$setOnInsert); rows.push(row); }
      if (!row) return { matchedCount: 0 };
      Object.assign(row, structuredClone(update.$set || {})); return { matchedCount: 1 };
    },
    findOneAndUpdate: async (filter, update) => {
      const row = rows.find(row => matches(row, filter)); if (!row) return null;
      Object.assign(row, structuredClone(update.$set)); return structuredClone(row);
    },
  };
  const store = { list: async username => { assert.equal(username, 'oli'); return events; } };
  const publish = async (_config, message) => { if (++attempts === failAt) throw new Error('private topic must not leak'); sent.push(message); };
  return { rows, sent, create: () => new TempoNotifications(store, async () => collection, publish), setEvents: value => { events = value; }, fail: value => { failAt = value; } };
}

test('7am sends a separate notification for each event and pending task, including all-day and ongoing events', () => {
  const rows = [event(), task(), event({ title: 'Congé', allDay: true, startTime: null, endTime: null }),
    event({ title: 'Voyage', date: '2026-11-04', endDate: '2026-11-06' }), task({ completed: true }), task({ deadline: null }),
    event({ date: '2026-11-06', endDate: '2026-11-06' }), event({ date: '2026-11-04', endDate: day, startTime: '23:00', endTime: '00:00' })];
  assert.deepEqual(planNotifications(rows, at('06:59')), []);
  const plans = planNotifications(rows, at('07:00'));
  assert.equal(plans.length, 1); assert.equal(plans[0].messages.length, 4);
  assert(plans[0].messages.some(row => /Tâche/.test(row.message) && /11:00/.test(row.message)));
  assert(plans[0].messages.every(row => !row.message.includes('• 09:00') || !row.message.includes('• 11:00')));
  assert.equal(planNotifications([], at('07:00'))[0].messages.length, 1);
});

test('reminders are one hour before starts/deadlines, include tomorrow near midnight and expire after ten minutes', () => {
  const rows = [event(), task(), event({ allDay: true, startTime: null, endTime: null })];
  assert.equal(planNotifications(rows, at('07:59')).filter(row => row.key.startsWith('reminder')).length, 0);
  const reminders = planNotifications(rows, at('08:00')).filter(row => row.key.startsWith('reminder'));
  assert.equal(reminders.length, 1); assert.match(reminders[0].messages[0].message, /dans 1 h/);
  assert.equal(planNotifications(rows, at('08:11')).filter(row => row.key.startsWith('reminder')).length, 0);
  assert.match(planNotifications(rows, at('10:00')).find(row => row.key.startsWith('reminder')).messages[0].message, /Échéance à 11:00/);
  const tomorrow = event({ date: '2026-11-06', endDate: '2026-11-06', startTime: '00:30', endTime: '01:30' });
  assert.equal(planNotifications([tomorrow], at('23:30')).filter(row => row.key.startsWith('reminder')).length, 1);
});

test('recurring events and task completion use each occurrence, including counts and skipped month dates', () => {
  const recurring = task({ deadline: { date: '2026-11-03', time: '09:00' }, recurrence: { ...daily, count: 4 }, completed: true });
  recurring.completedOccurrences = { '2026-11-03': 'done', '2026-11-05': 'done' };
  assert.equal(notificationOccurrences([recurring], day, day).length, 0);
  assert.equal(notificationOccurrences([recurring], '2026-11-04', '2026-11-04').length, 1);
  assert.equal(notificationOccurrences([recurring], '2026-11-07', '2026-11-07').length, 0);
  const monthly = event({ date: '2026-01-31', endDate: '2026-01-31', recurrence: { ...daily, frequency: 'monthly', count: 2 } });
  assert.equal(notificationOccurrences([monthly], '2026-02-28', '2026-02-28').length, 0);
  assert.equal(notificationOccurrences([monthly], '2026-03-31', '2026-03-31').length, 1);
  assert.equal(notificationOccurrences([monthly], '2026-05-31', '2026-05-31').length, 0);
  const weekly = event({ recurrence: { ...daily, frequency: 'weekly', weekdays: [4], until: day } });
  assert.equal(notificationOccurrences([weekly], '2026-11-12', '2026-11-12').length, 0);
});

test('Toronto times stay correct across DST; elapsed one-hour reminders can cross a clock change', () => {
  assert.equal(new Date(torontoInstant('2026-10-30', '07:00')).toISOString(), '2026-10-30T11:00:00.000Z');
  assert.equal(new Date(torontoInstant(day, '07:00')).toISOString(), '2026-11-05T12:00:00.000Z');
  assert.equal(new Date(torontoInstant('2026-11-01', '01:30')).toISOString(), '2026-11-01T05:30:00.000Z');
  assert.equal(new Date(torontoInstant('2026-03-08', '02:30')).toISOString(), '2026-03-08T07:30:00.000Z');
  const spring = event({ date: '2026-03-08', endDate: '2026-03-08', startTime: '03:30', endTime: '04:30' });
  assert.equal(planNotifications([spring], new Date('2026-03-08T06:30:00Z'))[0].messages.length, 1);
});

test('durable receipts prevent duplicates across polling, concurrent workers and restarts', async () => {
  const f = fixture([event(), task()]), a = f.create(), b = f.create();
  await Promise.all([a.tick(config, at('07:00')), b.tick(config, at('07:00'))]);
  assert.equal(f.sent.length, 2);
  await f.create().tick(config, at('07:01')); assert.equal(f.sent.length, 2);
  await a.tick(config, at('08:00')); await b.tick(config, at('08:01')); assert.equal(f.sent.length, 3);
  assert(f.rows.every(row => row.sentAt));
});

test('a failed morning batch resumes at the failed entry, refreshes edits and skips completed/deleted entries', async () => {
  const a = event({ title: 'A' }), b = task({ title: 'B' }), c = event({ title: 'C', startTime: '12:00', endTime: '13:00' });
  const f = fixture([a, b, c]); f.fail(2);
  await f.create().tick(config, at('07:00')); assert.equal(f.sent.length, 1); assert.equal(f.rows[0].nextPart, 1);
  f.setEvents([a, { ...b, completed: true }, { ...c, title: 'C modifié' }, event({ title: 'Ajout tardif' })]);
  await f.create().tick(config, at('07:01')); assert.equal(f.sent.length, 2); assert.match(f.sent[1].title, /C modifié/);
  await f.create().tick(config, at('07:02')); assert.equal(f.sent.length, 2);
});

test('failed reminders retry, while edits, cancellation and completion invalidate stale plans', async () => {
  const row = event(); const f = fixture([row]);
  await f.create().tick(config, at('07:00')); f.fail(2);
  await f.create().tick(config, at('08:00')); assert.equal(f.sent.length, 1);
  f.setEvents([{ ...row, title: 'Nouveau titre' }]);
  await f.create().tick(config, at('08:01')); assert.equal(f.sent.length, 2); assert.match(f.sent[1].message, /Nouveau titre/);
  f.setEvents([]); await f.create().tick(config, at('08:02')); assert.equal(f.sent.length, 2);
  const done = task({ completed: true, deadline: { date: day, time: '09:00' } });
  assert.equal(planNotifications([done], at('08:00')).filter(row => row.key.startsWith('reminder')).length, 0);
});

test('abandoned leases are reclaimed after expiry, while active leases remain exclusive', async () => {
  const f = fixture([event()]); f.fail(1); await f.create().tick(config, at('07:00'));
  f.rows[0].leaseUntil = at('07:02');
  await f.create().tick(config, at('07:01')); assert.equal(f.sent.length, 0);
  await f.create().tick(config, at('07:03')); assert.equal(f.sent.length, 1);
});

test('configuration is explicit and isolated to one account; JSON publishing preserves French and hides private error bodies', async () => {
  assert.equal(ntfyConfig({}), null);
  assert.equal(ntfyConfig({ TEMPO_NTFY_USERNAME: 'oli', NTFY_TOPIC: 'topic' }).reminderMinutes, 60);
  for (const env of [{ NTFY_TOPIC: 'topic' }, { TEMPO_NTFY_USERNAME: 'oli', NTFY_TOPIC: '../bad' },
    { TEMPO_NTFY_USERNAME: 'oli', NTFY_TOPIC: 'ok', TEMPO_NTFY_REMINDER_MINUTES: '0' },
    { TEMPO_NTFY_USERNAME: 'oli', NTFY_TOPIC: 'ok', NTFY_SERVER_URL: 'https://host/path' }]) assert.throws(() => ntfyConfig(env));
  const message = { title: 'Réunion', message: 'À 9 h — échéance', tags: ['calendar'] };
  await publishNtfy({ ...config, token: 'secret' }, message, async (url, init) => {
    assert.equal(url, 'https://ntfy.sh'); assert.equal(init.redirect, 'error'); assert.equal(init.headers.Authorization, 'Bearer secret');
    assert.deepEqual(JSON.parse(init.body), { topic: 'test-topic', ...message, priority: 3 }); return Response.json({ id: 'accepted' });
  });
  await assert.rejects(publishNtfy(config, message, async () => new Response('private body', { status: 429 })), { message: 'ntfy HTTP 429' });
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { validateGoogleEmail, validateGoogleCalendarEvent, draftToGoogleEmail, draftToGoogleCalendar, toRfc3339Local } from '../desktop/google-actions.mjs';

const base = { requestId: '01234567-89ab-cdef-0123-456789abcdef', accountEmail: 'owner@example.com' };
const mail = { ...base, to: ['Alex@example.com'], subject: 'Design review', body: 'Hi Alex,\nHere is the recap.' };
const event = { ...base, title: 'Review', description: 'Review the design.', start: '2026-12-01T09:00:00-08:00', end: '2026-12-01T09:15:00-08:00', timeZone: 'America/Los_Angeles' };

test('reviewed mail rejects header injection, unresolved recipients and missing account binding', () => {
  assert.deepEqual(validateGoogleEmail(mail).to, ['alex@example.com']);
  for (const to of [['Alex'], ['[team email]'], ['alex@example.com\r\nBcc: surprise@example.com'], []]) assert.throws(() => validateGoogleEmail({ ...mail, to }));
  assert.throws(() => validateGoogleEmail({ ...mail, subject: 'Hello\nBcc: other@example.com' }));
  assert.throws(() => validateGoogleEmail({ ...mail, accountEmail: '' }));
  assert.throws(() => validateGoogleEmail({ ...mail, requestId: 'short' }));
});

test('calendar requires valid exact times, end after start and a real timezone', () => {
  assert.deepEqual(validateGoogleCalendarEvent(event), event);
  for (const start of ['next Tuesday', '2026-12-01T09:00', '2026-02-30T09:00:00-08:00', '2026-12-01T25:00:00Z']) assert.throws(() => validateGoogleCalendarEvent({ ...event, start }));
  assert.throws(() => validateGoogleCalendarEvent({ ...event, end: event.start }));
  assert.throws(() => validateGoogleCalendarEvent({ ...event, timeZone: 'not-a-timezone' }));
});

test('draft prefills never invent recipients or resolve relative meeting dates', () => {
  assert.deepEqual(draftToGoogleEmail('To: Alex <alex@example.com>\nSubject: Check in\n\nHello Alex!'), { to: ['alex@example.com'], subject: 'Check in', body: 'Hello Alex!' });
  assert.deepEqual(draftToGoogleEmail('Please email Alex.'), { to: [], subject: '', body: 'Please email Alex.' });
  assert.deepEqual(draftToGoogleEmail('**To:** Alex <alex@example.com>\n**Subject:** Check in\n\nHello Alex!'), { to: ['alex@example.com'], subject: 'Check in', body: 'Hello Alex!' });
  const draft = 'Title: Design check-in\nAttendees: Alex\nWhen: next Tuesday\nDuration: 15 minutes';
  assert.deepEqual(draftToGoogleCalendar(draft), { title: 'Design check-in', description: draft });
  assert.equal(draftToGoogleCalendar('**Title:** Design check-in').title, 'Design check-in');
});

test('explicit local time keeps its local wall clock and a numeric timezone offset', () => {
  assert.match(toRfc3339Local('2026-12-01T09:30'), /^2026-12-01T09:30:00[+-]\d{2}:\d{2}$/);
  assert.throws(() => toRfc3339Local('2026-02-30T09:30'));
  assert.throws(() => toRfc3339Local('tomorrow'));
});

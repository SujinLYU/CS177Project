/** Shared validation for reviewed Google actions. No OAuth credentials live here. */
const object = (value) => value && typeof value === 'object' && !Array.isArray(value);
const fail = (message) => { const error = new Error(message); error.code = 'invalid_request'; throw error; };
const controls = /[\u0000-\u001f\u007f]/u;
const emailPattern = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/u;

function field(value, name, max, { multiline = false, optional = false } = {}) {
  if (typeof value !== 'string') fail(`Enter ${name}.`);
  const clean = value.replace(/\r\n?/gu, '\n').trim();
  if ((!optional && !clean) || clean.length > max || (multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u : controls).test(clean)) fail(`Check ${name}; it is empty, too long, or contains invalid characters.`);
  return clean;
}

function email(value) {
  const clean = field(value, 'a complete email address', 254);
  if (!emailPattern.test(clean) || clean.slice(0, clean.indexOf('@')).length > 64) fail('Enter complete email addresses, such as name@example.com. Names and placeholders cannot receive email.');
  return clean.toLowerCase();
}

function common(payload) {
  if (!object(payload) || typeof payload.requestId !== 'string' || !/^[A-Za-z0-9_-]{16,120}$/u.test(payload.requestId)) fail('Review this action again before submitting it.');
  return { requestId: payload.requestId, accountEmail: email(payload.accountEmail) };
}

export function validateGoogleEmail(payload) {
  const base = common(payload);
  if (!Array.isArray(payload.to) || payload.to.length < 1 || payload.to.length > 20) fail('Enter between 1 and 20 recipient email addresses.');
  const to = [...new Set(payload.to.map(email))];
  return { ...base, to, subject: field(payload.subject, 'an email subject', 200), body: field(payload.body, 'the email message', 20000, { multiline: true }) };
}

function instant(value) {
  if (typeof value !== 'string') fail('Choose an exact date and time.');
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})$/u.exec(value);
  if (!match) fail('Choose an exact date and time with a timezone offset.');
  const [, y, mo, d, h, mi, se = '0', , offset] = match;
  const parts = [y, mo, d, h, mi, se].map(Number);
  const [year, month, day, hour, minute, second] = parts;
  const dateCheck = new Date(Date.UTC(year, month - 1, day));
  if (year < 1900 || year > 9999 || dateCheck.getUTCFullYear() !== year || dateCheck.getUTCMonth() !== month - 1 || dateCheck.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) fail('Choose a valid calendar date and time.');
  if (offset !== 'Z' && (Number(offset.slice(1, 3)) > 14 || Number(offset.slice(4)) > 59 || (Number(offset.slice(1, 3)) === 14 && Number(offset.slice(4)) !== 0))) fail('Choose a valid timezone offset.');
  const millis = Date.parse(value);
  if (!Number.isFinite(millis)) fail('Choose a valid calendar date and time.');
  return millis;
}

export function validateGoogleCalendarEvent(payload) {
  const base = common(payload);
  const start = instant(payload.start); const end = instant(payload.end);
  if (end <= start) fail('The meeting end must be after its start.');
  const timeZone = field(payload.timeZone, 'a timezone', 100);
  try { new Intl.DateTimeFormat('en', { timeZone }).format(new Date(start)); }
  catch { fail('Choose a valid timezone.'); }
  return { ...base, title: field(payload.title, 'a meeting title', 200), description: field(payload.description ?? '', 'a meeting description', 20000, { multiline: true, optional: true }), start: payload.start, end: payload.end, timeZone };
}

/** Parse only a leading To/Subject block. Never infer recipients from prose. */
export function draftToGoogleEmail(draft = '') {
  const source = typeof draft === 'string' ? draft.replace(/\r\n?/gu, '\n') : '';
  const lines = source.split('\n'); let cursor = 0; let to = []; let subject = ''; let found = false;
  while (cursor < lines.length) {
    const line = lines[cursor];
    if (!line.trim()) { cursor++; if (found) break; continue; }
    const header = /^(?:\*\*)?(To|Subject)(?:\*\*)?\s*:(?:\*\*)?\s*(.*)$/iu.exec(line.trim());
    if (!header) break;
    found = true;
    if (header[1].toLowerCase() === 'to') to = header[2].split(/[;,]/u).map((value) => value.trim()).filter(Boolean).map((value) => /^.*<([^<>]+)>$/u.exec(value)?.[1] ?? value);
    else subject = header[2].trim();
    cursor++;
  }
  return { to, subject, body: found ? lines.slice(cursor).join('\n').replace(/^Body:\s*\n?/iu, '').trim() : source.trim() };
}

/** Relative meeting dates remain in the description until the user chooses times. */
export function draftToGoogleCalendar(draft = '') {
  const source = typeof draft === 'string' ? draft.replace(/\r\n?/gu, '\n').trim() : '';
  const match = /^(?:\*\*)?Title(?:\*\*)?\s*:(?:\*\*)?\s*(.+)$/imu.exec(source);
  return { title: match?.[1]?.trim() || '', description: source };
}

/** datetime-local is interpreted in the user's displayed system timezone. */
export function toRfc3339Local(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/u.test(value)) fail('Choose an exact date and time.');
  const [year, month, day, hour, minute, second = 0] = value.split(/[-T:]/u).map(Number);
  const date = new Date(year, month - 1, day, hour, minute, second);
  if (!Number.isFinite(date.getTime()) || date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day || date.getHours() !== hour || date.getMinutes() !== minute || date.getSeconds() !== second) fail('This date or time does not exist in your timezone. Choose another time.');
  const pad = (n) => String(n).padStart(2, '0'); const offset = -date.getTimezoneOffset();
  return `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:${pad(second)}${offset >= 0 ? '+' : '-'}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
}

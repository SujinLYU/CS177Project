export const MEETING_STORE_KEY = 'pip-desktop-meetings-v2';
export const LEGACY_MEETING_STORE_KEY = 'pip-desktop-meeting-v1';

const TYPES = new Set(['email', 'schedule', 'update', 'document']);
const STATUSES = new Set(['suggested', 'approved', 'completed', 'dismissed']);
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value, fallback = '') => typeof value === 'string' ? value : fallback;
const strings = (value) => Array.isArray(value) ? value.filter((item) => typeof item === 'string') : [];
const normalized = (value) => text(value).normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
const titleKey = (value) => normalized(value).replace(/[^\p{L}\p{N}\s]/gu, '').replace(/\s+/gu, ' ').trim();
const evidenceKey = (value) => normalized(value).replace(/^\[?\d{1,2}:\d{2}(?::\d{2})?\]?\s*/u, '');
const number = (value) => Number.isFinite(value) && value >= 0 ? value : 0;
const timestamp = (value) => {
  if (typeof value !== 'string' && typeof value !== 'number' && !(value instanceof Date)) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
};

function hash(value) {
  let result = 2166136261;
  for (const character of value) result = Math.imul(result ^ character.codePointAt(0), 16777619);
  return (result >>> 0).toString(36);
}

/** Task identity ignores provider IDs, casing, spacing and transcript timestamps. */
export function taskIdentity(task) {
  return `${text(task?.type)}:${evidenceKey(task?.evidence)}`;
}

function cleanTask(task) {
  if (!object(task) || !TYPES.has(task.type) || !text(task.title).trim() || !text(task.evidence).trim() || typeof task.draft !== 'string') return null;
  const cleaned = {
    id: text(task.id) || `task-${hash(taskIdentity(task))}`,
    type: task.type,
    title: task.title,
    description: text(task.description, task.title),
    owner: text(task.owner, 'Unassigned'),
    evidence: task.evidence,
    draft: task.draft,
    estimateMinutes: Math.min(30, Math.max(1, Math.round(number(task.estimateMinutes) || 1))),
    status: STATUSES.has(task.status) ? task.status : 'suggested',
  };
  if (typeof task.generatedDraft === 'string') cleaned.generatedDraft = task.generatedDraft;
  if (task.draftEdited === true) cleaned.draftEdited = true;
  if (typeof task.approvedDraft === 'string') cleaned.approvedDraft = task.approvedDraft;
  if (timestamp(task.approvedAt)) cleaned.approvedAt = timestamp(task.approvedAt);
  if (timestamp(task.completedAt)) cleaned.completedAt = timestamp(task.completedAt);
  if (object(task.result) && ['local-draft', 'simulated-action'].includes(task.result.kind) && typeof task.result.text === 'string') {
    cleaned.result = { kind: task.result.kind, text: task.result.text };
    if (typeof task.result.action === 'string') cleaned.result.action = task.result.action;
  }
  if (cleaned.status === 'approved' && (!cleaned.approvedAt || cleaned.approvedDraft !== cleaned.draft)) cleaned.status = 'suggested';
  if (cleaned.status === 'completed' && !cleaned.result) cleaned.status = 'suggested';
  return cleaned;
}

function cleanAnalysis(analysis) {
  if (!object(analysis) || !Array.isArray(analysis.tasks)) return null;
  const ids = new Set();
  const tasks = analysis.tasks.map(cleanTask).filter(Boolean).map((task) => {
    let id = task.id;
    let suffix = 2;
    while (ids.has(id)) id = `${task.id}-${suffix++}`;
    ids.add(id);
    return { ...task, id };
  });
  return {
    title: text(analysis.title, 'Meeting recap'),
    summary: strings(analysis.summary),
    decisions: strings(analysis.decisions),
    actionItems: Array.isArray(analysis.actionItems) ? analysis.actionItems.filter((item) => object(item) && text(item.title).trim()).map((item) => ({ title: item.title, owner: text(item.owner, 'Unassigned'), evidence: text(item.evidence) })) : [],
    tasks,
    mode: analysis.mode === 'ai' ? 'ai' : 'demo',
  };
}

function cleanMeeting(meeting) {
  if (!object(meeting) || !text(meeting.id).trim() || typeof meeting.transcript !== 'string') return null;
  const createdAt = timestamp(meeting.createdAt);
  const updatedAt = timestamp(meeting.updatedAt);
  if (!createdAt || !updatedAt) return null;
  return {
    id: meeting.id,
    title: text(meeting.title, 'New meeting'),
    createdAt,
    updatedAt,
    duration: number(meeting.duration),
    transcript: meeting.transcript,
    analysis: cleanAnalysis(meeting.analysis),
    segmentCount: Math.floor(number(meeting.segmentCount)),
    ...(text(meeting.sourceFile).trim() ? { sourceFile: meeting.sourceFile.slice(0, 255) } : {}),
  };
}

/** Creates a text-only meeting record. Raw recordings are deliberately excluded. */
export function createMeeting({ id, now = Date.now(), title, createdAt, updatedAt, transcript = '', analysis = null, duration = 0, segmentCount = 0, sourceFile } = {}) {
  const time = timestamp(now);
  if (!time) throw new TypeError('A valid meeting timestamp is required.');
  const meeting = cleanMeeting({
    id: id || `meeting-${globalThis.crypto?.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`}`,
    title: title ?? analysis?.title ?? 'New meeting',
    createdAt: createdAt ?? time,
    updatedAt: updatedAt ?? time,
    transcript, analysis, duration, segmentCount, sourceFile,
  });
  if (!meeting) throw new TypeError('A valid meeting record is required.');
  return meeting;
}

function readJSON(storage, key) {
  try { return JSON.parse(storage.getItem(key)); }
  catch { return null; }
}

function cleanState(state) {
  const ids = new Set();
  const meetings = state.meetings.map(cleanMeeting).filter((meeting) => {
    if (!meeting || ids.has(meeting.id)) return false;
    ids.add(meeting.id); return true;
  });
  return { meetings, selectedId: ids.has(state.selectedId) ? state.selectedId : meetings[0]?.id ?? null };
}

/** Loading is read-only: even malformed history and the legacy key are left intact. */
export function loadMeetings(storage) {
  const saved = readJSON(storage, MEETING_STORE_KEY);
  if (object(saved) && saved.version === 2 && Array.isArray(saved.meetings)) return cleanState(saved);
  const legacy = readJSON(storage, LEGACY_MEETING_STORE_KEY);
  if (!object(legacy) || legacy.version !== 1 || typeof legacy.transcript !== 'string') return { meetings: [], selectedId: null };
  if (!legacy.transcript.trim() && !legacy.analysis && !number(legacy.segmentCount)) return { meetings: [], selectedId: null };
  const meeting = createMeeting({
    id: `meeting-legacy-${hash(legacy.transcript)}`,
    title: text(legacy.analysis?.title, 'Saved meeting'),
    transcript: legacy.transcript,
    analysis: legacy.analysis,
    duration: legacy.duration,
    segmentCount: legacy.segmentCount,
  });
  return { meetings: [meeting], selectedId: meeting.id };
}

/** Quota/storage errors propagate so the UI can warn instead of claiming a save. */
export function saveMeetings(storage, state) {
  if (!object(state) || !Array.isArray(state.meetings)) throw new TypeError('Meeting history is required.');
  const cleaned = cleanState(state);
  if (cleaned.meetings.length !== state.meetings.length) throw new TypeError('Meeting history contains an invalid or duplicate record.');
  storage.setItem(MEETING_STORE_KEY, JSON.stringify({ version: 2, ...cleaned }));
  return cleaned;
}

function edited(task) {
  // Old drafts have no baseline; conservatively preserve them as user content.
  return task.draftEdited === true || typeof task.generatedDraft !== 'string' || task.draft !== task.generatedDraft;
}

function overlaps(left, right) {
  if (left.type !== right.type || titleKey(left.title) !== titleKey(right.title)) return false;
  const a = evidenceKey(left.evidence);
  const b = evidenceKey(right.evidence);
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  // Only accept a complete, substantive evidence span being expanded/trimmed.
  // Near-equal sentences with changed recipients or dates are separate tasks.
  if (shorter.length < 32 || shorter.split(' ').length < 6 || shorter.length / longer.length < 0.5) return false;
  const at = longer.indexOf(shorter);
  if (at < 0) return false;
  const word = /[\p{L}\p{N}]/u;
  return (at === 0 || !word.test(longer[at - 1])) && (at + shorter.length === longer.length || !word.test(longer[at + shorter.length]));
}

/**
 * Merge a fresh model result into the same meeting only. The first merge stores
 * generatedDraft; later changes to draft (or draftEdited=true) survive analysis.
 * Matching uses evidence, never provider task-1 IDs or generic titles alone.
 */
export function mergeAnalysis(previous, incoming) {
  const old = cleanAnalysis(previous);
  const fresh = cleanAnalysis(incoming);
  if (!fresh) return old;
  const previousTasks = old?.tasks || [];
  const seen = new Set();
  const newTasks = fresh.tasks.filter((task) => {
    const key = `${taskIdentity(task)}:${titleKey(task.title)}`;
    if (seen.has(key)) return false;
    seen.add(key); return true;
  });
  const matches = new Map();
  const consumed = new Set();
  for (const exact of [true, false]) {
    const candidates = new Map();
    newTasks.forEach((task, index) => {
      if (matches.has(index)) return;
      let choices = previousTasks.map((prior, priorIndex) => ({ prior, priorIndex })).filter(({ prior, priorIndex }) => !consumed.has(priorIndex) && (exact ? taskIdentity(task) === taskIdentity(prior) : overlaps(task, prior)));
      if (exact && choices.some(({ prior }) => titleKey(prior.title) === titleKey(task.title))) choices = choices.filter(({ prior }) => titleKey(prior.title) === titleKey(task.title));
      candidates.set(index, choices.map(({ priorIndex }) => priorIndex));
    });
    for (const [index, choices] of candidates) {
      if (choices.length !== 1 || [...candidates.values()].filter((list) => list.includes(choices[0])).length !== 1) continue;
      matches.set(index, choices[0]); consumed.add(choices[0]);
    }
  }
  const usedIds = new Set(previousTasks.map((task) => task.id));
  const tasks = newTasks.map((task, index) => {
    const prior = matches.has(index) ? previousTasks[matches.get(index)] : null;
    if (prior && prior.status !== 'suggested') return prior;
    let id = prior?.id || `task-${hash(taskIdentity(task))}`;
    if (!prior) {
      const base = id;
      let suffix = 2;
      while (usedIds.has(id)) id = `${base}-${suffix++}`;
      usedIds.add(id);
    }
    const keepDraft = prior && edited(prior);
    return {
      id, type: task.type, title: task.title, description: task.description,
      owner: task.owner, evidence: task.evidence, estimateMinutes: task.estimateMinutes,
      status: 'suggested', draft: keepDraft ? prior.draft : task.draft, generatedDraft: task.draft,
      ...(keepDraft ? { draftEdited: true } : {}),
    };
  });
  previousTasks.forEach((task, index) => {
    if (!consumed.has(index) && (task.status !== 'suggested' || edited(task))) tasks.push(task);
  });
  return { ...fresh, tasks };
}

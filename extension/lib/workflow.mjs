// Prototype actions only update local task state. They never call external services.
const ACTIONS = Object.freeze({
  email: Object.freeze({ action: 'send-email', label: 'Send email', completedLabel: 'Email sent · demo', draftLabel: 'Email draft', toast: 'Demo complete. No email was actually sent.' }),
  schedule: Object.freeze({ action: 'add-calendar-event', label: 'Add to Google Calendar', completedLabel: 'Added to calendar · demo', draftLabel: 'Meeting details', toast: 'Demo complete. Nothing was added to Google Calendar.' }),
  update: Object.freeze({ action: 'post-update', label: 'Post update', completedLabel: 'Update posted · demo', draftLabel: 'Team update', toast: 'Demo complete. No update was actually posted.' }),
  document: Object.freeze({ action: 'update-document', label: 'Update document', completedLabel: 'Document updated · demo', draftLabel: 'Document update', toast: 'Demo complete. No external document was changed.' }),
});

export function getTaskAction(task) {
  if (!Object.hasOwn(ACTIONS, task?.type)) throw new Error('Unsupported task type.');
  return ACTIONS[task.type];
}

export function approveTask(task, draft) {
  if (!task || task.status !== 'suggested') throw new Error('Only a suggested task can be approved.');
  if (typeof draft !== 'string' || !draft.trim()) throw new Error('Add a draft before approving.');
  if (draft.length > 20000) throw new Error('Please keep the draft under 20,000 characters.');
  return { ...task, draft: draft.trim(), approvedDraft: draft.trim(), status: 'approved', approvedAt: new Date().toISOString() };
}

export function prepareApprovedDraft(task) {
  if (!task || task.status !== 'approved' || !task.approvedAt || !task.approvedDraft) {
    throw new Error('Draft preparation requires explicit approval.');
  }
  if (task.draft !== task.approvedDraft) throw new Error('The draft changed. Review and approve it again.');
  return { ...task, status: 'completed', completedAt: new Date().toISOString(), result: { kind: 'local-draft', text: task.approvedDraft } };
}

export function simulateApprovedTask(task) {
  const action = getTaskAction(task);
  const prepared = prepareApprovedDraft(task);
  return { ...prepared, result: { kind: 'simulated-action', action: action.action, text: task.approvedDraft } };
}

export function dismissTask(task) {
  if (!task || task.status !== 'suggested') throw new Error('Only a suggested task can be dismissed.');
  return { ...task, status: 'dismissed' };
}

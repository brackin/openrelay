import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTasksStore } from '../../../web/tasks/tasks-store.js';
import { appendPage } from '../../../web/chat/paged-feed.js';

test('overlapping task pages retain existing rows and append unseen tasks in server order', () => {
  const saved = { id: 'tsk_current', title: 'Live title' };
  const next = { id: 'tsk_next' };
  const items = [saved];
  const result = appendPage(items, [{ ...saved, title: 'Stale title' }, next]);
  assert.deepEqual(result, [saved, next]);
  assert.equal(result[0], saved);
  assert.deepEqual(items, [saved]);
});

function memory() {
  const data = new Map();
  return {
    getItem: (key) => data.get(key) || null,
    setItem: (key, value) => data.set(key, value),
    removeItem: (key) => data.delete(key),
  };
}

test('task retries retain the original body, key and revision across reopening', async () => {
  const storage = memory(),
    calls = [];
  let fail = true;
  const api = async (path, options) => {
    calls.push({ path, ...structuredClone(options) });
    if (fail) {
      fail = false;
      throw new Error('Connection closed');
    }
    return { task: { id: 'tsk_once' } };
  };
  const first = createTasksStore({ api, identity: { id: 'person' }, storage });
  first.saveDraft({
    task_id: 'tsk_once',
    value: { title: 'Draft', available_to_agents: true, requested_to: null, expected_revision: 2 },
  });
  await assert.rejects(
    first.mutate(
      '/tasks/tsk_once',
      { title: 'Draft', available_to_agents: true, requested_to: null, expected_revision: 2 },
      { method: 'PATCH' },
    ),
  );
  // Simulate an upgrade between the interrupted write and the retry.
  const savedKey = 'openrelay.task-edits.v1:person';
  const previousKey = 'relay.task-edits.v1:person';
  storage.setItem(previousKey, storage.getItem(savedKey));
  storage.removeItem(savedKey);
  const resumed = createTasksStore({ api, identity: { id: 'person' }, storage });
  assert.equal(storage.getItem(previousKey), null);
  assert.equal(resumed.draft().value.title, 'Draft');
  assert.equal(resumed.draft().value.available_to_agents, true);
  assert.equal(resumed.draft().value.requested_to, null);
  await resumed.retry();
  assert.deepEqual(calls[1], calls[0]);
  assert.equal(resumed.pending(), null);
  assert.equal(resumed.draft(), null);
});

test('late task writes cannot repopulate local state after signout', async () => {
  const storage = memory();
  let finish;
  const store = createTasksStore({
    api: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
    identity: { id: 'person' },
    storage,
  });
  const pending = store.mutate('/tasks', { title: 'Saved late' });
  store.invalidate();
  storage.removeItem('openrelay.task-edits.v1:person');
  finish({ task: { id: 'tsk_late' } });
  await pending;
  assert.equal(storage.getItem('openrelay.task-edits.v1:person'), null);
});

test('conflicts retain the edit draft but permit a new reviewed operation', async () => {
  const storage = memory();
  let conflict = true;
  const api = async () => {
    if (conflict) {
      conflict = false;
      throw Object.assign(new Error('Conflict'), { status: 409 });
    }
    return { task: { id: 'tsk_edit' } };
  };
  const store = createTasksStore({ api, identity: { id: 'person' }, storage });
  store.saveDraft({ task_id: 'tsk_edit', value: { title: 'Keep this edit' } });
  await assert.rejects(
    store.mutate(
      '/tasks/tsk_edit',
      { title: 'Keep this edit', expected_revision: 1 },
      { method: 'PATCH' },
    ),
  );
  assert.equal(store.pending(), null);
  assert.equal(store.draft().value.title, 'Keep this edit');
  await store.mutate(
    '/tasks/tsk_edit',
    { title: 'Keep this edit', expected_revision: 2 },
    { method: 'PATCH' },
  );
  assert.equal(store.draft(), null);
});

test('task actions and unrelated edits preserve an existing draft, including uncertain retries', async () => {
  const storage = memory();
  let fail = true;
  const api = async () => {
    if (fail) {
      fail = false;
      throw new Error('Connection closed');
    }
    return { task: { id: 'tsk_other' } };
  };
  const store = createTasksStore({ api, identity: { id: 'person' }, storage });
  const draft = { task_id: 'tsk_edit', value: { title: 'Keep my unfinished task edit' } };
  store.saveDraft(draft);
  await assert.rejects(
    store.mutate('/tasks/tsk_other/complete', { result: 'Finished', expected_revision: 2 }),
  );
  await store.retry();
  assert.deepEqual(store.draft(), draft);
  await store.mutate(
    '/tasks/tsk_other',
    { title: 'Unrelated edit', expected_revision: 3 },
    { method: 'PATCH' },
  );
  assert.deepEqual(store.draft(), draft);
  await store.mutate('/tasks/tsk_edit/accept', { expected_revision: 1 });
  assert.deepEqual(
    store.draft(),
    draft,
    'even an action on the same task must not discard its edit',
  );
  const reopened = createTasksStore({ api, identity: { id: 'person' }, storage });
  assert.deepEqual(reopened.draft(), draft);
});

test('only successful creation consumes a new task draft', async () => {
  const store = createTasksStore({
    api: async () => ({ task: { id: 'tsk_new' } }),
    identity: { id: 'person' },
    storage: memory(),
  });
  const draft = { task_id: null, value: { title: 'My next task' } };
  store.saveDraft(draft);
  await store.mutate('/tasks/tsk_existing/archive', { archived: true, expected_revision: 1 });
  assert.deepEqual(store.draft(), draft);
  await store.mutate('/tasks', { title: draft.value.title });
  assert.equal(store.draft(), null);
});

test('a new task prefers its own context and never borrows an edit or another message', async () => {
  const options = { api: async () => ({}), identity: { id: 'person' }, storage: memory() };
  const store = createTasksStore(options);
  const task = { id: 'tsk_1', title: 'Saved' };
  store.saveDraft({ task_id: task.id, value: { title: 'Unfinished edit' } });
  const linked = { thread_id: 'team', source_message_id: 'msg_1' };
  store.saveDraft({ context: linked, value: { title: 'From chat' } });
  const resumed = createTasksStore(options);
  assert.equal(
    resumed.editorDraft(null, { ...linked, source_message_id: 'msg_2' }).draft.title,
    '',
  );
  assert.equal(resumed.editorDraft(null).draft.title, 'From chat');
  resumed.saveDraft({ value: { title: 'Standalone' } });
  assert.equal(resumed.editorDraft(null).draft.title, 'Standalone');
  const { draft, draftScope, context } = resumed.editorDraft(null, linked);
  assert.deepEqual(context, linked);
  assert.equal(draft.title, 'From chat');
  await resumed.mutate('/tasks', draft, { scope: draftScope });
  assert.equal(resumed.editorDraft(null, linked).draft.title, '');
  assert.equal(resumed.editorDraft(null).draft.title, 'Standalone');
  assert.equal(resumed.editorDraft(task).draft.title, 'Unfinished edit');
});

test('a legacy single draft keeps its message when restored from New task', () => {
  const storage = memory();
  const context = { thread_id: 'team', source_message_id: 'msg_7' };
  const value = { title: 'Follow up' };
  storage.setItem('relay.task-edits.v1:person', JSON.stringify({ draft: { context, value } }));
  const store = createTasksStore({ api: async () => ({}), identity: { id: 'person' }, storage });
  assert.deepEqual(store.editorDraft(null), {
    context,
    draft: value,
    draftScope: 'new:' + JSON.stringify(context),
  });
});

test('unavailable session storage keeps task writes off the network', async () => {
  const storage = {
    getItem() {
      throw new Error('Private browser');
    },
    setItem() {
      throw new Error('Private browser');
    },
  };
  let calls = 0;
  const store = createTasksStore({ storage, identity: { id: 'person' }, api: async () => calls++ });
  assert.equal(store.editorDraft(null).draft.title, '');
  await assert.rejects(store.mutate('/tasks', { title: 'Do not send' }), /storage is unavailable/);
  assert.equal(calls, 0);
});

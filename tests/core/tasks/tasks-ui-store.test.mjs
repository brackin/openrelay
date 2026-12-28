import { conversationFixture, origin } from '../../helpers/conversation-api.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTasksStore } from '../../../web/tasks/tasks-store.js';
import { addTasks } from '../../../web/tasks/task-list.js';
import { appendPage } from '../../../web/shared/pages.js';

test('overlapping task pages retain existing rows and append unseen tasks in server order', () => {
  const saved = { id: 'tsk_current', title: 'Live title' };
  const next = { id: 'tsk_next' };
  const items = [saved];
  const result = appendPage(items, [{ ...saved, title: 'Stale title' }, next, { ...next }]);
  assert.deepEqual(result, [saved, next]);
  assert.equal(result[0], saved);
  assert.deepEqual(items, [saved]);
});

test('a task refresh validates the whole page and advances even above the safe integer range', () => {
  const task = { id: 'tsk_one', revision: 1, title: 'First task', status: 'open' };
  const page = { items: [task], has_more: true, next_cursor: '9007199254740993' };
  const items = new Map();
  const after = addTasks(items, page, '9007199254740992');
  assert.equal(after, page.next_cursor);
  const next = { ...task, id: 'tsk_two' };
  for (const invalid of [
    page,
    { ...page, items: [] },
    { ...page, items: [next, { ...task, revision: 0 }], next_cursor: '9007199254740994' },
    { ...page, next_cursor: '9007199254740992' },
    { ...page, next_cursor: 'broken' },
    { ...page, has_more: undefined },
  ]) {
    assert.throws(() => addTasks(items, invalid, after), /complete task list/);
    assert.deepEqual([...items.values()], [task]);
  }
  assert.equal(
    addTasks(
      items,
      { ...page, items: [next], has_more: false, next_cursor: '9007199254740994' },
      after,
    ),
    null,
  );
  assert.deepEqual([...items.values()], [task, next]);
});

function memory() {
  const data = new Map();
  return {
    getItem: (key) => data.get(key) || null,
    setItem: (key, value) => data.set(key, value),
    removeItem: (key) => data.delete(key),
    /** The first draft kept, as a reopened page would read it. */
    draft() {
      const [saved] = data.values();
      return Object.values(JSON.parse(saved).drafts)[0] ?? null;
    },
  };
}

function savedTask(id, title, revision) {
  return { task: { id, title, revision, requester_id: 'person' }, changed: true, replayed: false };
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
    return savedTask('tsk_once', 'Draft', 3);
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
  const resumed = createTasksStore({ api, identity: { id: 'person' }, storage });
  assert.equal(storage.draft().value.title, 'Draft');
  assert.equal(storage.draft().value.available_to_agents, true);
  assert.equal(storage.draft().value.requested_to, null);
  await resumed.retry();
  assert.deepEqual(calls[1], calls[0]);
  assert.equal(resumed.pending(), null);
  assert.equal(storage.draft(), null);
});

test('damaged task retries never dispatch or consume unrelated drafts', async () => {
  const identity = { id: 'person' };
  const key = 'openrelay.task-edits.v1:person';
  const base = {
    path: '/tasks',
    method: 'POST',
    data: { title: 'Old request', idempotency_key: 'request-1' },
    draft_scope: 'new:{}',
  };
  const draft = { task_id: null, context: {}, value: { title: 'Recent draft' } };
  for (const changes of [
    { path: '/unrelated' },
    { draft_scope: 'new:incomplete' },
    { draft_scope: 'new:{"thread_id":"thr_other"}' },
    { data: { ...base.data, source_message_id: 'msg_other' } },
    { path: '/tasks/tsk_wrong', method: 'POST' },
    { path: '/tasks/tsk_wrong/complete', method: 'PATCH' },
    { method: 'DELETE' },
    { data: null },
    { data: { title: 'Lost key' } },
    { data: { title: 'Blank key', idempotency_key: ' ' } },
    { path: '/tasks/tsk_missing', method: 'PATCH', draft_scope: 'task:tsk_missing' },
    {
      path: '/tasks/tsk_wrong',
      method: 'PATCH',
      draft_scope: 'task:tsk_other',
      data: { ...base.data, expected_revision: 3 },
    },
  ]) {
    const storage = memory();
    storage.setItem(
      key,
      JSON.stringify({ drafts: { 'new:{}': draft }, pending: { ...base, ...changes } }),
    );
    const calls = [];
    const store = createTasksStore({
      identity,
      storage,
      api: async (path) => {
        calls.push(path);
        return savedTask('tsk_cancelled', 'Old request', 1);
      },
    });
    assert.deepEqual(store.editorDraft(null).draft, draft.value);
    await assert.rejects(async () => store.retry(), /retry|review/i);
    assert.deepEqual(calls, []);
    assert.deepEqual(storage.draft(), draft);
  }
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
  finish(savedTask('tsk_late', 'Saved late', 1));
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
    return savedTask('tsk_edit', 'Keep this edit', 3);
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
  assert.equal(storage.draft().value.title, 'Keep this edit');
  await store.mutate(
    '/tasks/tsk_edit',
    { title: 'Keep this edit', expected_revision: 2 },
    { method: 'PATCH' },
  );
  assert.equal(storage.draft(), null);
});

test('task actions and unrelated edits preserve an existing draft, including uncertain retries', async () => {
  const storage = memory();
  let fail = true;
  const api = async (path, { data }) => {
    if (fail) {
      fail = false;
      throw new Error('Connection closed');
    }
    return savedTask(path.split('/')[2], data.title ?? 'Existing task', data.expected_revision + 1);
  };
  const store = createTasksStore({ api, identity: { id: 'person' }, storage });
  const draft = { task_id: 'tsk_edit', value: { title: 'Keep my unfinished task edit' } };
  store.saveDraft(draft);
  await assert.rejects(
    store.mutate('/tasks/tsk_other/complete', { result: 'Finished', expected_revision: 2 }),
  );
  await store.retry();
  assert.deepEqual(storage.draft(), draft);
  await store.mutate(
    '/tasks/tsk_other',
    { title: 'Unrelated edit', expected_revision: 3 },
    { method: 'PATCH' },
  );
  assert.deepEqual(storage.draft(), draft);
  await store.mutate('/tasks/tsk_edit/accept', { expected_revision: 1 });
  assert.deepEqual(
    storage.draft(),
    draft,
    'even an action on the same task must not discard its edit',
  );
});

test('only successful creation consumes a new task draft', async () => {
  const storage = memory();
  const store = createTasksStore({
    api: async (path) =>
      path === '/tasks'
        ? savedTask('tsk_new', 'My next task', 1)
        : savedTask('tsk_existing', 'Archive me', 2),
    identity: { id: 'person' },
    storage,
  });
  const draft = { task_id: null, value: { title: 'My next task' } };
  store.saveDraft(draft);
  await store.mutate('/tasks/tsk_existing/archive', { archived: true, expected_revision: 1 });
  assert.deepEqual(storage.draft(), draft);
  await store.mutate('/tasks', { title: draft.value.title });
  assert.equal(storage.draft(), null);
});

test('a new task prefers its own context and never borrows an edit or another message', async () => {
  const options = {
    api: async () => savedTask('tsk_linked', 'From chat', 1),
    identity: { id: 'person' },
    storage: memory(),
  };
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
  storage.setItem('openrelay.task-edits.v1:person', JSON.stringify({ draft: { context, value } }));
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

test('task creation replays the original key after lost response, session change and reload', async (t) => {
  const f = await conversationFixture(t);
  const owner = await f.session(),
    other = await f.session(await f.identity('second', 'human'));
  let cookie = owner,
    lost = true;
  const storage = memory(),
    identity = { id: f.owner.id };
  const api = async (path, { method, data }) => {
    const r = await f.call(path, {
      method,
      body: data,
      key: null,
      headers: {
        Origin: origin,
        Cookie: cookie,
        'Idempotency-Key': data.idempotency_key,
        'X-OpenRelay-Expected-Principal': identity.id,
      },
    });
    if (lost) {
      lost = false;
      assert.equal(r.status, 201);
      throw Error('lost response');
    }
    if (r.status >= 400)
      throw Object.assign(Error(r.data.error.code), { status: r.status, code: r.data.error.code });
    return r.data;
  };
  const load = () => createTasksStore({ storage, identity, api });
  const store = load();
  await assert.rejects(
    store.mutate('/tasks', { title: 'Once', requested_to: f.a.id }),
    /lost response/,
  );
  const key = store.pending().data.idempotency_key;
  cookie = other;
  await assert.rejects(store.retry(), /identity_changed/);
  assert.equal(load().pending().data.idempotency_key, key);
  cookie = '';
  await assert.rejects(load().retry(), { status: 401 });
  cookie = owner;
  await load().retry();
  assert.equal(load().pending(), null);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM workspace_tasks').get().n, 1);
});

test('incomplete or unrelated task receipts retain the draft and the same retry after reload', async () => {
  const storage = memory();
  const identity = { id: 'person' };
  const draft = { task_id: 'tsk_edit', value: { title: 'Changes to keep' } };
  const receipt = {
    id: 'tsk_edit',
    title: draft.value.title,
    revision: 3,
    requester_id: identity.id,
  };
  const calls = [];
  const load = (result) =>
    createTasksStore({
      storage,
      identity,
      api: async (path, options) => {
        calls.push({ path, ...structuredClone(options) });
        return result;
      },
    });
  const first = load({});
  first.saveDraft(draft);
  await assert.rejects(
    first.mutate('/tasks/tsk_edit', { ...draft.value, expected_revision: 2 }, { method: 'PATCH' }),
    /confirm/i,
  );
  for (const bad of [null, {}, { ...receipt, id: 'tsk_elsewhere' }, { ...receipt, revision: 1 }]) {
    await assert.rejects(load({ task: bad, changed: true, replayed: true }).retry(), /confirm/i);
    assert.deepEqual(storage.draft(), draft);
    assert.deepEqual(calls.at(-1), calls[0]);
  }
  await load({ task: receipt, changed: true, replayed: true }).retry();
  assert.deepEqual(calls.at(-1), calls[0]);
  assert.equal(storage.draft(), null);
  assert.equal(load().pending(), null);
});

test('reopening a pending creation preserves a later draft in the same slot', async () => {
  const storage = memory();
  const identity = { id: 'person' };
  const original = { title: 'Same title', description: 'First version' };
  const first = createTasksStore({
    storage,
    identity,
    api: async () => {
      throw new Error('Offline');
    },
  });
  first.saveDraft({ value: original });
  await assert.rejects(first.mutate('/tasks', original), /Offline/);
  const draft = { value: { ...original, description: 'Something new' } };
  first.saveDraft(draft);
  const resumed = createTasksStore({
    storage,
    identity,
    api: async () => savedTask('tsk_saved', original.title, 1),
  });
  await resumed.retry();
  assert.equal(resumed.pending(), null);
  assert.deepEqual(storage.draft(), draft);
});

test('a late duplicate retry cannot discard a newer edit or its pending operation', async () => {
  const storage = memory();
  const first = Promise.withResolvers();
  let calls = 0;
  const store = createTasksStore({
    storage,
    identity: { id: 'person' },
    api: async () => {
      calls++;
      if (calls === 1) return first.promise;
      throw new Error('Offline');
    },
  });
  const pending = store.mutate('/tasks', { title: 'First task' });
  await assert.rejects(store.retry(), /progress/i);
  assert.equal(calls, 1);
  const draft = { value: { title: 'Keep my later edit' } };
  store.saveDraft(draft);
  first.resolve(savedTask('tsk_new', 'First task', 1));
  await pending;
  assert.deepEqual(storage.draft(), draft);
  assert.equal(store.pending(), null);
  await assert.rejects(store.mutate('/tasks', draft.value), /Offline/);
  const attempt = store.pending();
  store.invalidate();
  await assert.rejects(store.retry(), /session/i);
  assert.equal(store.pending(), attempt);
  assert.equal(calls, 2);
});

test('a signed-out task editor cannot dispatch writes against the next session', async () => {
  let calls = 0;
  const store = createTasksStore({
    storage: memory(),
    identity: { id: 'old' },
    api: async () => calls++,
  });
  store.invalidate();
  await assert.rejects(store.mutate('/tasks', { title: 'Do not send' }), /session/i);
  assert.equal(calls, 0);
});

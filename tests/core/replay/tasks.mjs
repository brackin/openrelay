import assert from 'node:assert/strict';
import { conversationFixture } from '../../helpers/conversation-api.mjs';

const rows = (db, table) => db.prepare('SELECT count(*) n FROM ' + table).get().n;

// Replay creation and every state transition against a live task with a chat card.
// Each test checks the change itself as well as its history and all fan-out.
function mutation(action, { after = [], expected, publishes = 0 }) {
  return async (t, twice) => {
    const f = await conversationFixture(t);
    const { db, owner, a, b } = f;
    const input = {
      create: {
        title: 'Review design',
        thread_id: 'thr_team',
        requested_to: a.id,
        post_to_chat: {},
      },
      update: { requested_to: b.id },
      block: { reason: 'Missing details', blocked_on: owner.id },
      complete: { result: 'Reviewed' },
      archive: { archived: true },
    };
    let task;
    const write = (step) => {
      const path = task ? '/tasks/' + task.id + (step === 'update' ? '' : '/' + step) : '/tasks';
      return f.call(path, {
        method: step === 'update' ? 'PATCH' : 'POST',
        key: ['create', 'update', 'archive'].includes(step) ? owner.key : a.key,
        body: { ...input[step], ...(task && { expected_revision: task.revision }) },
        headers: { 'Idempotency-Key': 'fixture-' + step },
      });
    };
    for (const step of after) {
      const response = await write(step);
      assert.equal(response.status, step === 'create' ? 201 : 200);
      task = response.data.task;
    }

    const messages = rows(db, 'messages');
    const deliveries = rows(db, 'deliveries');
    const results = await twice(() => write(action));
    const [first, retry] = results.sort(
      (x, y) => Number(x.data.replayed) - Number(y.data.replayed),
    );
    assert.deepEqual([first.status, retry.status], [action === 'create' ? 201 : 200, 200]);
    assert.equal(first.data.changed, true);
    assert.equal(first.data.replayed, false);
    assert.deepEqual(retry.data, { ...first.data, replayed: true });
    const revision = after.length + 1;
    const current = (await f.call('/tasks/' + first.data.task.id, { key: owner.key })).data.task;
    assert.equal(current.revision, revision);
    for (const [field, value] of Object.entries(expected)) assert.equal(current[field], value);
    assert.equal(rows(db, 'workspace_tasks'), 1);
    assert.equal(rows(db, 'workspace_task_operations'), revision);
    assert.equal(rows(db, 'workspace_task_history'), revision);
    assert.equal(rows(db, 'task_publications'), messages + publishes);
    assert.equal(rows(db, 'messages'), messages + publishes);
    assert.equal(rows(db, 'deliveries'), deliveries + publishes);
  };
}

const open = ['create'];
const accepted = [...open, 'accept'];

export const cases = {
  'POST /tasks': mutation('create', { expected: { status: 'open' }, publishes: 1 }),
  'PATCH /tasks/{id}': mutation('update', {
    after: open,
    expected: { status: 'open' },
    publishes: 1,
  }),
  'POST /tasks/{id}/accept': mutation('accept', { after: open, expected: { status: 'accepted' } }),
  'POST /tasks/{id}/release': mutation('release', {
    after: accepted,
    expected: { status: 'open', accepted_by: null },
  }),
  'POST /tasks/{id}/block': mutation('block', {
    after: accepted,
    expected: { status: 'blocked' },
    publishes: 1,
  }),
  'POST /tasks/{id}/unblock': mutation('unblock', {
    after: [...accepted, 'block'],
    expected: { status: 'accepted' },
  }),
  'POST /tasks/{id}/complete': mutation('complete', {
    after: accepted,
    expected: { status: 'done', result: 'Reviewed' },
    publishes: 1,
  }),
  'POST /tasks/{id}/reopen': mutation('reopen', {
    after: [...accepted, 'complete'],
    expected: { status: 'accepted', result: '' },
  }),
  'POST /tasks/{id}/archive': mutation('archive', { after: open, expected: { archived: true } }),
};

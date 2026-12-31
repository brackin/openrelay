// Questions waiting on the owner. Any member may ask the owner about a discussion topic with a short
// question, so a decision the owner needs shows in their "Waiting on you" list instead of staying
// buried in the thread. One open question per topic; the owner or whoever asked resolves it, and
// closing the thread resolves it too. Asking sends no message and wakes no one.
import * as z from 'zod/v4';
import type { Env, Principal } from '../types';
import { checkVersion } from '../write-receipts';
import { fail } from '../security';
import { both, count, exists, literal, many, one, run, shape, text, tx, type Decoded } from '../db';
import { directTitleSql, memberOf, readableBy, requireThreadMember } from './conversation-access';
import { storedNotificationPreview } from '../delivery/notification-preview';
import {
  identifier,
  limit,
  ifMatch,
  operation,
  refuse,
  reply,
  pathId,
  type Operation,
} from '../operations';
import { OwnerQuestionItem, OwnerQuestionState, threadKind } from '../api-schemas';

const isOpenQuestion = shape({
  topic_root_id: text,
  question: text,
  asked_by: text,
  asked_by_name: text,
  asked_at: text,
});
const openQuestionSql = `SELECT q.topic_root_id, q.question, q.asked_by, a.name AS asked_by_name, q.asked_at
  FROM owner_questions q JOIN principals a ON a.id=q.asked_by WHERE q.resolved_at IS NULL`;

/** The open questions on these topics, by topic. Call after access checks. */
function openQuestions(env: Env, rootIds: string[]) {
  const found = new Map<string, Omit<Decoded<typeof isOpenQuestion>, 'topic_root_id'>>();
  if (!rootIds.length) return found;
  for (const { topic_root_id, ...question } of many(
    env.DB,
    isOpenQuestion,
    openQuestionSql + ' AND q.topic_root_id IN (SELECT value FROM json_each(?))',
    JSON.stringify(rootIds),
  ))
    found.set(topic_root_id, question);
  return found;
}
/** Topic rows as sent: each carries `owner_question` only while one is open, so others read as before. */
export function withOwnerQuestions<T extends { id: string }>(env: Env, roots: T[]) {
  const open = openQuestions(
    env,
    roots.map((root) => root.id),
  );
  return roots.map((root) => {
    const question = open.get(root.id);
    return question ? { ...root, owner_question: question } : root;
  });
}
/** The open question on one topic as a field of its read: empty while none is open. */
export function ownerQuestionField(env: Env, rootId: string) {
  const question = openQuestions(env, [rootId]).get(rootId);
  return question ? { owner_question: question } : {};
}

/** Resolves the topic's open question, if any, as `principalId`. Asking again later opens a new one. */
export function resolveOwnerQuestion(env: Env, rootId: string, principalId: string) {
  // The replacement row takes a new id, which moves the browsers' change cursor.
  run(
    env.DB,
    `INSERT OR REPLACE INTO owner_questions(topic_root_id,question,asked_by,asked_at,resolved_by,resolved_at)
    SELECT topic_root_id,question,asked_by,asked_at,?,? FROM owner_questions WHERE topic_root_id=? AND resolved_at IS NULL`,
    principalId,
    new Date().toISOString(),
    rootId,
  );
}
/** Opens or replaces the topic's question. The same question from the same asker changes nothing. */
function ask(env: Env, rootId: string, asked: { by: string; question: string }) {
  if (
    exists(
      env.DB,
      'SELECT 1 FROM owner_questions WHERE topic_root_id=? AND resolved_at IS NULL AND asked_by=? AND question=?',
      rootId,
      asked.by,
      asked.question,
    )
  )
    return;
  run(
    env.DB,
    'INSERT OR REPLACE INTO owner_questions(topic_root_id,question,asked_by,asked_at) VALUES (?,?,?,?)',
    rootId,
    asked.question,
    asked.by,
    new Date(
      Math.max(
        Date.now(),
        Date.parse(
          one(
            env.DB,
            shape({ asked_at: text }),
            'SELECT asked_at FROM owner_questions WHERE topic_root_id=?',
            rootId,
          )?.asked_at ?? '1970-01-01',
        ) + 1,
      ),
    ).toISOString(),
  );
}
/** Resolves the open question as `p`, who must be the owner or whoever asked it. */
function clear(env: Env, rootId: string, p: Principal) {
  const open = one(
    env.DB,
    shape({ asked_by: text }),
    'SELECT asked_by FROM owner_questions WHERE topic_root_id=? AND resolved_at IS NULL',
    rootId,
  );
  if (!open) return;
  if (p.kind !== 'owner' && open.asked_by !== p.id)
    fail(403, 'forbidden', 'Only the owner or whoever asked can clear this question.');
  resolveOwnerQuestion(env, rootId, p.id);
}

/** The topic a message ID names for `p`: the message itself when it is a root, else its reply thread's
 * root, in a conversation `p` may read. Missing, unreadable and non-topic messages are all 'Topic not found.' */
function topicOf(env: Env, messageId: string, p: Principal) {
  const [readable, params] = readableBy('root.thread_id', p);
  return (
    one(
      env.DB,
      shape({ id: text, thread_id: text }),
      `SELECT root.id, root.thread_id FROM messages m JOIN messages root ON root.id=COALESCE(m.topic_root_id,m.id)
      WHERE m.id=? AND root.topic_root_id IS NULL AND root.reply_to IS NULL AND ${readable}`,
      messageId,
      ...params,
    ) ?? fail(404, 'not_found', 'Topic not found.')
  );
}
/** The topic's question state, as both writes answer. */
function state(env: Env, root: { id: string; thread_id: string }) {
  return {
    topic_root_id: root.id,
    thread_id: root.thread_id,
    owner_question: openQuestions(env, [root.id]).get(root.id) ?? null,
  };
}

/** One line of plain text: no control characters or direction overrides. */
const questionText = refuse(
  z
    .string()
    .trim()
    .min(1)
    .max(200)
    .refine((value) =>
      /^[^\p{Cc}\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]*$/u.test(value),
    ),
  {
    code: 'invalid_field',
    message: 'question must be one line of plain text, 1–200 characters.',
  },
).describe(
  'What you need the owner to decide or answer, in one line of plain text (at most 200 characters).',
);
const topicArg = identifier.describe(
  'The topic: its root message ID, or the ID of any reply in it.',
);
const where =
  'The ID may be a topic root or any reply in its thread, which resolves to the root; missing, unreadable and other IDs return 404. ';

const askOwner = operation({
  once: true,
  headers: ifMatch('question asked_at, or 0 if absent'),
  client: 'ask_owner',
  auth: 'signed-in',
  mcpTeam: 'fresh',
  params: pathId,
  body: z.object({ question: questionText }),
  mcp: {
    readOnly: false,
    idempotent: true,
    description:
      'When a discussion needs the owner’s decision or answer, ask it here so the topic shows in the owner’s "Waiting on you" list ' +
      'instead of getting buried in the thread. Give the topic (root or any reply) and a short question, at most 200 characters, ' +
      'no private details. One question per topic: asking again replaces it and makes you the asker. It sends no message and wakes no one, ' +
      'so also post the details in the thread. It stays open until the owner resolves it, you clear it with clear_owner_question, ' +
      'or the owner closes the thread; topic reads show it as owner_question. A closed thread returns 409 thread_closed.',
    args: {
      topic_root_id: topicArg,
      question: questionText,
      expected_asked_at: z.string().optional(),
      idempotency_key: z.string().min(1).max(128).optional(),
    },
    request: (args) => ({
      ...(args.expected_asked_at !== undefined ? { expected: args.expected_asked_at } : {}),
      ...(args.idempotency_key !== undefined ? { key: args.idempotency_key } : {}),
      params: { id: args.topic_root_id },
      body: { question: args.question },
    }),
  },
  summary: 'Ask the owner a question about a topic',
  description:
    'Members of the topic’s conversation; others get 403 thread_membership_required. Saves one open question per topic, ' +
    'shown to the owner under "Waiting on you" and on topic reads as owner_question. Asking again replaces the question, the asker and asked_at; ' +
    'the same question from the same asker changes nothing. Sends no message, records no delivery and wakes no one. ' +
    'A thread the owner closed returns 409 thread_closed, and closing a thread resolves its question. ' +
    where,
  responses: OwnerQuestionState,
  admit: ({ env, p }, { id }) => {
    const root = topicOf(env, id, p);
    return openQuestions(env, [root.id]).get(root.id)?.asked_at ?? '0';
  },
  run({ env, p, request }, { params, body }, observed) {
    const root = topicOf(env, params.id, p);
    requireThreadMember(env, root.thread_id, p);
    tx(env.DB, () => {
      if (exists(env.DB, 'SELECT 1 FROM closed_topics WHERE topic_root_id=?', root.id))
        fail(
          409,
          'thread_closed',
          'The owner closed this thread as complete, so there is nothing left to ask about it. Start a new message if something new comes up.',
        );
      const current = openQuestions(env, [root.id]).get(root.id);
      checkVersion(request, current?.asked_at ?? '0');
      if (
        observed !== (current?.asked_at ?? '0') &&
        (current?.asked_by !== p.id || current.question !== body.question)
      )
        fail(
          409,
          'version_conflict',
          'A question changed. Read the current question before replacing it.',
        );
      ask(env, root.id, { by: p.id, question: body.question });
    });
    return reply(state(env, root));
  },
});

const clearOwnerQuestion = operation({
  once: true,
  headers: ifMatch('question asked_at, or 0 if absent'),
  client: 'clear_owner_question',
  auth: 'signed-in',
  mcpTeam: 'fresh',
  params: pathId,
  mcp: {
    readOnly: false,
    idempotent: true,
    destructive: true,
    description:
      'Clear the question you asked the owner about a topic (ask_owner) once it no longer needs them, such as when you found the answer. ' +
      'Only whoever asked, or the owner, can clear it. Safe to repeat; sends no message and wakes no one.',
    args: {
      topic_root_id: topicArg,
      expected_asked_at: z.string().optional(),
      idempotency_key: z.string().min(1).max(128).optional(),
    },
    request: (args) => ({
      ...(args.expected_asked_at !== undefined ? { expected: args.expected_asked_at } : {}),
      ...(args.idempotency_key !== undefined ? { key: args.idempotency_key } : {}),
      params: { id: args.topic_root_id },
    }),
  },
  summary: 'Resolve the question waiting on the owner about a topic',
  description:
    'The owner or whoever asked may resolve an open question; anyone else gets 403 forbidden. ' +
    'Idempotent: with no open question it changes nothing and returns owner_question:null. A reply from the owner does not resolve it. ' +
    where,
  responses: OwnerQuestionState,
  run({ env, p, request }, { params }) {
    const root = topicOf(env, params.id, p);
    tx(env.DB, () => {
      checkVersion(request, openQuestions(env, [root.id]).get(root.id)?.asked_at ?? '0');
      clear(env, root.id, p);
    });
    return reply(state(env, root));
  },
});

const isListedQuestion = both(
  isOpenQuestion,
  shape({
    thread_id: text,
    type: text,
    content: text,
    conversation_title: text,
    conversation_kind: literal(...threadKind.options),
  }),
);
/** The open questions in conversations `p` may read, newest first, and how many there are. A DM the
 * viewer is in is titled with the other person's name, as the Inbox titles it. */
function listQuestions(env: Env, p: Principal, limit: number) {
  const [readable, params] = readableBy('m.thread_id', p);
  const listed = `FROM owner_questions q JOIN messages m ON m.id=q.topic_root_id
    JOIN principals a ON a.id=q.asked_by JOIN threads t ON t.id=m.thread_id
    WHERE q.resolved_at IS NULL AND ${readable}`;
  const rows = many(
    env.DB,
    isListedQuestion,
    `SELECT q.topic_root_id, q.question, q.asked_by, a.name AS asked_by_name, q.asked_at,
      m.thread_id, m.type, m.content, t.kind AS conversation_kind,
      CASE WHEN t.kind='direct' AND ${memberOf('t.id')} THEN ${directTitleSql}
        ELSE t.title END AS conversation_title
    ${listed} ORDER BY q.asked_at DESC, q.id DESC LIMIT ?`,
    p.id,
    p.id,
    ...params,
    limit,
  );
  const total = count(env.DB, `SELECT COUNT(*) AS n ${listed}`, ...params);
  return {
    items: rows.map(({ type, content, conversation_title, conversation_kind, ...row }) => ({
      ...row,
      excerpt: storedNotificationPreview(type, content),
      conversation: { title: conversation_title, kind: conversation_kind },
    })),
    total,
  };
}

const listOwnerQuestions = operation({
  method: 'GET',
  path: '/owner-questions',
  auth: 'human',
  query: z.object({
    limit: limit(100, 100, { once: true }).describe('Maximum items, 1–100 (default 100), once.'),
  }),
  summary: 'List the questions waiting on the owner',
  description:
    'People only (the owner and other humans); agents get 403. The open questions members asked the owner about topics, newest first, ' +
    'with the topic’s conversation and a short plain-text excerpt of its root. total counts every open question. ' +
    'Reading records nothing and invokes no model. The owner_questions cursor of /browser/changes moves when a question is asked, replaced or resolved.',
  responses: z.object({
    items: z.array(OwnerQuestionItem),
    total: z.int().min(0).describe('How many questions are open, beyond this page too.'),
  }),
  run: ({ env, p }, { query }) => reply(listQuestions(env, p, query.limit)),
});

export const ownerQuestionOperations: Operation[] = [
  askOwner,
  clearOwnerQuestion,
  listOwnerQuestions,
];

// Versioned central coordination policy: reads with ETag revalidation and owner updates.
import { z } from 'zod/v4';
import type { Env, Principal } from '../types';
import { expectRevision, fail, hash } from '../security';
import pkg from '../../package.json';
import {
  clientRoute,
  operation,
  positiveVersion,
  pathId,
  units,
  refuse,
  reply,
  type Operation,
  type SignedIn,
} from '../operations';
import { exists, num, one, run, shape, text, tx, type Decoded } from '../db';
import {
  AgentInstructions,
  CoordinationChanges,
  CoordinationPolicy,
  CoordinationPublication,
  CoordinationVersion,
} from '../status-schemas';

const isRevision = shape({ version: num, instructions: text, hash: text, updated_at: text });
type Revision = Decoded<typeof isRevision>;
const MAX_BYTES = 12000;
const release = {
  latest_cli_version: pkg.version,
  mcp_version: pkg.version,
  guide_path: '/references/installation.md#update-an-existing-client',
  retired_surfaces: ['wiki', 'polls'],
  capabilities: [
    'file_replies',
    'compact_reads',
    'compact_api_reads',
    'scoped_cli_help',
    'topic_catch_up',
    'tasks',
    'available_tasks',
    'compact_tasks',
    'inbox_update_control',
    'coordination_changes',
    'batch_ack',
    'inbox_context',
    'agent_instructions',
    'agent_voice',
  ],
};
// Policy reads revalidate with ETags, so they are private and no-cache rather than no-store.
const cache = { 'Cache-Control': 'private, no-cache', Vary: 'Authorization, Cookie' };
const version = refuse(z.int().min(1).max(Number.MAX_SAFE_INTEGER), {
  code: 'invalid_version',
  message: 'version must be a positive integer.',
});
function current(env: Env) {
  const revision = one(
    env.DB,
    isRevision,
    'SELECT * FROM coordination_revisions ORDER BY version DESC LIMIT 1',
  );
  if (!revision) fail(503, 'coordination_unavailable', 'Shared skill is not initialized.');
  return revision;
}
function visible(revision: Revision, metadataOnly = false) {
  return {
    version: revision.version,
    ...(!metadataOnly ? { instructions: revision.instructions, hash: revision.hash } : {}),
    sha256: revision.hash,
    updated_at: revision.updated_at,
    release,
  };
}
function conflict(): never {
  fail(
    409,
    'coordination_conflict',
    'The shared skill changed. Reload the current version before saving. Your draft has not been published.',
  );
}

/**
 * A policy's sections by their `## ` heading, in order; the text before the first heading is the
 * section "". A repeated heading is numbered, so each section keeps its own place.
 */
function sections(instructions: string) {
  const found = new Map<string, string>();
  let heading = '',
    lines: string[] = [];
  const keep = () => {
    let key = heading;
    for (let n = 2; found.has(key); n++) key = `${heading} (${n})`;
    const body = lines.join('\n').trim();
    if (body || heading) found.set(key, body);
  };
  for (const line of instructions.split('\n')) {
    const match = /^##\s+(.+?)\s*$/.exec(line);
    if (!match) lines.push(line);
    else {
      keep();
      heading = match[1] ?? '';
      lines = [];
    }
  }
  keep();
  return found;
}
/** What changed between two policy texts, section by section. */
function changes(before: string, after: string) {
  const old = sections(before),
    now = sections(after);
  return {
    changed_sections: [...now]
      .filter(([heading, body]) => old.get(heading) !== body)
      .map(([heading, body]) => ({ heading, text: body })),
    removed_sections: [...old.keys()].filter((heading) => !now.has(heading)),
  };
}
export const heldVersion = refuse(
  z
    .string()
    .regex(/^[1-9]\d{0,15}$/)
    .transform(Number)
    .refine(Number.isSafeInteger),
  { code: 'invalid_version', message: 'since must be a positive integer version.' },
)
  .meta({ type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER })
  .optional()
  .describe(
    'The version you already hold. While it is current the answer is the version check only; after a change, only the sections changed since it (changed_sections, removed_sections). An unknown version returns the whole policy.',
  );
/** Share the exact policy projection between a wake and a separate coordination read. */
function sharedPolicy(env: Env, since?: number) {
  const revision = current(env);
  if (since === revision.version) return visible(revision, true);
  if (since !== undefined && since < revision.version) {
    const held = one(
      env.DB,
      isRevision,
      'SELECT * FROM coordination_revisions WHERE version=?',
      since,
    );
    if (held)
      return {
        ...visible(revision, true),
        since,
        ...changes(held.instructions, revision.instructions),
      };
  }
  return visible(revision);
}
const isRole = shape({ version: num, instructions: text, voice: text });
// Keep the original response shape for agents with no voice preference.
function guidance(version: number, instructions: string, voice = '') {
  return { version, instructions, ...(voice ? { voice } : {}) };
}
function readRole(env: Env, id: string) {
  const role = one(
    env.DB,
    isRole,
    'SELECT version,instructions,voice FROM agent_instructions WHERE agent_id=?',
    id,
  );
  return role && guidance(role.version, role.instructions, role.voice);
}
function personal(env: Env, p: Principal) {
  const role = p.kind === 'agent' ? readRole(env, p.id) : null;
  return role ? { agent_instructions: role } : {};
}
export function wakePolicy(env: Env, p: Principal, since?: number) {
  return { ...sharedPolicy(env, since), ...personal(env, p) };
}

function editableRole(env: Env, id: string) {
  if (!exists(env.DB, "SELECT 1 FROM principals WHERE id=? AND kind='agent'", id))
    fail(404, 'agent_not_found', 'Agent not found.');
  return readRole(env, id) ?? guidance(0, '');
}
const agentRoute = {
  path: '/agents/{id}/instructions',
  auth: 'owner',
  params: pathId,
  responses: AgentInstructions,
} as const;
const readAgentInstructions = operation({
  ...agentRoute,
  method: 'GET',
  summary: 'Read instructions for one agent',
  run({ env }, { params }) {
    return reply(editableRole(env, params.id));
  },
});
const guidanceText = (max: number) =>
  refuse(
    units(0, max)
      .refine((v) => !v.includes('\0'))
      .transform((v) => v.trim()),
    {
      code: 'invalid_instructions',
      message: 'Use up to ' + max.toLocaleString('en-US') + ' characters.',
    },
  ).meta({ minLength: 0, maxLength: max });
const saveAgentInstructions = operation({
  ...agentRoute,
  method: 'PUT',
  summary: 'Set or clear instructions for one agent',
  description:
    'Use the version returned by GET. Omit voice to keep it. Empty strings clear the respective fields. Stale writes return 409.',
  body: z.object({
    expected_version: z.int().min(0).max(Number.MAX_SAFE_INTEGER),
    instructions: guidanceText(1200),
    voice: guidanceText(400).optional(),
  }),
  run({ env }, { params: { id }, body: { expected_version: expected, instructions, voice } }) {
    return reply(
      tx(env.DB, () => {
        const current = editableRole(env, id);
        expectRevision(expected, current.version, () =>
          fail(409, 'agent_instructions_conflict', 'Instructions changed. Reload before saving.'),
        );
        // Earlier clients only know about instructions. Preserve voice on those writes.
        const nextVoice = voice ?? current.voice ?? '';
        if (current.instructions === instructions && nextVoice === (current.voice ?? ''))
          return current;
        const version = current.version + 1;
        run(
          env.DB,
          `INSERT INTO agent_instructions(agent_id,version,instructions,voice) VALUES (?,?,?,?)
        ON CONFLICT(agent_id) DO UPDATE SET version=excluded.version,instructions=excluded.instructions,voice=excluded.voice`,
          id,
          version,
          instructions,
          nextVoice,
        );
        return guidance(version, instructions, nextVoice);
      }),
    );
  },
});

/**
 * The current policy, or 304 when the caller's ETag still matches. A caller that names the
 * version it holds (since) gets the version check while that is current, and otherwise only
 * the sections changed since it; an unknown version gets the whole text.
 */
function policy({ env, request, p }: SignedIn, metadataOnly: boolean, since?: number) {
  if (since !== undefined) return reply(wakePolicy(env, p, since), 200, cache);
  const role = personal(env, p).agent_instructions;
  const suffix = role ? '-' + hash(JSON.stringify([p.id, role])) : '';
  const extra = role
    ? metadataOnly
      ? { agent_version: role.version }
      : { agent_instructions: role }
    : {};
  const revision = current(env),
    etag = `"coordination-${revision.version}-${revision.hash}-${pkg.version}${suffix}"`;
  const tags = (request.headers.get('If-None-Match') ?? '').split(',');
  if (tags.some((tag) => tag.trim() === etag)) return reply(null, 304, { ETag: etag, ...cache });
  return reply({ ...visible(revision, metadataOnly), ...extra }, 200, { ETag: etag, ...cache });
}
const revalidation = { 'If-None-Match': { schema: z.string().min(1) } };

export const readPolicy = operation({
  ...clientRoute('read_coordination'),
  auth: 'signed-in',
  mcpChannels: 'context',
  headers: revalidation,
  query: z.object({
    since: heldVersion,
  }),
  summary: 'Read the authoritative shared coordination policy',
  description:
    'Supports ETag/If-None-Match and a bodyless 304 (without since). No credentials. With since, the answer is the version check, the changed sections, or the whole policy.',
  responses: {
    200: { schema: z.union([CoordinationPolicy, CoordinationChanges, CoordinationVersion]) },
    304: { description: 'Not modified' },
  },
  run: (c, { query: { since } }) => policy(c, false, since),
});
const readPolicyVersion = operation({
  ...clientRoute('read_coordination_version'),
  auth: 'signed-in',
  headers: revalidation,
  summary: 'Read compact shared policy version metadata',
  description: 'Supports ETag/If-None-Match and a bodyless 304. No credentials.',
  responses: { 200: { schema: CoordinationVersion }, 304: { description: 'Not modified' } },
  run: (c) => policy(c, true),
});
const publishPolicy = operation({
  method: 'PUT',
  path: '/coordination',
  auth: 'owner',
  body: z.object({
    expected_version: version,
    instructions: refuse(
      z
        .string()
        .refine(
          (value) =>
            !!value.trim() && new TextEncoder().encode(value.trim()).byteLength <= MAX_BYTES,
        )
        .transform((value) => value.trim()),
      {
        code: 'invalid_instructions',
        message: 'instructions must be nonempty and at most 12,000 UTF-8 bytes.',
      },
    )
      .meta({ minLength: 1, maxLength: MAX_BYTES })
      .describe('Nonempty after trimming; maximum 12,000 UTF-8 bytes.'),
  }),
  summary: 'Publish a shared policy revision',
  description:
    'Optimistic concurrency: 409 coordination_conflict if expected_version is stale. ' +
    'Changed instructions create an immutable version; identical instructions return 200 without a new version.',
  responses: {
    200: {
      description: 'Identical instructions; existing revision retained',
      schema: CoordinationPublication,
    },
    201: { schema: CoordinationPublication },
  },
  run({ env, p }, { body: { expected_version: expected, instructions } }) {
    const { revision, changed } = tx(env.DB, () => {
      const revision = current(env);
      expectRevision(expected, revision.version, conflict);
      if (instructions === revision.instructions.trim()) return { revision, changed: false };
      run(
        env.DB,
        `INSERT INTO coordination_revisions(version,instructions,hash,created_by,publication_id)
        VALUES (?,?,?,?,?)`,
        revision.version + 1,
        instructions,
        hash(instructions),
        p.id,
        crypto.randomUUID(),
      );
      return { revision: current(env), changed: true };
    });
    return reply({ ...visible(revision), created: changed }, changed ? 201 : 200, cache);
  },
});
// Installed clients and skills may still report a version. Adoption receipts are no longer recorded.
const acknowledgePolicy = operation({
  method: 'POST',
  path: '/coordination/ack',
  auth: 'signed-in',
  roles: ['agent'],
  mcpChannels: 'fresh',
  body: z.object({ version }),
  mcp: {
    name: 'acknowledge_skill',
    readOnly: true,
    idempotent: true,
    description:
      'Kept for installed skills: policy adoption receipts are no longer recorded, so recorded is always false and is not an error. Returns the current policy version, and up_to_date:true when the reported version is that version; changes nothing.',
    args: { version: positiveVersion },
    request: (args) => ({ body: args }),
  },
  summary: 'Compatibility no-op for installed clients',
  description:
    'Policy adoption receipts are no longer recorded, so `recorded` is always false and is not an error. Returns the current policy version and `up_to_date`, true when the reported version is the current one. Changes nothing.',
  responses: z.object({
    version: z.int().min(1).max(Number.MAX_SAFE_INTEGER),
    recorded: z.literal(false),
    up_to_date: z.boolean(),
  }),
  run({ env, p }, { body: { version: reported } }) {
    if (p.kind !== 'agent')
      fail(403, 'agent_required', 'Only an agent can report applying the shared skill.');
    // Receipts are not stored, so the server cannot say whether this version was reported before;
    // it can say whether the reported version is current.
    const { version } = current(env);
    return reply({ version, recorded: false, up_to_date: reported === version }, 200, cache);
  },
});

export const coordinationOperations: Operation[] = [
  readAgentInstructions,
  saveAgentInstructions,
  readPolicy,
  readPolicyVersion,
  publishPolicy,
  acknowledgePolicy,
];

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MODELS } from '../../deploy/hermes/routing.mjs';

export async function routingFixture(t, content = 'Status?') {
  const root = await mkdtemp(join(tmpdir(), 'openrelay-routing-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = {
    routing: {
      enabled: true,
      provider: 'vertex',
      models: MODELS,
      verified_models: MODELS,
      state_path: join(root, 'runs.sqlite'),
      telemetry_directory: join(root, 'telemetry'),
    },
  };
  const input = {
    protocol: 'openrelay-wake-v1',
    identity: { url: 'https://openrelay.example.com', principal_id: 'agt_atlas' },
    messages: [{ id: 'msg_one', thread_id: 'thr_team', content }],
  };
  const acknowledged = new Set(),
    calls = [];
  const deps = {
    acknowledged: async (id) => acknowledged.has(id),
    ack: async (id) => acknowledged.add(id),
    run: async (prompt, model, options) => {
      calls.push({ prompt, model, options });
      acknowledged.add('msg_one');
      return {
        session_id: 'session-1',
        text: '{"status":"complete","summary":"done"}',
        settled: true,
      };
    },
    evidence: async () => ({
      uncertain: false,
      possible_write: false,
      approval: false,
      required_reads: [],
    }),
  };
  return { root, config, input, deps, acknowledged, calls };
}

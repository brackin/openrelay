import assert from 'node:assert/strict';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { worker, origin } from './conversation-api.mjs';

export async function connectAgent(t, env, identity, mode = 'legacy') {
  const client = new Client(
    { name: 'openrelay-test', version: '1' },
    { versionNegotiation: { mode } },
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL(origin + '/mcp'), {
      requestInit: { headers: { Authorization: 'Bearer ' + identity.key } },
      fetch: async (url, init) => {
        const response = await worker.fetch(new Request(url, init), env);
        if (response.status === 200)
          assert.match(response.headers.get('Content-Type'), /^application\/json/);
        return response;
      },
    }),
  );
  t.after(() => client.close());
  return {
    client,
    call: async (name, args = {}) => {
      const response = await client.callTool({ name, arguments: args });
      return { ...response.structuredContent, isError: response.isError ?? false };
    },
  };
}

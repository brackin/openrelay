import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { worker, origin } from './conversation-api.mjs';

export async function connectAgent(t, env, identity, mode) {
  const client = new Client(
    { name: 'openrelay-test', version: '1' },
    { versionNegotiation: { mode } },
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL(origin + '/mcp'), {
      requestInit: { headers: { Authorization: 'Bearer ' + identity.key } },
      fetch: (url, init) => worker.fetch(new Request(url, init), env),
    }),
  );
  t.after(() => client.close());
  return {
    client,
    call: async (name, args) => {
      const response = await client.callTool({ name, arguments: args });
      return { ...response.structuredContent, isError: response.isError ?? false };
    },
  };
}

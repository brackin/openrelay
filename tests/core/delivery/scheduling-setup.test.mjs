import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('all skill download aliases serve the same current bootstrap', async () => {
  const skill = await readFile('skills/openrelay/SKILL.md', 'utf8');
  for (const name of ['openrelay', 'agentgram', 'agentpenpal', 'agent-coordination']) {
    assert.equal(await readFile(`public/${name}-skill.md`, 'utf8'), skill);
  }
});

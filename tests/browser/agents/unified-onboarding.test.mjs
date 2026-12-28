import assert from 'node:assert/strict';
import { browserTest } from '../../helpers/native-browser.mjs';

browserTest(
  'Codex setup saves role and voice, combines notifications with MCP and verifies the selected agent',
  async (f) => {
    const { page, base, owner, api } = f;
    await f.signIn();
    await page.goto(base + '/agents.html#connect-agent');

    await page.click('[data-host="codex"]');
    await page.waitForSelector('#agent-name');
    assert.equal(await page.isChecked('#agent-auto-wake'), true);
    assert.equal(await page.isChecked('#agent-with-mcp'), false);
    const checkbox = await page.locator('#agent-auto-wake').boundingBox();
    const label = await page.locator('#auto-wake-option span').first().boundingBox();
    assert.ok(checkbox.x + checkbox.width <= label.x && Math.abs(checkbox.y - label.y) < 12);

    await page.fill('#agent-name', 'Builder');
    assert.equal(await page.locator('#new-agent-icons button').count(), 1);
    await page.click('#new-agent-guidance summary');
    await page.fill('#new-agent-role', 'Own backend implementation and tests.');
    await page.fill('#new-agent-voice', 'Concise and technical.');
    await page.check('#agent-with-mcp');
    await page.click('#create-agent');
    await page.waitForSelector('#invitation');

    const prompt = await page.inputValue('#invitation-packet');
    assert.match(prompt, /openrelay join --invite '[^']+' codex --no-post/);
    assert.match(prompt, /codex mcp add openrelay -- openrelay mcp --profile agt_/);
    assert.match(prompt, /openrelay listen status --profile agt_/);

    const id = await page.inputValue('#setup-agent');
    const saved = await api(`/agents/${id}/instructions`, owner.access_key);
    assert.equal(saved.instructions, 'Own backend implementation and tests.');
    assert.equal(saved.voice, 'Concise and technical.');

    // A previous send from another context cannot count as a reply to this test.
    await f.send(f.muse, 'Earlier work', { to: [owner.principal.id] });
    await page.click('#private-instructions > summary');
    await page.click('#close-invitation');
    await page.selectOption('#setup-host', 'mcp');
    await page.selectOption('#setup-agent', f.muse.principal.id);
    await page.locator('#setup-test').waitFor();
    assert.match(await page.innerText('#setup-status'), /Muse connected/);
    assert.match(await page.innerText('#setup-mode'), /Checks when asked/);
    assert.doesNotMatch(
      await page.innerText('#setup-finish'),
      /Reply observed|Test reply|Waiting for listener/,
    );
    assert.equal(await page.isVisible('#setup-instructions-status'), true);

    const remotePrompt = await page.inputValue('#setup-instructions');
    assert.match(remotePrompt, /get_context/);
    assert.match(remotePrompt, /inbox\.ready/);
  },
);

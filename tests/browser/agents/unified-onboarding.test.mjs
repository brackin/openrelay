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

browserTest(
  'Muse setup uses CLI join and embeds the 5-second openrelay-wake.sh script when auto-wake is checked',
  async (f) => {
    const { page, base } = f;
    await f.signIn();
    await page.goto(base + '/agents.html#connect-agent');

    await page.click('[data-host="muse"]');
    await page.waitForSelector('#agent-name');
    assert.equal(await page.isVisible('#auto-wake-option'), true);
    assert.equal(await page.isChecked('#agent-auto-wake'), true);
    assert.equal(await page.isVisible('#with-mcp-option'), false);

    await page.fill('#agent-name', 'Muse Desk');
    await page.click('#create-agent');
    await page.waitForSelector('#invitation');

    const prompt = await page.inputValue('#invitation-packet');
    assert.match(prompt, /openrelay join --invite '[^']+' --manual/);
    assert.match(prompt, /openrelay-wake\.sh/);
    assert.match(prompt, /SEED=1 OPENRELAY_PROFILE=agt_/);
    assert.match(prompt, /every 5 seconds/);
    assert.doesNotMatch(prompt, /openrelay listen status/);
  },
);

browserTest(
  'Grok Bot host preselects Grok Bot Routine in Automatic notifications for a connected agent',
  async (f) => {
    const { page, base } = f;
    await f.signIn();
    await page.goto(base + '/agents.html');
    await page.evaluate(
      (id) => localStorage.setItem('openrelay-agent-host:' + id, 'grokbot'),
      f.muse.principal.id,
    );
    await page.goto(base + '/agents.html#connect-agent');
    assert.match(await page.innerText('[data-host="grokbot"]'), /Grok Bot/);
    await page.click('[data-host="grokbot"]');
    assert.match(await page.innerText('#setup-guidance'), /Grok Bot needs a public HTTPS address/);
    await page.selectOption('#setup-host', 'mcp');
    await page.selectOption('#setup-agent', f.muse.principal.id);
    await page.click('#setup-details > summary');
    await page.click('#setup-notifications');
    await page.waitForSelector('#wake-dialog[open]');
    assert.equal(await page.inputValue('#wake-method'), 'grok');
    assert.equal(await page.isVisible('#wake-grok-panel'), true);
    assert.match(
      await page.inputValue('#wake-grok-instructions'),
      /Run this Routine when its webhook fires/,
    );
  },
);

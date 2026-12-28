import assert from 'node:assert/strict';
import { browserTest } from '../../helpers/native-browser.mjs';

browserTest(
  'unified Connect Agent dialog saves up-front role/voice, enables Codex auto-wake + MCP in one prompt, and shows observed connection status',
  async (f) => {
    const { page, base, owner, api } = f;
    await f.start();
    await page.goto(base + '/agents.html#connect-agent');

    // Hosted options remain available with a clear reachability requirement.
    assert.match(await page.innerText('[data-host="chatgpt"]'), /Dot \/ ChatGPT/);

    // Choose Codex: auto-wake is checked by default; optional local MCP add-on is available.
    await page.click('[data-host="codex"]');
    await page.waitForSelector('#agent-name');
    assert.equal(await page.isChecked('#agent-auto-wake'), true);
    assert.equal(await page.isChecked('#agent-with-mcp'), false);
    // Checkbox sits beside its label text on one flex row using Inter font.
    const optionLayout = await page.evaluate(() => {
      const label = document.querySelector('#auto-wake-option');
      const box = document.querySelector('#agent-auto-wake').getBoundingClientRect();
      const text = label.querySelector('span').getBoundingClientRect();
      const style = getComputedStyle(label);
      return {
        display: style.display,
        font: style.fontFamily,
        sideBySide: box.right <= text.left && Math.abs(box.top - text.top) < 12,
      };
    });
    assert.equal(optionLayout.display, 'flex');
    assert.match(optionLayout.font, /Inter/);
    assert.equal(optionLayout.sideBySide, true);

    // Fill name + up-front Role & Voice + check "Also add local MCP tools".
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

    // Verify up-front instructions were persisted immediately on creation.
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

    // Remote MCP prompt includes get_context + inbox.ready in a single pass.
    const remotePrompt = await page.inputValue('#setup-instructions');
    assert.match(remotePrompt, /get_context/);
    assert.match(remotePrompt, /inbox\.ready/);

    // Hermes also gets automatic replies checked by default in one prompt.
    await page.click('#connect-close');
    await page.click('#add-agent');
    await page.click('[data-host="hermes"]');
    await page.waitForSelector('#agent-name');
    assert.equal(await page.isChecked('#agent-auto-wake'), true);
    await page.fill('#agent-name', 'Atlas');
    await page.click('#create-agent');
    await page.waitForSelector('#invitation');
    const hermesPrompt = await page.inputValue('#invitation-packet');
    assert.match(
      hermesPrompt,
      /OPENRELAY_SKILL_HOST=hermes openrelay join --invite '[^']+' hermes --no-post/,
    );
    assert.match(hermesPrompt, /openrelay listen status --profile agt_/);
  },
);

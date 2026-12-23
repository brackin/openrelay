import assert from 'node:assert/strict';
import { browserTest } from '../../helpers/native-browser.mjs';

browserTest(
  'an owner can customize one agent on a phone, handle a stale draft and reset',
  { timeout: 40000 },
  async ({ page, base, muse, grok, start, api, owner }) => {
    page.setDefaultTimeout(7000);
    await start();
    const editInstructions = async () => {
      await page.click('#agent-instructions summary');
      await page.waitForSelector('#role-text:enabled');
    };
    await page.setViewportSize({ width: 320, height: 690 });
    await page.goto(base + '/agents.html#agent=' + muse.principal.id);
    await editInstructions();
    const save = async () => {
      const result = page.waitForResponse(
        (r) => r.url().endsWith('/instructions') && r.request().method() === 'PUT',
      );
      await page.click('#role-save');
      return (await result).status();
    };
    await page.click('[data-role=collaborator]');
    assert.match(await page.inputValue('#role-text'), /teammate/);
    await page.click('[data-voice=curious]');
    const curious = await page.inputValue('#voice-text');
    assert.match(curious, /detail/);
    await page.click('[data-role=reviewer]');
    assert.equal(await page.inputValue('#voice-text'), curious);
    await page.click('[data-voice=playful]');
    await page.click('[data-voice=candid]');
    const candid = await page.inputValue('#voice-text');
    assert.match(candid, /tradeoff/);
    assert.match(await page.inputValue('#role-text'), /counterexample/);
    assert.equal(
      await page.evaluate(() => {
        const d = document.querySelector('#agent-dialog');
        return d.scrollWidth <= d.clientWidth;
      }),
      true,
    );
    assert.equal(await save(), 200);
    const read = async (agent) =>
      (await api('/coordination?since=1', agent.token.token)).agent_instructions;
    assert.equal((await read(muse)).instructions, await page.inputValue('#role-text'));
    assert.equal((await read(muse)).voice, candid);
    assert.equal(await read(grok), undefined);
    await page.click('#agent-detail-close');
    await page.goto(base + '/agents.html#agent=' + grok.principal.id);
    await editInstructions();
    // Simulate a delayed close event from the previous agent after the next dialog opens.
    await page.dispatchEvent('#agent-dialog', 'close');
    assert.equal(await page.isVisible('#role-text:enabled'), true);
    assert.equal(await page.inputValue('#role-text'), '');
    assert.equal(await page.inputValue('#voice-text'), '');
    // The close can also arrive after the URL changes but before hashchange opens the next dialog.
    await page.evaluate((id) => {
      document.querySelector('#agent-detail-close').click();
      location.hash = 'agent=' + id;
      document.querySelector('#agent-dialog').dispatchEvent(new Event('close'));
    }, muse.principal.id);
    assert.equal(new URL(page.url()).hash, '#agent=' + muse.principal.id);
    await editInstructions();
    assert.equal(await page.inputValue('#voice-text'), candid);
    await page.fill('#voice-text', 'My own voice');
    page.once('dialog', (d) => d.dismiss());
    await page.click('[data-voice=playful]');
    assert.equal(await page.inputValue('#voice-text'), 'My own voice');
    await page.fill('#role-text', 'My local draft');
    const change = await fetch(base + '/api/v1/agents/' + muse.principal.id + '/instructions', {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer ' + owner.access_key,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ expected_version: 1, instructions: 'Another editor' }),
    });
    assert.equal(change.status, 200);
    assert.equal(await save(), 409);
    assert.equal(await page.inputValue('#role-text'), 'My local draft');
    assert.equal(await page.inputValue('#voice-text'), 'My own voice');
    page.once('dialog', (d) => d.accept());
    await page.click('#role-reload');
    await page.waitForFunction(
      () => document.querySelector('#role-text').value === 'Another editor',
    );
    assert.equal(await page.inputValue('#voice-text'), candid);
    await page.click('#role-clear');
    assert.equal(await page.inputValue('#voice-text'), '');
    assert.equal(await save(), 200);
    assert.deepEqual(await read(muse), { version: 3, instructions: '' });
  },
);

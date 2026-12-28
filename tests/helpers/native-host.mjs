import { writeFile } from 'node:fs/promises';

// Real pipes and process exits. Only the model hosts are simulated. Record the wire
// protocol in this disposable workspace so assertions don't depend on a worker cache.
async function fakeHost() {
  const { appendFileSync, existsSync } = await import('node:fs');
  const { createInterface } = await import('node:readline');
  const { HOST, GATEWAY } = process.env;
  const args = process.argv.slice(2);
  const log = (event) =>
    appendFileSync(process.env.TRACE_FILE, JSON.stringify({ pid: process.pid, ...event }) + '\n');
  const send = (packet) => console.log(JSON.stringify({ jsonrpc: '2.0', ...packet }));
  log({ args });
  if (args[0] === 'config') {
    if (existsSync('gateway-helper')) {
      const { spawn } = await import('node:child_process');
      spawn(process.execPath, ['-e', 'setTimeout(()=>{},15000)'], {
        stdio: ['ignore', 'inherit', 'inherit'],
      }).unref();
    }
    if (existsSync('gateway-wait')) await new Promise((resolve) => setTimeout(resolve, 15000));
    return console.log(JSON.stringify(GATEWAY));
  }
  if (args[0] === 'agent') {
    const sessionId = args[args.indexOf('--session-id') + 1];
    return console.log(
      JSON.stringify({ meta: { agentMeta: { sessionId } }, payloads: [{ text: 'Local reply' }] }),
    );
  }
  if (args[0] === 'acp' && existsSync('unsupported')) process.exit(2);
  if (HOST === 'opencode' && args[0] !== 'acp') process.exit(2);
  let count = 0,
    permission;
  for await (const line of createInterface({ input: process.stdin })) {
    const event = JSON.parse(line);
    const { id, method, params } = event;
    const respond = (result) => send({ id, result });
    log(event);
    if (HOST === 'claude') {
      send({
        type: 'result',
        session_id: event.session_id,
        subtype: 'success',
        result: 'Confirmed.',
      });
      continue;
    }
    if (HOST === 'codex') {
      if (method === 'initialize') respond({});
      if (method === 'thread/start') respond({ thread: { id: 'conversation' } });
      if (method === 'thread/resume') respond({ thread: { id: params.threadId } });
      if (method === 'skills/list')
        respond({ data: [{ skills: [{ name: 'openrelay', path: '/fixture/SKILL.md' }] }] });
      if (method === 'turn/start') {
        const turn = {
          id: 'turn_' + ++count,
          status: 'completed',
          items: [{ type: 'agentMessage', text: 'Confirmed.' }],
        };
        respond({ turn });
        send({ method: 'turn/completed', params: { threadId: params.threadId, turn } });
      }
      continue;
    }
    if (event.jsonrpc !== '2.0') process.exit(3);
    const update = (sessionId, changes) =>
      send({ method: 'session/update', params: { sessionId, update: changes } });
    const chunk = (sessionId, text, messageId = 'final') =>
      update(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        messageId,
        content: { type: 'text', text },
      });
    if (method === 'initialize') {
      respond({
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: HOST === 'opencode' ? {} : { resume: {}, close: {} },
        },
      });
    } else if (method === 'session/close') {
      respond({});
    } else if (method === 'session/new') {
      respond({ sessionId: 'session_' + ++count });
    } else if (method === 'session/load' || method === 'session/resume') {
      chunk(params.sessionId, 'Old transcript');
      respond(existsSync('different') ? { sessionId: 'wrong' } : {});
    } else if (id === 'approval') {
      send({ id: permission, result: { stopReason: 'end_turn' } });
    } else if (method === 'session/prompt') {
      const sid = params.sessionId;
      const input = params.prompt[0].text;
      if (process.env.RESPONSE) {
        const question = JSON.parse(input.split('Incoming message: ').at(-1));
        chunk(sid, question.reply_to ? '[openrelay:no-reply]' : process.env.RESPONSE);
        respond({ stopReason: 'end_turn' });
        continue;
      }
      if (input.startsWith('[OpenRelay message msg_crash]') || existsSync('crash')) process.exit(1);
      if (input.startsWith('[OpenRelay message msg_permission]')) {
        permission = id;
        chunk(sid, 'Never publish this.');
        send({
          method: 'session/request_permission',
          id: 'approval',
          params: {
            sessionId: sid,
            options: [
              { kind: 'allow_once', optionId: 'grant' },
              { kind: 'reject_once', optionId: 'decline' },
            ],
          },
        });
        continue;
      }
      if (input.startsWith('[OpenRelay message msg_wait]')) {
        chunk(sid, 'Partial answer');
        continue;
      }
      chunk(sid, 'Draft before a tool', 'draft');
      update(sid, { sessionUpdate: 'tool_call', toolCallId: 'tool', status: 'in_progress' });
      update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'tool', status: 'completed' });
      if (!input.startsWith('[OpenRelay message msg_tool]')) {
        chunk(sid, 'Discard earlier message', 'progress');
        chunk(sid, 'Con');
        chunk('other_session', 'Wrong recipient');
        update(sid, {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'Internal' },
        });
        update(sid, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Child' },
          _meta: { 'opencode/child-session': { id: 'child' } },
        });
        chunk(sid, 'firmed.');
      }
      respond({
        stopReason: input.startsWith('[OpenRelay message msg_incomplete]')
          ? 'max_tokens'
          : 'end_turn',
      });
    }
  }
}

export async function installNativeHost(cli) {
  await writeFile(cli, '#!' + process.execPath + '\n(' + fakeHost.toString() + ')();\n', {
    mode: 0o700,
  });
}

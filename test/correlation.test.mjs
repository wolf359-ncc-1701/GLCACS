import test from 'node:test';
import assert from 'node:assert/strict';
import { BridgeAgent } from '../bridge/bridge.mjs';

const turn = (id, text, user) => ({
  id,
  status: 'completed',
  items: [
    ...(user ? [{ id: 'user-' + id, type: 'userMessage', content: [{ type: 'text', text: user }] }] : []),
    { type: 'agentMessage', phase: 'final_answer', id: 'reply-' + id, text },
  ],
});

async function app(turns, receipt = { accepted: true }, before = []) {
  let reads = 0;
  const bridge = new BridgeAgent({ deviceId: 'mac', token: 'mock', serverUrl: 'ws://127.0.0.1:1/ws/bridge' });
  const messages = [];
  bridge.send = (m) => messages.push(m);
  bridge._appPipe = {
    callTool: async (tool) => (tool === 'read_thread' ? { turns: reads++ ? turns : before } : receipt),
  };
  const record = { task: { id: 'example', timeoutSec: 1 }, termination: null };
  await bridge.runCodexViaAppPipe(record, {}, { resumeId: 's', prompt: 'expected' });
  return messages;
}

test('Codex selects the receipt or unique matching user turn, independent of order', async () => {
  const other = turn('other', 'wrong answer', 'someone else');
  const ours = turn('our', 'real answer', 'expected');
  for (const receipt of [{ turnId: 'our' }, { accepted: true }]) {
    const messages = await app([other, ours], receipt);
    const result = messages.find((m) => m.type === 'task.result');
    assert.equal(result?.meta?.turnId, 'our');
    assert.equal(result.finalAnswer, 'real answer');
    assert.ok(!JSON.stringify(messages).includes('wrong answer'));
  }
});
test('overlapping Codex turns with no reliable attribution leave an unknown state', async () => {
  for (const turns of [
    [turn('a', 'unrelated'), turn('b', 'unrelated')],
    [turn('a', 'unrelated', 'someone else')],
  ]) {
    const events = await app(turns);
    assert.equal(events.find((m) => m.type === 'task.state')?.status, 'unknown');
    assert.ok(!events.some((m) => m.type === 'task.result'));
    assert.ok(!JSON.stringify(events).includes('unrelated'));
  }
});

test('a merged steer records the shared turn while excluding earlier outputs', async () => {
  const original = turn('shared', 'old');
  const next = { ...original, items: [...original.items, ...turn('new', 'reply', 'expected').items] };
  const events = await app([next], { accepted: true }, [{ ...original, status: 'inProgress' }]);
  const result = events.find((m) => m.type === 'task.result');
  assert.equal(result.meta.mergedTurn, true);
  assert.equal(result.meta.turnId, 'shared');
  assert.equal(result.finalAnswer, 'reply');
  assert.ok(!JSON.stringify(events).includes('"old"'));
});

test('Codex usage is recorded as reported counts, not an invented price', () => {
  const b = new BridgeAgent({ deviceId: 'mac', token: 'mock', serverUrl: 'ws://127.0.0.1:1/ws/bridge' });
  const state = { events: [] };
  b.processCodexLine(
    JSON.stringify({
      type: 'turn.completed',
      usage: { input_tokens: 17, cached_input_tokens: 4, output_tokens: 3 },
    }),
    'x',
    state
  );
  assert.deepEqual(state.usage, { inputTokens: 17, cachedInputTokens: 4, outputTokens: 3 });
});

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { writeAtomic } from '../part/groups.ts';
import { normalizeUsage, taskTokenUsage } from '../usage/token-usage.ts';

test('normalizes Codex and Claude usage shapes', () => {
  assert.deepEqual(normalizeUsage({ total: { inputTokens: 100, cachedInputTokens: 40, outputTokens: 10, reasoningOutputTokens: 6 }, last: {} }),
    { input: 100, cachedInput: 40, output: 10, reasoning: 6, calls: 1 });
  assert.deepEqual(normalizeUsage({ input_tokens: 5, cache_read_input_tokens: 80, cache_creation_input_tokens: 15, output_tokens: 9 }),
    { input: 100, cachedInput: 80, output: 9, reasoning: 0, calls: 1 });
  assert.equal(normalizeUsage(null), undefined);
});

test('sums token usage per step, largest first', async t => {
  const root = await mkdtemp(join(tmpdir(), 'token-usage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const result = (path: string, usage: unknown) => writeAtomic(join(root, path, 'result.json'), JSON.stringify({ status: 'completed', usage }));
  await Promise.all([
    result('raster-layering/agents/steps/step01/main-1', { total: { inputTokens: 1000, outputTokens: 50 } }),
    result('raster-layering/agents/steps/step01/review-1', { total: { inputTokens: 500, outputTokens: 20 } }),
    result('part-layering/agents/step03/a', { input_tokens: 10, output_tokens: 1 }),
    result('part-layering/agents/step03/b', null),
  ]);
  const steps = await taskTokenUsage(root);
  assert.deepEqual([...steps.keys()], ['raster-layering/step01', 'part-layering/step03']);
  assert.deepEqual(steps.get('raster-layering/step01'), { input: 1500, cachedInput: 0, output: 70, reasoning: 0, calls: 2 });
});

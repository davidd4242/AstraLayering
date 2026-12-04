import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import sharp from 'sharp';
import { imageGenerationTool } from '../agents/images.ts';
import { loadWorkflowEnvironment } from '../codex/environment.ts';

const solid = (value: number) => sharp({ create: { width: 16, height: 16, channels: 4, background: { r: value, g: 40, b: 90, alpha: 1 } } }).png().toBuffer();

test('chained image edits stop after one edit of a fresh generation, before the paid request', async t => {
  const root = await mkdtemp(join(tmpdir(), 'image-lineage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let calls = 0;
  const server = createServer(async (_req, res) => {
    calls++;
    res.end(JSON.stringify({ data: [{ b64_json: (await solid(calls * 30)).toString('base64') }] }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise<void>(done => server.close(() => done())); });
  const settings = loadWorkflowEnvironment({ part_simplify_image_model: 'gpt-image-2.5-flare', PATH: process.env.PATH,
    openai_image_base_url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, openai_image_api_key: 'fixture' }, root);
  const tool = imageGenerationTool(settings, 'part_simplify', join(root, 'output'))!;
  const reference = join(root, 'reference.png');
  await sharp(await solid(250)).toFile(reference);
  const run = async (input: string) => JSON.parse((await tool.execute({ prompt: '重画本件', input_images: [input] },
    new AbortController().signal)).contentItems.find(item => item.type === 'inputText')!.text);

  const fresh = await run(reference);
  assert.equal(fresh.generation, 1);
  const edited = await run(fresh.savedPath);
  assert.equal(edited.generation, 2);
  await assert.rejects(run(edited.savedPath), /第 2 代/);
  assert.equal(calls, 2);
  assert.equal((await run(reference)).generation, 1);
});

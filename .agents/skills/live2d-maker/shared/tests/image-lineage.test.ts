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

// A detailed fixture: a transparent canvas with a textured blob, like a generated part.
const part = async (seed: number, size = 512) => {
  const shapes = Array.from({ length: 14 }, (_, i) => {
    const x = (seed * 97 + i * 131) % (size - 80) + 40, y = (seed * 53 + i * 71) % (size - 80) + 40, r = 18 + (i * 7 + seed) % 40;
    return `<circle cx="${x}" cy="${y}" r="${r}" fill="rgb(${(i * 37 + seed * 11) % 255},${(i * 91) % 255},${(seed * 29 + i * 13) % 255})"/>`;
  }).join('');
  return sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><ellipse cx="${size / 2}" cy="${size / 2}" rx="${size * .42}" ry="${size * .4}" fill="#d8b49c"/>${shapes}</svg>`)).png().toBuffer();
};

test('a generated result still counts after it is placed, scaled, colour-matched, patched or mirrored', async t => {
  const root = await mkdtemp(join(tmpdir(), 'image-lineage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let calls = 0;
  const server = createServer(async (_req, res) => { calls++; res.end(JSON.stringify({ data: [{ b64_json: (await part(calls)).toString('base64') }] })); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise<void>(done => server.close(() => done())); });
  const settings = loadWorkflowEnvironment({ part_simplify_image_model: 'gpt-image-2.5-flare', PATH: process.env.PATH,
    openai_image_base_url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, openai_image_api_key: 'fixture' }, root);
  const tool = imageGenerationTool(settings, 'part_simplify', join(root, 'output'), {}, join(root, 'lineage'))!;
  const reference = join(root, 'reference.png');
  await sharp(await part(40)).toFile(reference);
  const run = async (input: string) => JSON.parse((await tool.execute({ prompt: '重画本件', input_images: [input] },
    new AbortController().signal)).contentItems.find(item => item.type === 'inputText')!.text);

  const edited = await run((await run(reference)).savedPath);
  assert.equal(edited.generation, 2);
  // Placed back on a larger canvas at a smaller size, brighter and flatter, with a small repair.
  const shrunk = await sharp(edited.savedPath).resize(300).linear(0.9, 20).png().toBuffer();
  const placed = join(root, 'placed.png');
  await sharp({ create: { width: 1200, height: 900, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite([{ input: shrunk, left: 610, top: 340 },
      { input: await sharp({ create: { width: 24, height: 24, channels: 4, background: '#c09080' } }).png().toBuffer(), left: 700, top: 450 }])
    .png().toFile(placed);
  await assert.rejects(run(placed), /看起来是第 2 代/);
  const mirrored = join(root, 'mirrored.png');
  await sharp(placed).flop().toFile(mirrored);
  await assert.rejects(run(mirrored), /第 2 代/);
  assert.equal(calls, 2);

  // A different part, and the reference itself, still generate.
  const other = join(root, 'other.png');
  await sharp(await part(77)).toFile(other);
  assert.equal((await run(other)).generation, 1);
  assert.equal((await run(reference)).generation, 1);
});

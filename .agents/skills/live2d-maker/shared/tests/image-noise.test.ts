import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import sharp from 'sharp';
import { noiseSigma, taskImageNoise } from '../usage/image-noise.ts';

// Grey with Gaussian grain of the given strength (fixed seed).
const grain = (strength: number, size = 128) => {
  let seed = 7;
  const random = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const data = Buffer.alloc(size * size * 3);
  for (let i = 0; i < size * size; i++) {
    const value = 128 + strength * Math.sqrt(-2 * Math.log(random() || 1e-9)) * Math.cos(2 * Math.PI * random());
    data.fill(Math.max(0, Math.min(255, Math.round(value))), i * 3, i * 3 + 3);
  }
  return sharp(data, { raw: { width: size, height: size, channels: 3 } }).png().toBuffer();
};

test('the noise estimate tracks the strength of added grain', async () => {
  assert.ok((await noiseSigma(await grain(0)))! < 0.5);
  const five = (await noiseSigma(await grain(5)))!, ten = (await noiseSigma(await grain(10)))!;
  assert.ok(Math.abs(five - 5) < 1, `估计 ${five}`);
  assert.ok(Math.abs(ten - 10) < 1.5, `估计 ${ten}`);
});

test('task noise is grouped by generation from the lineage ledger', async t => {
  const root = await mkdtemp(join(tmpdir(), 'image-noise-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const lineage = join(root, 'workspace', 'generated', 'lineage'), images = join(root, 'workspace', 'generated', 'x', 'images');
  await mkdir(lineage, { recursive: true }); await mkdir(images, { recursive: true }); await mkdir(join(root, 'ref'));
  await writeFile(join(root, 'ref', 'reference.png'), await grain(1));
  for (const [generation, strength] of [[1, 3], [2, 6]]) {
    const png = await grain(strength);
    await writeFile(join(images, `${generation}.png`), png);
    await writeFile(join(lineage, createHash('sha256').update(png).digest('hex')), String(generation));
  }
  await writeFile(join(images, 'unrelated.png'), await grain(20));
  const rows = await taskImageNoise(root);
  assert.deepEqual(rows.map(row => [row.generation, row.images]), [[0, 1], [1, 1], [2, 1]]);
  assert.ok(rows[0].median < rows[1].median && rows[1].median < rows[2].median);
});

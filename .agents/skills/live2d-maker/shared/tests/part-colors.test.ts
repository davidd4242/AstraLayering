import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import sharp from 'sharp';
import { checkPartColors, matchPartColors } from '../color/part-colors.ts';
import { oklabToSrgb, srgbToOklab } from '../color/oklab.ts';
import { kmeans } from '../color/stats.ts';
import { artifactPath } from '../part/artifact-facts.ts';
import { writeAtomic } from '../part/groups.ts';

const width = 160, height = 120;
const rect = (x: number, y: number, w: number, h: number) => `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="#fff"/></svg>`;

// Original art: a few flat colours with soft shading, like cel-shaded hair.
function original(): Buffer {
  const data = Buffer.alloc(width * height * 4);
  const swatches = [[214, 92, 120], [70, 160, 190], [240, 220, 180], [60, 50, 80]];
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const base = swatches[(Math.floor(x / 20) + Math.floor(y / 30)) % swatches.length];
    const shade = 0.75 + 0.25 * Math.sin(x / 9) * Math.cos(y / 13);
    const p = (y * width + x) * 4;
    for (let c = 0; c < 3; c++) data[p + c] = Math.min(255, Math.round(base[c] * shade));
    data[p + 3] = 255;
  }
  return data;
}

// A typical image-model drift: hue turned 12°, chroma +25%, darker shadows, warm cast.
function drift(source: Buffer, region: (x: number, y: number) => boolean): Buffer {
  const out = Buffer.alloc(source.length), lab = [0, 0, 0];
  const turn = 12 * Math.PI / 180;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (!region(x, y)) continue;
    const p = (y * width + x) * 4;
    srgbToOklab(source[p], source[p + 1], source[p + 2], lab);
    const [L, a, b] = lab;
    const a2 = (a * Math.cos(turn) - b * Math.sin(turn)) * 1.25 + 0.01;
    const b2 = (a * Math.sin(turn) + b * Math.cos(turn)) * 1.25 + 0.015;
    oklabToSrgb(L * L * 0.25 + L * 0.72, a2, b2, out, p);
    out[p + 3] = 255;
  }
  return out;
}

const png = (data: Buffer, path: string) => sharp(data, { raw: { width, height, channels: 4 } }).png().toFile(path);

test('k-means finds the flat colours of an image', () => {
  const lab = new Float64Array(400 * 3);
  for (let i = 0; i < 400; i++) srgbToOklab(...(i % 2 ? [200, 30, 40] : [20, 60, 200]) as [number, number, number], lab, i * 3);
  const { centers } = kmeans(lab, 2);
  const picked = [0, 1].map(c => [...oklabToSrgb(centers[c * 3], centers[c * 3 + 1], centers[c * 3 + 2])].join(',')).sort();
  assert.deepEqual(picked, ['20,60,200', '200,30,40']);
});

test('matches a drifted part back to the original, including the completed area', async t => {
  const root = await mkdtemp(join(tmpdir(), 'part-colors-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'part-layering'), parts = join(directory, 'parts'), output = join(root, 'raster-layering', 'step01');
  const source = join(root, 'source.png'), id = 'hair/front';
  const art = original();
  // The original shows the top 60% of the part; the rest is completed by the model.
  await Promise.all([
    writeAtomic(join(directory, 'groups.json'), JSON.stringify({ groups: [{ id: 'hair', groups: [{ id }, { id: 'hair/back', hiddenInReference: true }] }] })),
    writeAtomic(artifactPath(directory, id, 'outline'), rect(10, 10, 140, 60)),
    writeAtomic(artifactPath(directory, id, 'completion'), rect(10, 10, 140, 100)),
    png(art, source),
  ]);
  const inside = (x: number, y: number) => x >= 10 && x < 150 && y >= 10 && y < 110;
  const generated = join(root, 'generated.png');
  await png(drift(art, inside), generated);
  const input = { directory, parts };
  const paletteFile = join(output, 'colors', 'palette.json');

  const before = await checkPartColors({ input, sourceImage: source, partId: id, imagePath: generated, paletteFile });
  assert.equal(before.basis, 'pixels');
  assert.equal(before.passed, false);
  assert.ok(before.delta!.median > 3);
  assert.ok(before.colors.length >= 3);
  assert.match(before.colors[0].id, /^hair\/front#1$/);

  const outputPath = join(root, 'matched.png');
  const result = await matchPartColors({ input, sourceImage: source, partId: id, imagePath: generated, paletteFile, outputPath });
  assert.equal(result.method, 'affine');
  assert.ok(result.after.passed, result.after.problems.join('; '));
  assert.ok(result.after.delta!.median < 1);
  assert.ok(Math.abs(result.after.current.lightness - result.after.original.lightness) < 1);

  // The completed bottom area, never seen by the fit, is corrected too.
  const { data } = await sharp(outputPath).raw().toBuffer({ resolveWithObject: true });
  const lab = [0, 0, 0], want = [0, 0, 0];
  let total = 0, count = 0;
  for (let y = 80; y < 110; y++) for (let x = 12; x < 148; x++) {
    const p = (y * width + x) * 4;
    assert.equal(data[p + 3], 255);
    srgbToOklab(data[p], data[p + 1], data[p + 2], lab);
    srgbToOklab(art[p], art[p + 1], art[p + 2], want);
    total += 100 * Math.hypot(lab[0] - want[0], lab[1] - want[1], lab[2] - want[2]); count++;
  }
  assert.ok(total / count < 2, `completed area ΔE ${total / count}`);
  // Alpha outside the part is untouched.
  assert.equal(data[(5 * width + 5) * 4 + 3], 0);

  const palette = JSON.parse(await readFile(paletteFile, 'utf8'));
  assert.equal(palette.parts[id].basis, 'pixels');
  assert.ok(palette.parts[id].palette.length >= 3);
});

test('a part hidden in the original is matched to its material group', async t => {
  const root = await mkdtemp(join(tmpdir(), 'part-colors-hidden-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'part-layering'), parts = join(directory, 'parts');
  const source = join(root, 'source.png');
  const art = original();
  await Promise.all([
    writeAtomic(join(directory, 'groups.json'), JSON.stringify({ groups: [{ id: 'hair', groups: [{ id: 'hair/front' }, { id: 'hair/back', hiddenInReference: true }] }] })),
    writeAtomic(artifactPath(directory, 'hair/front', 'outline'), rect(10, 10, 140, 100)),
    writeAtomic(artifactPath(directory, 'hair/back', 'completion'), rect(10, 10, 140, 100)),
    png(art, source),
  ]);
  const generated = join(root, 'back.png');
  await png(drift(art, (x, y) => x >= 10 && x < 150 && y >= 10 && y < 110), generated);
  const input = { directory, parts };
  const result = await matchPartColors({ input, sourceImage: source, partId: 'hair/back', imagePath: generated, outputPath: join(root, 'out.png') });
  assert.equal(result.method, 'moments');
  assert.equal(result.before.basis, 'material');
  assert.equal(result.after.delta, undefined);
  assert.ok(Math.abs(result.after.current.lightness - result.after.original.lightness) < 1.5);
  assert.ok(Math.abs(result.after.current.saturation - result.after.original.saturation) / result.after.original.saturation < 0.1);
  await assert.rejects(checkPartColors({ input, sourceImage: source, partId: 'hair', imagePath: generated }), /终止部件/);
});

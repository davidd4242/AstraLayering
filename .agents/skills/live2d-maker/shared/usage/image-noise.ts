import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';

// Immerkaer (1996) fast noise estimate on luminance, in 0-255 units, over
// pixels whose whole 3x3 neighbourhood is opaque. Line art also raises it, so
// compare images of the same part, not different parts.
export async function noiseSigma(bytes: Buffer): Promise<number | undefined> {
  const { data, info } = await sharp(bytes, { limitInputPixels: 100_000_000 }).autoOrient().ensureAlpha().raw()
    .toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  const lum = new Float64Array(width * height), opaque = new Uint8Array(width * height);
  for (let i = 0; i < width * height; i++) {
    lum[i] = 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2];
    opaque[i] = data[i * 4 + 3] === 255 ? 1 : 0;
  }
  let sum = 0, count = 0;
  for (let y = 1; y < height - 1; y++) for (let x = 1; x < width - 1; x++) {
    const i = y * width + x;
    if (!(opaque[i - width - 1] & opaque[i - width] & opaque[i - width + 1] & opaque[i - 1] & opaque[i] & opaque[i + 1]
      & opaque[i + width - 1] & opaque[i + width] & opaque[i + width + 1])) continue;
    sum += Math.abs(lum[i - width - 1] - 2 * lum[i - width] + lum[i - width + 1] - 2 * lum[i - 1] + 4 * lum[i] - 2 * lum[i + 1]
      + lum[i + width - 1] - 2 * lum[i + width] + lum[i + width + 1]);
    count++;
  }
  return count ? Math.sqrt(Math.PI / 2) * sum / (6 * count) : undefined;
}

async function walk(directory: string, files: string[] = []): Promise<string[]> {
  for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await walk(path, files); else files.push(path);
  }
  return files;
}

export type NoiseRow = { generation: number; images: number; median: number; max: number };

// Noise per generation in one task: generation 0 is the references that
// prepare_part_reference wrote, 1 and 2 are imagegen results by the lineage
// ledger. Shows whether grain grows from one generation to the next.
export async function taskImageNoise(directory: string): Promise<NoiseRow[]> {
  const files = await walk(directory), ledger = new Map<string, number>();
  for (const file of files) {
    const parts = file.split(/[\\/]/);
    if (parts.at(-2) === 'lineage' && /^[0-9a-f]{64}$/.test(parts.at(-1)!)) ledger.set(parts.at(-1)!, Number(await readFile(file, 'utf8')) || 0);
  }
  const groups = new Map<number, number[]>();
  for (const file of files.filter(file => /\.png$/i.test(file))) {
    const bytes = await readFile(file);
    const generation = /[\\/]reference\.png$/.test(file) ? 0 : ledger.get(createHash('sha256').update(bytes).digest('hex'));
    if (generation === undefined) continue;
    const sigma = await noiseSigma(bytes).catch(() => undefined);
    if (sigma !== undefined) groups.set(generation, [...groups.get(generation) ?? [], sigma]);
  }
  return [...groups].sort(([a], [b]) => a - b).map(([generation, values]) => {
    const sorted = values.sort((a, b) => a - b);
    return { generation, images: sorted.length, median: sorted[Math.floor(sorted.length / 2)], max: sorted.at(-1)! };
  });
}

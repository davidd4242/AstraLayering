import { access, mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import sharp from 'sharp';
import { artifactPath, readJson } from '../part/artifact-facts.ts';
import { normalizeGroups, walkGroups, writeAtomic } from '../part/groups.ts';
import type { GroupNode } from '../part/layering-types.ts';
import { renderSvgAlpha, type Canvas } from '../part/svg-tools.ts';
import type { PartLayeringInput } from '../raster/input.ts';
import { applyColorTransform, fitColorTransform, minimumPairs, momentTransform, type ColorTransform } from './fit.ts';
import { deltaE, oklabToSrgb, toOklab } from './oklab.ts';
import { assign, colorStats, extractPalette, quantile, sortedCopy, toneFigures, type ColorStats } from './stats.ts';

// Thresholds from the plan: ΔE ×100 (OKLab), lightness in L×100, saturation
// as a share of the original's mean chroma.
export const colorLimits = { deltaMedian: 3, deltaP90: 8, lightness: 3, saturationShare: 0.1, colorDelta: 5 };
const opaque = 250;
const edgeInset = 2;
const limit = { limitInputPixels: 100_000_000 };

type Raster = { data: Buffer; canvas: Canvas };

async function rgba(path: string): Promise<Raster> {
  const { data, info } = await sharp(await readFile(path), limit).autoOrient().toColourspace('srgb').ensureAlpha()
    .raw().toBuffer({ resolveWithObject: true });
  return { data, canvas: { width: info.width, height: info.height } };
}

async function visibleOutline(directory: string, id: string) {
  const reduced = artifactPath(directory, id, 'reduction');
  try { await access(reduced); return reduced; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  return artifactPath(directory, id, 'outline');
}

/** Shrinks a binary mask by `radius` pixels, so anti-aliased edges and neighbours' lines stay out of the fit. */
export function erode(mask: Uint8Array, { width, height }: Canvas, radius: number): Uint8Array {
  const pass = (input: Uint8Array, horizontal: boolean) => {
    const output = new Uint8Array(input.length);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      let on = 1;
      for (let d = -radius; d <= radius && on; d++) {
        const xx = horizontal ? x + d : x, yy = horizontal ? y : y + d;
        if (xx < 0 || yy < 0 || xx >= width || yy >= height || !input[yy * width + xx]) on = 0;
      }
      output[y * width + x] = on;
    }
    return output;
  };
  return radius > 0 ? pass(pass(mask, true), false) : mask;
}

async function visibleMask(input: PartLayeringInput, part: GroupNode, canvas: Canvas): Promise<Uint8Array | undefined> {
  if (part.hiddenInReference) return;
  const alpha = await renderSvgAlpha(await visibleOutline(input.directory, part.id), canvas);
  const mask = new Uint8Array(alpha.length);
  for (let i = 0; i < alpha.length; i++) mask[i] = alpha[i] >= 128 ? 1 : 0;
  return erode(mask, canvas, edgeInset);
}

type Context = { part: GroupNode; parent?: GroupNode; terminals: GroupNode[] };

async function partContext(input: PartLayeringInput, id: string): Promise<Context> {
  const entries = walkGroups(normalizeGroups((await readJson(join(input.directory, 'groups.json')))?.groups));
  const entry = entries.find(({ group }) => group.id === id);
  if (!entry || entry.group.groups.length) throw new Error(`未知的终止部件：${id}`);
  return { part: entry.group, parent: entry.parent, terminals: entries.map(({ group }) => group).filter(group => !group.groups.length) };
}

const indicesWhere = (length: number, keep: (i: number) => boolean) => {
  const out: number[] = [];
  for (let i = 0; i < length; i++) if (keep(i)) out.push(i);
  return Uint32Array.from(out);
};

/**
 * The material group of a part: the visible pixels of its siblings under the
 * same parent (for example all hair pieces). Used when the part itself shows
 * too little of the original to fit against.
 */
async function materialPixels(input: PartLayeringInput, context: Context, source: Raster): Promise<Uint32Array> {
  const members = context.parent
    ? walkGroups([context.parent]).map(({ group }) => group).filter(group => !group.groups.length && !group.hiddenInReference)
    : [];
  const union = new Uint8Array(source.data.length / 4);
  for (const member of members) {
    const mask = await visibleMask(input, member, source.canvas);
    if (mask) for (let i = 0; i < mask.length; i++) union[i] |= mask[i];
  }
  return indicesWhere(union.length, i => union[i] === 1 && source.data[i * 4 + 3] >= opaque);
}

export type ColorComparison = {
  basis: 'pixels' | 'material';
  pixels: number;
  original: Omit<ColorStats, 'palette'>;
  current: Omit<ColorStats, 'palette'>;
  delta?: { median: number; p90: number };
  colors: { id: string; hex: string; share: number; deltaE: number }[];
  problems: string[];
  passed: boolean;
};

const round = (value: number) => Number(value.toFixed(2));
const figures = (lab: Float64Array) => {
  const tone = toneFigures(lab);
  return { pixels: lab.length / 3, lightness: round(tone.lightness), contrast: round(tone.contrast), saturation: round(tone.saturation) };
};

/** Compares the generated part with the original at the same canvas positions. */
export function compareColors(id: string, original: Float64Array, current: Float64Array, basis: 'pixels' | 'material'): ColorComparison {
  const before = figures(original), after = figures(current);
  const palette = extractPalette(original);
  const stats = colorStats(id, original, palette);
  const problems: string[] = [];
  let delta: ColorComparison['delta'];
  const colors: ColorComparison['colors'] = [];
  if (basis === 'pixels') {
    const n = original.length / 3, deltas = new Float64Array(n);
    for (let i = 0; i < n; i++) deltas[i] = deltaE(original, i * 3, current, i * 3);
    const sorted = sortedCopy(deltas);
    delta = { median: round(quantile(sorted, 0.5)), p90: round(quantile(sorted, 0.9)) };
    if (delta.median > colorLimits.deltaMedian) problems.push(`ΔE 中位数 ${delta.median} > ${colorLimits.deltaMedian}`);
    if (delta.p90 > colorLimits.deltaP90) problems.push(`ΔE p90 ${delta.p90} > ${colorLimits.deltaP90}`);
    // Each numbered colour: mean of the original's pixels in that cluster vs.
    // the mean of the generated pixels at the same positions.
    const labels = assign(original, palette.centers);
    palette.order.forEach((cluster, n) => {
      const a = [0, 0, 0], b = [0, 0, 0];
      let count = 0;
      for (let i = 0; i < labels.length; i++) {
        if (labels[i] !== cluster) continue;
        count++;
        for (let d = 0; d < 3; d++) { a[d] += original[i * 3 + d]; b[d] += current[i * 3 + d]; }
      }
      const value = round(deltaE(a.map(v => v / count), 0, b.map(v => v / count), 0));
      const color = stats.palette[n];
      colors.push({ id: color.id, hex: color.hex, share: color.share, deltaE: value });
      if (value > colorLimits.colorDelta) problems.push(`${color.id} ΔE ${value} > ${colorLimits.colorDelta}`);
    });
  }
  const lightness = round(after.lightness - before.lightness);
  if (Math.abs(lightness) > colorLimits.lightness) problems.push(`明度差 ${lightness} 超过 ±${colorLimits.lightness}`);
  const share = before.saturation > 1 ? (after.saturation - before.saturation) / before.saturation : 0;
  if (Math.abs(share) > colorLimits.saturationShare) problems.push(`饱和度差 ${round(share * 100)}% 超过 ±${colorLimits.saturationShare * 100}%`);
  const contrast = before.contrast > 1 ? (after.contrast - before.contrast) / before.contrast : 0;
  if (Math.abs(contrast) > 0.15) problems.push(`对比度差 ${round(contrast * 100)}% 超过 ±15%`);
  return { basis, pixels: original.length / 3, original: before, current: after, delta, colors, problems, passed: !problems.length };
}

export type PartColorTask = {
  input: PartLayeringInput;
  sourceImage: string;
  partId: string;
  imagePath: string;
  /** Where palette.json collects each part's original colour figures. */
  paletteFile?: string;
};

type Loaded = {
  source: Raster; image: Raster; context: Context;
  /** Pixels shown in both the original and the generated part. */
  pairs: Uint32Array;
  /** Every pixel the generated part paints. */
  painted: Uint32Array;
  material?: Uint32Array;
};

async function load(task: PartColorTask): Promise<Loaded> {
  const [source, image, context] = await Promise.all([rgba(task.sourceImage), rgba(task.imagePath), partContext(task.input, task.partId)]);
  if (source.canvas.width !== image.canvas.width || source.canvas.height !== image.canvas.height) {
    throw new Error(`图片须为与原图同尺寸、已配准的整张画布 PNG（原图 ${source.canvas.width}×${source.canvas.height}，当前 ${image.canvas.width}×${image.canvas.height}）`);
  }
  const mask = await visibleMask(task.input, context.part, source.canvas);
  const pairs = mask ? indicesWhere(mask.length, i => mask[i] === 1 && source.data[i * 4 + 3] >= opaque && image.data[i * 4 + 3] >= opaque) : new Uint32Array();
  const painted = indicesWhere(image.data.length / 4, i => image.data[i * 4 + 3] > 0);
  if (!painted.length) throw new Error(`${task.partId} 的图片没有可见像素`);
  const material = pairs.length < minimumPairs ? await materialPixels(task.input, context, source) : undefined;
  return { source, image, context, pairs, painted, material };
}

async function recordPalette(task: PartColorTask, loaded: Loaded) {
  if (!task.paletteFile) return;
  const basis = loaded.pairs.length >= minimumPairs ? loaded.pairs : loaded.material;
  if (!basis?.length) return;
  const stats = colorStats(task.partId, toOklab(loaded.source.data, basis));
  const existing = (await readJson(task.paletteFile).catch(() => undefined)) ?? {};
  const parts = { ...(existing.parts ?? {}), [task.partId]: {
    basis: basis === loaded.pairs ? 'pixels' : 'material', ...(loaded.context.parent ? { material: loaded.context.parent.id } : {}), ...stats,
  } };
  await mkdir(dirname(task.paletteFile), { recursive: true });
  await writeAtomic(task.paletteFile, JSON.stringify({ space: 'OKLab', units: 'L, contrast, saturation ×100', parts }, null, 2) + '\n');
}

function measure(task: PartColorTask, loaded: Loaded, image = loaded.image.data): ColorComparison {
  if (loaded.pairs.length >= minimumPairs) {
    return compareColors(task.partId, toOklab(loaded.source.data, loaded.pairs), toOklab(image, loaded.pairs), 'pixels');
  }
  if (!loaded.material?.length) throw new Error(`${task.partId} 在原图和同组部件中都没有可对照的像素`);
  const painted = indicesWhere(image.length / 4, i => image[i * 4 + 3] >= opaque);
  return compareColors(task.partId, toOklab(loaded.source.data, loaded.material), toOklab(image, painted), 'material');
}

export async function checkPartColors(task: PartColorTask): Promise<ColorComparison> {
  const loaded = await load(task);
  await recordPalette(task, loaded);
  return measure(task, loaded);
}

export type ColorMatchResult = { method: ColorTransform['kind']; outputPath: string; before: ColorComparison; after: ColorComparison };

/**
 * Pulls a registered part back to the original's colours: fits a transform on
 * the pixels both images show and applies it to every painted pixel, so the
 * completed areas inherit the correction. Alpha is untouched.
 */
export async function matchPartColors(task: PartColorTask & { outputPath: string }): Promise<ColorMatchResult> {
  const loaded = await load(task);
  await recordPalette(task, loaded);
  const before = measure(task, loaded);
  let transform: ColorTransform;
  if (loaded.pairs.length >= minimumPairs) {
    transform = fitColorTransform(toOklab(loaded.image.data, loaded.pairs), toOklab(loaded.source.data, loaded.pairs));
  } else {
    if (!loaded.material?.length) throw new Error(`${task.partId} 在原图和同组部件中都没有可对照的像素`);
    const own = indicesWhere(loaded.image.data.length / 4, i => loaded.image.data[i * 4 + 3] >= opaque);
    transform = momentTransform(toOklab(loaded.image.data, own), toOklab(loaded.source.data, loaded.material));
  }
  const lab = applyColorTransform(transform, toOklab(loaded.image.data, loaded.painted));
  const output = Buffer.from(loaded.image.data);
  for (let n = 0; n < loaded.painted.length; n++) oklabToSrgb(lab[n * 3], lab[n * 3 + 1], lab[n * 3 + 2], output, loaded.painted[n] * 4);
  const { width, height } = loaded.image.canvas;
  await mkdir(dirname(task.outputPath), { recursive: true });
  await writeAtomic(task.outputPath, await sharp(output, { raw: { width, height, channels: 4 } }).png().toBuffer());
  return { method: transform.kind, outputPath: task.outputPath, before, after: measure(task, loaded, output) };
}

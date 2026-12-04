import { oklabToSrgb } from './oklab.ts';

// Per-node colour figures, all measured in OKLab:
// - lightness: mean L ×100
// - contrast: L p95 − p5 ×100
// - saturation: mean chroma √(a²+b²) ×100
// - palette: the node's main colours (k-means), numbered `<node>#<n>` by area.
export type PaletteColor = { id: string; hex: string; lab: [number, number, number]; share: number };
export type ColorStats = { pixels: number; lightness: number; contrast: number; saturation: number; palette: PaletteColor[] };

const round = (value: number, digits = 2) => Number(value.toFixed(digits));

export function quantile(sorted: ArrayLike<number>, q: number): number {
  if (!sorted.length) return Number.NaN;
  const position = (sorted.length - 1) * q, low = Math.floor(position), high = Math.ceil(position);
  return sorted[low] + (sorted[high] - sorted[low]) * (position - low);
}

export function sortedCopy(values: ArrayLike<number>): Float64Array {
  return Float64Array.from(values).sort();
}

// Deterministic PRNG so the same image always gives the same colour numbers.
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Evenly spaced subsample of pixel positions, so k-means stays fast on 4K art. */
export function subsample(count: number, limit: number): Uint32Array {
  const size = Math.min(count, limit), step = count / size;
  const out = new Uint32Array(size);
  for (let i = 0; i < size; i++) out[i] = Math.floor(i * step);
  return out;
}

const distance2 = (lab: Float64Array, i: number, centers: Float64Array, c: number) => {
  const dl = lab[i * 3] - centers[c * 3], da = lab[i * 3 + 1] - centers[c * 3 + 1], db = lab[i * 3 + 2] - centers[c * 3 + 2];
  return dl * dl + da * da + db * db;
};

/** k-means++ in OKLab. Returns centres and each pixel's cluster. */
export function kmeans(lab: Float64Array, k: number, iterations = 12, seed = 7): { centers: Float64Array; labels: Uint8Array } {
  const n = lab.length / 3;
  k = Math.max(1, Math.min(k, n));
  const next = random(seed);
  const centers = new Float64Array(k * 3);
  const nearest = new Float64Array(n).fill(Infinity);
  let pick = Math.floor(next() * n);
  for (let c = 0; c < k; c++) {
    centers.set(lab.subarray(pick * 3, pick * 3 + 3), c * 3);
    let total = 0;
    for (let i = 0; i < n; i++) { nearest[i] = Math.min(nearest[i], distance2(lab, i, centers, c)); total += nearest[i]; }
    if (c + 1 === k) break;
    let target = next() * total;
    pick = n - 1;
    for (let i = 0; i < n; i++) { target -= nearest[i]; if (target <= 0) { pick = i; break; } }
  }
  const labels = new Uint8Array(n);
  for (let iteration = 0; iteration < iterations; iteration++) {
    let moved = false;
    for (let i = 0; i < n; i++) {
      let best = 0, bestDistance = Infinity;
      for (let c = 0; c < k; c++) {
        const d = distance2(lab, i, centers, c);
        if (d < bestDistance) { bestDistance = d; best = c; }
      }
      if (labels[i] !== best) { labels[i] = best; moved = true; }
    }
    const sums = new Float64Array(k * 4);
    for (let i = 0; i < n; i++) {
      const c = labels[i];
      sums[c * 4] += lab[i * 3]; sums[c * 4 + 1] += lab[i * 3 + 1]; sums[c * 4 + 2] += lab[i * 3 + 2]; sums[c * 4 + 3]++;
    }
    for (let c = 0; c < k; c++) {
      const count = sums[c * 4 + 3];
      if (count) for (let d = 0; d < 3; d++) centers[c * 3 + d] = sums[c * 4 + d] / count;
    }
    if (!moved && iteration) break;
  }
  return { centers, labels };
}

/** Assigns every pixel to its nearest centre. */
export function assign(lab: Float64Array, centers: Float64Array): Uint8Array {
  const n = lab.length / 3, k = centers.length / 3, labels = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    let best = 0, bestDistance = Infinity;
    for (let c = 0; c < k; c++) {
      const d = distance2(lab, i, centers, c);
      if (d < bestDistance) { bestDistance = d; best = c; }
    }
    labels[i] = best;
  }
  return labels;
}

const hex = (lab: ArrayLike<number>, offset: number) =>
  '#' + [...oklabToSrgb(lab[offset], lab[offset + 1], lab[offset + 2])].map(v => v.toString(16).padStart(2, '0')).join('');

/** Lightness, contrast and saturation of a set of OKLab pixels. */
export function toneFigures(lab: Float64Array) {
  const n = lab.length / 3;
  const L = new Float64Array(n);
  let lightness = 0, saturation = 0;
  for (let i = 0; i < n; i++) {
    L[i] = lab[i * 3];
    lightness += lab[i * 3];
    saturation += Math.hypot(lab[i * 3 + 1], lab[i * 3 + 2]);
  }
  L.sort();
  return {
    lightness: n ? 100 * lightness / n : Number.NaN,
    contrast: 100 * (quantile(L, 0.95) - quantile(L, 0.05)),
    saturation: n ? 100 * saturation / n : Number.NaN,
  };
}

export type Palette = { centers: Float64Array; order: number[]; shares: number[] };

/** Main colours of a node, largest first. Clusters under 1% of the area are dropped. */
export function extractPalette(lab: Float64Array, maxColors = 6): Palette {
  const n = lab.length / 3;
  if (!n) return { centers: new Float64Array(), order: [], shares: [] };
  const sample = subsample(n, 20_000);
  const picked = new Float64Array(sample.length * 3);
  sample.forEach((index, i) => picked.set(lab.subarray(index * 3, index * 3 + 3), i * 3));
  const { centers } = kmeans(picked, maxColors);
  const labels = assign(lab, centers);
  const counts = new Array(centers.length / 3).fill(0);
  for (const label of labels) counts[label]++;
  const order = counts.map((_, c) => c).filter(c => counts[c] / n >= 0.01).sort((x, y) => counts[y] - counts[x]);
  return { centers, order, shares: order.map(c => counts[c] / n) };
}

export function colorStats(id: string, lab: Float64Array, palette = extractPalette(lab)): ColorStats {
  const tone = toneFigures(lab);
  return {
    pixels: lab.length / 3,
    lightness: round(tone.lightness), contrast: round(tone.contrast), saturation: round(tone.saturation),
    palette: palette.order.map((c, n) => ({
      id: `${id}#${n + 1}`, hex: hex(palette.centers, c * 3),
      lab: [round(palette.centers[c * 3], 4), round(palette.centers[c * 3 + 1], 4), round(palette.centers[c * 3 + 2], 4)],
      share: round(palette.shares[n], 4),
    })),
  };
}

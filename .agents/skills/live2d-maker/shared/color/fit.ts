import { quantile, sortedCopy } from './stats.ts';

// A colour transform in OKLab: each output channel is a linear mix of
// [L, a, b, 1, L²] of the generated pixel. The L² term lets it bend shadows
// and highlights separately, which is how image models usually drift
// (crushed darks, lifted mids). Fitted on pixels where the generated part
// and the original overlap, then applied to the whole part, including the
// completed areas the original never showed.
export type ColorTransform =
  | { kind: 'affine'; weights: number[][]; chromaLimit: number }
  | { kind: 'moments'; mean: number[]; scale: number[]; target: number[]; chromaLimit: number }
  | { kind: 'identity' };

const features = (L: number, a: number, b: number) => [L, a, b, 1, L * L];
const featureCount = 5;

function solve(matrix: number[][], vector: number[]): number[] {
  const n = vector.length;
  const m = matrix.map((row, i) => [...row, vector[i]]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let row = col + 1; row < n; row++) if (Math.abs(m[row][col]) > Math.abs(m[pivot][col])) pivot = row;
    [m[col], m[pivot]] = [m[pivot], m[col]];
    const p = m[col][col];
    if (Math.abs(p) < 1e-12) throw new Error('颜色拟合矩阵奇异');
    for (let row = 0; row < n; row++) {
      if (row === col) continue;
      const f = m[row][col] / p;
      for (let k = col; k <= n; k++) m[row][k] -= f * m[col][k];
    }
  }
  return m.map((row, i) => row[n] / row[i]);
}

function leastSquares(generated: Float64Array, target: Float64Array, keep: Uint8Array): number[][] {
  // Ridge toward the identity so a narrow colour range cannot swing the
  // transform wildly on colours it has not seen.
  const ridge = 1e-3;
  const prior = [[1, 0, 0, 0, 0], [0, 1, 0, 0, 0], [0, 0, 1, 0, 0]];
  const xtx = Array.from({ length: featureCount }, () => new Array(featureCount).fill(0));
  const xty = Array.from({ length: 3 }, () => new Array(featureCount).fill(0));
  let used = 0;
  for (let i = 0; i < keep.length; i++) {
    if (!keep[i]) continue;
    used++;
    const x = features(generated[i * 3], generated[i * 3 + 1], generated[i * 3 + 2]);
    for (let r = 0; r < featureCount; r++) {
      for (let c = 0; c < featureCount; c++) xtx[r][c] += x[r] * x[c];
      for (let d = 0; d < 3; d++) xty[d][r] += x[r] * target[i * 3 + d];
    }
  }
  const lambda = ridge * used;
  for (let r = 0; r < featureCount; r++) xtx[r][r] += lambda;
  return prior.map((p, d) => solve(xtx, xty[d].map((v, r) => v + lambda * p[r])));
}

function applyAffine(weights: number[][], L: number, a: number, b: number, out: Float64Array | number[], offset: number) {
  const x = features(L, a, b);
  for (let d = 0; d < 3; d++) {
    let v = 0;
    for (let r = 0; r < featureCount; r++) v += weights[d][r] * x[r];
    out[offset + d] = v;
  }
}

function chromaCeiling(target: Float64Array): number {
  const chroma = new Float64Array(target.length / 3);
  for (let i = 0; i < chroma.length; i++) chroma[i] = Math.hypot(target[i * 3 + 1], target[i * 3 + 2]);
  // Never push colours past the most saturated colour of the original part.
  return quantile(chroma.sort(), 0.995) * 1.1 + 0.005;
}

export const minimumPairs = 500;

/**
 * Fits a transform taking generated OKLab pixels to the original's pixels at
 * the same positions. Pairs that still disagree after the first fit (for
 * example a line that moved a pixel) are dropped before the second fit.
 */
export function fitColorTransform(generated: Float64Array, target: Float64Array): ColorTransform {
  const n = generated.length / 3;
  if (n < minimumPairs) throw new Error(`可配对像素不足 ${minimumPairs}，请改用材质组的统计值校正`);
  const keep = new Uint8Array(n).fill(1);
  let weights = leastSquares(generated, target, keep);
  const residual = new Float64Array(n), predicted = [0, 0, 0];
  for (let i = 0; i < n; i++) {
    applyAffine(weights, generated[i * 3], generated[i * 3 + 1], generated[i * 3 + 2], predicted, 0);
    residual[i] = Math.hypot(predicted[0] - target[i * 3], predicted[1] - target[i * 3 + 1], predicted[2] - target[i * 3 + 2]);
  }
  const cutoff = Math.max(quantile(sortedCopy(residual), 0.85) * 2, 0.02);
  let kept = 0;
  for (let i = 0; i < n; i++) { keep[i] = residual[i] <= cutoff ? 1 : 0; kept += keep[i]; }
  if (kept >= minimumPairs) weights = leastSquares(generated, target, keep);
  return { kind: 'affine', weights, chromaLimit: chromaCeiling(target) };
}

function moments(lab: Float64Array) {
  const n = lab.length / 3, mean = [0, 0, 0], deviation = [0, 0, 0];
  for (let i = 0; i < n; i++) for (let d = 0; d < 3; d++) mean[d] += lab[i * 3 + d] / n;
  for (let i = 0; i < n; i++) for (let d = 0; d < 3; d++) deviation[d] += (lab[i * 3 + d] - mean[d]) ** 2 / n;
  return { mean, deviation: deviation.map(Math.sqrt) };
}

/**
 * Fallback when too little of the part is visible in the original: match the
 * mean and spread of each OKLab channel to a reference set (its material
 * group), which carries lightness, contrast and saturation over.
 */
export function momentTransform(generated: Float64Array, reference: Float64Array): ColorTransform {
  if (!generated.length || !reference.length) return { kind: 'identity' };
  const from = moments(generated), to = moments(reference);
  const scale = from.deviation.map((d, i) => d > 1e-4 ? Math.min(3, Math.max(1 / 3, to.deviation[i] / d)) : 1);
  return { kind: 'moments', mean: from.mean, scale, target: to.mean, chromaLimit: chromaCeiling(reference) };
}

/** Applies a transform in place to OKLab triples. */
export function applyColorTransform(transform: ColorTransform, lab: Float64Array): Float64Array {
  if (transform.kind === 'identity') return lab;
  for (let i = 0; i < lab.length; i += 3) {
    if (transform.kind === 'affine') applyAffine(transform.weights, lab[i], lab[i + 1], lab[i + 2], lab, i);
    else for (let d = 0; d < 3; d++) lab[i + d] = (lab[i + d] - transform.mean[d]) * transform.scale[d] + transform.target[d];
    lab[i] = Math.min(1, Math.max(0, lab[i]));
    const chroma = Math.hypot(lab[i + 1], lab[i + 2]);
    if (chroma > transform.chromaLimit) {
      const f = transform.chromaLimit / chroma;
      lab[i + 1] *= f; lab[i + 2] *= f;
    }
  }
  return lab;
}

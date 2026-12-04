// OKLab conversion for 8-bit sRGB. OKLab keeps lightness (L) and chroma
// (sqrt(a²+b²)) close to perception, so differences in it read as differences
// the eye sees. Values are kept in OKLab units (L in 0..1); ΔE is reported
// ×100 so that about 2 is the smallest visible step.

const linearTable = new Float64Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  linearTable[i] = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

export function srgbToOklab(r: number, g: number, b: number, out: Float64Array | number[] = [0, 0, 0], offset = 0) {
  const lr = linearTable[r], lg = linearTable[g], lb = linearTable[b];
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  out[offset] = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s;
  out[offset + 1] = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s;
  out[offset + 2] = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
  return out;
}

const encode = (c: number) => {
  const v = c <= 0.0031308 ? 12.92 * c : 1.055 * Math.max(c, 0) ** (1 / 2.4) - 0.055;
  return Math.max(0, Math.min(255, Math.round(v * 255)));
};

export function oklabToSrgb(L: number, a: number, b: number, out: Uint8Array | number[] = [0, 0, 0], offset = 0) {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.2914855480 * b) ** 3;
  out[offset] = encode(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s);
  out[offset + 1] = encode(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s);
  out[offset + 2] = encode(-0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s);
  return out;
}

export const deltaE = (p: ArrayLike<number>, i: number, q: ArrayLike<number>, j: number) =>
  100 * Math.hypot(p[i] - q[j], p[i + 1] - q[j + 1], p[i + 2] - q[j + 2]);

/** Converts RGBA bytes to OKLab triples for the pixels listed in `indices`. */
export function toOklab(rgba: Uint8Array | Buffer, indices: ArrayLike<number>, channels = 4): Float64Array {
  const lab = new Float64Array(indices.length * 3);
  for (let n = 0; n < indices.length; n++) {
    const p = indices[n] * channels;
    srgbToOklab(rgba[p], rgba[p + 1], rgba[p + 2], lab, n * 3);
  }
  return lab;
}

import { resolve } from 'node:path';
import { taskImageNoise } from '../shared/usage/image-noise.ts';

// Usage: pnpm noise <task directory>. Noise estimate per image generation.
const directory = process.argv[2];
if (!directory) { console.error('用法：pnpm noise <任务目录>'); process.exit(1); }
const rows = await taskImageNoise(resolve(directory));
if (!rows.length) { console.log('没有找到参考图或带代数记录的生图结果（generated/lineage）。'); process.exit(0); }
console.table(rows.map(({ generation, images, median, max }) => ({
  代数: generation === 0 ? '0（原图参考）' : String(generation), 图数: images, 噪点中位数: median.toFixed(2), 噪点最大: max.toFixed(2),
})));

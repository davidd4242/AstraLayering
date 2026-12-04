import { join } from 'node:path';
import { textResult, type FunctionTool } from '../../codex/function-tools.ts';
import { toolDefinition } from '../../codex/tool-config.ts';
import { checkPartColors, matchPartColors } from '../../color/part-colors.ts';
import type { PartLayeringInput } from '../../raster/input.ts';
import { fromTaskPath, taskRootOf } from '../../task-paths.ts';

type Options = { input: PartLayeringInput; sourceImage: string; output: string };

function readArgs(value: unknown, keys: string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('参数须为对象');
  const args = value as Record<string, unknown>;
  if (Object.keys(args).some(key => !keys.includes(key))) throw new Error(`只接受参数：${keys.join('、')}`);
  for (const key of keys) if (typeof args[key] !== 'string' || !(args[key] as string).trim()) throw new Error(`${key} 须为非空字符串`);
  return args as Record<string, string>;
}

const paletteFile = (output: string) => join(output, 'colors', 'palette.json');

export function createMatchPartColorsTool({ input, sourceImage, output }: Options): FunctionTool {
  return {
    ...toolDefinition('match_part_colors'),
    async execute(value, signal, context) {
      signal.throwIfAborted();
      const args = readArgs(value, ['part_id', 'image_path', 'output_path']);
      if (!args.output_path.toLowerCase().endsWith('.png')) throw new Error('output_path 须为 .png 文件');
      const root = context?.root ?? taskRootOf(input.directory);
      const result = await matchPartColors({
        input, sourceImage, partId: args.part_id, paletteFile: paletteFile(output),
        imagePath: fromTaskPath(root, args.image_path), outputPath: fromTaskPath(root, args.output_path),
      });
      signal.throwIfAborted();
      return textResult({ part_id: args.part_id, ...result });
    },
  };
}

export function createCheckPartColorsTool({ input, sourceImage, output }: Options): FunctionTool {
  return {
    ...toolDefinition('check_part_colors'),
    async execute(value, signal, context) {
      signal.throwIfAborted();
      const args = readArgs(value, ['part_id', 'image_path']);
      const root = context?.root ?? taskRootOf(input.directory);
      const result = await checkPartColors({
        input, sourceImage, partId: args.part_id, paletteFile: paletteFile(output), imagePath: fromTaskPath(root, args.image_path),
      });
      return textResult({ part_id: args.part_id, ...result });
    },
  };
}

import { resolve } from 'node:path';
import { emptyUsage, addUsage, taskTokenUsage } from '../shared/usage/token-usage.ts';

// Usage: pnpm usage <task directory>. Lists token use per step, largest first.
const directory = process.argv[2];
if (!directory) { console.error('用法：pnpm usage <任务目录>'); process.exit(1); }
const steps = await taskTokenUsage(resolve(directory));
if (!steps.size) { console.log('没有找到带用量记录的 agent 调用（result.json 中的 usage）。'); process.exit(0); }
const total = emptyUsage();
const rows = [...steps].map(([step, usage]) => { addUsage(total, usage); return { step, ...usage }; });
rows.push({ step: '合计', ...total });
const format = (n: number) => n.toLocaleString('en-US');
console.table(rows.map(({ step, calls, input, cachedInput, output, reasoning }) => ({
  步骤: step, 调用: calls, 输入: format(input), 其中缓存: format(cachedInput), 输出: format(output), 其中思考: format(reasoning),
})));

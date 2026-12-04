import { readdir, readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

// Token usage of every agent call in a task, read from the result.json each
// call already writes. Codex and Claude report usage in different shapes;
// both are folded into input / cached input / output / reasoning.
export type TokenUsage = { input: number; cachedInput: number; output: number; reasoning: number; calls: number };
export const emptyUsage = (): TokenUsage => ({ input: 0, cachedInput: 0, output: 0, reasoning: 0, calls: 0 });

const number = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : 0;

export function normalizeUsage(value: unknown): TokenUsage | undefined {
  if (!value || typeof value !== 'object') return;
  const usage = value as Record<string, any>;
  // Codex app server: { total: { inputTokens, cachedInputTokens, outputTokens, reasoningOutputTokens } }.
  const codex = usage.total && typeof usage.total === 'object' ? usage.total : usage;
  if ('inputTokens' in codex || 'outputTokens' in codex) {
    return { input: number(codex.inputTokens), cachedInput: number(codex.cachedInputTokens), output: number(codex.outputTokens),
      reasoning: number(codex.reasoningOutputTokens), calls: 1 };
  }
  // Codex SDK and Anthropic Messages use snake_case; Claude counts cache reads and writes apart from input.
  if ('input_tokens' in usage || 'output_tokens' in usage) {
    const cacheRead = number(usage.cache_read_input_tokens), cacheWrite = number(usage.cache_creation_input_tokens);
    return { input: number(usage.input_tokens) + cacheRead + cacheWrite, cachedInput: number(usage.cached_input_tokens) + cacheRead,
      output: number(usage.output_tokens), reasoning: number(usage.reasoning_output_tokens), calls: 1 };
  }
}

export function addUsage(total: TokenUsage, usage: TokenUsage): TokenUsage {
  for (const key of Object.keys(total) as (keyof TokenUsage)[]) total[key] += usage[key];
  return total;
}

async function* results(directory: string): AsyncGenerator<string> {
  for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) yield* results(path);
    else if (entry.name === 'result.json') yield path;
  }
}

/**
 * Sums usage per step for a task directory. A call's step is the path under
 * `<section>/agents/` up to its step folder, e.g. `raster-layering/step01`.
 */
export async function taskTokenUsage(taskDirectory: string): Promise<Map<string, TokenUsage>> {
  const steps = new Map<string, TokenUsage>();
  for await (const path of results(taskDirectory)) {
    const parts = relative(taskDirectory, path).split(sep);
    const agents = parts.indexOf('agents');
    if (agents < 1) continue;
    let usage: TokenUsage | undefined;
    try { usage = normalizeUsage(JSON.parse(await readFile(path, 'utf8')).usage); } catch { continue; }
    if (!usage) continue;
    const rest = parts.slice(agents + 1, -1);
    const step = rest[0] === 'steps' && rest[1] ? rest[1] : rest[0] ?? '';
    const key = [...parts.slice(0, agents), step].filter(Boolean).join('/');
    addUsage(steps.get(key) ?? steps.set(key, emptyUsage()).get(key)!, usage);
  }
  return new Map([...steps].sort(([, a], [, b]) => (b.input + b.output) - (a.input + a.output)));
}

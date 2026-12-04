import { mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import sharp from 'sharp';
import type { WorkflowEnvironment } from '../codex/environment.ts';
import type { FunctionTool } from '../codex/function-tools.ts';
import { imageProvider, type AgentStep, type ImageApi, type ImageModel } from './models.ts';
import { toolDefinition } from '../codex/tool-config.ts';
import { needsSolidBackground, providerImageArguments, transparentGeneratedImage } from './image-background.ts';
import type { ImageProcessingOptions } from '../image-processing.ts';
import { recommendBackground, type BackgroundRecommendation } from './background-selection.ts';
import { imagePath } from '../task-paths.ts';
import { agentImageGeneration } from '../agent-knowledge.ts';

export function validateImageSelection(settings: WorkflowEnvironment, step: AgentStep): void {
  if (!agentImageGeneration(step)) return;
  const image = settings.stepImages[step];
  if (!image) return;
  const provider = imageProvider(image,settings.imageRules), agent = settings.stepModels[step];
  if (provider === 'codex' && agent.harness !== 'codex') {
    throw new Error(`${step}：生图步骤选取 Codex 内置 imagegen，harness 却选择 ${agent.harness}（${agent.model}）。请选择 Codex 模型或自定义生图模型。`);
  }
  if (provider !== 'codex' && !settings.imageApis[provider]) {
    throw new Error(`${step}：${image} 缺少 ${provider} 生图 API URL / API key；请填写 live2d-maker/.env。`);
  }
}

// Each pass of an image through a generator re-synthesises it and adds a little
// grain; chained edits (a result fed back in, again and again) pile that up.
// Resampling and PNG round trips do not: measured on demo crops, five
// resample-only round trips lower the noise estimate every time.
// Results are recorded so the tool can see how many passes an input has had.
// A fresh generation from references is generation 1, one edit of it is
// generation 2; deeper chains are refused before the paid request.
// The exact bytes rarely come back: a result is usually placed in Krita,
// scaled, colour-matched or touched up and exported again. So each result also
// keeps a 32x32 grey fingerprint of its visible pixels; an input whose
// fingerprint (or its mirror image) correlates at least this much with a
// recorded one counts as that generation. Placed, scaled, colour-shifted and
// patched copies of demo parts scored 0.977 to 0.989; different parts, and a
// result against the reference it was drawn from, scored 0.39 to 0.74.
export const maxImageGeneration = 2;
export const sameImageCorrelation = 0.95;
const fingerprintSide = 32;
const contentHash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

// Visible pixels only: transparent margins are trimmed, the rest is flattened
// on mid grey, reduced to 32x32 grey and normalised (zero mean, unit length),
// so position on the canvas, size, brightness and contrast do not matter.
export async function imageFingerprint(bytes: Buffer): Promise<{ plain: number[]; mirrored: number[] } | undefined> {
  const { data, info } = await sharp(bytes, { limitInputPixels: 100_000_000 }).autoOrient().ensureAlpha().raw()
    .toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  let left = width, top = height, right = -1, bottom = -1, clear = false;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (data[(y * width + x) * 4 + 3] > 8) {
      if (x < left) left = x; if (x > right) right = x; if (y < top) top = y; if (y > bottom) bottom = y;
    } else clear = true;
  }
  if (right < 0) return;
  let image = sharp(data, { raw: info });
  if (clear) image = sharp(await image.extract({ left, top, width: right - left + 1, height: bottom - top + 1 }).png().toBuffer());
  const grey = await image.flatten({ background: '#808080' }).toColourspace('b-w')
    .resize(fingerprintSide, fingerprintSide, { fit: 'fill' }).extractChannel(0).raw().toBuffer();
  const values = Array.from(grey), mean = values.reduce((sum, v) => sum + v, 0) / values.length;
  const centred = values.map(v => v - mean), length = Math.hypot(...centred);
  if (length < 1e-6) return;
  const plain = centred.map(v => v / length);
  const mirrored = plain.map((_, i) => plain[i - (i % fingerprintSide) + fingerprintSide - 1 - (i % fingerprintSide)]);
  return { plain, mirrored };
}

const correlation = (a: number[], b: number[]) => a.reduce((sum, v, i) => sum + v * (b[i] ?? 0), 0);

async function imageGeneration(lineage: string, bytes: Buffer): Promise<{ passes: number; similar: boolean }> {
  try { return { passes: Number(await readFile(join(lineage, contentHash(bytes)), 'utf8')) || 0, similar: false }; } catch {}
  let names: string[];
  try { names = (await readdir(lineage)).filter(name => name.endsWith('.fp')); } catch { return { passes: 0, similar: false }; }
  if (!names.length) return { passes: 0, similar: false };
  const fingerprint = await imageFingerprint(bytes);
  if (!fingerprint) return { passes: 0, similar: false };
  let passes = 0;
  for (const name of names) {
    let record: { generation?: unknown; fingerprint?: unknown };
    try { record = JSON.parse(await readFile(join(lineage, name), 'utf8')); } catch { continue; }
    if (!Array.isArray(record.fingerprint) || typeof record.generation !== 'number') continue;
    const stored = record.fingerprint as number[];
    if (Math.max(correlation(fingerprint.plain, stored), correlation(fingerprint.mirrored, stored)) >= sameImageCorrelation) {
      passes = Math.max(passes, record.generation);
    }
  }
  return { passes, similar: passes > 0 };
}

export function imageGenerationTool(settings: WorkflowEnvironment, step: AgentStep, output: string,
  normalization: ImageProcessingOptions = {}, lineage = join(output, 'lineage')): FunctionTool | undefined {
  if (!agentImageGeneration(step)) return;
  const model = settings.stepImages[step];
  if (!model || model === 'codex-native') return;
  validateImageSelection(settings, step);
  const provider = imageProvider(model,settings.imageRules) as 'openai' | 'google';
  const api = settings.imageApis[provider]!;
  return {
    ...toolDefinition('imagegen'),
    async execute(raw, signal) {
      const args = raw as { prompt?: unknown; input_images?: unknown; background?: string; size?: string; output_path?: unknown };
      if (!args || typeof args.prompt !== 'string' || !args.prompt.trim() || !Array.isArray(args.input_images)
        || args.input_images.some(x => typeof x !== 'string') || Object.keys(args).some(key => !['prompt', 'input_images', 'background', 'size', 'output_path'].includes(key))
        || args.output_path !== undefined && (typeof args.output_path !== 'string' || !args.output_path.trim())
        || args.background !== undefined && !['transparent', 'auto'].includes(args.background) || args.size !== undefined && typeof args.size !== 'string') {
        throw new Error('生图参数必须包含 prompt 和 input_images，并遵循工具 schema。');
      }
      // Paths are checked before the paid generation call.
      const savedPath = args.output_path === undefined ? join(output, 'images', `${randomUUID()}.png`) : imagePath(args.output_path as string, 'output_path');
      const inputs = [];
      let generation = 0;
      for (const path of args.input_images as string[]) {
        const actual = await realpath(imagePath(path, 'input_images 中的路径'));
        const bytes = await readFile(actual), meta = await sharp(bytes).metadata();
        const { passes, similar } = await imageGeneration(lineage, bytes);
        if (passes >= maxImageGeneration) throw new Error(`input_images 中的 ${path} ${similar ? `看起来是第 ${passes} 代生图结果贴回、缩放、校色或局部修过的版本` : `已经是第 ${passes} 代生图结果`}，再拿去生成会一代代累积噪点和颗粒。`
          + '请回到 prepare_part_reference 给出的原图参考重新生成，或在 Krita 里局部修画。');
        generation = Math.max(generation, passes);
        inputs.push({ bytes, mime: meta.format === 'jpeg' ? 'image/jpeg' : meta.format === 'webp' ? 'image/webp' : 'image/png' });
      }
      const png = await generateImage(api, model, step === 'shadow_maps' ? { ...args, background: 'opaque' } as ImageArguments : args as ImageArguments, inputs, signal,
        { ...normalization, env: normalization.env ?? settings.codex.env, directory: output });
      const meta = await sharp(png).metadata();
      await mkdir(dirname(savedPath), { recursive: true });
      await writeFile(savedPath, png, { mode: 0o600 });
      await mkdir(lineage, { recursive: true });
      const hash = contentHash(png), fingerprint = await imageFingerprint(png);
      await writeFile(join(lineage, hash), String(generation + 1), { mode: 0o600 });
      if (fingerprint) await writeFile(join(lineage, `${hash}.fp`), JSON.stringify({ generation: generation + 1,
        fingerprint: fingerprint.plain.map(v => Math.round(v * 1e5) / 1e5) }), { mode: 0o600 });
      return { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify({ savedPath, model,
        width: meta.width, height: meta.height, hasAlpha: meta.hasAlpha, generation: generation + 1 }) }] };
    },
  };
}

export type ImageInput = { bytes: Buffer; mime: string };
export type ImageArguments = { prompt: string; background?: 'transparent' | 'auto' | 'opaque'; size?: string; quality?: string };

// The native Codex route and registered tools share the same provider transport.
export async function generateImage(api: ImageApi, model: ImageModel, args: ImageArguments,
  inputs: ImageInput[], signal: AbortSignal, processing?: ImageProcessingOptions & { directory: string }): Promise<Buffer> {
  const original = args;
  const solidBackground = needsSolidBackground(model, original, api.provider);
  let selection: BackgroundRecommendation | undefined;
  if (solidBackground) {
    if (!processing) throw new Error('Nano 透明背景处理缺少本次任务的产物目录。');
    selection = await recommendBackground(inputs);
    processing = { ...processing, directory: join(processing.directory, 'image-processing', randomUUID()) };
  }
  args = await providerImageArguments(model, original, selection, api.provider);
  if (solidBackground) {
    await mkdir(processing!.directory, { recursive: true });
    await writeFile(join(processing!.directory, 'background-selection.json'), JSON.stringify({ selection,
      originalPrompt: original.prompt, providerPrompt: args.prompt }, null, 2) + '\n', { mode: 0o600 });
  }
  const png = await requestImage(api, model, args, inputs, signal);
  return solidBackground ? transparentGeneratedImage(png, model, original, args, processing!, signal, selection!,
    (replacement, input) => requestImage(api, model, replacement, [{ bytes: input, mime: 'image/png' }], signal)) : png;
}

// Rate limits, timeouts, 5xx and dropped connections are waited out here, so
// the agent only sees errors it cannot fix by waiting (401/403/404, bad input).
export const imageRetry = { delays: [15, 30, 60, 120, 240, 300].map(s => s * 1000) };

class TransientImageError extends Error {
  retryAfter?: number;
  constructor(message: string, retryAfter?: number) { super(message); this.retryAfter = retryAfter; }
}

function transient(error: unknown): boolean {
  if (error instanceof TransientImageError) return true;
  const code = (error as any)?.cause?.code ?? (error as any)?.code;
  return error instanceof TypeError && /fetch failed|terminated/i.test(error.message)
    || typeof code === 'string' && (code.startsWith('UND_ERR') || ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN'].includes(code));
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, ms);
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    signal.addEventListener('abort', abort, { once: true });
  });
}

// Background-only edits share the provider and cancellation, without recursively
// starting another transparent-image request.
async function requestImage(api: ImageApi, model: ImageModel, args: ImageArguments,
  inputs: ImageInput[], signal: AbortSignal): Promise<Buffer> {
  for (let attempt = 0; ; attempt++) {
    try { return await attemptImage(api, model, args, inputs, signal); }
    catch (error) {
      const delay = imageRetry.delays[attempt];
      if (signal.aborted || delay === undefined || !transient(error)) throw error;
      const retryAfter = error instanceof TransientImageError ? error.retryAfter : undefined;
      await wait(Math.max(delay, retryAfter ?? 0), signal);
    }
  }
}

async function attemptImage(api: ImageApi, model: ImageModel, args: ImageArguments,
  inputs: ImageInput[], signal: AbortSignal): Promise<Buffer> {
  signal.throwIfAborted();
  const base = api.baseUrl.replace(/\/+$/, '');
  let url: string, body: BodyInit, headers: Record<string, string>;
  if (api.protocol === 'gemini') {
    url = `${base}/models/${encodeURIComponent(model)}:generateContent`;
    headers = { 'content-type': 'application/json', 'x-goog-api-key': api.apiKey };
    body = JSON.stringify({ contents: [{ role: 'user', parts: [
      { text: args.prompt }, ...inputs.map(i => ({ inlineData: { mimeType: i.mime, data: i.bytes.toString('base64') } })),
    ] }], generationConfig: { responseModalities: ['TEXT', 'IMAGE'] } });
  } else if (inputs.length) {
    url = `${base}/images/edits`; headers = { authorization: `Bearer ${api.apiKey}` };
    const form = new FormData(); form.set('model', model); form.set('prompt', args.prompt); form.set('n', '1');
    form.set('background', args.background || 'transparent'); form.set('output_format', 'png');
    if (args.size) form.set('size', args.size);
    if (args.quality) form.set('quality', args.quality);
    for (const [index, input] of inputs.entries()) form.append(inputs.length === 1 ? 'image' : 'image[]',
      new Blob([new Uint8Array(input.bytes)], { type: input.mime }), `reference-${index}.png`);
    body = form;
  } else {
    url = `${base}/images/generations`; headers = { authorization: `Bearer ${api.apiKey}`, 'content-type': 'application/json' };
    body = JSON.stringify({ model, prompt: args.prompt, n: 1, background: args.background || 'transparent',
      output_format: 'png', ...(args.size ? { size: args.size } : {}), ...(args.quality ? { quality: args.quality } : {}) });
  }
  const response = await fetch(url, { method: 'POST', headers, body, signal });
  if (!response.ok) {
    const message = `生图 ${model} HTTP ${response.status}：${(await response.text()).replaceAll(api.apiKey, '[redacted]').slice(-3000)}`;
    if (response.status === 408 || response.status === 429 || response.status >= 500) {
      const seconds = Number(response.headers.get('retry-after'));
      throw new TransientImageError(message, Number.isFinite(seconds) ? seconds * 1000 : undefined);
    }
    throw new Error(message);
  }
  const result = await response.json() as any;
  let bytes: Buffer;
  if (api.protocol === 'gemini') {
    const data = result.candidates?.flatMap((c: any) => c.content?.parts || [])
      .map((p: any) => p.inlineData || p.inline_data).find((i: any) => i?.data);
    if (!data) throw new Error(`生图 ${model} 没有返回图片：${JSON.stringify(result).replaceAll(api.apiKey, '[redacted]').slice(-3000)}`);
    bytes = Buffer.from(data.data, 'base64');
  } else {
    const image = result.data?.[0];
    if (image?.b64_json) bytes = Buffer.from(image.b64_json, 'base64');
    else if (typeof image?.url === 'string') {
      const download = await fetch(image.url, { signal });
      if (!download.ok) throw new Error(`生图结果下载失败：HTTP ${download.status}`);
      bytes = Buffer.from(await download.arrayBuffer());
    } else throw new Error(`生图 ${model} 没有返回图片。`);
  }
  return sharp(bytes).png().toBuffer();
}

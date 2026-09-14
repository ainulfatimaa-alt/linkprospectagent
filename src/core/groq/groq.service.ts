import type { z } from 'zod';
import { ConfigurationError, GroqError, describeError } from '../errors';
import { redactSecrets } from '../../shared/utils/sanitize';
import { maskKey } from '../../shared/utils/sanitize';
import type { GroqStatus, GroqTestResult } from '../../shared/schemas/groq.schema';
import type { ActivityService } from '../activity/activity.service';
import { GroqChatCompletionSchema, GroqErrorBodySchema, PingResponseSchema } from './groq.schemas';
import type { GroqConfig, GroqGenerateOptions, GroqMessage, GroqReasoningEffort, GroqTextResult } from './groq.types';
import { PING_PROMPT, SYSTEM_DATA_ONLY } from './prompts';

const DEFAULT_BASE_URL = 'https://api.groq.com/openai/v1';
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_COMPLETION_TOKENS = 1024;
/** Budget for the connectivity ping: a one-key JSON reply plus room for a reasoning model's hidden tokens. */
export const PING_MAX_COMPLETION_TOKENS = 300;

/** GPT-OSS models reason before answering; the reasoning consumes completion tokens and honours `reasoning_effort`. */
export function isGptOssModel(model: string): boolean {
  return /^openai\/gpt-oss/i.test(model.trim());
}

/**
 * The exact JSON body sent to /chat/completions. Pure so tests can pin it.
 * `max_completion_tokens` is the current OpenAI-compatible field (Groq
 * accepts it for every model; `max_tokens` is the deprecated spelling).
 * GPT-OSS models get `reasoning_effort: "low"` unless the caller chooses
 * otherwise; other models never receive the field.
 */
export function buildChatRequestBody(model: string, messages: GroqMessage[], options: GroqGenerateOptions = {}): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model,
    messages,
    temperature: options.temperature ?? 0.4,
    max_completion_tokens: options.maxCompletionTokens ?? options.maxTokens ?? DEFAULT_MAX_COMPLETION_TOKENS
  };
  if (options.jsonMode) body.response_format = { type: 'json_object' };
  const effort: GroqReasoningEffort | undefined = options.reasoningEffort ?? (isGptOssModel(model) ? 'low' : undefined);
  if (effort) body.reasoning_effort = effort;
  return body;
}

export interface GroqConfigSource {
  /** Called on every request so a changed model setting takes effect immediately. */
  getConfig(): GroqConfig;
}

/**
 * The ONLY place in the application that talks to Groq.
 *
 * Security properties:
 * - The API key is read from the config source and only ever placed in the
 *   Authorization header. It is never logged, never returned, never sent to
 *   the renderer.
 * - Every response is validated with Zod. The service returns plain data;
 *   it has no ability to trigger browser actions or system operations.
 */
export class GroqService {
  constructor(
    private readonly configSource: GroqConfigSource,
    private readonly activity: ActivityService,
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  getStatus(): GroqStatus {
    const cfg = this.configSource.getConfig();
    return { configured: Boolean(cfg.apiKey), model: cfg.model, keyHint: maskKey(cfg.apiKey) };
  }

  isConfigured(): boolean {
    return Boolean(this.configSource.getConfig().apiKey);
  }

  /** Plain text completion. */
  async generateText(prompt: string, options: GroqGenerateOptions & { system?: string } = {}): Promise<GroqTextResult> {
    const messages: GroqMessage[] = [
      { role: 'system', content: options.system ?? SYSTEM_DATA_ONLY },
      { role: 'user', content: prompt }
    ];
    return this.chat(messages, options);
  }

  /**
   * Structured output: asks for JSON, parses it and validates it against the
   * provided Zod schema. Throws GroqError if the model output does not match.
   */
  async generateStructured<T>(
    schema: z.ZodType<T, z.ZodTypeDef, unknown>,
    prompt: string,
    options: GroqGenerateOptions & { system?: string } = {}
  ): Promise<{ data: T; raw: GroqTextResult }> {
    const raw = await this.generateText(prompt, { ...options, jsonMode: true });
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(extractJson(raw.text));
    } catch {
      throw new GroqError('The AI response was not valid JSON.');
    }
    const validated = schema.safeParse(parsedJson);
    if (!validated.success) {
      throw new GroqError(`The AI response did not match the expected format: ${validated.error.issues[0]?.message ?? 'unknown'}`);
    }
    return { data: validated.data, raw };
  }

  /** Low-level chat completion used by the helpers above. */
  async chat(messages: GroqMessage[], options: GroqGenerateOptions = {}): Promise<GroqTextResult> {
    const cfg = this.configSource.getConfig();
    if (!cfg.apiKey) {
      throw new ConfigurationError('Groq API key is not configured. Add GROQ_API_KEY to your .env file and restart the app.');
    }
    const model = options.model ?? cfg.model;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const started = Date.now();

    let response: Response;
    try {
      response = await this.fetchImpl(`${cfg.baseUrl || DEFAULT_BASE_URL}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${cfg.apiKey}`
        },
        body: JSON.stringify(buildChatRequestBody(model, messages, options)),
        signal: controller.signal
      });
    } catch (err) {
      clearTimeout(timer);
      const aborted = err instanceof Error && err.name === 'AbortError';
      const message = aborted ? 'The Groq request timed out.' : 'Could not reach the Groq API. Check your internet connection.';
      this.activity.error('groq', 'request_failed', message, { cause: err, metadata: { model } });
      throw new GroqError(message, { cause: err });
    }
    clearTimeout(timer);

    const latencyMs = Date.now() - started;
    const bodyText = await response.text();

    if (!response.ok) {
      const message = this.describeHttpError(response.status, bodyText);
      this.activity.error('groq', 'http_error', message, { metadata: { status: response.status, model, latencyMs } });
      throw new GroqError(message, { status: response.status });
    }

    let json: unknown;
    try {
      json = JSON.parse(bodyText);
    } catch {
      throw new GroqError('Groq returned an unreadable response.');
    }
    const parsed = GroqChatCompletionSchema.safeParse(json);
    if (!parsed.success) {
      throw new GroqError('Groq returned an unexpected response format.');
    }
    const text = parsed.data.choices[0]?.message.content ?? '';
    const usage = parsed.data.usage
      ? {
          promptTokens: parsed.data.usage.prompt_tokens ?? 0,
          completionTokens: parsed.data.usage.completion_tokens ?? 0,
          totalTokens: parsed.data.usage.total_tokens ?? 0
        }
      : null;

    return { text, model: parsed.data.model ?? model, usage, latencyMs };
  }

  /** Harmless connectivity test. Never throws; returns a user-facing result. */
  async testConnection(): Promise<GroqTestResult> {
    const cfg = this.configSource.getConfig();
    if (!cfg.apiKey) {
      const message = 'Groq API key is missing. Add GROQ_API_KEY to your .env file and restart the app.';
      this.activity.warning('groq', 'test_skipped', message);
      return { ok: false, model: cfg.model, latencyMs: 0, message };
    }
    try {
      const { raw } = await this.generateStructured(PingResponseSchema, PING_PROMPT.user, {
        system: PING_PROMPT.system,
        maxCompletionTokens: PING_MAX_COMPLETION_TOKENS,
        temperature: 0,
        timeoutMs: 15_000
      });
      const message = `Connected to Groq (${raw.model}) in ${raw.latencyMs} ms.`;
      this.activity.info('groq', 'test_succeeded', message, { metadata: { model: raw.model, latencyMs: raw.latencyMs } });
      return { ok: true, model: raw.model, latencyMs: raw.latencyMs, message };
    } catch (err) {
      const message = err instanceof GroqError || err instanceof ConfigurationError ? err.userMessage : describeError(err);
      this.activity.error('groq', 'test_failed', message, { cause: err });
      return { ok: false, model: cfg.model, latencyMs: 0, message: redactSecrets(message) };
    }
  }

  private describeHttpError(status: number, bodyText: string): string {
    let apiMessage = '';
    let code = '';
    let failedGeneration: string | null = null;
    try {
      const parsed = GroqErrorBodySchema.safeParse(JSON.parse(bodyText));
      apiMessage = parsed.success ? (parsed.data.error?.message ?? '') : '';
      code = parsed.success ? (parsed.data.error?.code ?? '') : '';
      failedGeneration = parsed.success ? (parsed.data.error?.failed_generation ?? null) : null;
    } catch {
      apiMessage = '';
    }
    apiMessage = redactSecrets(apiMessage).slice(0, 200);
    if (status === 400 && code === 'json_validate_failed') {
      // Groq validates JSON-mode output server-side. An empty generation means the model wrote nothing before
      // its completion budget ran out (reasoning models spend it on hidden reasoning); a non-empty one is malformed.
      const detail = failedGeneration ? 'The model returned malformed JSON.' : 'The model returned no content - its completion-token budget was probably exhausted by reasoning.';
      return `Groq could not produce valid JSON (400 json_validate_failed). ${detail}`;
    }
    switch (status) {
      case 401:
        return 'Groq rejected the API key (401). Check GROQ_API_KEY.';
      case 403:
        return 'Groq denied access (403). The key may lack permission for this model.';
      case 404:
        return `Groq model not found (404). Check GROQ_MODEL. ${apiMessage}`.trim();
      case 429:
        return 'Groq rate limit reached (429). Try again shortly.';
      default:
        if (status >= 500) return `Groq service error (${status}). Try again later.`;
        return `Groq request failed (${status}). ${apiMessage}`.trim();
    }
  }
}

/** Tolerate models wrapping JSON in code fences or prose. */
function extractJson(text: string): string {
  const trimmed = text.trim();
  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) return fence[1].trim();
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start !== -1 && end > start) return trimmed.slice(start, end + 1);
  return trimmed;
}

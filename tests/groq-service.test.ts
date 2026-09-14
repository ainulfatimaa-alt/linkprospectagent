import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ActivityService } from '../src/core/activity/activity.service';
import { GroqError } from '../src/core/errors';
import { GroqService, PING_MAX_COMPLETION_TOKENS, buildChatRequestBody, isGptOssModel } from '../src/core/groq/groq.service';
import type { GroqMessage } from '../src/core/groq/groq.types';
import { DEFAULT_GROQ_MODEL } from '../src/shared/constants/app';
import { DEFAULT_SETTINGS } from '../src/shared/schemas/settings.schema';

const MESSAGES: GroqMessage[] = [
  { role: 'system', content: 'sys' },
  { role: 'user', content: 'hi' }
];

/** Minimal in-memory activity sink so the service can log without a database. */
function activityStub(): ActivityService {
  const noop = (): undefined => undefined;
  return { info: noop, warning: noop, error: noop } as unknown as ActivityService;
}

/** A GroqService wired to a scripted fetch; captures every request body. */
function service(model: string, respond: (body: Record<string, unknown>) => { status: number; json: unknown }) {
  const requests: Record<string, unknown>[] = [];
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    requests.push(body);
    const r = respond(body);
    return new Response(JSON.stringify(r.json), { status: r.status, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  const groq = new GroqService({ getConfig: () => ({ apiKey: 'gsk_test_key_0000000000', model, baseUrl: 'https://groq.test/v1' }) }, activityStub(), fetchImpl);
  return { groq, requests };
}

const completion = (content: string, reasoningTokens = 0) => ({
  status: 200,
  json: { id: 'x', model: 'm', choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 20 + reasoningTokens, total_tokens: 30 + reasoningTokens } }
});

describe('Groq request body (GPT-OSS reasoning models vs. others)', () => {
  it('recognises GPT-OSS models only', () => {
    expect(isGptOssModel('openai/gpt-oss-120b')).toBe(true);
    expect(isGptOssModel('openai/gpt-oss-20b')).toBe(true);
    expect(isGptOssModel('OPENAI/GPT-OSS-120B ')).toBe(true);
    expect(isGptOssModel('llama-3.3-70b-versatile')).toBe(false);
    expect(isGptOssModel('qwen/qwen3.8-27b')).toBe(false);
  });

  it('sends reasoning_effort "low" and max_completion_tokens for GPT-OSS; never the deprecated max_tokens', () => {
    const body = buildChatRequestBody('openai/gpt-oss-120b', MESSAGES, { maxCompletionTokens: 2_000, jsonMode: true, temperature: 0.5 });
    expect(body).toEqual({
      model: 'openai/gpt-oss-120b',
      messages: MESSAGES,
      temperature: 0.5,
      max_completion_tokens: 2_000,
      response_format: { type: 'json_object' },
      reasoning_effort: 'low'
    });
    expect(body).not.toHaveProperty('max_tokens');
  });

  it('other models get the same budget field but no reasoning_effort (unchanged behaviour)', () => {
    const body = buildChatRequestBody('llama-3.3-70b-versatile', MESSAGES, { maxCompletionTokens: 700 });
    expect(body).toEqual({ model: 'llama-3.3-70b-versatile', messages: MESSAGES, temperature: 0.4, max_completion_tokens: 700 });
  });

  it('honours the legacy maxTokens alias, the default budget and an explicit reasoning effort', () => {
    expect(buildChatRequestBody('openai/gpt-oss-20b', MESSAGES, { maxTokens: 500 }).max_completion_tokens).toBe(500);
    expect(buildChatRequestBody('openai/gpt-oss-20b', MESSAGES, {}).max_completion_tokens).toBe(1024);
    expect(buildChatRequestBody('openai/gpt-oss-20b', MESSAGES, { reasoningEffort: 'medium' }).reasoning_effort).toBe('medium');
    expect(buildChatRequestBody('qwen/qwen3.8-27b', MESSAGES, { reasoningEffort: 'low' }).reasoning_effort).toBe('low');
  });
});

describe('GroqService with a GPT-OSS model', () => {
  const DraftSchema = z.object({ message: z.string().min(1), approach: z.enum(['DIRECT', 'INDIRECT']) });

  it('structured output: the request carries the caller budget + low effort, and the JSON reply still validates against the schema', async () => {
    const { groq, requests } = service('openai/gpt-oss-120b', () => completion('{"message":"Hi Alex, open to a quick call?","approach":"DIRECT"}', 400));
    const { data, raw } = await groq.generateStructured(DraftSchema, 'draft please', { maxCompletionTokens: 2_000, temperature: 0.5 });
    expect(data).toEqual({ message: 'Hi Alex, open to a quick call?', approach: 'DIRECT' });
    expect(raw.usage?.completionTokens).toBe(420);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ model: 'openai/gpt-oss-120b', max_completion_tokens: 2_000, reasoning_effort: 'low', response_format: { type: 'json_object' } });
    expect(requests[0]).not.toHaveProperty('max_tokens');
  });

  it('JSON validation is not weakened: malformed JSON and schema mismatches are still rejected', async () => {
    const malformed = service('openai/gpt-oss-120b', () => completion('not json at all'));
    await expect(malformed.groq.generateStructured(DraftSchema, 'x')).rejects.toThrow(/not valid JSON/);
    const mismatch = service('openai/gpt-oss-120b', () => completion('{"message":"","approach":"MAYBE"}'));
    await expect(mismatch.groq.generateStructured(DraftSchema, 'x')).rejects.toThrow(/did not match the expected format/);
  });

  it('maps Groq 400 json_validate_failed to a GroqError that explains the exhausted budget (empty generation) or malformed output', async () => {
    const exhausted = service('openai/gpt-oss-120b', () => ({ status: 400, json: { error: { message: "Failed to validate JSON. Please adjust your prompt. See 'failed_generation' for more details.", type: 'invalid_request_error', code: 'json_validate_failed', failed_generation: '' } } }));
    const err = await exhausted.groq.generateStructured(DraftSchema, 'x', { maxCompletionTokens: 700 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GroqError);
    expect((err as GroqError).userMessage).toMatch(/json_validate_failed/);
    expect((err as GroqError).userMessage).toMatch(/budget was probably exhausted by reasoning/);

    const malformed = service('openai/gpt-oss-120b', () => ({ status: 400, json: { error: { message: 'Failed to validate JSON.', code: 'json_validate_failed', failed_generation: '{"message": ' } } }));
    const err2 = await malformed.groq.generateStructured(DraftSchema, 'x').catch((e: unknown) => e);
    expect((err2 as GroqError).userMessage).toMatch(/malformed JSON/);
  });

  it('other 400s keep the generic mapping and 404 still points at GROQ_MODEL', async () => {
    const other = service('openai/gpt-oss-120b', () => ({ status: 400, json: { error: { message: 'temperature must be <= 2', code: 'invalid_value' } } }));
    await expect(other.groq.generateText('x')).rejects.toThrow(/Groq request failed \(400\)\. temperature must be <= 2/);
    const gone = service('llama-3.3-70b-versatile', () => ({ status: 404, json: { error: { message: 'The model `llama-3.3-70b-versatile` does not exist', code: 'model_not_found' } } }));
    await expect(gone.groq.generateText('x')).rejects.toThrow(/Groq model not found \(404\)\. Check GROQ_MODEL/);
  });

  it('testConnection sends a reasoning-sized ping budget and succeeds on a valid {"status":"ok"} reply', async () => {
    const { groq, requests } = service('openai/gpt-oss-120b', () => completion('{"status":"ok"}', 40));
    const result = await groq.testConnection();
    expect(result.ok).toBe(true);
    expect(result.message).toMatch(/Connected to Groq/);
    expect(requests[0]).toMatchObject({ max_completion_tokens: PING_MAX_COMPLETION_TOKENS, reasoning_effort: 'low', temperature: 0 });
    expect(PING_MAX_COMPLETION_TOKENS).toBeGreaterThanOrEqual(300);
  });

  it('testConnection never throws: the budget-exhaustion 400 becomes a readable failure', async () => {
    const { groq } = service('openai/gpt-oss-120b', () => ({ status: 400, json: { error: { message: 'Failed to validate JSON.', code: 'json_validate_failed', failed_generation: '' } } }));
    const result = await groq.testConnection();
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/json_validate_failed/);
  });
});

describe('default Groq model', () => {
  it('the retired llama-3.3-70b-versatile is no longer the fallback; GPT-OSS 120b is', () => {
    expect(DEFAULT_GROQ_MODEL).toBe('openai/gpt-oss-120b');
    expect(DEFAULT_SETTINGS.groqModel).toBe('openai/gpt-oss-120b');
    expect(DEFAULT_GROQ_MODEL).not.toMatch(/llama-3\.3-70b/);
  });
});

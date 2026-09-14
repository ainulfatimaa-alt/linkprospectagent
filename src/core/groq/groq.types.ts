export interface GroqMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export type GroqReasoningEffort = 'low' | 'medium' | 'high';

export interface GroqGenerateOptions {
  /** Override the configured model for this call. */
  model?: string;
  temperature?: number;
  /**
   * Upper bound on completion tokens, sent as `max_completion_tokens`. For
   * reasoning models (GPT-OSS) this budget also covers the hidden reasoning
   * tokens, so it must be generous even for a short JSON reply.
   */
  maxCompletionTokens?: number;
  /** @deprecated alias of maxCompletionTokens, kept for older call sites. */
  maxTokens?: number;
  /** Reasoning effort for models that support it. Defaults to "low" for GPT-OSS models, omitted otherwise. */
  reasoningEffort?: GroqReasoningEffort;
  /** Abort after this many milliseconds (default 30s). */
  timeoutMs?: number;
  /** Ask the API for a JSON object response. */
  jsonMode?: boolean;
}

export interface GroqUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface GroqTextResult {
  text: string;
  model: string;
  usage: GroqUsage | null;
  latencyMs: number;
}

export interface GroqConfig {
  apiKey: string | null;
  model: string;
  baseUrl: string;
}

export interface GroqMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface GroqGenerateOptions {
  /** Override the configured model for this call. */
  model?: string;
  temperature?: number;
  maxTokens?: number;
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

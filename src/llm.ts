// Port of src/llm.rs — hand-rolled OpenAI-compatible chat-completions call (no SDK).
import type { Config } from './config';

export interface LlmMessage {
  role: string;
  content: string;
}

export const systemMessage = (content: string): LlmMessage => ({ role: 'system', content });
export const userMessage = (content: string): LlmMessage => ({ role: 'user', content });

export interface LlmRequest {
  messages: LlmMessage[];
  maxTokens: number;
  jsonMode?: boolean;
}

export interface LlmUsage {
  promptTokens: number;
  completionTokens: number;
}

export interface LlmReply {
  content: string;
  usage: LlmUsage;
  finishReason: string | null;
}

export type LlmErrorKind = 'not_configured' | 'timeout' | 'provider' | 'transport';

export class LlmError extends Error {
  constructor(
    readonly kind: LlmErrorKind,
    readonly detailText: string,
  ) {
    super(detailText);
  }

  /** The human message routes report (never provider internals for HTTP bodies). */
  detail(): string {
    switch (this.kind) {
      case 'not_configured':
        return 'LLM_API_KEY / LLM_BASE_URL are not configured';
      case 'timeout':
        return 'provider call timed out';
      case 'provider':
        return this.detailText; // e.g. "provider answered HTTP 500"
      default:
        return `provider transport error: ${this.detailText}`;
    }
  }
}

export interface LlmClient {
  complete(request: LlmRequest): Promise<LlmReply>;
}

const REQUEST_TIMEOUT_MS = 20_000;

export class HttpLlmClient implements LlmClient {
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly model: string,
  ) {}

  static fromConfig(config: Config): HttpLlmClient {
    return new HttpLlmClient(config.llmBaseUrl.replace(/\/+$/, ''), config.llmApiKey, config.llmModel);
  }

  async complete(request: LlmRequest): Promise<LlmReply> {
    if (this.apiKey.trim() === '' || this.baseUrl.trim() === '') {
      throw new LlmError('not_configured', 'LLM_API_KEY / LLM_BASE_URL are not configured');
    }
    const body: Record<string, unknown> = {
      model: this.model,
      messages: request.messages,
      temperature: 0,
      stream: false,
      max_tokens: request.maxTokens,
    };
    if (request.jsonMode) body.response_format = { type: 'json_object' };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      const aborted = err instanceof Error && (err.name === 'AbortError' || /abort/i.test(err.message));
      throw new LlmError(aborted ? 'timeout' : 'transport', err instanceof Error ? err.message : String(err));
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) {
      // Drain the body so the connection is reusable; never leak provider text.
      await response.text().catch(() => '');
      throw new LlmError('provider', `provider answered HTTP ${response.status}`);
    }
    let data: any;
    try {
      data = await response.json();
    } catch (err) {
      throw new LlmError('transport', err instanceof Error ? err.message : String(err));
    }
    const choice = Array.isArray(data?.choices) ? data.choices[0] : undefined;
    const content: string = choice?.message?.content ?? '';
    const finishReason: string | null = choice?.finish_reason ?? null;
    const usage: LlmUsage = {
      promptTokens: Number(data?.usage?.prompt_tokens ?? 0),
      completionTokens: Number(data?.usage?.completion_tokens ?? 0),
    };
    return { content, usage, finishReason };
  }
}

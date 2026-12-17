import Anthropic from '@anthropic-ai/sdk';

/**
 * Shared AI client for rent roll extraction.
 *
 * - Structured outputs (output_config.format json_schema) so responses are
 *   guaranteed-valid JSON — no regex extraction.
 * - Streaming (required for large max_tokens).
 * - Model ladder: Sonnet 5.5 (fast/cheap) -> Opus 5.5 (strong) -> Fable 5.1
 *   (most capable) for escalation when verification fails.
 */

export const MODELS = {
  fast: 'claude-sonnet-5-5',
  strong: 'claude-opus-5-5',
  max: 'claude-fable-5-1',
} as const;

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** Human-readable names for progress/escalation messages. */
export { modelLabel } from '../utils/modelLabels';

export interface AIUsage {
  modelUsed: string;
  inputTokens: number;
  outputTokens: number;
  /** Tokens written to the prompt cache this call (billed ~1.25x input price). */
  cacheCreationInputTokens?: number;
  /** Tokens served from the prompt cache this call (billed ~0.1x input price). */
  cacheReadInputTokens?: number;
}

export interface StreamProgress {
  /** cumulative output characters streamed (0 while the model is still thinking) */
  chars: number;
  /** completed items seen so far, counted by occurrences of `itemToken` in the stream */
  items: number;
}

/** Called during streaming with cumulative progress (throttled). */
export type StreamHeartbeat = (progress: StreamProgress) => void;

/**
 * Output truncated at max_tokens. Distinguished from other failures because
 * escalating the model can never fix it (a stronger model emits the same
 * volume of JSON) — the caller must chunk the extraction instead.
 */
export class MaxTokensError extends Error {
  constructor(model: string, maxTokens: number) {
    super(`Model ${model} hit max_tokens (${maxTokens}) — output truncated`);
    this.name = 'MaxTokensError';
  }
}

let _client: Anthropic | null = null;

export function getClient(): Anthropic {
  if (_client) return _client;
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    throw new Error('ANTHROPIC_API_KEY environment variable is not set');
  }
  _client = new Anthropic({ apiKey, timeout: 15 * 60 * 1000, maxRetries: 3 });
  return _client;
}

/**
 * Make a structured extraction call. Returns parsed JSON matching the schema.
 */
export async function extractStructured<T>(options: {
  model: string;
  content: Anthropic.ContentBlockParam[];
  schema: Record<string, unknown>;
  maxTokens?: number;
  onHeartbeat?: StreamHeartbeat;
  /** Record completed calls even when refusal, truncation or bad JSON follows. */
  onUsage?: (usage: AIUsage) => void;
  /**
   * Substring whose occurrences in the streamed JSON count completed items
   * for progress reporting (e.g. '"unitNumber"' — once per unit object).
   */
  itemToken?: string;
  /**
   * Defaults to 'high' on every rung. Set explicitly because the per-model
   * defaults differ (Opus 5.5 defaults to 'medium'), and an implicit default
   * would silently change how hard an escalation rung thinks.
   */
  effort?: Effort;
}): Promise<{ data: T; usage: AIUsage }> {
  const client = getClient();
  // 128000 is the output ceiling for every model in the ladder.
  const { model, content, schema, maxTokens = 128000, onHeartbeat, itemToken, effort = 'high' } = options;

  const params: Anthropic.MessageCreateParamsStreaming = {
    model,
    max_tokens: maxTokens,
    stream: true,
    messages: [{ role: 'user', content }],
    // Every model in the ladder accepts adaptive thinking (and none accepts
    // disabling it), so one setting covers all rungs.
    thinking: { type: 'adaptive' },
    output_config: {
      effort,
      format: {
        type: 'json_schema',
        schema,
      },
    },
  };

  const stream = client.messages.stream(params);

  if (onHeartbeat) {
    let chars = 0;
    let items = 0;
    // Token matches can split across delta boundaries; carry the last
    // token-length−1 chars forward. A full token never fits in the carry
    // alone, so nothing is double-counted.
    let carry = '';
    let lastBeat = Date.now();
    stream.on('text', (delta) => {
      chars += delta.length;
      if (itemToken) {
        const seg = carry + delta;
        let idx = seg.indexOf(itemToken);
        while (idx !== -1) {
          items++;
          idx = seg.indexOf(itemToken, idx + itemToken.length);
        }
        carry = seg.slice(-(itemToken.length - 1));
      }
      if (Date.now() - lastBeat >= 3000) {
        lastBeat = Date.now();
        onHeartbeat({ chars, items });
      }
    });
    // Thinking phases emit no text for minutes; any stream event proves liveness
    stream.on('streamEvent', () => {
      if (Date.now() - lastBeat >= 15000) {
        lastBeat = Date.now();
        onHeartbeat({ chars, items });
      }
    });
  }

  const message = await stream.finalMessage();

  const usage: AIUsage = {
    modelUsed: message.model,
    inputTokens: message.usage.input_tokens,
    outputTokens: message.usage.output_tokens,
    cacheCreationInputTokens: message.usage.cache_creation_input_tokens ?? 0,
    cacheReadInputTokens: message.usage.cache_read_input_tokens ?? 0,
  };
  options.onUsage?.(usage);

  if (message.stop_reason === 'refusal') {
    const category = message.stop_details?.category;
    throw new Error(`Model ${model} refused the request${category ? ` (category: ${category})` : ''}`);
  }
  if (message.stop_reason === 'max_tokens') {
    throw new MaxTokensError(model, maxTokens);
  }

  const textBlock = message.content.find(
    (b): b is Anthropic.TextBlock => b.type === 'text'
  );
  if (!textBlock) {
    throw new Error(`No text response from ${model}`);
  }

  const data = JSON.parse(textBlock.text) as T;
  return { data, usage };
}

export function sumUsage(usages: AIUsage[]): AIUsage {
  return {
    modelUsed: usages.length ? usages[usages.length - 1].modelUsed : 'none',
    inputTokens: usages.reduce((s, u) => s + u.inputTokens, 0),
    outputTokens: usages.reduce((s, u) => s + u.outputTokens, 0),
  };
}

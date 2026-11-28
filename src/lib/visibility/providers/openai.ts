import type { PromptIntent } from "../../audit/types";
import type { ProviderAdapter, RawObservation } from "../types";

/**
 * ChatGPT Search, measured through the official OpenAI Responses API with the
 * web search tool. This is a proxy for the consumer app, not a copy of it:
 * every observation carries `method` so reports can say how it was collected.
 */

export interface OpenAiOptions {
  apiKey?: string;
  model?: string;
  /** Approximate searcher location, so local questions are answered for that area. */
  location?: { city?: string; region?: string; country?: string };
  /** Optional USD prices per million tokens, used only to estimate cost. */
  pricePerMTokIn?: number;
  pricePerMTokOut?: number;
  /** USD per web search call. */
  pricePerSearch?: number;
  fetchImpl?: typeof fetch;
  endpoint?: string;
  timeoutMs?: number;
}

const DEFAULT_ENDPOINT = "https://api.openai.com/v1/responses";
const num = (v: string | undefined) => (v && !Number.isNaN(Number(v)) ? Number(v) : undefined);

export function openAiOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): OpenAiOptions {
  return {
    apiKey: env.OPENAI_API_KEY,
    model: env.OPENAI_VISIBILITY_MODEL,
    pricePerMTokIn: num(env.OPENAI_PRICE_PER_MTOK_IN),
    pricePerMTokOut: num(env.OPENAI_PRICE_PER_MTOK_OUT),
    pricePerSearch: num(env.OPENAI_PRICE_PER_SEARCH) ?? 0.01,
  };
}

interface ResponsesPayload {
  model?: string;
  output?: Array<{
    type: string;
    content?: Array<{ type: string; text?: string; annotations?: Array<{ type: string; url?: string }> }>;
  }>;
  usage?: { input_tokens?: number; output_tokens?: number };
  error?: { message?: string } | null;
}

export class ProviderError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
  }
}

/** Pulls answer text, cited URLs (in order, de-duplicated) and search count from a Responses payload. */
export function parseResponses(payload: ResponsesPayload): { text: string; citations: string[]; searches: number } {
  const parts: string[] = [];
  const citations: string[] = [];
  let searches = 0;
  for (const item of payload.output ?? []) {
    if (item.type === "web_search_call") searches++;
    if (item.type !== "message") continue;
    for (const c of item.content ?? []) {
      if (c.type !== "output_text") continue;
      if (c.text) parts.push(c.text);
      for (const a of c.annotations ?? []) {
        if (a.type === "url_citation" && a.url && !citations.includes(a.url)) citations.push(a.url);
      }
    }
  }
  return { text: parts.join("\n").trim(), citations, searches };
}

export function createOpenAiAdapter(opts: OpenAiOptions = openAiOptionsFromEnv()): ProviderAdapter {
  const model = opts.model || "gpt-4.1-mini";
  const fetchImpl = opts.fetchImpl ?? fetch;
  const method = "OpenAI Responses API with web search";
  return {
    key: "openai",
    name: "ChatGPT (via API with web search)",
    method,
    isConfigured: () => Boolean(opts.apiKey),
    async observe(question: string, intent: PromptIntent): Promise<RawObservation> {
      if (!opts.apiKey) throw new ProviderError("OPENAI_API_KEY is not set");
      const tool: Record<string, unknown> = { type: "web_search" };
      if (opts.location && (opts.location.city || opts.location.region)) {
        tool.user_location = { type: "approximate", country: opts.location.country ?? "US", ...opts.location };
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 90_000);
      let res: Response;
      try {
        res = await fetchImpl(opts.endpoint ?? DEFAULT_ENDPOINT, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${opts.apiKey}` },
          // The question is sent exactly as a customer would type it: no hints about the business.
          body: JSON.stringify({ model, tools: [tool], input: question }),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
      const body = (await res.json().catch(() => ({}))) as ResponsesPayload;
      if (!res.ok) throw new ProviderError(`OpenAI returned ${res.status}: ${body.error?.message ?? "no message"}`, res.status);

      const { text, citations, searches } = parseResponses(body);
      const tin = body.usage?.input_tokens ?? 0;
      const tout = body.usage?.output_tokens ?? 0;
      const costUsd =
        opts.pricePerMTokIn !== undefined && opts.pricePerMTokOut !== undefined
          ? (tin * opts.pricePerMTokIn + tout * opts.pricePerMTokOut) / 1_000_000 + searches * (opts.pricePerSearch ?? 0)
          : null;
      return {
        provider: "openai",
        method,
        model: body.model ?? model,
        question,
        intent,
        observedAt: new Date().toISOString(),
        answerText: text,
        citations,
        costUsd,
      };
    },
  };
}

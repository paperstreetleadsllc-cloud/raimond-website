import { describe, expect, it, vi } from "vitest";
import { createOpenAiAdapter, parseResponses } from "@/lib/visibility/providers/openai";
import { renderRunMarkdown, runVisibilityCheck, tallyCompetitors } from "@/lib/visibility/run";
import { analyzeObservation } from "@/lib/visibility/detect";
import type { ProviderAdapter } from "@/lib/visibility/types";

const business = {
  name: "Treasure Island Transportation Systems",
  siteUrl: "https://treasureislandsys.com",
  aliases: ["Treasure Island Transport"],
};

const answer = `Here are some options near Madeira Beach:

1. **AmeriFreight Auto Transport** - large broker with snowbird routes
2. **Treasure Island Transport** - local, family-run, ships cars and golf carts
3. **Montway Auto Transport**: nationwide coverage`;

function payload(text: string, urls: string[]) {
  return {
    model: "gpt-test",
    output: [
      { type: "web_search_call" },
      { type: "message", content: [{ type: "output_text", text, annotations: urls.map((url) => ({ type: "url_citation", url })) }] },
    ],
    usage: { input_tokens: 2000, output_tokens: 500 },
  };
}

const okFetch = (body: unknown, status = 200) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;

describe("OpenAI provider", () => {
  it("parses text, ordered unique citations and search count", () => {
    const p = parseResponses(payload(answer, ["https://a.com/1", "https://treasureislandsys.com/", "https://a.com/1"]));
    expect(p.citations).toEqual(["https://a.com/1", "https://treasureislandsys.com/"]);
    expect(p.searches).toBe(1);
    expect(p.text).toContain("AmeriFreight");
  });

  it("is not configured without a key and never calls out", async () => {
    const f = okFetch({});
    const a = createOpenAiAdapter({ fetchImpl: f });
    expect(a.isConfigured()).toBe(false);
    await expect(a.observe("q?", "local")).rejects.toThrow(/OPENAI_API_KEY/);
    expect(f).not.toHaveBeenCalled();
  });

  it("sends only the customer's question, with web search and location, and estimates cost", async () => {
    const f = okFetch(payload(answer, ["https://treasureislandsys.com/"]));
    const a = createOpenAiAdapter({
      apiKey: "sk-test", model: "m", fetchImpl: f, location: { city: "Madeira Beach", region: "Florida" },
      pricePerMTokIn: 1, pricePerMTokOut: 4, pricePerSearch: 0.01,
    });
    const obs = await a.observe("Best car shipping in Madeira Beach?", "local");
    const [, init] = (f as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0];
    const sent = JSON.parse(init.body as string);
    expect(sent.input).toBe("Best car shipping in Madeira Beach?");
    expect(JSON.stringify(sent)).not.toMatch(/treasure/i);
    expect(sent.tools[0]).toMatchObject({ type: "web_search", user_location: { type: "approximate", city: "Madeira Beach", country: "US" } });
    expect(obs.model).toBe("gpt-test");
    expect(obs.costUsd).toBeCloseTo(0.002 + 0.002 + 0.01, 6);
  });

  it("leaves cost null when token prices are unknown, and surfaces API errors", async () => {
    const a = createOpenAiAdapter({ apiKey: "k", fetchImpl: okFetch(payload(answer, [])) });
    expect((await a.observe("q?", "local")).costUsd).toBeNull();
    const bad = createOpenAiAdapter({ apiKey: "k", fetchImpl: okFetch({ error: { message: "quota" } }, 429) });
    await expect(bad.observe("q?", "local")).rejects.toThrow(/429.*quota/);
  });
});

describe("aliases", () => {
  it("counts a short-name mention as the business, not a competitor", () => {
    const a = analyzeObservation({ intent: "local", answerText: answer, citations: [] }, business);
    expect(a).toMatchObject({ mentioned: true, recommended: true });
    expect(a.namedCompetitors).toEqual(["AmeriFreight Auto Transport", "Montway Auto Transport"]);
  });
});

describe("visibility run", () => {
  const fake = (answers: string[], fail = -1): ProviderAdapter => {
    let i = 0;
    return {
      key: "fake", name: "Fake", method: "test", isConfigured: () => true,
      observe: async (question, intent) => {
        const n = i++;
        if (n === fail) throw new Error("boom");
        return { provider: "fake", method: "test", model: "x", question, intent, observedAt: new Date(0).toISOString(), answerText: answers[n % answers.length], citations: [], costUsd: 0.01 };
      },
    };
  };
  const qs = [1, 2, 3, 4].map((n) => ({ question: `Question ${n}?`, intent: "local" as const }));
  const other = "1. **AmeriFreight Auto Transport** - broker\n2. **Sherpa Auto Transport** - broker";

  it("respects the call cap, records failures, and tallies competitors", async () => {
    const run = await runVisibilityCheck(business, qs, [fake([answer, other], 1)], { maxCalls: 3 });
    expect(run.observations).toHaveLength(2);
    expect(run.failures).toEqual([{ provider: "fake", question: "Question 2?", error: "boom" }]);
    expect(run.skipped).toBe(1);
    expect(run.competitors[0]).toEqual({ name: "AmeriFreight Auto Transport", timesNamed: 2 });
    expect(run.totalCostUsd).toBeCloseTo(0.02);
    const md = renderRunMarkdown(run);
    expect(md).toContain("Who AI recommends instead");
    expect(md).toContain("AmeriFreight Auto Transport: named in 2 answers");
    expect(md).toContain("skipped because the call cap");
  });

  it("makes no calls when no provider is configured", async () => {
    const off: ProviderAdapter = { ...fake([answer]), isConfigured: () => false, observe: vi.fn() };
    const run = await runVisibilityCheck(business, qs, [off], { maxCalls: 10 });
    expect(off.observe).not.toHaveBeenCalled();
    expect(run.summaries).toEqual([]);
    expect(tallyCompetitors([])).toEqual([]);
  });
});

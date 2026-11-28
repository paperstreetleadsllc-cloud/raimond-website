import type { SearchPrompt } from "../audit/types";
import { analyzeObservation, summarize } from "./detect";
import type { ObservationAnalysis, ProviderAdapter, RawObservation, VisibilitySummary } from "./types";

export interface BusinessIdentity {
  name: string;
  siteUrl: string;
  aliases?: string[];
}

export type AnalyzedObservation = RawObservation & { analysis: ObservationAnalysis };

export interface FailedQuestion {
  provider: string;
  question: string;
  error: string;
}

export interface CompetitorTally {
  name: string;
  /** Number of answers that named this business as an option. */
  timesNamed: number;
}

export interface VisibilityRun {
  business: BusinessIdentity;
  startedAt: string;
  finishedAt: string;
  observations: AnalyzedObservation[];
  failures: FailedQuestion[];
  /** Questions skipped because the call cap was reached. */
  skipped: number;
  summaries: VisibilitySummary[];
  competitors: CompetitorTally[];
  totalCostUsd: number | null;
}

export interface RunOptions {
  /** Hard ceiling on paid calls in one run, across all providers. Required so spend is always bounded. */
  maxCalls: number;
  onProgress?: (done: number, total: number, question: string) => void;
}

/** Counts how often each other business is named, merging spelling variants by normalized key. */
export function tallyCompetitors(observations: AnalyzedObservation[]): CompetitorTally[] {
  const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\b(llc|inc|co|corp|company)\b/g, "").trim();
  const counts = new Map<string, { name: string; n: number }>();
  for (const o of observations) {
    for (const name of new Set(o.analysis.namedCompetitors.map(key))) {
      const display = o.analysis.namedCompetitors.find((c) => key(c) === name) ?? name;
      const cur = counts.get(name);
      counts.set(name, { name: cur?.name ?? display, n: (cur?.n ?? 0) + 1 });
    }
  }
  return [...counts.values()].sort((a, b) => b.n - a.n || a.name.localeCompare(b.name)).map((c) => ({ name: c.name, timesNamed: c.n }));
}

/**
 * Asks every configured provider every question, one call at a time, and
 * analyzes each answer. A failed question is recorded and the run continues.
 */
export async function runVisibilityCheck(
  business: BusinessIdentity,
  prompts: SearchPrompt[],
  providers: ProviderAdapter[],
  opts: RunOptions,
): Promise<VisibilityRun> {
  const active = providers.filter((p) => p.isConfigured());
  const jobs = active.flatMap((p) => prompts.map((q) => ({ p, q })));
  const startedAt = new Date().toISOString();
  const observations: AnalyzedObservation[] = [];
  const failures: FailedQuestion[] = [];
  let calls = 0;

  for (const { p, q } of jobs) {
    if (calls >= opts.maxCalls) break;
    calls++;
    opts.onProgress?.(calls, Math.min(jobs.length, opts.maxCalls), q.question);
    try {
      const obs = await p.observe(q.question, q.intent);
      observations.push({ ...obs, analysis: analyzeObservation(obs, business) });
    } catch (err) {
      failures.push({ provider: p.key, question: q.question, error: err instanceof Error ? err.message : String(err) });
    }
  }

  const costs = observations.map((o) => o.costUsd);
  return {
    business,
    startedAt,
    finishedAt: new Date().toISOString(),
    observations,
    failures,
    skipped: Math.max(0, jobs.length - calls),
    summaries: summarize(observations),
    competitors: tallyCompetitors(observations),
    totalCostUsd: costs.length && costs.every((c) => c !== null) ? costs.reduce((a, c) => a + (c as number), 0) : null,
  };
}

const pct = (r: number | null) => (r === null ? "not measured" : `${Math.round(r * 100)}%`);

/** Plain-language Markdown report, suitable for sending to the business owner. */
export function renderRunMarkdown(run: VisibilityRun): string {
  const b = run.business;
  const lines: string[] = [];
  lines.push(`# AI visibility baseline: ${b.name}`, "");
  lines.push(`Checked ${run.startedAt.slice(0, 10)} · ${run.observations.length} questions answered`);
  for (const o of run.observations.slice(0, 1)) lines.push(`How: ${o.method} (${o.model}). API answers can differ from what a person sees in the app.`);
  lines.push("");
  lines.push("## Summary", "");
  for (const s of run.summaries) {
    lines.push(`- **${s.provider}**: mentioned in ${pct(s.mentionRate)}, recommended in ${pct(s.recommendationRate)}, site cited in ${pct(s.citationRate)} of ${s.promptsTested} answers`);
  }
  if (!run.summaries.length) lines.push("- No answers were recorded.");
  lines.push("");
  lines.push("## Who AI recommends instead", "");
  if (run.competitors.length) {
    for (const c of run.competitors.slice(0, 10)) lines.push(`- ${c.name}: named in ${c.timesNamed} answer${c.timesNamed === 1 ? "" : "s"}`);
  } else lines.push("- No other businesses were named as options.");
  lines.push("");
  lines.push("## Question by question", "");
  lines.push("| Question | Mentioned | Recommended | Site cited | Named instead |", "|---|---|---|---|---|");
  for (const o of run.observations) {
    const a = o.analysis;
    const yn = (v: boolean) => (v ? "Yes" : "No");
    lines.push(`| ${o.question.replace(/\|/g, "/")} | ${yn(a.mentioned)} | ${yn(a.recommended)} | ${yn(a.cited)} | ${a.namedCompetitors.slice(0, 3).join(", ").replace(/\|/g, "/") || "—"} |`);
  }
  if (run.failures.length) {
    lines.push("", "## Questions that failed", "");
    for (const f of run.failures) lines.push(`- ${f.question}: ${f.error}`);
  }
  if (run.skipped) lines.push("", `${run.skipped} question(s) were skipped because the call cap was reached.`);
  lines.push("", `Estimated API cost: ${run.totalCostUsd === null ? "not calculated (set token prices to estimate)" : `$${run.totalCostUsd.toFixed(2)}`}`);
  return lines.join("\n") + "\n";
}

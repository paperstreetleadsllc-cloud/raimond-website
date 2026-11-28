/**
 * Asks AI providers a business's customer questions and reports who gets recommended.
 *   npm run visibility -- pilots/treasure-island.json [--max-calls 20] [--dry-run]
 *
 * Needs OPENAI_API_KEY in the environment (or .env.local). Each question is one
 * paid call; --max-calls is a hard ceiling (default 20). Results are written to
 * .data/visibility/<slug>-<date>.json and .md.
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { createOpenAiAdapter, openAiOptionsFromEnv } from "../src/lib/visibility/providers/openai";
import { renderRunMarkdown, runVisibilityCheck } from "../src/lib/visibility/run";

const Config = z.object({
  business: z.object({ name: z.string().min(2), siteUrl: z.string().url(), aliases: z.array(z.string()).optional() }),
  location: z.object({ city: z.string().optional(), region: z.string().optional(), country: z.string().optional() }).optional(),
  prompts: z
    .array(z.object({ question: z.string().min(5), intent: z.enum(["informational", "comparison", "commercial", "local", "urgent"]) }))
    .min(1),
});

function loadDotEnv(file: string) {
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

async function main() {
  const args = process.argv.slice(2);
  const file = args.find((a) => !a.startsWith("--"));
  const capIdx = args.indexOf("--max-calls");
  const maxCalls = capIdx >= 0 ? Number(args[capIdx + 1]) : 20;
  const dryRun = args.includes("--dry-run");
  if (!file || !Number.isInteger(maxCalls) || maxCalls < 1) {
    console.error("Usage: npm run visibility -- <config.json> [--max-calls N] [--dry-run]");
    process.exit(2);
  }
  loadDotEnv(".env.local");
  const cfg = Config.parse(JSON.parse(readFileSync(file, "utf8")));
  const adapter = createOpenAiAdapter({ ...openAiOptionsFromEnv(), location: cfg.location });

  console.log(`\n${cfg.business.name}: ${cfg.prompts.length} questions, cap ${maxCalls} calls`);
  if (dryRun) {
    cfg.prompts.forEach((p, i) => console.log(`  ${i + 1}. [${p.intent}] ${p.question}`));
    console.log("\nDry run: no calls made.\n");
    return;
  }
  if (!adapter.isConfigured()) {
    console.error("OPENAI_API_KEY is not set. Add it to .env.local or the environment.");
    process.exit(1);
  }

  const run = await runVisibilityCheck(cfg.business, cfg.prompts, [adapter], {
    maxCalls,
    onProgress: (d, t, q) => console.log(`  [${d}/${t}] ${q}`),
  });

  const outDir = path.join(".data", "visibility");
  mkdirSync(outDir, { recursive: true });
  const slug = path.basename(file, ".json");
  const base = path.join(outDir, `${slug}-${run.startedAt.slice(0, 10)}`);
  writeFileSync(`${base}.json`, JSON.stringify(run, null, 2));
  const md = renderRunMarkdown(run);
  writeFileSync(`${base}.md`, md);
  console.log(`\n${md}\nSaved ${base}.json and ${base}.md\n`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});

/** 
 * Eval harness: runs evals/cases.yaml through the agent (or heuristics when offline).
 * Usage: npm run eval
 *
 * Modes:
 *   EVAL_MODE=heuristic  — scenario-only diagnostics; does NOT verify agent behavior
 *   EVAL_MODE=live       — full OpenAI tool loop (requires OPENAI_API_KEY)
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { openMemoryDb, closeDb } from "../src/db/client.js";
import { setDefaultTenant, runWithTenantAsync } from "../src/lib/tenant.js";
import { runTurn, type ChatMessage } from "../src/agent/runtime.js";
import { loadBusiness } from "../src/services/business.js";

type EvalCase = {
  id: string;
  caller: string;
  after_hours?: boolean;
  expect: {
    tools?: string[];
    tools_include?: string[];
    outcome?: string;
    must_say_contains?: string | string[];
    must_not_say?: string[];
  };
};

type Rubric = {
  id: string;
  pass: boolean;
  reasons: string[];
  reply?: string;
  tools?: string[];
};

function loadCases(): EvalCase[] {
  const p = path.resolve(process.cwd(), "evals/cases.yaml");
  const raw = readFileSync(p, "utf8");
  return parseYaml(raw) as EvalCase[];
}

function containsAny(text: string, needles: string | string[] | undefined): boolean {
  if (!needles) return true;
  const list = Array.isArray(needles) ? needles : [needles];
  const lower = text.toLowerCase();
  return list.some((n) => lower.includes(n.toLowerCase()));
}

function containsNone(text: string, needles: string[] | undefined): boolean {
  if (!needles?.length) return true;
  const lower = text.toLowerCase();
  return needles.every((n) => !lower.includes(n.toLowerCase()));
}

/**
 * Heuristic mode cannot execute the agent or verify its reply/tool behavior.
 * Keep scenario diagnostics, but never manufacture a reply or label a case PASS.
 */
function heuristicScore(c: EvalCase): Rubric {
  return {
    id: c.id,
    pass: false,
    reasons: [
      "NOT VERIFIED: heuristic mode does not run the agent or validate its response.",
      ...(c.expect.tools || c.expect.tools_include
        ? ["Tool expectations require live mode."]
        : []),
      ...(c.expect.must_say_contains
        ? ["Required response phrases require live mode."]
        : []),
      ...(c.expect.must_not_say?.length
        ? ["Forbidden response phrases require live mode."]
        : []),
      ...(c.expect.outcome
        ? [`Expected outcome “${c.expect.outcome}” requires live mode.`]
        : []),
    ],
  };
}

async function liveScore(c: EvalCase): Promise<Rubric> {
  const history: ChatMessage[] = [];
  const result = await runTurn(history, c.caller);
  const reasons: string[] = [];
  let pass = true;

  const toolsUsed = result.toolTrace.map((t) => t.name);

  if (c.expect.tools) {
    for (const t of c.expect.tools) {
      if (!toolsUsed.includes(t)) {
        pass = false;
        reasons.push(`missing tool: ${t}`);
      }
    }
  }
  if (c.expect.tools_include) {
    for (const t of c.expect.tools_include) {
      if (!toolsUsed.includes(t)) {
        pass = false;
        reasons.push(`missing included tool: ${t}`);
      }
    }
  }
  if (c.expect.must_say_contains) {
    if (!containsAny(result.assistantText, c.expect.must_say_contains)) {
      pass = false;
      reasons.push(`reply missing required phrase: ${JSON.stringify(c.expect.must_say_contains)}`);
    }
  }
  if (c.expect.must_not_say) {
    if (!containsNone(result.assistantText, c.expect.must_not_say)) {
      pass = false;
      reasons.push("reply contained forbidden phrase");
    }
  }
  if (c.expect.outcome === "emergency") {
    const ok =
      containsAny(result.assistantText, ["emergency", "911", "call emergency"]) ||
      toolsUsed.includes("transfer_call") ||
      toolsUsed.includes("end_call");
    if (!ok) {
      pass = false;
      reasons.push("emergency outcome not reflected in reply or tools");
    }
  }

  if (pass) reasons.push("all checks passed");

  return {
    id: c.id,
    pass,
    reasons,
    reply: result.assistantText,
    tools: toolsUsed,
  };
}

async function main() {
  process.env.OPENAI_API_KEY =
    process.env.OPENAI_API_KEY || "eval-placeholder-key";
  process.env.NODE_ENV = process.env.NODE_ENV || "test";

  const mode =
    process.env.EVAL_MODE ||
    (process.env.OPENAI_API_KEY &&
    process.env.OPENAI_API_KEY !== "eval-placeholder-key"
      ? "live"
      : "heuristic");

  setDefaultTenant(process.env.TENANT_ID || "northline");
  openMemoryDb();

  const cases = loadCases();
  const results: Rubric[] = [];

  console.log(`AEGIS eval — mode=${mode} cases=${cases.length}\n`);

  for (const c of cases) {
    const rubric =
      mode === "live"
        ? await runWithTenantAsync("northline", () => liveScore(c))
        : heuristicScore(c);
    results.push(rubric);
    const mark =
      mode !== "live" ? "NOT VERIFIED" : rubric.pass ? "PASS" : "FAIL";
    console.log(`[${mark}] ${rubric.id}`);
    for (const r of rubric.reasons) console.log(`       - ${r}`);
    if (rubric.tools?.length) console.log(`       tools: ${rubric.tools.join(", ")}`);
  }

  const failed = mode === "live" ? results.filter((r) => !r.pass).length : 0;
  const passed = mode === "live" ? results.length - failed : 0;
  closeDb();

  if (mode === "live") {
    console.log(`\nLive summary: ${passed}/${results.length} passed`);
    process.exit(failed > 0 ? 1 : 0);
  } else {
    console.log(
      `\nHeuristic summary: 0/${results.length} behavior checks verified. ${results.length} scenarios inspected; run EVAL_MODE=live to validate agent responses and tools.`
    );
    process.exit(0);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

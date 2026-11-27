/**
 * Interactive text chat with AEGIS (stand-in for voice).
 * Usage: npm run chat
 */
import * as readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { getEnv } from "../config/env.js";
import { getDb } from "../db/client.js";
import { composePrompts } from "../lib/compose-prompts.js";
import { runSessionTurn, resetSession } from "../agent/runtime.js";
import { loadBusiness } from "../services/business.js";

async function main() {
  getEnv();
  getDb();
  const prompt = await composePrompts();
  const business = loadBusiness();

  console.log(`System prompt ready (${prompt.length} chars).`);
  console.log("AEGIS chat — /reset clears session, /quit exits.\n");
  console.log(`Avery: ${business.business.greeting}\n`);

  const rl = readline.createInterface({ input, output });
  const sessionId = `cli_${Date.now()}`;

  while (true) {
    const line = (await rl.question("You: ")).trim();
    if (!line) continue;
    if (line === "/quit" || line === "/exit") break;
    if (line === "/reset") {
      resetSession(sessionId);
      console.log("(session cleared)\n");
      continue;
    }

    try {
      const result = await runSessionTurn(sessionId, line);
      if (result.toolTrace.length) {
        console.log(
          `  [tools: ${result.toolTrace.map((t) => t.name).join(", ")}]`
        );
      }
      console.log(`Avery: ${result.assistantText}\n`);
      if (result.ended) {
        if (result.transfer) {
          console.log(
            `(transfer → ${result.transfer.staff_name ?? result.transfer.staff_id})`
          );
        } else {
          console.log("(call ended)");
        }
        break;
      }
    } catch (err) {
      console.error("Error:", err instanceof Error ? err.message : err);
    }
  }

  rl.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

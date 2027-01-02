/**
 * Agent runtime: composed prompts + OpenAI tool loop + durable sessions.
 */
import OpenAI from "openai";
import { composePrompts } from "../lib/compose-prompts.js";
import { allToolDefinitions as toolDefinitions } from "../tools/schemas.js";
import { handleTool, type ToolContext } from "../tools/handler.js";
import { getTenantId } from "../lib/tenant.js";
import { getEnv } from "../config/env.js";
import { loadBusiness } from "../services/business.js";
import { getSession, saveSession, deleteSession } from "../db/sessions.js";
import { logger } from "../lib/logger.js";
import { withDistributedLock } from "../db/distributed-locks.js";

export type ChatMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_call_id?: string;
  tool_calls?: OpenAI.Chat.Completions.ChatCompletionMessageToolCall[];
  name?: string;
};

export type ToolTraceItem = {
  name: string;
  args: unknown;
  result: unknown;
};

export type TurnResult = {
  assistantText: string;
  messages: ChatMessage[];
  toolTrace: ToolTraceItem[];
  ended: boolean;
  transfer?: { staff_id: string; staff_name?: string; summary: string };
};

const cachedSystems = new Map<string, { prompt: string; cachedAt: number }>();
const SYSTEM_TTL_MS = 60_000;

export async function getSystemPrompt(force = false): Promise<string> {
  const tenantId = getTenantId();
  const now = Date.now();
  const cached = cachedSystems.get(tenantId);
  if (!force && cached && now - cached.cachedAt < SYSTEM_TTL_MS) {
    return cached.prompt;
  }
  const prompt = await composePrompts({ writeDist: false });
  cachedSystems.set(tenantId, { prompt, cachedAt: now });
  return prompt;
}

export async function buildAgentConfig() {
  const system = await getSystemPrompt();
  const business = loadBusiness();
  const env = getEnv();
  return {
    system,
    model: env.LLM_MODEL,
    temperature: env.OPENAI_TEMPERATURE,
    maxOutputTokens: env.OPENAI_MAX_TOKENS,
    tools: toolDefinitions,
    business,
  };
}

function getClient(): OpenAI {
  const env = getEnv();
  return new OpenAI({ apiKey: "ollama", baseURL: env.LLM_BASE_URL });
}

function toOpenAIMessages(
  system: string,
  history: ChatMessage[]
): OpenAI.Chat.Completions.ChatCompletionMessageParam[] {
  const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
    { role: "system", content: system },
  ];

  for (const m of history) {
    if (m.role === "system") continue;
    if (m.role === "tool") {
      messages.push({
        role: "tool",
        content: m.content ?? "",
        tool_call_id: m.tool_call_id!,
      });
      continue;
    }
    if (m.role === "assistant" && m.tool_calls?.length) {
      messages.push({
        role: "assistant",
        content: m.content,
        tool_calls: m.tool_calls,
      });
      continue;
    }
    messages.push({
      role: m.role as "user" | "assistant",
      content: m.content ?? "",
    });
  }

  return messages;
}

export async function runTurn(
  history: ChatMessage[],
  userText: string,
  context: ToolContext = {}
): Promise<TurnResult> {
  const env = getEnv();
  const client = getClient();
  const system = await getSystemPrompt();
  const messages = toOpenAIMessages(system, history);
  messages.push({ role: "user", content: userText });

  const toolTrace: ToolTraceItem[] = [];
  let ended = false;
  let transfer: TurnResult["transfer"];
  let assistantText = "";
  const outHistory: ChatMessage[] = [
    ...history,
    { role: "user", content: userText },
  ];

  for (let step = 0; step < 8; step++) {
    const completion = await client.chat.completions.create({
      model: env.LLM_MODEL,
      temperature: env.OPENAI_TEMPERATURE,
      max_tokens: env.OPENAI_MAX_TOKENS,
      tools: [...toolDefinitions],
      messages,
    });

    const msg = completion.choices[0]?.message;
    if (!msg) {
      logger.error("empty model response");
      assistantText = "I'm having trouble for a moment. May I take a message?";
      outHistory.push({ role: "assistant", content: assistantText });
      break;
    }

    if (msg.tool_calls && msg.tool_calls.length > 0) {
      // This agent registers function tools only. Never execute or persist an
      // unexpected custom tool call as though it were a function invocation.
      const functionCalls = msg.tool_calls.filter((tc) => tc.type === "function");
      if (functionCalls.length !== msg.tool_calls.length) {
        logger.error("model returned an unsupported custom tool call");
        assistantText = "I'm having trouble processing that request. May I take a message?";
        outHistory.push({ role: "assistant", content: assistantText });
        break;
      }

      outHistory.push({
        role: "assistant",
        content: msg.content,
        tool_calls: functionCalls,
      });
      messages.push({
        role: "assistant",
        content: msg.content,
        tool_calls: functionCalls,
      });

      for (const tc of functionCalls) {
        const name = tc.function.name;
        let args: unknown = {};
        try {
          args = JSON.parse(tc.function.arguments || "{}");
        } catch {
          args = {};
        }

        const result = await handleTool(name, args, context);
        toolTrace.push({ name, args, result });

        if (name === "end_call") ended = true;
        if (name === "transfer_call" && result && typeof result === "object") {
          const r = result as {
            ok?: boolean;
            staff_id?: string;
            staff_name?: string;
            summary?: string;
          };
          if (r.ok) {
            ended = true;
            transfer = {
              staff_id: r.staff_id ?? "",
              staff_name: r.staff_name,
              summary: r.summary ?? "",
            };
          }
        }

        const resultStr = JSON.stringify(result);
        outHistory.push({
          role: "tool",
          content: resultStr,
          tool_call_id: tc.id,
          name,
        });
        messages.push({
          role: "tool",
          content: resultStr,
          tool_call_id: tc.id,
        });
        if (ended) break;
      }
      if (ended) break;
      continue;
    }

    assistantText = (msg.content ?? "").trim();
    outHistory.push({ role: "assistant", content: assistantText });
    break;
  }

  if (!assistantText && ended) {
    assistantText = "Thank you for calling. Goodbye.";
    outHistory.push({ role: "assistant", content: assistantText });
  } else if (!assistantText) {
    assistantText = "One moment — how else can I help?";
    outHistory.push({ role: "assistant", content: assistantText });
  }

  return { assistantText, messages: outHistory, toolTrace, ended, transfer };
}

const sessionLocks = new Map<string, Promise<void>>();

export async function runSessionTurn(
  sessionId: string,
  userText: string,
  context: ToolContext = {}
): Promise<TurnResult> {
  // Namespace persisted IDs by tenant because the current schema has a
  // globally unique session primary key.
  const storageId = `${getTenantId()}:${sessionId}`;
  const previous = sessionLocks.get(storageId) || Promise.resolve();
  let release!: () => void;
  const lock = new Promise<void>((resolve) => { release = resolve; });
  sessionLocks.set(storageId, lock);
  await previous;
  try {
    const locked = await withDistributedLock(
      `session:${sessionId}`,
      async () => {
        const existing = getSession(storageId);
        const prior = (existing?.messages as ChatMessage[]) ?? [];
        const result = await runTurn(prior, userText, context);
        saveSession(storageId, result.messages, {
          last_tool_count: result.toolTrace.length,
          ended: result.ended,
        });
        return result;
      },
      { waitMs: 120_000, leaseMs: 300_000, heartbeatMs: 30_000 }
    );
    if (!locked.acquired || !locked.value) throw new Error("session_busy");
    return locked.value;
  } finally {
    if (sessionLocks.get(storageId) === lock) sessionLocks.delete(storageId);
    release();
  }
}

export function resetSession(sessionId: string): void {
  deleteSession(`${getTenantId()}:${sessionId}`);
}

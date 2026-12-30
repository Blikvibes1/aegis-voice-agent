import { strict as assert } from "node:assert";
import { Hono } from "hono";
import { resetEnvCache } from "../src/config/env.js";
import { elevenLabsLlmProxy } from "../src/webhooks/elevenlabs-llm.js";

const keys = ["NODE_ENV", "LLM_PROVIDER", "LLM_MODEL", "LLM_BASE_URL", "ELEVENLABS_LLM_API_KEY"];
const originalEnv = new Map(keys.map((key) => [key, process.env[key]]));
const originalFetch = globalThis.fetch;
const secret = "test-elevenlabs-gateway-secret-0123456789";
for (const key of keys) delete process.env[key];
process.env.NODE_ENV = "test";
process.env.LLM_PROVIDER = "ollama";
process.env.LLM_MODEL = "qwen2.5:7b";
process.env.LLM_BASE_URL = "http://127.0.0.1:11434/v1";
process.env.ELEVENLABS_LLM_API_KEY = secret;
resetEnvCache();

let forwardedUrl = "";
let forwardedBody: Record<string, unknown> | undefined;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  forwardedUrl = String(input);
  forwardedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
  return new Response('data: {"choices":[]}\n\n', {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}) as typeof fetch;

try {
  const app = new Hono();
  app.post("/llm", elevenLabsLlmProxy);
  const payload = { model: "qwen2.5:7b", messages: [{ role: "user", content: "hello" }], stream: false, max_tokens: 5000, max_completion_tokens: 5000, elevenlabs_extra_body: { trace_id: "not-forwarded" }, user_id: "caller-123" };

  const denied = await app.request("/llm", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  assert.equal(denied.status, 401);

  const wrongModel = await app.request("/llm", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + secret },
    body: JSON.stringify({ ...payload, model: "paid-hosted-model" }),
  });
  assert.equal(wrongModel.status, 400);

  const accepted = await app.request("/llm", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + secret },
    body: JSON.stringify(payload),
  });
  assert.equal(accepted.status, 200);
  assert.match(accepted.headers.get("content-type") || "", /text\/event-stream/);
  assert.equal(forwardedUrl, "http://127.0.0.1:11434/v1/chat/completions");
  assert.equal(forwardedBody?.model, "qwen2.5:7b");
  assert.equal(forwardedBody?.stream, true, "ElevenLabs custom LLM responses must stream as SSE");
  assert.equal(forwardedBody?.max_tokens, 220, "the gateway must enforce the configured output-token ceiling");
  assert.equal(forwardedBody?.max_completion_tokens, 220, "the alternate output-token field must also be bounded");
  assert.equal(forwardedBody?.elevenlabs_extra_body, undefined, "ElevenLabs metadata must not be sent to Ollama");
  assert.equal(forwardedBody?.user, "caller-123");
  assert.equal(forwardedBody?.user_id, undefined);
  assert.equal(await accepted.text(), 'data: {"choices":[]}\n\n');
} finally {
  globalThis.fetch = originalFetch;
  for (const [key, value] of originalEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetEnvCache();
}

console.log("elevenlabs-llm.test.ts passed");

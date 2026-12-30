import { strict as assert } from "node:assert";
import { getEnv, resetEnvCache } from "../src/config/env.js";

const keys = ["LLM_PROVIDER", "LLM_MODEL", "LLM_BASE_URL", "LLM_API_KEY", "OPENAI_API_KEY", "NODE_ENV"];
const original = new Map(keys.map((key) => [key, process.env[key]]));
for (const key of keys) delete process.env[key];

try {
  const local = getEnv();
  assert.equal(local.LLM_PROVIDER, "ollama");
  assert.equal(local.LLM_MODEL, "qwen2.5:7b");
  assert.equal(local.LLM_BASE_URL, "http://127.0.0.1:11434/v1");
  assert.equal(local.LLM_API_KEY, undefined);

  resetEnvCache();
  process.env.LLM_PROVIDER = "openai-compatible";
  assert.throws(() => getEnv(), /LLM_API_KEY.*required/);

  resetEnvCache();
  process.env.LLM_API_KEY = "test-provider-key";
  const hosted = getEnv();
  assert.equal(hosted.LLM_PROVIDER, "openai-compatible");
  assert.equal(hosted.LLM_API_KEY, "test-provider-key");

  resetEnvCache();
  process.env.LLM_PROVIDER = "ollama";
  process.env.LLM_BASE_URL = "http://user:password@127.0.0.1:11434/v1";
  assert.throws(() => getEnv(), /must not contain embedded credentials/);
} finally {
  for (const [key, value] of original) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetEnvCache();
}

console.log("llm-config.test.ts passed");

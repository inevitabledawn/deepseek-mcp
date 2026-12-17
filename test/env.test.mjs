import assert from "node:assert/strict";
import { test } from "node:test";
import { buildDeepseekEnv } from "../dist/env.js";

const MANAGED = [
  "OPENCODE_API_KEY",
  "DEEPSEEK_API_KEY",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_BEDROCK_BASE_URL",
  "ANTHROPIC_VERTEX_BASE_URL",
  "CLAUDE_CODE_SUBAGENT_MODEL",
  "CLAUDE_CODE_EFFORT_LEVEL",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "OPENCODE_GO_WORKER",
  "PARENT_KEEP_ME",
];

function withEnv(vars, fn) {
  const saved = {};
  for (const k of MANAGED) {
    saved[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
    delete process.env[k];
  }
  Object.assign(process.env, vars);
  try {
    return fn();
  } finally {
    for (const k of MANAGED) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

test("defaults target OpenCode Go with deepseek-v4.1-flash everywhere", () => {
  withEnv({ OPENCODE_API_KEY: "oc_sk_test_key" }, () => {
    const env = buildDeepseekEnv();
    assert.equal(env.ANTHROPIC_BASE_URL, "https://opencode.ai/inference/go/anthropic");
    assert.equal(env.ANTHROPIC_AUTH_TOKEN, "oc_sk_test_key");
    assert.equal(env.ANTHROPIC_MODEL, "deepseek-v4.1-flash");
    assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL, "deepseek-v4.1-flash");
    assert.equal(env.ANTHROPIC_DEFAULT_SONNET_MODEL, "deepseek-v4.1-flash");
    assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, "deepseek-v4.1-flash");
    assert.equal(env.CLAUDE_CODE_SUBAGENT_MODEL, "deepseek-v4.1-flash");
    assert.equal(env.CLAUDE_CODE_EFFORT_LEVEL, "max");
    assert.equal(env.OPENCODE_GO_WORKER, "1");
  });
});

test("key comes only from api_key arg or OPENCODE_API_KEY, never parent Anthropic/DeepSeek tokens", () => {
  withEnv({ ANTHROPIC_AUTH_TOKEN: "parent-anthropic", DEEPSEEK_API_KEY: "sk-deepseek" }, () => {
    assert.throws(() => buildDeepseekEnv(), (err) => {
      assert.match(err.message, /oc_sk_/);
      assert.match(err.message, /OPENCODE_API_KEY/);
      return true;
    });
  });
  withEnv({ DEEPSEEK_API_KEY: "sk-deepseek" }, () => {
    assert.throws(() => buildDeepseekEnv(), /OPENCODE_API_KEY/);
  });
  withEnv({ ANTHROPIC_AUTH_TOKEN: "parent-anthropic" }, () => {
    assert.throws(() => buildDeepseekEnv(), /OPENCODE_API_KEY/);
  });
  withEnv({ OPENCODE_API_KEY: "oc_sk_env", ANTHROPIC_AUTH_TOKEN: "parent-anthropic" }, () => {
    const env = buildDeepseekEnv();
    assert.equal(env.ANTHROPIC_AUTH_TOKEN, "oc_sk_env");
  });
  withEnv({}, () => {
    const env = buildDeepseekEnv({ apiKey: "oc_sk_arg" });
    assert.equal(env.ANTHROPIC_AUTH_TOKEN, "oc_sk_arg");
  });
});

test("strips inherited Anthropic/Claude routing vars and sets OpenCode Go values", () => {
  withEnv(
    {
      OPENCODE_API_KEY: "oc_sk_test_key",
      PARENT_KEEP_ME: "kept",
      ANTHROPIC_API_KEY: "parent-api-key",
      ANTHROPIC_AUTH_TOKEN: "parent-token",
      ANTHROPIC_BASE_URL: "https://api.anthropic.com",
      ANTHROPIC_MODEL: "claude-parent",
      ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus",
      ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "claude-haiku",
      ANTHROPIC_BEDROCK_BASE_URL: "https://bedrock.example",
      ANTHROPIC_VERTEX_BASE_URL: "https://vertex.example",
      CLAUDE_CODE_SUBAGENT_MODEL: "claude-subagent",
      CLAUDE_CODE_EFFORT_LEVEL: "low",
      CLAUDE_CODE_USE_BEDROCK: "1",
      CLAUDE_CODE_USE_VERTEX: "1",
      CLAUDE_CODE_USE_FOUNDRY: "1",
    },
    () => {
      const env = buildDeepseekEnv();
      assert.equal(env.PARENT_KEEP_ME, "kept");
      assert.equal(env.ANTHROPIC_API_KEY, undefined);
      assert.equal(env.ANTHROPIC_BEDROCK_BASE_URL, undefined);
      assert.equal(env.ANTHROPIC_VERTEX_BASE_URL, undefined);
      assert.equal(env.CLAUDE_CODE_USE_BEDROCK, undefined);
      assert.equal(env.CLAUDE_CODE_USE_VERTEX, undefined);
      assert.equal(env.CLAUDE_CODE_USE_FOUNDRY, undefined);
      assert.equal(env.ANTHROPIC_BASE_URL, "https://opencode.ai/inference/go/anthropic");
      assert.equal(env.ANTHROPIC_AUTH_TOKEN, "oc_sk_test_key");
      assert.equal(env.ANTHROPIC_MODEL, "deepseek-v4.1-flash");
      assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL, "deepseek-v4.1-flash");
      assert.equal(env.ANTHROPIC_DEFAULT_SONNET_MODEL, "deepseek-v4.1-flash");
      assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, "deepseek-v4.1-flash");
      assert.equal(env.CLAUDE_CODE_SUBAGENT_MODEL, "deepseek-v4.1-flash");
      assert.equal(env.CLAUDE_CODE_EFFORT_LEVEL, "max");
    }
  );
});

test("parent process.env is untouched", () => {
  withEnv({ OPENCODE_API_KEY: "oc_sk_test_key", ANTHROPIC_API_KEY: "parent-api-key" }, () => {
    const before = { ...process.env };
    const env = buildDeepseekEnv();
    assert.deepEqual({ ...process.env }, before);
    assert.equal(env.ANTHROPIC_AUTH_TOKEN, "oc_sk_test_key");
    assert.notEqual(env, process.env);
  });
});

test("per-call overrides work for model, effort, baseUrl, haiku and subagent", () => {
  withEnv({ OPENCODE_API_KEY: "oc_sk_test_key" }, () => {
    const env = buildDeepseekEnv({
      primaryModel: "deepseek-v4-pro",
      effortLevel: "high",
      baseUrl: "https://example.test/anthropic",
    });
    assert.equal(env.ANTHROPIC_MODEL, "deepseek-v4-pro");
    assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL, "deepseek-v4-pro");
    assert.equal(env.ANTHROPIC_DEFAULT_SONNET_MODEL, "deepseek-v4-pro");
    assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, "deepseek-v4.1-flash");
    assert.equal(env.CLAUDE_CODE_SUBAGENT_MODEL, "deepseek-v4.1-flash");
    assert.equal(env.CLAUDE_CODE_EFFORT_LEVEL, "high");
    assert.equal(env.ANTHROPIC_BASE_URL, "https://example.test/anthropic");
    assert.equal(env.OPENCODE_GO_WORKER, "1");
  });
});

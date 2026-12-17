import assert from "node:assert/strict";
import { test } from "node:test";
import { buildDeepseekEnv, isStrippedEnvKey } from "../dist/env.js";
import { setManagedEnv, snapshotEnv, restoreEnv } from "./helpers.mjs";

function withEnv(vars, fn) {
  const saved = snapshotEnv();
  setManagedEnv(vars);
  try {
    return fn();
  } finally {
    restoreEnv(saved);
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
    assert.equal(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "1");
  });
});

test("key comes only from OPENCODE_API_KEY, never parent Anthropic/DeepSeek tokens or options", () => {
  withEnv({ ANTHROPIC_AUTH_TOKEN: "parent-anthropic", DEEPSEEK_API_KEY: "sk-deepseek" }, () => {
    assert.throws(() => buildDeepseekEnv(), (err) => {
      assert.match(err.message, /oc_sk_/);
      assert.match(err.message, /OPENCODE_API_KEY/);
      return true;
    });
    // A stray apiKey option is ignored: there is no per-call key path.
    assert.throws(() => buildDeepseekEnv({ apiKey: "oc_sk_arg" }), /OPENCODE_API_KEY/);
  });
  withEnv({ DEEPSEEK_API_KEY: "sk-deepseek" }, () => {
    assert.throws(() => buildDeepseekEnv(), /OPENCODE_API_KEY/);
  });
  withEnv({ ANTHROPIC_API_KEY: "parent-api-key" }, () => {
    assert.throws(() => buildDeepseekEnv(), /OPENCODE_API_KEY/);
  });
  withEnv({ OPENCODE_API_KEY: "   " }, () => {
    assert.throws(() => buildDeepseekEnv(), /OPENCODE_API_KEY/);
  });
  withEnv({ OPENCODE_API_KEY: "  oc_sk_trimmed  ", ANTHROPIC_AUTH_TOKEN: "parent-anthropic" }, () => {
    const env = buildDeepseekEnv();
    assert.equal(env.ANTHROPIC_AUTH_TOKEN, "oc_sk_trimmed");
  });
});

test("scrubs credential/routing families from the child env and keeps ordinary vars", () => {
  withEnv(
    {
      OPENCODE_API_KEY: "oc_sk_test_key",
      OPENCODE_GO_WORKER_MODE: "plan",
      OPENCODE_GO_ALLOW_BYPASS: "1",
      OPENCODE_GO_WORKER: "0",
      PARENT_KEEP_ME: "kept",
      ANTHROPIC_API_KEY: "parent-api-key",
      ANTHROPIC_AUTH_TOKEN: "parent-token",
      ANTHROPIC_BASE_URL: "https://api.anthropic.com",
      ANTHROPIC_MODEL: "claude-parent",
      ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus",
      ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "claude-haiku",
      ANTHROPIC_CUSTOM_HEADERS: "x-secret: 1",
      ANTHROPIC_BEDROCK_BASE_URL: "https://bedrock.example",
      ANTHROPIC_VERTEX_BASE_URL: "https://vertex.example",
      CLAUDE_CODE_SUBAGENT_MODEL: "claude-subagent",
      CLAUDE_CODE_EFFORT_LEVEL: "low",
      CLAUDE_CODE_USE_BEDROCK: "1",
      CLAUDE_CODE_USE_VERTEX: "1",
      CLAUDE_CODE_USE_FOUNDRY: "1",
      CLAUDE_CODE_OAUTH_TOKEN: "oauth-parent",
      CLAUDECODE: "1",
      CLAUDECODE_ENTRYPOINT: "cli",
      CLAUDE_PLUGIN_ROOT: "/tmp/plugins",
      CLAUDE_CONFIG_DIR: "/tmp/claude-config",
      OPENAI_API_KEY: "sk-openai",
      DEEPSEEK_API_KEY: "sk-deepseek",
      GEMINI_API_KEY: "gemini-key",
      GOOGLE_APPLICATION_CREDENTIALS: "/tmp/gcp.json",
      GCP_PROJECT: "proj",
      AWS_SECRET_ACCESS_KEY: "aws-secret",
      AZURE_CLIENT_SECRET: "azure-secret",
      VERTEX_PROJECT: "vproj",
      GITHUB_TOKEN: "ghp_x",
      GH_TOKEN: "ghp_y",
      NPM_TOKEN: "npm_x",
      SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
      XDG_CONFIG_HOME: "/tmp/xdg",
      LC_ALL: "C",
      LANG: "en_US.UTF-8",
      TERM: "xterm-256color",
      // lower/mixed-case variants that Windows-style env blocks can carry
      "anthropic_api_key": "lower-anthropic",
      "anthropic_custom_headers": "x-lower: 1",
      "openai_api_key": "lower-openai",
      "github_token": "lower-gh",
      "gh_token": "lower-gh2",
      "npm_token": "lower-npm",
      "openCode_api_key": "lower-opencode",
      "claude_code_use_bedrock": "1",
      "claudecode": "1",
      "google_application_credentials": "/tmp/lower-gcp.json",
      "aws_secret_access_key": "lower-aws",
    },
    () => {
      const env = buildDeepseekEnv();
      assert.equal(env.PARENT_KEEP_ME, "kept");
      assert.equal(env.CLAUDE_CONFIG_DIR, "/tmp/claude-config");
      assert.equal(env.SSH_AUTH_SOCK, "/tmp/ssh-agent.sock");
      assert.equal(env.XDG_CONFIG_HOME, "/tmp/xdg");
      assert.equal(env.LC_ALL, "C");
      assert.equal(env.LANG, "en_US.UTF-8");
      assert.equal(env.TERM, "xterm-256color");
      assert.equal(env.HOME, process.env.HOME);
      assert.equal(env.PATH, process.env.PATH);
      for (const k of [
        "OPENCODE_API_KEY",
        "OPENCODE_GO_WORKER_MODE",
        "OPENCODE_GO_ALLOW_BYPASS",
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_CUSTOM_HEADERS",
        "ANTHROPIC_BEDROCK_BASE_URL",
        "ANTHROPIC_VERTEX_BASE_URL",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "CLAUDE_CODE_USE_BEDROCK",
        "CLAUDE_CODE_USE_VERTEX",
        "CLAUDE_CODE_USE_FOUNDRY",
        "CLAUDECODE",
        "CLAUDECODE_ENTRYPOINT",
        "CLAUDE_PLUGIN_ROOT",
        "OPENAI_API_KEY",
        "DEEPSEEK_API_KEY",
        "GEMINI_API_KEY",
        "GOOGLE_APPLICATION_CREDENTIALS",
        "GCP_PROJECT",
        "AWS_SECRET_ACCESS_KEY",
        "AZURE_CLIENT_SECRET",
        "VERTEX_PROJECT",
        "GITHUB_TOKEN",
        "GH_TOKEN",
        "NPM_TOKEN",
        "anthropic_api_key",
        "anthropic_custom_headers",
        "openai_api_key",
        "github_token",
        "gh_token",
        "npm_token",
        "openCode_api_key",
        "claude_code_use_bedrock",
        "claudecode",
        "google_application_credentials",
        "aws_secret_access_key",
      ]) {
        assert.equal(env[k], undefined, `${k} should not reach the child`);
      }
      // Inherited OPENCODE_GO_WORKER=0 must not leak; child always gets the marker.
      assert.equal(env.OPENCODE_GO_WORKER, "1");
      assert.equal(env.ANTHROPIC_BASE_URL, "https://opencode.ai/inference/go/anthropic");
      assert.equal(env.ANTHROPIC_AUTH_TOKEN, "oc_sk_test_key");
      assert.equal(env.ANTHROPIC_MODEL, "deepseek-v4.1-flash");
      assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL, "deepseek-v4.1-flash");
      assert.equal(env.ANTHROPIC_DEFAULT_SONNET_MODEL, "deepseek-v4.1-flash");
      assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, "deepseek-v4.1-flash");
      assert.equal(env.CLAUDE_CODE_SUBAGENT_MODEL, "deepseek-v4.1-flash");
      assert.equal(env.CLAUDE_CODE_EFFORT_LEVEL, "max");
      assert.equal(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "1");
    }
  );
});

test("isStrippedEnvKey is case-insensitive and honors the CLAUDE_CONFIG_DIR exception", () => {
  assert.equal(isStrippedEnvKey("CLAUDE_CONFIG_DIR"), false);
  assert.equal(isStrippedEnvKey("claude_config_dir"), false);
  assert.equal(isStrippedEnvKey("CLAUDE_CODE_USE_BEDROCK"), true);
  assert.equal(isStrippedEnvKey("claude_code_use_bedrock"), true);
  assert.equal(isStrippedEnvKey("Anthropic_Custom_Headers"), true);
  assert.equal(isStrippedEnvKey("anthropic_custom_headers"), true);
  assert.equal(isStrippedEnvKey("openCode_api_key"), true);
  assert.equal(isStrippedEnvKey("github_token"), true);
  assert.equal(isStrippedEnvKey("GitHub_Token"), true);
  assert.equal(isStrippedEnvKey("Gh_Token"), true);
  assert.equal(isStrippedEnvKey("npm_token"), true);
  assert.equal(isStrippedEnvKey("claude_plugin_root"), true);
  assert.equal(isStrippedEnvKey("CLAUDECODE"), true);
  assert.equal(isStrippedEnvKey("claudecode"), true);
  assert.equal(isStrippedEnvKey("PATH"), false);
  assert.equal(isStrippedEnvKey("path"), false);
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
      haikuModel: "deepseek-v4.1-flash",
      subagentModel: "deepseek-v4-pro",
    });
    assert.equal(env.ANTHROPIC_MODEL, "deepseek-v4-pro");
    assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL, "deepseek-v4-pro");
    assert.equal(env.ANTHROPIC_DEFAULT_SONNET_MODEL, "deepseek-v4-pro");
    assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, "deepseek-v4.1-flash");
    assert.equal(env.CLAUDE_CODE_SUBAGENT_MODEL, "deepseek-v4-pro");
    assert.equal(env.CLAUDE_CODE_EFFORT_LEVEL, "high");
    assert.equal(env.ANTHROPIC_BASE_URL, "https://example.test/anthropic");
    assert.equal(env.OPENCODE_GO_WORKER, "1");
  });
});

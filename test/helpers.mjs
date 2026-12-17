import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// Fake `claude` CLI used by tests. Behavior is selected by substrings in the prompt
// (the last positional arg). Default: prints one stream-json result line with argv/env.
const FAKE_CLAUDE_SOURCE = `#!/usr/bin/env node
const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const prompt = argv[argv.length - 1];
const sessionId = flag("--session-id") ?? flag("--resume") ?? "";
if (prompt.includes("HANG")) {
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: sessionId }) + "\\n");
  setInterval(() => {}, 1000);
} else if (prompt.includes("FAIL")) {
  process.stderr.write("E".repeat(20000));
  process.exit(3);
} else if (prompt.includes("PARTIAL")) {
  process.stdout.write(JSON.stringify({ type: "result", result: "partial-ok", session_id: sessionId, argv }));
  process.exit(0);
} else {
  const env = {};
  for (const k of [
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_MODEL",
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
    "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    "CLAUDE_CODE_SUBAGENT_MODEL",
    "CLAUDE_CODE_EFFORT_LEVEL",
    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
    "OPENCODE_GO_WORKER",
    "OPENCODE_API_KEY",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_CUSTOM_HEADERS",
    "GITHUB_TOKEN",
    "GH_TOKEN",
    "NPM_TOKEN",
    "AWS_SECRET_ACCESS_KEY",
    "CLAUDE_CONFIG_DIR",
    "HOME",
    "PATH",
  ]) {
    env[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : null;
  }
  process.stdout.write(
    JSON.stringify({ type: "result", result: "ok:" + prompt, session_id: sessionId, argv, cwd: process.cwd(), env }) + "\\n"
  );
  process.exit(0);
}
`;

export function makeFakeClaude() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "deepseek-mcp-fake-claude-"));
  const bin = path.join(dir, "claude");
  writeFileSync(bin, FAKE_CLAUDE_SOURCE, { mode: 0o755 });
  chmodSync(bin, 0o755);
  return { dir, bin };
}

export const MANAGED_ENV_KEYS = [
  "OPENCODE_API_KEY",
  "OPENCODE_GO_WORKER_MODE",
  "OPENCODE_GO_ALLOW_BYPASS",
  "OPENCODE_GO_WORKER",
  "DEEPSEEK_API_KEY",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_BEDROCK_BASE_URL",
  "ANTHROPIC_VERTEX_BASE_URL",
  "CLAUDE_CODE_SUBAGENT_MODEL",
  "CLAUDE_CODE_EFFORT_LEVEL",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDECODE",
  "CLAUDECODE_ENTRYPOINT",
  "CLAUDE_PLUGIN_ROOT",
  "CLAUDE_CONFIG_DIR",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GCP_PROJECT",
  "AWS_SECRET_ACCESS_KEY",
  "AZURE_CLIENT_SECRET",
  "VERTEX_PROJECT",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "NPM_TOKEN",
  "SSH_AUTH_SOCK",
  "XDG_CONFIG_HOME",
  "LC_ALL",
  "LANG",
  "TERM",
  "PARENT_KEEP_ME",
];

export function snapshotEnv() {
  const saved = {};
  for (const k of MANAGED_ENV_KEYS) {
    saved[k] = Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined;
  }
  return saved;
}

export function setManagedEnv(vars) {
  for (const k of MANAGED_ENV_KEYS) {
    if (Object.prototype.hasOwnProperty.call(vars, k)) {
      if (vars[k] === undefined) delete process.env[k];
      else process.env[k] = vars[k];
    } else {
      delete process.env[k];
    }
  }
}

export function restoreEnv(saved) {
  for (const k of MANAGED_ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
}

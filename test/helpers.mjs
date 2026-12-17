import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// Fake `claude` CLI used by tests. Behavior is selected by substrings in the prompt
// (the last positional arg). Default: prints one stream-json result line with argv/env.
const FAKE_CLAUDE_SOURCE = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const here = path.dirname(process.argv[1]);
const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const prompt = argv[argv.length - 1];
const sessionId = flag("--session-id") ?? flag("--resume") ?? "";
const out = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

if (prompt.includes("HANG_TREE")) {
  const ready = path.join(here, "ready");
  try {
    fs.rmSync(ready, { force: true });
  } catch {}
  const gcScript =
    "const fs = require('node:fs');" +
    "process.on('SIGTERM', () => {});" +
    "fs.writeFileSync(process.argv[1], 'ready');" +
    "setInterval(() => {}, 1000);";
  const gc = spawn(process.execPath, ["-e", gcScript, ready], { stdio: "ignore" });
  fs.writeFileSync(path.join(here, "grandchild.pid"), String(gc.pid));
  fs.writeFileSync(path.join(here, "hang.pid"), String(process.pid));
  const deadline = Date.now() + 2000;
  while (!fs.existsSync(ready) && Date.now() < deadline) {}
  out({ type: "system", subtype: "init", session_id: sessionId });
  setInterval(() => {}, 1000);
} else if (prompt.includes("HANG")) {
  fs.writeFileSync(path.join(here, "hang.pid"), String(process.pid));
  out({ type: "system", subtype: "init", session_id: sessionId });
  setInterval(() => {}, 1000);
} else if (prompt.includes("FAIL_ID")) {
  process.stderr.write("failed session " + sessionId + "\\n");
  process.exitCode = 3;
} else if (prompt.includes("FAIL")) {
  process.stderr.write("E".repeat(20000));
  process.exitCode = 3;
} else if (prompt.includes("PARTIAL")) {
  process.stdout.write(JSON.stringify({ type: "result", result: "partial-ok", session_id: sessionId, argv }));
} else if (prompt.includes("WEIRD")) {
  process.stdout.write("null\\n");
  process.stdout.write("[]\\n");
  process.stdout.write("\\"primitive\\"\\n");
  process.stdout.write("not json at all\\n");
  out({ type: "assistant", message: { content: [null, { type: "text", text: "ok-part" }, 42] } });
  out({ type: "result", result: "survived", session_id: sessionId });
  out({ type: "system", subtype: "init", session_id: 12345 });
  out({ type: "system", subtype: "init", session_id: "not-a-uuid" });
  out({ type: "assistant", session_id: "22222222-2222-4222-8222-222222222222", message: { content: [] } });
} else if (prompt.includes("HUGE_LINE")) {
  out({ type: "result", result: "A".repeat(4 * 1024 * 1024 + 100), session_id: sessionId });
  out({ type: "assistant", message: { content: [{ type: "text", text: "" }] } });
  out({ type: "result", result: "after-huge", session_id: sessionId });
} else if (prompt.includes("MANY_LINES")) {
  const chunk = "D".repeat(64 * 1024);
  for (let i = 0; i < 100; i++) {
    out({ type: "assistant", message: { content: [{ type: "text", text: chunk }] } });
  }
} else if (prompt.includes("MANY_SMALL")) {
  for (let i = 0; i < 1100; i++) {
    out({ type: "assistant", message: { content: [{ type: "text", text: "x" }] } });
  }
  out({ type: "result", result: "small-done", session_id: sessionId });
} else if (prompt.includes("SPOOF")) {
  const m = prompt.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  const victim = m ? m[0] : "00000000-0000-4000-8000-000000000000";
  out({ type: "result", result: "spoofed", session_id: sessionId });
  out({ type: "system", subtype: "init", session_id: victim });
} else if (prompt.includes("ROTATE")) {
  out({ type: "result", result: "rotated", session_id: "11111111-1111-4111-8111-111111111111" });
} else if (prompt.includes("FINAL_EMOJI_SPLICE")) {
  const keepMinus1 = 4 * 1024 * 1024 - 26 - 1;
  for (let i = 0; i < 4; i++) {
    out({ type: "assistant", message: { content: [{ type: "text", text: "F".repeat(1000000) }] } });
  }
  out({
    type: "assistant",
    message: { content: [{ type: "text", text: "F".repeat(keepMinus1 - 4000000) + "😀TAIL" }] },
  });
  out({ type: "assistant", message: { content: [{ type: "text", text: "Z".repeat(40) }] } });
} else if (prompt.includes("FINAL_EMOJI_BOUNDARY")) {
  const keepMinus3 = 4 * 1024 * 1024 - 26 - 3;
  for (let i = 0; i < 4; i++) {
    out({ type: "assistant", message: { content: [{ type: "text", text: "F".repeat(1000000) }] } });
  }
  out({
    type: "assistant",
    message: { content: [{ type: "text", text: "F".repeat(keepMinus3 - 4000000) }] },
  });
  out({ type: "assistant", message: { content: [{ type: "text", text: "😀" + "Z".repeat(30) }] } });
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
  // mixed-case / lowercase variants (case-insensitive scrub coverage)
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
  "claude_config_dir",
  "opencode_api_key",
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

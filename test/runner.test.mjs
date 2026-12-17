import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import {
  DEFAULT_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  PERMISSION_MODES,
  resolveContainedCwd,
  resolvePermissionMode,
  resolveTimeoutMs,
  runClaudeDeepseek,
  validateSessionId,
} from "../dist/runner.js";
import { makeFakeClaude, restoreEnv, setManagedEnv, snapshotEnv } from "./helpers.mjs";

const fake = makeFakeClaude();
after(() => {
  rmSync(fake.dir, { recursive: true, force: true });
});

const serverRoot = realpathSync(process.cwd());
const NEVER_SPAWN = path.join(os.tmpdir(), "deepseek-mcp-no-such-claude-binary");

async function withEnv(vars, fn) {
  const saved = snapshotEnv();
  setManagedEnv(vars);
  try {
    return await fn();
  } finally {
    restoreEnv(saved);
  }
}

test("validateSessionId accepts UUIDs and rejects anything else", () => {
  const sid = randomUUID();
  assert.equal(validateSessionId(sid), sid);
  assert.throws(() => validateSessionId("not-a-uuid"), /Invalid session_id/);
  assert.throws(() => validateSessionId("--resume"), /Invalid session_id/);
  assert.throws(() => validateSessionId(`${sid} --dangerously-skip-permissions`), /Invalid session_id/);
  assert.throws(() => validateSessionId(""), /Invalid session_id/);
});

test("resolveTimeoutMs applies default 30 min and clamps invalid values", () => {
  assert.equal(DEFAULT_TIMEOUT_MS, 30 * 60 * 1000);
  assert.equal(resolveTimeoutMs(), DEFAULT_TIMEOUT_MS);
  assert.equal(resolveTimeoutMs(undefined), DEFAULT_TIMEOUT_MS);
  assert.equal(resolveTimeoutMs(1500), 1500);
  assert.equal(resolveTimeoutMs(MAX_TIMEOUT_MS), 86_400_000);
  assert.throws(() => resolveTimeoutMs(0), /must be > 0/);
  assert.throws(() => resolveTimeoutMs(-1), /must be > 0/);
  assert.throws(() => resolveTimeoutMs(MAX_TIMEOUT_MS + 1), /must be <= 86400000/);
  assert.throws(() => resolveTimeoutMs(Number.MAX_SAFE_INTEGER), /must be <= 86400000/);
  assert.throws(() => resolveTimeoutMs(Number.NaN), /finite number/);
  assert.throws(() => resolveTimeoutMs(Number.POSITIVE_INFINITY), /finite number/);
});

test("resolvePermissionMode defaults to acceptEdits, honors env/arg, gates bypass fail-closed", () => {
  assert.deepEqual([...PERMISSION_MODES], [
    "manual",
    "acceptEdits",
    "auto",
    "dontAsk",
    "plan",
    "bypassPermissions",
  ]);
  assert.equal(resolvePermissionMode(undefined, {}), "acceptEdits");
  assert.equal(resolvePermissionMode(undefined, { OPENCODE_GO_WORKER_MODE: "dontAsk" }), "dontAsk");
  assert.equal(resolvePermissionMode("manual", { OPENCODE_GO_WORKER_MODE: "plan" }), "manual");
  assert.equal(resolvePermissionMode("auto", {}), "auto");

  for (const mode of ["manual", "acceptEdits", "auto", "dontAsk", "plan"]) {
    assert.equal(resolvePermissionMode(mode, {}), mode);
  }
  assert.throws(() => resolvePermissionMode("default", {}), /Invalid permission mode/);
  assert.throws(() => resolvePermissionMode(undefined, { OPENCODE_GO_WORKER_MODE: "default" }), /Invalid permission mode/);
  assert.throws(() => resolvePermissionMode("bogus", {}), /Invalid permission mode/);

  assert.throws(
    () => resolvePermissionMode("bypassPermissions", {}),
    /bypassPermissions.*OPENCODE_GO_ALLOW_BYPASS=1/
  );
  assert.throws(
    () => resolvePermissionMode(undefined, { OPENCODE_GO_WORKER_MODE: "bypassPermissions" }),
    /OPENCODE_GO_ALLOW_BYPASS=1/
  );
  assert.throws(
    () => resolvePermissionMode("bypassPermissions", { OPENCODE_GO_ALLOW_BYPASS: "true" }),
    /OPENCODE_GO_ALLOW_BYPASS=1/
  );
  assert.equal(resolvePermissionMode("bypassPermissions", { OPENCODE_GO_ALLOW_BYPASS: "1" }), "bypassPermissions");
  assert.equal(
    resolvePermissionMode(undefined, { OPENCODE_GO_WORKER_MODE: "bypassPermissions", OPENCODE_GO_ALLOW_BYPASS: "1" }),
    "bypassPermissions"
  );
});

test("resolveContainedCwd confines cwd to the server launch directory", () => {
  assert.equal(resolveContainedCwd(), serverRoot);
  assert.equal(resolveContainedCwd(undefined, serverRoot), serverRoot);
  assert.equal(resolveContainedCwd("test", serverRoot), path.join(serverRoot, "test"));
  assert.equal(resolveContainedCwd(serverRoot, serverRoot), serverRoot);
  assert.throws(() => resolveContainedCwd(os.tmpdir(), serverRoot), /outside the MCP server cwd/);
  assert.throws(() => resolveContainedCwd("../", serverRoot), /outside the MCP server cwd/);
  assert.throws(() => resolveContainedCwd("definitely-missing-dir-xyz", serverRoot), /does not exist/);
  assert.throws(() => resolveContainedCwd("", serverRoot), /non-empty/);
});

test("runs fake claude with -- before the prompt and Go-only child env", async () => {
  await withEnv(
    {
      OPENCODE_API_KEY: "oc_sk_test_runner",
      ANTHROPIC_API_KEY: "parent-api-key",
      ANTHROPIC_CUSTOM_HEADERS: "x-secret: 1",
      GITHUB_TOKEN: "ghp_parent",
      CLAUDE_CONFIG_DIR: "/tmp/claude-config-dir",
      PARENT_KEEP_ME: "kept",
    },
    async () => {
      const sid = randomUUID();
      const prompt = "--dangerously-skip-permissions fix the bug";
      const result = await runClaudeDeepseek({ prompt, sessionId: sid, claudeBin: fake.bin, timeoutMs: 10000 });
      assert.equal(result.finalText, `ok:${prompt}`);
      assert.equal(result.sessionId, sid);
      assert.equal(result.exitCode, 0);
      assert.equal(result.stdoutTruncated, false);
      assert.equal(result.stderrTruncated, false);
      assert.equal(result.rawMessagesTruncated, false);

      const msg = result.rawMessages[0];
      assert.deepEqual(msg.argv.slice(0, 4), ["--print", "--output-format", "stream-json", "--verbose"]);
      assert.deepEqual(msg.argv.slice(4, 6), ["--session-id", sid]);
      assert.deepEqual(msg.argv.slice(6, 8), ["--permission-mode", "acceptEdits"]);
      assert.equal(msg.argv[8], "--");
      assert.equal(msg.argv[9], prompt);
      assert.equal(msg.argv.length, 10);
      assert.equal(msg.cwd, serverRoot);

      assert.equal(msg.env.ANTHROPIC_BASE_URL, "https://opencode.ai/inference/go/anthropic");
      assert.equal(msg.env.ANTHROPIC_AUTH_TOKEN, "oc_sk_test_runner");
      assert.equal(msg.env.ANTHROPIC_MODEL, "deepseek-v4.1-flash");
      assert.equal(msg.env.ANTHROPIC_DEFAULT_OPUS_MODEL, "deepseek-v4.1-flash");
      assert.equal(msg.env.ANTHROPIC_DEFAULT_SONNET_MODEL, "deepseek-v4.1-flash");
      assert.equal(msg.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, "deepseek-v4.1-flash");
      assert.equal(msg.env.CLAUDE_CODE_SUBAGENT_MODEL, "deepseek-v4.1-flash");
      assert.equal(msg.env.CLAUDE_CODE_EFFORT_LEVEL, "max");
      assert.equal(msg.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "1");
      assert.equal(msg.env.OPENCODE_GO_WORKER, "1");
      assert.equal(msg.env.OPENCODE_API_KEY, null);
      assert.equal(msg.env.ANTHROPIC_API_KEY, null);
      assert.equal(msg.env.ANTHROPIC_CUSTOM_HEADERS, null);
      assert.equal(msg.env.GITHUB_TOKEN, null);
      assert.equal(msg.env.CLAUDE_CONFIG_DIR, "/tmp/claude-config-dir");
      assert.equal(msg.env.HOME, process.env.HOME);
      assert.equal(msg.env.PATH, process.env.PATH);
    }
  );
});

test("overrides propagate: model, permission_mode, and env default mode", async () => {
  await withEnv({ OPENCODE_API_KEY: "oc_sk_test_runner" }, async () => {
    const sid = randomUUID();
    const result = await runClaudeDeepseek({
      prompt: "hello override",
      sessionId: sid,
      model: "deepseek-v4-pro",
      permissionMode: "plan",
      claudeBin: fake.bin,
    });
    const msg = result.rawMessages[0];
    assert.equal(msg.env.ANTHROPIC_MODEL, "deepseek-v4-pro");
    assert.equal(msg.env.ANTHROPIC_DEFAULT_OPUS_MODEL, "deepseek-v4-pro");
    assert.equal(msg.env.ANTHROPIC_DEFAULT_SONNET_MODEL, "deepseek-v4-pro");
    assert.equal(msg.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, "deepseek-v4.1-flash");
    assert.equal(msg.env.CLAUDE_CODE_SUBAGENT_MODEL, "deepseek-v4.1-flash");
    assert.equal(msg.argv[msg.argv.indexOf("--permission-mode") + 1], "plan");
  });

  await withEnv(
    { OPENCODE_API_KEY: "oc_sk_test_runner", OPENCODE_GO_WORKER_MODE: "manual", OPENCODE_GO_ALLOW_BYPASS: "1" },
    async () => {
      const sid = randomUUID();
      const def = await runClaudeDeepseek({ prompt: "env mode", sessionId: sid, claudeBin: fake.bin });
      assert.equal(def.rawMessages[0].argv[def.rawMessages[0].argv.indexOf("--permission-mode") + 1], "manual");

      const bypass = await runClaudeDeepseek({
        prompt: "bypass mode",
        sessionId: randomUUID(),
        permissionMode: "bypassPermissions",
        claudeBin: fake.bin,
      });
      const argv = bypass.rawMessages[0].argv;
      assert.equal(argv[argv.indexOf("--permission-mode") + 1], "bypassPermissions");
    }
  );
});

test("resume validates UUID before spawning; valid resume passes --resume", async () => {
  await withEnv({ OPENCODE_API_KEY: "oc_sk_test_runner" }, async () => {
    await assert.rejects(
      runClaudeDeepseek({ prompt: "x", resume: "not-a-uuid; rm -rf /", claudeBin: NEVER_SPAWN }),
      /Invalid session_id/
    );
    await assert.rejects(
      runClaudeDeepseek({ prompt: "x", sessionId: "--resume", claudeBin: NEVER_SPAWN }),
      /Invalid session_id/
    );
    const sid = randomUUID();
    const result = await runClaudeDeepseek({ prompt: "follow up", resume: sid, claudeBin: fake.bin });
    const msg = result.rawMessages[0];
    assert.deepEqual(msg.argv.slice(4, 6), ["--resume", sid]);
    assert.equal(result.sessionId, sid);
  });
});

test("cwd and permission validation fail before spawn", async () => {
  await withEnv({ OPENCODE_API_KEY: "oc_sk_test_runner" }, async () => {
    const sid = randomUUID();
    await assert.rejects(
      runClaudeDeepseek({ prompt: "x", sessionId: sid, cwd: os.tmpdir(), claudeBin: NEVER_SPAWN }),
      /outside the MCP server cwd/
    );
    await assert.rejects(
      runClaudeDeepseek({ prompt: "x", sessionId: sid, permissionMode: "bypassPermissions", claudeBin: NEVER_SPAWN }),
      /OPENCODE_GO_ALLOW_BYPASS=1/
    );
    await assert.rejects(
      runClaudeDeepseek({ prompt: "x", sessionId: sid, timeoutMs: 0, claudeBin: NEVER_SPAWN }),
      /must be > 0/
    );
    await assert.rejects(
      runClaudeDeepseek({ prompt: "x", sessionId: sid, timeoutMs: MAX_TIMEOUT_MS + 1, claudeBin: NEVER_SPAWN }),
      /must be <= 86400000/
    );
  });
  await withEnv({}, async () => {
    await assert.rejects(
      runClaudeDeepseek({ prompt: "x", sessionId: randomUUID(), claudeBin: NEVER_SPAWN }),
      /OPENCODE_API_KEY/
    );
  });
});

test("timeout kills the worker process group and rejects", async () => {
  await withEnv({ OPENCODE_API_KEY: "oc_sk_test_runner" }, async () => {
    const started = Date.now();
    await assert.rejects(
      runClaudeDeepseek({ prompt: "HANG", sessionId: randomUUID(), timeoutMs: 150, claudeBin: fake.bin }),
      /timed out after 150 ms/
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 2500, `timeout rejection took ${elapsed} ms`);
  });
});

test("abort signal kills the worker process group and rejects", async () => {
  await withEnv({ OPENCODE_API_KEY: "oc_sk_test_runner" }, async () => {
    const ac = new AbortController();
    const p = runClaudeDeepseek({
      prompt: "HANG",
      sessionId: randomUUID(),
      timeoutMs: 10000,
      signal: ac.signal,
      claudeBin: fake.bin,
    });
    setTimeout(() => ac.abort(), 100);
    await assert.rejects(p, /aborted by caller/);

    const pre = new AbortController();
    pre.abort();
    await assert.rejects(
      runClaudeDeepseek({
        prompt: "never runs",
        sessionId: randomUUID(),
        signal: pre.signal,
        claudeBin: NEVER_SPAWN,
      }),
      /aborted before start/
    );
  });
});

test("stdout trailing partial line is flushed on close", async () => {
  await withEnv({ OPENCODE_API_KEY: "oc_sk_test_runner" }, async () => {
    const sid = randomUUID();
    const result = await runClaudeDeepseek({ prompt: "PARTIAL", sessionId: sid, claudeBin: fake.bin });
    assert.equal(result.finalText, "partial-ok");
    assert.equal(result.sessionId, sid);
    assert.equal(result.exitCode, 0);
  });
});

test("non-zero exit error carries only a bounded stderr prefix", async () => {
  await withEnv({ OPENCODE_API_KEY: "oc_sk_test_runner" }, async () => {
    await assert.rejects(
      runClaudeDeepseek({ prompt: "FAIL", sessionId: randomUUID(), claudeBin: fake.bin }),
      (err) => {
        assert.equal(err.exitCode, 3);
        assert.equal(err.stderr.length, 4096);
        assert.ok(err.message.length < 4500, `error message too long: ${err.message.length}`);
        assert.ok(err.message.startsWith("claude exited with code 3: EEE"));
        assert.ok(err.message.includes("[stderr truncated]"));
        return true;
      }
    );
  });
});

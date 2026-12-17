import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import {
  DEFAULT_TIMEOUT_MS,
  FINAL_TEXT_TRUNCATED_MARKER,
  MAX_RAW_MESSAGES,
  MAX_STREAM_BYTES,
  MAX_TIMEOUT_MS,
  PERMISSION_MODES,
  appendBoundedBytes,
  resolveContainedCwd,
  resolvePermissionMode,
  resolveTimeoutMs,
  runClaudeDeepseek,
  sliceToBytes,
  validateSessionId,
} from "../dist/runner.js";
import { makeFakeClaude, restoreEnv, setManagedEnv, snapshotEnv } from "./helpers.mjs";

const fake = makeFakeClaude();
after(() => {
  rmSync(fake.dir, { recursive: true, force: true });
});

const serverRoot = realpathSync(process.cwd());
const NEVER_SPAWN = path.join(os.tmpdir(), "deepseek-mcp-no-such-claude-binary");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === "EPERM";
  }
}

async function waitFor(predicate, timeoutMs, intervalMs = 25) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return true;
    await sleep(intervalMs);
  }
  return predicate();
}

function readPid(file) {
  try {
    return Number(readFileSync(file, "utf8").trim());
  } catch {
    return 0;
  }
}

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

test("resolveTimeoutMs applies default 30 min and rejects non-integer/out-of-range values", () => {
  assert.equal(DEFAULT_TIMEOUT_MS, 30 * 60 * 1000);
  assert.equal(resolveTimeoutMs(), DEFAULT_TIMEOUT_MS);
  assert.equal(resolveTimeoutMs(undefined), DEFAULT_TIMEOUT_MS);
  assert.equal(resolveTimeoutMs(1500), 1500);
  assert.equal(resolveTimeoutMs(MAX_TIMEOUT_MS), 86_400_000);
  assert.throws(() => resolveTimeoutMs(0), /must be > 0/);
  assert.throws(() => resolveTimeoutMs(-1), /must be > 0/);
  assert.throws(() => resolveTimeoutMs(1500.5), /integer number/);
  assert.throws(() => resolveTimeoutMs(0.5), /integer number/);
  assert.throws(() => resolveTimeoutMs(MAX_TIMEOUT_MS + 0.5), /integer number/);
  assert.throws(() => resolveTimeoutMs(MAX_TIMEOUT_MS + 1), /must be <= 86400000/);
  assert.throws(() => resolveTimeoutMs(Number.MAX_SAFE_INTEGER), /must be <= 86400000/);
  assert.throws(() => resolveTimeoutMs(Number.NaN), /integer number/);
  assert.throws(() => resolveTimeoutMs(Number.POSITIVE_INFINITY), /integer number/);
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

test("resolveContainedCwd rejects symlink escapes, sibling prefixes, and files", () => {
  const base = mkdtempSync(path.join(os.tmpdir(), "deepseek-mcp-cwd-"));
  try {
    const root = path.join(base, "root");
    const sub = path.join(root, "sub");
    const outside = path.join(base, "outside");
    const sibling = path.join(base, "root-evil");
    mkdirSync(root);
    mkdirSync(sub);
    mkdirSync(outside);
    mkdirSync(sibling);
    writeFileSync(path.join(root, "file.txt"), "x");
    symlinkSync(outside, path.join(root, "escape"));
    const rootReal = realpathSync(root);

    assert.equal(resolveContainedCwd("sub", root), realpathSync(sub));
    assert.equal(resolveContainedCwd(rootReal, root), rootReal);
    assert.throws(() => resolveContainedCwd(path.join(root, "escape"), root), /outside the MCP server cwd/);
    assert.throws(() => resolveContainedCwd("escape", root), /outside the MCP server cwd/);
    assert.throws(() => resolveContainedCwd(sibling, root), /outside the MCP server cwd/);
    assert.throws(() => resolveContainedCwd("../root-evil", root), /outside the MCP server cwd/);
    assert.throws(() => resolveContainedCwd(path.join(root, "file.txt"), root), /not a directory/);
    assert.throws(() => resolveContainedCwd("file.txt", root), /not a directory/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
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
      assert.equal(result.finalTextTruncated, false);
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

test("cwd, permission, timeout and model validation fail before spawn", async () => {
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
      runClaudeDeepseek({ prompt: "x", sessionId: sid, timeoutMs: 10.5, claudeBin: NEVER_SPAWN }),
      /integer number/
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
    const pid = readPid(path.join(fake.dir, "hang.pid"));
    assert.ok(pid > 0, "hang.pid missing");
    assert.equal(await waitFor(() => !isAlive(pid), 2000), true, "worker pid still alive after timeout");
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
    const pid = readPid(path.join(fake.dir, "hang.pid"));
    assert.ok(pid > 0, "hang.pid missing");
    assert.equal(await waitFor(() => !isAlive(pid), 2000), true, "worker pid still alive after abort");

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

test("SIGTERM-ignoring grandchild is SIGKILLed after the grace period and rejection waits for it", async () => {
  await withEnv({ OPENCODE_API_KEY: "oc_sk_test_runner" }, async () => {
    const readyFile = path.join(fake.dir, "ready");
    rmSync(readyFile, { force: true });
    const started = Date.now();
    await assert.rejects(
      runClaudeDeepseek({ prompt: "HANG_TREE", sessionId: randomUUID(), timeoutMs: 600, claudeBin: fake.bin }),
      /timed out after 600 ms/
    );
    const elapsed = Date.now() - started;
    assert.equal(existsSync(readyFile), true, "grandchild readiness marker missing");
    const gcPid = readPid(path.join(fake.dir, "grandchild.pid"));
    assert.ok(gcPid > 0, "grandchild.pid missing");
    assert.equal(isAlive(gcPid), false, "grandchild must be dead before the run rejects");
    assert.ok(elapsed >= 3000, `rejection happened before SIGKILL grace: ${elapsed} ms`);
    assert.ok(elapsed < 7000, `grandchild cleanup took too long: ${elapsed} ms`);
  });
});

test("sliceToBytes never splits surrogate pairs", () => {
  assert.equal(sliceToBytes("a😀b", 4), "a");
  assert.equal(sliceToBytes("😀b", 3), "");
  assert.equal(sliceToBytes("😀b", 4), "😀");
  assert.equal(sliceToBytes("a😀b", 5), "a😀");
  for (const cap of [1, 2, 3, 4, 5, 6, 7]) {
    const out = sliceToBytes("a😀b", cap);
    assert.equal(out.isWellFormed(), true, `cap ${cap} produced invalid UTF-16`);
    assert.ok(Buffer.byteLength(out) <= cap, `cap ${cap} exceeded`);
    assert.ok("a😀b".startsWith(out));
  }
});

test("appendBoundedBytes stops at multibyte boundaries and never appends after truncation", () => {
  const buf = { text: "", bytes: 0, truncated: false };
  appendBoundedBytes(buf, "E".repeat(MAX_STREAM_BYTES - 2), MAX_STREAM_BYTES);
  assert.equal(buf.bytes, MAX_STREAM_BYTES - 2);
  assert.equal(buf.truncated, false);
  appendBoundedBytes(buf, "😀ZZZZ", MAX_STREAM_BYTES);
  assert.equal(buf.truncated, true);
  assert.equal(buf.text, "E".repeat(MAX_STREAM_BYTES - 2));
  assert.equal(buf.bytes, MAX_STREAM_BYTES - 2);
  appendBoundedBytes(buf, "more", MAX_STREAM_BYTES);
  assert.equal(buf.text, "E".repeat(MAX_STREAM_BYTES - 2));
  assert.equal(buf.bytes, MAX_STREAM_BYTES - 2);
  assert.equal(buf.text.isWellFormed(), true);

  const exact = { text: "", bytes: 0, truncated: false };
  appendBoundedBytes(exact, "😀ab", 5); // 😀 (4 bytes) + "a" fits; "b" is dropped
  assert.equal(exact.text, "😀a");
  assert.equal(exact.bytes, 5);
  assert.equal(exact.truncated, true);
  appendBoundedBytes(exact, "c", 5);
  assert.equal(exact.text, "😀a");
  assert.equal(exact.bytes, 5);
  appendBoundedBytes(exact, "x", 4);
  assert.equal(exact.text, "😀a");
});

test("finalText truncation never splices after a dropped tail or splits emoji", async () => {
  await withEnv({ OPENCODE_API_KEY: "oc_sk_test_runner" }, async () => {
    const keep = MAX_STREAM_BYTES - Buffer.byteLength(FINAL_TEXT_TRUNCATED_MARKER);

    const splice = await runClaudeDeepseek({
      prompt: "FINAL_EMOJI_SPLICE",
      sessionId: randomUUID(),
      claudeBin: fake.bin,
    });
    assert.equal(splice.exitCode, 0);
    assert.equal(splice.stdoutTruncated, false);
    assert.equal(splice.finalTextTruncated, true);
    assert.equal(splice.finalText, "F".repeat(keep - 1) + FINAL_TEXT_TRUNCATED_MARKER);
    assert.equal(splice.finalText.isWellFormed(), true);
    assert.ok(Buffer.byteLength(splice.finalText) <= MAX_STREAM_BYTES);

    const boundary = await runClaudeDeepseek({
      prompt: "FINAL_EMOJI_BOUNDARY",
      sessionId: randomUUID(),
      claudeBin: fake.bin,
    });
    assert.equal(boundary.exitCode, 0);
    assert.equal(boundary.finalTextTruncated, true);
    assert.equal(boundary.finalText, "F".repeat(keep - 3) + FINAL_TEXT_TRUNCATED_MARKER);
    assert.equal(boundary.finalText.isWellFormed(), true);
    assert.ok(Buffer.byteLength(boundary.finalText) <= MAX_STREAM_BYTES);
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

test("null/array/primitive/garbage lines and null content blocks do not crash", async () => {
  await withEnv({ OPENCODE_API_KEY: "oc_sk_test_runner" }, async () => {
    const forwarded = [];
    const sid = randomUUID();
    const result = await runClaudeDeepseek({
      prompt: "WEIRD",
      sessionId: sid,
      claudeBin: fake.bin,
      onStreamMessage: (raw, parsed) => forwarded.push({ raw, parsed }),
    });
    assert.equal(result.exitCode, 0);
    assert.equal(result.finalText, "survived");
    // Non-UUID / non-string / non-system-result session ids from stdout are ignored.
    assert.equal(result.sessionId, sid);
    assert.ok(forwarded.some((m) => m.raw === "null" && m.parsed === null));
    assert.ok(forwarded.some((m) => m.raw === "[]" && m.parsed === null));
    assert.ok(forwarded.some((m) => m.raw === '"primitive"' && m.parsed === null));
    assert.ok(forwarded.some((m) => m.raw === "not json at all" && m.parsed === null));
    assert.ok(result.rawMessages.every((m) => m && typeof m === "object" && !Array.isArray(m)));
    assert.equal(result.rawMessages.includes(null), false);
  });
});

test("oversized single stdout line is skipped, flagged, and later lines still parse", async () => {
  await withEnv({ OPENCODE_API_KEY: "oc_sk_test_runner" }, async () => {
    const sid = randomUUID();
    const result = await runClaudeDeepseek({ prompt: "HUGE_LINE", sessionId: sid, claudeBin: fake.bin });
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdoutTruncated, true);
    assert.equal(result.finalText, "after-huge");
    assert.equal(result.sessionId, sid);
    assert.ok(result.rawMessages.length <= 3, `unexpected rawMessages: ${result.rawMessages.length}`);
    for (const m of result.rawMessages) {
      assert.ok(Buffer.byteLength(JSON.stringify(m)) < MAX_STREAM_BYTES);
    }
  });
});

test("cumulative stdout storage is bounded: rawMessages and finalText byte caps", async () => {
  await withEnv({ OPENCODE_API_KEY: "oc_sk_test_runner" }, async () => {
    const result = await runClaudeDeepseek({ prompt: "MANY_LINES", sessionId: randomUUID(), claudeBin: fake.bin });
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdoutTruncated, false);
    assert.equal(result.rawMessagesTruncated, true);
    assert.equal(result.finalTextTruncated, true);
    assert.ok(result.rawMessages.length > 0 && result.rawMessages.length < 100);
    const storedBytes = result.rawMessages.reduce((n, m) => n + Buffer.byteLength(JSON.stringify(m)), 0);
    assert.ok(storedBytes <= MAX_STREAM_BYTES, `storedBytes=${storedBytes}`);
    assert.ok(storedBytes > MAX_STREAM_BYTES - 100_000, `storedBytes unexpectedly low: ${storedBytes}`);
    assert.equal(Buffer.byteLength(result.finalText), MAX_STREAM_BYTES);
    assert.ok(result.finalText.endsWith(FINAL_TEXT_TRUNCATED_MARKER));
  });
});

test("rawMessages count cap is enforced while later result events still apply", async () => {
  await withEnv({ OPENCODE_API_KEY: "oc_sk_test_runner" }, async () => {
    const result = await runClaudeDeepseek({ prompt: "MANY_SMALL", sessionId: randomUUID(), claudeBin: fake.bin });
    assert.equal(result.exitCode, 0);
    assert.equal(result.rawMessages.length, MAX_RAW_MESSAGES);
    assert.equal(result.rawMessagesTruncated, true);
    assert.equal(result.finalText, "small-done");
    assert.equal(result.finalTextTruncated, false);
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

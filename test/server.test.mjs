import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { makeFakeClaude } from "./helpers.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const serverEntry = path.join(repoRoot, "dist", "index.js");
const fake = makeFakeClaude();
const hangPidFile = path.join(fake.dir, "hang.pid");
const grandchildPidFile = path.join(fake.dir, "grandchild.pid");
const readyFile = path.join(fake.dir, "ready");

function cleanFakeState() {
  rmSync(hangPidFile, { force: true });
  rmSync(grandchildPidFile, { force: true });
  rmSync(readyFile, { force: true });
}

after(() => {
  rmSync(fake.dir, { recursive: true, force: true });
});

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

function startServer(extraEnv = {}) {
  const child = spawn(process.execPath, [serverEntry], {
    cwd: repoRoot,
    env: {
      ...process.env,
      OPENCODE_API_KEY: "oc_sk_e2e_test",
      PATH: `${fake.dir}:${process.env.PATH ?? ""}`,
      ...extraEnv,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const exited = new Promise((resolve) => {
    child.on("exit", (code, signal) => resolve({ code, signal }));
  });
  let buf = "";
  let nextId = 1;
  const pending = new Map();
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (d) => {
    stderr += d;
  });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve } = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg.error ? { error: msg.error } : msg.result ?? {});
      }
    }
  });
  const sendRequest = (method, params) => {
    const id = nextId++;
    const promise = new Promise((resolve) => pending.set(id, { resolve }));
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return { id, promise };
  };
  const request = (method, params) => sendRequest(method, params).promise;
  const notify = (method, params) => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  };
  const close = () => {
    try {
      child.stdin.end();
    } catch {}
    try {
      child.kill("SIGTERM");
    } catch {}
  };
  return { child, request, sendRequest, notify, close, exited, getStderr: () => stderr };
}

async function initRpc(rpc) {
  const init = await rpc.request("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "deepseek-mcp-test", version: "1.0.0" },
  });
  assert.ok(init.protocolVersion && init.serverInfo, `initialize failed: ${JSON.stringify(init)}`);
  rpc.notify("notifications/initialized", {});
}

async function callTool(rpc, name, args) {
  const resp = await rpc.request("tools/call", { name, arguments: args });
  if (resp.error) {
    return { isError: true, text: resp.error.message ?? JSON.stringify(resp.error), raw: resp };
  }
  const content = resp.content ?? [];
  const text = content.map((c) => (typeof c.text === "string" ? c.text : "")).join("\n");
  return { isError: Boolean(resp.isError), text, structured: resp.structuredContent, raw: resp };
}

function extractSessionId(res) {
  if (res.structured?.session_id) return res.structured.session_id;
  const m = res.text.match(/session_id:\s*([0-9a-f-]{36})/i);
  return m?.[1];
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

async function waitForHangPid(rpc) {
  const ok = await waitFor(() => {
    const pid = readPid(hangPidFile);
    return pid > 0 && isAlive(pid);
  }, 3000);
  assert.ok(ok, `hang worker did not start; server stderr:\n${rpc.getStderr()}`);
  return readPid(hangPidFile);
}

test("MCP server end-to-end: schema, origin checks, cwd confinement, bypass gate, spoof/rotation", async () => {
  const rpc = startServer();
  try {
    await initRpc(rpc);

    const listed = await rpc.request("tools/list", {});
    assert.ok(Array.isArray(listed.tools), `tools/list failed: ${JSON.stringify(listed)}`);
    assert.deepEqual(listed.tools.map((t) => t.name).sort(), ["deepseek", "deepseek-reply"]);
    const deepseek = listed.tools.find((t) => t.name === "deepseek");
    const props = deepseek.inputSchema.properties;
    assert.equal(props.api_key, undefined, "api_key arg must be removed");
    assert.ok(props.model, "model arg missing");
    assert.deepEqual([...props.permission_mode.enum], [
      "manual",
      "acceptEdits",
      "auto",
      "dontAsk",
      "plan",
      "bypassPermissions",
    ]);
    assert.equal(props.timeout_ms.maximum, 86_400_000);
    const reply = listed.tools.find((t) => t.name === "deepseek-reply");
    assert.deepEqual([...reply.inputSchema.required].sort(), ["prompt", "session_id"]);
    assert.equal(reply.inputSchema.properties.api_key, undefined);

    // Blank model is rejected by schema (trim + min(1)).
    const blankModel = await callTool(rpc, "deepseek", { prompt: "blank model", model: "   " });
    assert.equal(blankModel.isError, true);

    // deepseek starts a fake worker (fake `claude` on PATH) and registers the session.
    const started = await callTool(rpc, "deepseek", { prompt: "hello e2e" });
    assert.equal(started.isError, false, started.text);
    const sid = extractSessionId(started);
    assert.match(sid, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    assert.match(started.text, /ok:hello e2e/);

    // Issued session can be resumed.
    const resumed = await callTool(rpc, "deepseek-reply", { session_id: sid, prompt: "follow up" });
    assert.equal(resumed.isError, false, resumed.text);
    assert.equal(extractSessionId(resumed), sid);
    assert.match(resumed.text, /ok:follow up/);

    // Unknown (never-issued) UUID session is rejected before spawning.
    const unknown = await callTool(rpc, "deepseek-reply", { session_id: randomUUID(), prompt: "steal" });
    assert.equal(unknown.isError, true);
    assert.match(unknown.text, /Unknown session_id/);

    // Non-UUID session_id is rejected.
    const malformed = await callTool(rpc, "deepseek-reply", { session_id: "not-a-uuid", prompt: "steal" });
    assert.equal(malformed.isError, true);

    // Failed deepseek call does not register its session id.
    const failed = await callTool(rpc, "deepseek", { prompt: "FAIL_ID" });
    assert.equal(failed.isError, true);
    const failedMatch = failed.text.match(UUID_RE);
    assert.ok(failedMatch, `expected failed session id in error: ${failed.text}`);
    const failedReply = await callTool(rpc, "deepseek-reply", { session_id: failedMatch[0], prompt: "retry" });
    assert.equal(failedReply.isError, true);
    assert.match(failedReply.text, /Unknown session_id/);

    // Stdout session_id spoof cannot whitelist a foreign session; returned id is server-generated.
    const victim = randomUUID();
    const spoofed = await callTool(rpc, "deepseek", { prompt: `SPOOF ${victim}` });
    assert.equal(spoofed.isError, false, spoofed.text);
    const spoofSid = extractSessionId(spoofed);
    assert.match(spoofSid, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    assert.notEqual(spoofSid, victim);
    assert.match(spoofed.text, /spoofed/);
    const victimReply = await callTool(rpc, "deepseek-reply", { session_id: victim, prompt: "steal" });
    assert.equal(victimReply.isError, true);
    assert.match(victimReply.text, /Unknown session_id/);
    const spoofSidReply = await callTool(rpc, "deepseek-reply", { session_id: spoofSid, prompt: "legit" });
    assert.equal(spoofSidReply.isError, false, spoofSidReply.text);
    assert.equal(extractSessionId(spoofSidReply), spoofSid);

    // CLI-reported session id rotation is not tracked; caller id stays authoritative.
    const rotated = await callTool(rpc, "deepseek-reply", { session_id: sid, prompt: "ROTATE" });
    assert.equal(rotated.isError, false, rotated.text);
    assert.match(rotated.text, /rotated/);
    assert.equal(extractSessionId(rotated), sid);
    const rotatedReply = await callTool(rpc, "deepseek-reply", {
      session_id: "11111111-1111-4111-8111-111111111111",
      prompt: "after rotate",
    });
    assert.equal(rotatedReply.isError, true);
    assert.match(rotatedReply.text, /Unknown session_id/);

    // Weird stdout lines (null/array/primitive/garbage/null block) do not crash the server.
    const weird = await callTool(rpc, "deepseek", { prompt: "WEIRD" });
    assert.equal(weird.isError, false, weird.text);
    assert.match(weird.text, /survived/);

    // cwd outside the server launch cwd is rejected.
    const escaped = await callTool(rpc, "deepseek", { prompt: "escape", cwd: os.tmpdir() });
    assert.equal(escaped.isError, true);
    assert.match(escaped.text, /outside the MCP server cwd/);

    // bypassPermissions fails closed without OPENCODE_GO_ALLOW_BYPASS=1.
    const bypass = await callTool(rpc, "deepseek", { prompt: "bypass", permission_mode: "bypassPermissions" });
    assert.equal(bypass.isError, true);
    assert.match(bypass.text, /OPENCODE_GO_ALLOW_BYPASS=1/);

    // Removed "default" permission mode is rejected by the schema.
    const legacyMode = await callTool(rpc, "deepseek", { prompt: "legacy", permission_mode: "default" });
    assert.equal(legacyMode.isError, true);

    // timeout_ms out of range / non-integer is rejected by the schema.
    const tooLong = await callTool(rpc, "deepseek", { prompt: "t", timeout_ms: 86_400_001 });
    assert.equal(tooLong.isError, true);
    const floatTimeout = await callTool(rpc, "deepseek", { prompt: "t", timeout_ms: 10.5 });
    assert.equal(floatTimeout.isError, true);
    const zeroTimeout = await callTool(rpc, "deepseek", { prompt: "t", timeout_ms: 0 });
    assert.equal(zeroTimeout.isError, true);
  } catch (err) {
    throw new Error(`${err instanceof Error ? err.message : String(err)}\nserver stderr:\n${rpc.getStderr()}`);
  } finally {
    rpc.close();
  }
});

test("notifications/cancelled aborts the in-flight worker and the server keeps serving", async () => {
  const rpc = startServer();
  try {
    await initRpc(rpc);
    cleanFakeState();
    const inflight = rpc.sendRequest("tools/call", {
      name: "deepseek",
      arguments: { prompt: "HANG", timeout_ms: 30000 },
    });
    const pid = await waitForHangPid(rpc);
    rpc.notify("notifications/cancelled", { requestId: inflight.id, reason: "test cancel" });
    const died = await waitFor(() => !isAlive(pid), 2500);
    assert.equal(died, true, `worker pid ${pid} still alive after notifications/cancelled`);
    const listed = await rpc.request("tools/list", {});
    assert.ok(Array.isArray(listed.tools), `server unhealthy after cancel: ${JSON.stringify(listed)}`);
    inflight.promise.catch(() => {});
  } catch (err) {
    throw new Error(`${err instanceof Error ? err.message : String(err)}\nserver stderr:\n${rpc.getStderr()}`);
  } finally {
    rpc.close();
  }
});

test("SIGTERM shuts down the server and kills in-flight detached workers", async () => {
  const rpc = startServer();
  try {
    await initRpc(rpc);
    cleanFakeState();
    const inflight = rpc.sendRequest("tools/call", {
      name: "deepseek",
      arguments: { prompt: "HANG", timeout_ms: 30000 },
    });
    const pid = await waitForHangPid(rpc);
    rpc.child.kill("SIGTERM");
    const exit = await Promise.race([rpc.exited, sleep(6000).then(() => null)]);
    assert.ok(exit, `server did not exit after SIGTERM; stderr:\n${rpc.getStderr()}`);
    const died = await waitFor(() => !isAlive(pid), 2500);
    assert.equal(died, true, `worker pid ${pid} survived server SIGTERM`);
    inflight.promise.catch(() => {});
  } finally {
    rpc.close();
  }
});

test("SIGTERM waits for SIGKILL of a SIGTERM-ignoring grandchild before exiting", async () => {
  const rpc = startServer();
  try {
    await initRpc(rpc);
    cleanFakeState();
    const inflight = rpc.sendRequest("tools/call", {
      name: "deepseek",
      arguments: { prompt: "HANG_TREE", timeout_ms: 30000 },
    });
    const started = await waitFor(() => {
      const leader = readPid(hangPidFile);
      const gc = readPid(grandchildPidFile);
      return existsSync(readyFile) && leader > 0 && isAlive(leader) && gc > 0 && isAlive(gc);
    }, 4000);
    assert.ok(started, `HANG_TREE worker not ready; server stderr:\n${rpc.getStderr()}`);
    const pid = readPid(hangPidFile);
    const gcPid = readPid(grandchildPidFile);
    const killedAt = Date.now();
    rpc.child.kill("SIGTERM");
    const exit = await Promise.race([rpc.exited, sleep(9000).then(() => null)]);
    assert.ok(exit, `server did not exit after SIGTERM; stderr:\n${rpc.getStderr()}`);
    const elapsed = Date.now() - killedAt;
    assert.ok(
      elapsed >= 2500,
      `server exited after ${elapsed} ms, before the SIGKILL grace (grandchild would survive)`
    );
    assert.equal(isAlive(gcPid), false, `grandchild pid ${gcPid} survived server SIGTERM`);
    assert.equal(isAlive(pid), false, `worker pid ${pid} survived server SIGTERM`);
    inflight.promise.catch(() => {});
  } finally {
    rpc.close();
  }
});

test("transport close (stdin end) aborts in-flight workers and exits", async () => {
  const rpc = startServer();
  try {
    await initRpc(rpc);
    cleanFakeState();
    const inflight = rpc.sendRequest("tools/call", {
      name: "deepseek",
      arguments: { prompt: "HANG", timeout_ms: 30000 },
    });
    const pid = await waitForHangPid(rpc);
    rpc.child.stdin.end();
    const exit = await Promise.race([rpc.exited, sleep(6000).then(() => null)]);
    assert.ok(exit, `server did not exit after stdin end; stderr:\n${rpc.getStderr()}`);
    const died = await waitFor(() => !isAlive(pid), 2500);
    assert.equal(died, true, `worker pid ${pid} survived transport close`);
    inflight.promise.catch(() => {});
  } finally {
    rpc.close();
  }
});

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { makeFakeClaude } from "./helpers.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const serverEntry = path.join(repoRoot, "dist", "index.js");
const fake = makeFakeClaude();

after(() => {
  rmSync(fake.dir, { recursive: true, force: true });
});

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
  const request = (method, params) =>
    new Promise((resolve) => {
      const id = nextId++;
      pending.set(id, { resolve });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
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
  return { child, request, notify, close, getStderr: () => stderr };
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

test("MCP server end-to-end: schema, deepseek, reply origin check, cwd confinement, bypass fail-closed", async () => {
  const rpc = startServer();
  try {
    const init = await rpc.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "deepseek-mcp-test", version: "1.0.0" },
    });
    assert.ok(init.protocolVersion && init.serverInfo, `initialize failed: ${JSON.stringify(init)}`);
    rpc.notify("notifications/initialized", {});

    const listed = await rpc.request("tools/list", {});
    assert.ok(Array.isArray(listed.tools), `tools/list failed: ${JSON.stringify(listed)}`);
    assert.deepEqual(listed.tools.map((t) => t.name).sort(), ["deepseek", "deepseek-reply"]);
    const deepseek = listed.tools.find((t) => t.name === "deepseek");
    const props = deepseek.inputSchema.properties;
    assert.equal(props.api_key, undefined, "api_key arg must be removed");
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

    // timeout_ms out of range is rejected by the schema.
    const tooLong = await callTool(rpc, "deepseek", { prompt: "t", timeout_ms: 86_400_001 });
    assert.equal(tooLong.isError, true);
  } catch (err) {
    throw new Error(`${err instanceof Error ? err.message : String(err)}\nserver stderr:\n${rpc.getStderr()}`);
  } finally {
    rpc.close();
  }
});

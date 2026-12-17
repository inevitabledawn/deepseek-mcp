#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { MAX_TIMEOUT_MS, runClaudeDeepseek, type RunResult } from "./runner.js";
import { SessionRegistry } from "./session.js";

const SERVER_NAME = "deepseek-mcp";
const SERVER_VERSION = "0.2.0";
const SHUTDOWN_GRACE_MS = 5000;

const issuedSessions = new SessionRegistry();

interface TrackedRun {
  controller: AbortController;
  done: Promise<void>;
}

const activeRuns = new Set<TrackedRun>();
let shuttingDown = false;

async function runTracked<T>(extra: ToolExtra, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (shuttingDown) {
    throw new Error("Server is shutting down.");
  }
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (extra.signal) {
    if (extra.signal.aborted) controller.abort();
    else extra.signal.addEventListener("abort", onParentAbort, { once: true });
  }
  let promise: Promise<T>;
  try {
    promise = fn(controller.signal);
  } catch (err) {
    extra.signal?.removeEventListener("abort", onParentAbort);
    throw err;
  }
  const entry: TrackedRun = {
    controller,
    done: promise.then(
      () => undefined,
      () => undefined
    ),
  };
  activeRuns.add(entry);
  try {
    return await promise;
  } finally {
    activeRuns.delete(entry);
    extra.signal?.removeEventListener("abort", onParentAbort);
  }
}

async function shutdown(reason: string, exitCode = 0): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  const runs = [...activeRuns];
  for (const run of runs) run.controller.abort();
  if (runs.length > 0) {
    process.stderr.write(`[${SERVER_NAME}] ${reason}: aborting ${runs.length} active worker(s)\n`);
    await Promise.race([
      Promise.allSettled(runs.map((run) => run.done)),
      new Promise<void>((resolve) => {
        const cap = setTimeout(resolve, SHUTDOWN_GRACE_MS);
        cap.unref();
      }),
    ]);
  }
  process.exit(exitCode);
}

const server = new McpServer(
  { name: SERVER_NAME, version: SERVER_VERSION },
  { capabilities: { tools: {}, logging: {} } }
);

const commonShape = {
  cwd: z
    .string()
    .optional()
    .describe(
      "Working directory for the OpenCode Go-backed Claude sub-session. Defaults to the MCP server's launch cwd; must resolve to that directory or a path under it."
    ),
  model: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("Override the primary OpenCode Go model (default: deepseek-v4.1-flash, e.g. deepseek-v4-pro)."),
  permission_mode: z
    .enum(["manual", "acceptEdits", "auto", "dontAsk", "plan", "bypassPermissions"])
    .optional()
    .describe(
      "Forwarded to `claude --permission-mode`. Defaults to OPENCODE_GO_WORKER_MODE in the MCP server env (default: acceptEdits). `bypassPermissions` requires OPENCODE_GO_ALLOW_BYPASS=1 in the MCP server env."
    ),
  timeout_ms: z
    .number()
    .int()
    .positive()
    .max(MAX_TIMEOUT_MS)
    .optional()
    .describe(
      "Hard timeout in milliseconds (integer > 0 and <= 86,400,000; default 1,800,000 = 30 min). The worker's whole process group is killed on expiry."
    ),
};

const startShape = {
  prompt: z.string().min(1).describe("The task / instructions for the OpenCode Go-backed sub-session."),
  ...commonShape,
};

const replyShape = {
  session_id: z
    .string()
    .min(1)
    .describe("session_id returned by a previous `deepseek` call in this MCP server process."),
  prompt: z.string().min(1).describe("Follow-up instructions for the existing session."),
  ...commonShape,
};

interface ToolExtra {
  sendNotification?: (n: { method: string; params?: Record<string, unknown> }) => Promise<void> | void;
  signal?: AbortSignal;
  _meta?: { progressToken?: string | number };
}

function safeNotify(extra: ToolExtra, notification: { method: string; params?: Record<string, unknown> }): void {
  try {
    void Promise.resolve(extra.sendNotification?.(notification)).catch(() => {
      // Notifications are best-effort; a closed or broken transport must not crash the server.
    });
  } catch {
    // Synchronous transport failure: ignore for the same reason.
  }
}

function makeStreamForwarder(extra: ToolExtra, label: string) {
  const progressToken = extra._meta?.progressToken;
  let counter = 0;
  return (raw: string, parsed: unknown) => {
    counter += 1;
    safeNotify(extra, {
      method: "notifications/message",
      params: {
        level: "info",
        logger: `${SERVER_NAME}/${label}`,
        data: parsed ?? raw,
      },
    });
    if (progressToken !== undefined) {
      safeNotify(extra, {
        method: "notifications/progress",
        params: { progressToken, progress: counter },
      });
    }
  };
}

function buildResponse(sessionId: string, result: RunResult) {
  const text = result.finalText.trim().length > 0
    ? result.finalText
    : "(sub-session finished with no textual output)";
  return {
    content: [
      { type: "text" as const, text },
      {
        type: "text" as const,
        text: `\n\n— session_id: ${sessionId} —`,
      },
    ],
    structuredContent: {
      session_id: sessionId,
      final_text: result.finalText,
      exit_code: result.exitCode,
      message_count: result.rawMessages.length,
    },
  };
}

server.registerTool(
  "deepseek",
  {
    title: "Run a task on an OpenCode Go (DeepSeek) Claude Code sub-session",
    description: [
      "Spawn a fresh Claude Code subprocess wired to the OpenCode Go Anthropic-compatible endpoint",
      "(ANTHROPIC_BASE_URL=https://opencode.ai/inference/go/anthropic) and run the given prompt.",
      "Returns the sub-session's final text and a session_id you can pass to `deepseek-reply`",
      "to continue the same conversation. Multiple calls run in parallel — each spawn is independent.",
      "The API key comes only from OPENCODE_API_KEY in the MCP server env.",
    ].join(" "),
    inputSchema: startShape,
  },
  async (args, extra) => {
    const sessionId = randomUUID();
    const result = await runTracked(extra as ToolExtra, (signal) =>
      runClaudeDeepseek({
        prompt: args.prompt,
        sessionId,
        cwd: args.cwd,
        model: args.model,
        permissionMode: args.permission_mode,
        timeoutMs: args.timeout_ms,
        signal,
        onStreamMessage: makeStreamForwarder(extra as ToolExtra, "deepseek"),
      })
    );
    // The server-generated UUID is authoritative: stdout session ids never enter the
    // registry, and failed runs (which reject above) are never registered.
    issuedSessions.record(sessionId);
    return buildResponse(sessionId, result);
  }
);

server.registerTool(
  "deepseek-reply",
  {
    title: "Continue an existing OpenCode Go-backed Claude Code session",
    description: [
      "Resume a previously started Claude Code sub-session (by session_id) and send a follow-up prompt.",
      "Only session_ids issued by this server process since it started are accepted; foreign Claude Code sessions are rejected.",
      "The sub-session keeps the same OpenCode Go backend configuration.",
    ].join(" "),
    inputSchema: replyShape,
  },
  async (args, extra) => {
    issuedSessions.assertKnown(args.session_id);
    const result = await runTracked(extra as ToolExtra, (signal) =>
      runClaudeDeepseek({
        prompt: args.prompt,
        resume: args.session_id,
        cwd: args.cwd,
        model: args.model,
        permissionMode: args.permission_mode,
        timeoutMs: args.timeout_ms,
        signal,
        onStreamMessage: makeStreamForwarder(extra as ToolExtra, "deepseek-reply"),
      })
    );
    // The registry-validated caller id stays authoritative; CLI-side id rotation is not tracked.
    return buildResponse(args.session_id, result);
  }
);

async function main() {
  const transport = new StdioServerTransport();
  transport.onclose = () => {
    void shutdown("transport closed");
  };
  await server.connect(transport);
  // StdioServerTransport does not wire stdin EOF to onclose, so treat EOF as transport close.
  process.stdin.once("end", () => {
    void shutdown("stdin closed");
  });
  process.stdin.once("close", () => {
    void shutdown("stdin closed");
  });
  process.once("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.once("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
}

main().catch((err) => {
  process.stderr.write(`[${SERVER_NAME}] fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});

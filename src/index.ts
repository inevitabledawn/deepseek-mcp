#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { MAX_TIMEOUT_MS, runClaudeDeepseek, type RunResult } from "./runner.js";
import { SessionRegistry } from "./session.js";

const SERVER_NAME = "deepseek-mcp";
const SERVER_VERSION = "0.2.0";

const issuedSessions = new SessionRegistry();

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
      "Hard timeout in milliseconds (> 0 and <= 86,400,000; default 1,800,000 = 30 min). The worker's whole process group is killed on expiry."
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

function makeStreamForwarder(extra: ToolExtra, label: string) {
  const progressToken = extra._meta?.progressToken;
  let counter = 0;
  return (raw: string, parsed: unknown) => {
    counter += 1;
    void extra.sendNotification?.({
      method: "notifications/message",
      params: {
        level: "info",
        logger: `${SERVER_NAME}/${label}`,
        data: parsed ?? raw,
      },
    });
    if (progressToken !== undefined) {
      void extra.sendNotification?.({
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
    const result = await runClaudeDeepseek({
      prompt: args.prompt,
      sessionId,
      cwd: args.cwd,
      model: args.model,
      permissionMode: args.permission_mode,
      timeoutMs: args.timeout_ms,
      signal: extra.signal,
      onStreamMessage: makeStreamForwarder(extra as ToolExtra, "deepseek"),
    });
    const issuedId = result.sessionId || sessionId;
    issuedSessions.record(issuedId, sessionId);
    return buildResponse(issuedId, result);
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
    const result = await runClaudeDeepseek({
      prompt: args.prompt,
      resume: args.session_id,
      cwd: args.cwd,
      model: args.model,
      permissionMode: args.permission_mode,
      timeoutMs: args.timeout_ms,
      signal: extra.signal,
      onStreamMessage: makeStreamForwarder(extra as ToolExtra, "deepseek-reply"),
    });
    return buildResponse(result.sessionId || args.session_id, result);
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`[${SERVER_NAME}] fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});

#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { runClaudeDeepseek, type RunResult } from "./runner.js";

const SERVER_NAME = "deepseek-mcp";
const SERVER_VERSION = "0.2.0";

const server = new McpServer(
  { name: SERVER_NAME, version: SERVER_VERSION },
  { capabilities: { tools: {}, logging: {} } }
);

const commonShape = {
  cwd: z
    .string()
    .optional()
    .describe("Working directory for the OpenCode Go-backed Claude sub-session. Defaults to the MCP server's cwd."),
  api_key: z
    .string()
    .optional()
    .describe("OpenCode Go API key (oc_sk_...). Falls back to OPENCODE_API_KEY in the MCP server env."),
  model: z
    .string()
    .optional()
    .describe("Override the primary OpenCode Go model (default: deepseek-v4.1-flash, e.g. deepseek-v4-pro)."),
  permission_mode: z
    .enum(["default", "acceptEdits", "bypassPermissions", "plan"])
    .optional()
    .describe("Forwarded to `claude --permission-mode`. Defaults to claude's own default."),
  timeout_ms: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Hard timeout in milliseconds. The sub-session is killed on expiry."),
};

const startShape = {
  prompt: z.string().min(1).describe("The task / instructions for the OpenCode Go-backed sub-session."),
  ...commonShape,
};

const replyShape = {
  session_id: z
    .string()
    .min(1)
    .describe("session_id returned by a previous `deepseek` call (or any prior claude --session-id)."),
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
    ].join(" "),
    inputSchema: startShape,
  },
  async (args, extra) => {
    const sessionId = randomUUID();
    const result = await runClaudeDeepseek({
      prompt: args.prompt,
      sessionId,
      cwd: args.cwd,
      apiKey: args.api_key,
      model: args.model,
      permissionMode: args.permission_mode,
      timeoutMs: args.timeout_ms,
      onStreamMessage: makeStreamForwarder(extra as ToolExtra, "deepseek"),
    });
    return buildResponse(result.sessionId || sessionId, result);
  }
);

server.registerTool(
  "deepseek-reply",
  {
    title: "Continue an existing OpenCode Go-backed Claude Code session",
    description: [
      "Resume a previously started Claude Code sub-session (by session_id) and send a follow-up prompt.",
      "The sub-session keeps the same OpenCode Go backend configuration.",
    ].join(" "),
    inputSchema: replyShape,
  },
  async (args, extra) => {
    const result = await runClaudeDeepseek({
      prompt: args.prompt,
      resume: args.session_id,
      cwd: args.cwd,
      apiKey: args.api_key,
      model: args.model,
      permissionMode: args.permission_mode,
      timeoutMs: args.timeout_ms,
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

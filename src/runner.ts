import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import path from "node:path";
import { buildDeepseekEnv } from "./env.js";

export interface RunOptions {
  prompt: string;
  /** Set a fixed session id for a fresh session. Mutually exclusive with `resume`. */
  sessionId?: string;
  /** Resume an existing claude session by id. */
  resume?: string;
  cwd?: string;
  model?: string;
  /** "manual" | "acceptEdits" | "auto" | "dontAsk" | "plan" | "bypassPermissions". Forwarded to `claude --permission-mode`. */
  permissionMode?: string;
  /** Called for each stream-json line emitted by the sub-claude. */
  onStreamMessage?: (raw: string, parsed: unknown) => void;
  /** Hard timeout in ms. Defaults to 30 min; max 24 h. */
  timeoutMs?: number;
  /** Aborting kills the worker process group. */
  signal?: AbortSignal;
  /** Claude binary path. Defaults to `claude` on PATH; override is for tests only. */
  claudeBin?: string;
}

export interface RunResult {
  finalText: string;
  sessionId: string;
  exitCode: number;
  rawMessages: unknown[];
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  rawMessagesTruncated: boolean;
}

interface StreamMessage {
  type?: string;
  subtype?: string;
  session_id?: string;
  result?: string;
  message?: {
    content?: Array<{ type?: string; text?: string }>;
  };
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
export const MAX_TIMEOUT_MS = 86_400_000;
export const MAX_STREAM_BYTES = 4 * 1024 * 1024;
export const MAX_RAW_MESSAGES = 1000;
const MAX_ERROR_STDERR_BYTES = 4096;
const KILL_GRACE_MS = 3000;

export const PERMISSION_MODES = [
  "manual",
  "acceptEdits",
  "auto",
  "dontAsk",
  "plan",
  "bypassPermissions",
] as const;

export const DEFAULT_PERMISSION_MODE = "acceptEdits";

export function validateSessionId(value: string, label = "session_id"): string {
  if (!UUID_RE.test(value)) {
    throw new Error(`Invalid ${label}: must be a UUID (got ${JSON.stringify(value.slice(0, 80))}).`);
  }
  return value;
}

export function resolveTimeoutMs(timeoutMs?: number): number {
  if (timeoutMs === undefined) return DEFAULT_TIMEOUT_MS;
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs)) {
    throw new Error("timeout_ms must be a finite number of milliseconds.");
  }
  const ms = Math.floor(timeoutMs);
  if (ms <= 0) {
    throw new Error(`timeout_ms must be > 0 (got ${timeoutMs}).`);
  }
  if (ms > MAX_TIMEOUT_MS) {
    throw new Error(`timeout_ms must be <= ${MAX_TIMEOUT_MS} ms (24 h); got ${timeoutMs}.`);
  }
  return ms;
}

export function resolvePermissionMode(
  permissionMode?: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  const mode = permissionMode ?? env.OPENCODE_GO_WORKER_MODE ?? DEFAULT_PERMISSION_MODE;
  if (!(PERMISSION_MODES as readonly string[]).includes(mode)) {
    throw new Error(
      `Invalid permission mode ${JSON.stringify(mode)}. Valid modes: ${PERMISSION_MODES.join(", ")}.`
    );
  }
  if (mode === "bypassPermissions" && env.OPENCODE_GO_ALLOW_BYPASS !== "1") {
    throw new Error(
      'permission mode "bypassPermissions" requires OPENCODE_GO_ALLOW_BYPASS=1 in the MCP server env.'
    );
  }
  return mode;
}

export function resolveContainedCwd(cwd?: string, serverCwd: string = process.cwd()): string {
  let root: string;
  try {
    root = realpathSync(serverCwd);
  } catch {
    throw new Error(`Cannot resolve server cwd ${JSON.stringify(serverCwd)}.`);
  }
  if (cwd === undefined) return root;
  if (typeof cwd !== "string" || cwd.trim() === "") {
    throw new Error("cwd must be a non-empty path string.");
  }
  let candidate: string;
  try {
    candidate = realpathSync(path.resolve(root, cwd));
  } catch {
    throw new Error(`Invalid cwd ${JSON.stringify(cwd)}: path does not exist or cannot be resolved.`);
  }
  const rel = path.relative(root, candidate);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(
      `cwd ${JSON.stringify(cwd)} resolves outside the MCP server cwd ${JSON.stringify(root)}; access denied.`
    );
  }
  return candidate;
}

export function runClaudeDeepseek(opts: RunOptions): Promise<RunResult> {
  return new Promise<RunResult>((resolve, reject) => {
    const args = ["--print", "--output-format", "stream-json", "--verbose"];
    let env: NodeJS.ProcessEnv;
    let cwd: string;
    let permissionMode: string;
    let timeoutMs: number;

    try {
      if (opts.resume !== undefined) {
        validateSessionId(opts.resume, "session_id");
        args.push("--resume", opts.resume);
      } else if (opts.sessionId !== undefined) {
        validateSessionId(opts.sessionId, "session_id");
        args.push("--session-id", opts.sessionId);
      }
      permissionMode = resolvePermissionMode(opts.permissionMode);
      cwd = resolveContainedCwd(opts.cwd);
      timeoutMs = resolveTimeoutMs(opts.timeoutMs);
      env = buildDeepseekEnv({ primaryModel: opts.model });
    } catch (err) {
      reject(err);
      return;
    }

    if (opts.signal?.aborted) {
      reject(new Error("Worker aborted before start."));
      return;
    }

    args.push("--permission-mode", permissionMode);
    // End of options: the prompt is always a positional argument, even if it starts with "-".
    args.push("--", opts.prompt);

    const bin = opts.claudeBin ?? "claude";
    const child = spawn(bin, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });

    const rawMessages: unknown[] = [];
    let rawMessagesTruncated = false;
    let finalText = "";
    let resolvedSessionId = opts.sessionId ?? opts.resume ?? "";
    let stdoutBuf = "";
    let stdoutTruncated = false;
    let discardingLine = false;
    let stderrBuf = "";
    let stderrTruncated = false;
    let settled = false;
    let terminationReason: string | null = null;
    let killTimer: NodeJS.Timeout | undefined;

    const killGroup = (signal: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        try {
          child.kill(signal);
        } catch {
          // Process already gone.
        }
      }
    };

    const terminate = (reason: string) => {
      if (settled || terminationReason) return;
      terminationReason = reason;
      killGroup("SIGTERM");
      killTimer = setTimeout(() => killGroup("SIGKILL"), KILL_GRACE_MS);
      killTimer.unref();
    };

    const timer = setTimeout(() => {
      terminate(`Worker timed out after ${timeoutMs} ms.`);
    }, timeoutMs);

    const onAbort = () => terminate("Worker aborted by caller.");
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    const cleanup = () => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      opts.signal?.removeEventListener("abort", onAbort);
    };

    const handleLine = (line: string) => {
      if (!line.trim()) return;
      let parsed: StreamMessage | null = null;
      try {
        parsed = JSON.parse(line) as StreamMessage;
      } catch {
        // Non-JSON line; surface via callback but skip parsing.
        opts.onStreamMessage?.(line, null);
        return;
      }
      if (rawMessages.length < MAX_RAW_MESSAGES) {
        rawMessages.push(parsed);
      } else {
        rawMessagesTruncated = true;
      }
      if (parsed.session_id) resolvedSessionId = parsed.session_id;
      if (parsed.type === "assistant" && Array.isArray(parsed.message?.content)) {
        for (const block of parsed.message!.content!) {
          if (block.type === "text" && typeof block.text === "string") {
            finalText += block.text;
          }
        }
      }
      if (parsed.type === "result" && typeof parsed.result === "string") {
        finalText = parsed.result;
      }
      opts.onStreamMessage?.(line, parsed);
    };

    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => {
      let data = chunk;
      if (discardingLine) {
        const nl = data.indexOf("\n");
        if (nl === -1) return;
        data = data.slice(nl + 1);
        discardingLine = false;
      }
      stdoutBuf += data;
      let nl: number;
      while ((nl = stdoutBuf.indexOf("\n")) !== -1) {
        const line = stdoutBuf.slice(0, nl);
        stdoutBuf = stdoutBuf.slice(nl + 1);
        handleLine(line);
      }
      if (stdoutBuf.length > MAX_STREAM_BYTES) {
        stdoutBuf = "";
        stdoutTruncated = true;
        discardingLine = true;
      }
    });

    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => {
      if (stderrBuf.length >= MAX_STREAM_BYTES) {
        stderrTruncated = true;
        return;
      }
      const remaining = MAX_STREAM_BYTES - stderrBuf.length;
      if (chunk.length > remaining) {
        stderrBuf += chunk.slice(0, remaining);
        stderrTruncated = true;
      } else {
        stderrBuf += chunk;
      }
    });

    const settleReject = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    child.on("error", (err) => {
      settleReject(err);
    });

    child.on("close", (code, signal) => {
      if (settled) return;
      if (!discardingLine && stdoutBuf.length > 0) {
        const tail = stdoutBuf;
        stdoutBuf = "";
        handleLine(tail);
      }
      if (terminationReason) {
        settleReject(new Error(terminationReason));
        return;
      }
      const exitCode = code ?? -1;
      if (exitCode === 0) {
        settled = true;
        cleanup();
        resolve({
          finalText,
          sessionId: resolvedSessionId,
          exitCode,
          rawMessages,
          stdoutTruncated,
          stderrTruncated,
          rawMessagesTruncated,
        });
        return;
      }
      const stderrTail = stderrBuf.slice(0, MAX_ERROR_STDERR_BYTES);
      const notes: string[] = [];
      if (stdoutTruncated) notes.push("[stdout truncated]");
      if (stderrTruncated || stderrBuf.length > MAX_ERROR_STDERR_BYTES) notes.push("[stderr truncated]");
      const suffix = notes.length ? ` ${notes.join(" ")}` : "";
      const signalNote = signal ? ` (signal ${signal})` : "";
      const err = new Error(
        `claude exited with code ${exitCode}${signalNote}${stderrTail ? `: ${stderrTail.trim()}` : ""}${suffix}`
      );
      (err as Error & { stderr?: string; exitCode?: number }).stderr = stderrTail;
      (err as Error & { stderr?: string; exitCode?: number }).exitCode = exitCode;
      settleReject(err);
    });
  });
}

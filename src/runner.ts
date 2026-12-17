import { spawn } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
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
  finalTextTruncated: boolean;
  rawMessagesTruncated: boolean;
}

interface StreamMessage {
  type?: string;
  subtype?: string;
  session_id?: unknown;
  result?: string;
  message?: {
    content?: unknown;
  } | null;
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
export const MAX_TIMEOUT_MS = 86_400_000;
/** Per-line, stderr, rawMessages and finalText caps, in bytes (UTF-8). */
export const MAX_STREAM_BYTES = 4 * 1024 * 1024;
export const MAX_RAW_MESSAGES = 1000;
export const FINAL_TEXT_TRUNCATED_MARKER = "\n…[final text truncated]";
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
  if (typeof value !== "string" || !UUID_RE.test(value)) {
    throw new Error(`Invalid ${label}: must be a UUID (got ${JSON.stringify(String(value).slice(0, 80))}).`);
  }
  return value;
}

export function resolveTimeoutMs(timeoutMs?: number): number {
  if (timeoutMs === undefined) return DEFAULT_TIMEOUT_MS;
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || !Number.isInteger(timeoutMs)) {
    throw new Error("timeout_ms must be an integer number of milliseconds.");
  }
  if (timeoutMs <= 0) {
    throw new Error(`timeout_ms must be > 0 (got ${timeoutMs}).`);
  }
  if (timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(`timeout_ms must be <= ${MAX_TIMEOUT_MS} ms (24 h); got ${timeoutMs}.`);
  }
  return timeoutMs;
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
  let isDirectory = false;
  try {
    isDirectory = statSync(candidate).isDirectory();
  } catch {
    isDirectory = false;
  }
  if (!isDirectory) {
    throw new Error(`Invalid cwd ${JSON.stringify(cwd)}: path is not a directory.`);
  }
  return candidate;
}

/**
 * Returns the longest well-formed prefix of `str` whose UTF-8 byte length is <= maxBytes.
 * Never splits a surrogate pair (which would leave invalid UTF-16 / JSON).
 */
export function sliceToBytes(str: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(str) <= maxBytes) return str;
  let lo = 0;
  let hi = str.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(str.slice(0, mid)) <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  if (lo > 0) {
    const code = str.charCodeAt(lo - 1);
    if (code >= 0xd800 && code <= 0xdbff) lo -= 1;
  }
  return str.slice(0, lo);
}

export interface BoundedTextBuffer {
  text: string;
  bytes: number;
  truncated: boolean;
}

/**
 * Appends to a UTF-8 byte-capped buffer. Once truncated it never appends again, so later
 * chunks cannot be spliced onto a prefix whose tail was dropped.
 */
export function appendBoundedBytes(buf: BoundedTextBuffer, chunk: string, maxBytes: number): void {
  if (buf.truncated || buf.bytes >= maxBytes) {
    buf.truncated = true;
    return;
  }
  const remaining = maxBytes - buf.bytes;
  const chunkBytes = Buffer.byteLength(chunk);
  if (chunkBytes <= remaining) {
    buf.text += chunk;
    buf.bytes += chunkBytes;
    return;
  }
  const kept = sliceToBytes(chunk, remaining);
  buf.truncated = true;
  if (kept.length === 0) return;
  buf.text += kept;
  buf.bytes += Buffer.byteLength(kept);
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
    let rawMessagesBytes = 0;
    let rawMessagesTruncated = false;
    let finalText = "";
    let finalTextBytes = 0;
    let finalTextTruncated = false;
    let resolvedSessionId = opts.sessionId ?? opts.resume ?? "";
    let stdoutBuf = "";
    let lineBytes = 0;
    let lineOverflow = false;
    let stdoutTruncated = false;
    const stderrBuffer: BoundedTextBuffer = { text: "", bytes: 0, truncated: false };
    let settled = false;
    let terminationReason: string | null = null;
    let killTimer: NodeJS.Timeout | undefined;
    let groupWaitTimer: NodeJS.Timeout | undefined;
    let sigkillSent = false;

    const appendFinalText = (text: string) => {
      if (finalTextTruncated) return;
      const addBytes = Buffer.byteLength(text);
      if (finalTextBytes + addBytes <= MAX_STREAM_BYTES) {
        finalText += text;
        finalTextBytes += addBytes;
        return;
      }
      const markerBytes = Buffer.byteLength(FINAL_TEXT_TRUNCATED_MARKER);
      const keep = Math.max(0, MAX_STREAM_BYTES - markerBytes);
      if (finalTextBytes > keep) {
        // Existing text must lose its tail: keep the valid prefix and append ONLY the
        // marker (never splice bytes of the new text onto the dropped tail).
        finalText = sliceToBytes(finalText, keep) + FINAL_TEXT_TRUNCATED_MARKER;
      } else {
        const room = Math.max(0, keep - finalTextBytes);
        finalText += sliceToBytes(text, room) + FINAL_TEXT_TRUNCATED_MARKER;
      }
      finalTextBytes = Buffer.byteLength(finalText);
      finalTextTruncated = true;
    };

    const replaceFinalText = (text: string) => {
      finalText = "";
      finalTextBytes = 0;
      finalTextTruncated = false;
      appendFinalText(text);
    };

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

    const groupAlive = (): boolean => {
      if (child.pid === undefined) return false;
      try {
        process.kill(-child.pid, 0);
        return true;
      } catch (err) {
        return (err as NodeJS.ErrnoException).code === "EPERM";
      }
    };

    const scheduleSigkill = () => {
      killTimer = setTimeout(() => {
        killTimer = undefined;
        sigkillSent = true;
        killGroup("SIGKILL");
      }, KILL_GRACE_MS);
      killTimer.unref();
    };

    const terminate = (reason: string) => {
      if (settled || terminationReason) return;
      terminationReason = reason;
      killGroup("SIGTERM");
      scheduleSigkill();
    };

    const timer = setTimeout(() => {
      terminate(`Worker timed out after ${timeoutMs} ms.`);
    }, timeoutMs);

    const onAbort = () => terminate("Worker aborted by caller.");
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    const cleanup = (clearKillTimer = true) => {
      clearTimeout(timer);
      if (groupWaitTimer) {
        clearTimeout(groupWaitTimer);
        groupWaitTimer = undefined;
      }
      if (clearKillTimer && killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
      opts.signal?.removeEventListener("abort", onAbort);
    };

    const handleLine = (line: string) => {
      if (!line.trim()) return;
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        // Non-JSON line; surface via callback but skip parsing.
        opts.onStreamMessage?.(line, null);
        return;
      }
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        // Non-object JSON (null/array/primitive) is not a stream-json message.
        opts.onStreamMessage?.(line, null);
        return;
      }
      const parsed = value as StreamMessage;

      const lineSize = Buffer.byteLength(line);
      if (rawMessages.length >= MAX_RAW_MESSAGES || rawMessagesBytes + lineSize > MAX_STREAM_BYTES) {
        rawMessagesTruncated = true;
      } else {
        rawMessages.push(parsed);
        rawMessagesBytes += lineSize;
      }

      // Only trust session ids from system/result events and only if they are well-formed UUIDs.
      if (
        typeof parsed.session_id === "string" &&
        UUID_RE.test(parsed.session_id) &&
        (parsed.type === "system" || parsed.type === "result")
      ) {
        resolvedSessionId = parsed.session_id;
      }

      if (parsed.type === "assistant" && parsed.message && typeof parsed.message === "object") {
        const content = parsed.message.content;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (
              block &&
              typeof block === "object" &&
              (block as { type?: unknown }).type === "text" &&
              typeof (block as { text?: unknown }).text === "string"
            ) {
              appendFinalText((block as { text: string }).text);
            }
          }
        }
      }
      if (parsed.type === "result" && typeof parsed.result === "string") {
        replaceFinalText(parsed.result);
      }
      opts.onStreamMessage?.(line, parsed);
    };

    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => {
      let pos = 0;
      while (pos < chunk.length) {
        const nl = chunk.indexOf("\n", pos);
        const piece = nl === -1 ? chunk.slice(pos) : chunk.slice(pos, nl);
        if (piece.length > 0 && !lineOverflow) {
          const pieceBytes = Buffer.byteLength(piece);
          if (lineBytes + pieceBytes > MAX_STREAM_BYTES) {
            // Oversized line: stop buffering it, skip it when its newline arrives,
            // and keep reading subsequent lines so a later result event is still seen.
            lineOverflow = true;
            lineBytes = 0;
            stdoutBuf = "";
            stdoutTruncated = true;
          } else {
            stdoutBuf += piece;
            lineBytes += pieceBytes;
          }
        }
        if (nl === -1) break;
        if (lineOverflow) {
          lineOverflow = false;
          lineBytes = 0;
          stdoutBuf = "";
        } else {
          const line = stdoutBuf;
          stdoutBuf = "";
          lineBytes = 0;
          handleLine(line);
        }
        pos = nl + 1;
      }
    });

    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => {
      appendBoundedBytes(stderrBuffer, chunk, MAX_STREAM_BYTES);
    });

    const settleReject = (err: Error, keepKillTimer = false) => {
      if (settled) return;
      settled = true;
      cleanup(!keepKillTimer);
      reject(err);
    };

    child.on("error", (err) => {
      settleReject(err);
    });

    child.on("close", (code, signal) => {
      if (settled) return;
      if (!lineOverflow && stdoutBuf.length > 0) {
        const tail = stdoutBuf;
        stdoutBuf = "";
        lineBytes = 0;
        handleLine(tail);
      }
      if (terminationReason) {
        const reason = terminationReason;
        if (!groupAlive()) {
          settleReject(new Error(reason));
          return;
        }
        // Leader is gone but the process group still has members (e.g. a SIGTERM-ignoring
        // grandchild). Keep the SIGKILL timer armed and reject only once the group is gone
        // (bounded), so callers such as shutdown() cannot exit before SIGKILL lands.
        if (!killTimer && !sigkillSent) scheduleSigkill();
        const waitStart = Date.now();
        const pollGroup = () => {
          if (settled) return;
          if (!groupAlive()) {
            settleReject(new Error(reason));
            return;
          }
          if (Date.now() - waitStart >= KILL_GRACE_MS + 2000) {
            settleReject(new Error(reason), true);
            return;
          }
          groupWaitTimer = setTimeout(pollGroup, 50);
        };
        pollGroup();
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
          stderrTruncated: stderrBuffer.truncated,
          finalTextTruncated,
          rawMessagesTruncated,
        });
        return;
      }
      const stderrTail = sliceToBytes(stderrBuffer.text, MAX_ERROR_STDERR_BYTES);
      const notes: string[] = [];
      if (stdoutTruncated) notes.push("[stdout truncated]");
      if (stderrBuffer.truncated || Buffer.byteLength(stderrBuffer.text) > MAX_ERROR_STDERR_BYTES) {
        notes.push("[stderr truncated]");
      }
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

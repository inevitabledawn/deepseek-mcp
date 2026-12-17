import { UUID_RE, validateSessionId } from "./runner.js";

/**
 * Tracks session ids issued by this server process. `deepseek-reply` only resumes
 * sessions created here since server start, so a caller cannot point --resume at an
 * arbitrary local Claude Code session and forward its transcript to OpenCode Go.
 */
export class SessionRegistry {
  private readonly issued = new Set<string>();

  record(...sessionIds: Array<string | undefined>): void {
    for (const id of sessionIds) {
      if (id && UUID_RE.test(id)) this.issued.add(id);
    }
  }

  has(sessionId: string): boolean {
    return this.issued.has(sessionId);
  }

  assertKnown(sessionId: string): string {
    validateSessionId(sessionId, "session_id");
    if (!this.issued.has(sessionId)) {
      throw new Error(
        "Unknown session_id: deepseek-reply only resumes sessions started by this deepseek-mcp server process since it started."
      );
    }
    return sessionId;
  }
}

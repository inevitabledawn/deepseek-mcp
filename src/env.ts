export interface DeepseekEnvOptions {
  baseUrl?: string;
  primaryModel?: string;
  haikuModel?: string;
  subagentModel?: string;
  effortLevel?: string;
}

const DEFAULT_BASE_URL = "https://opencode.ai/inference/go/anthropic";
const DEFAULT_PRIMARY_MODEL = "deepseek-v4.1-flash";
const DEFAULT_HAIKU_MODEL = "deepseek-v4.1-flash";
const DEFAULT_SUBAGENT_MODEL = "deepseek-v4.1-flash";
const DEFAULT_EFFORT_LEVEL = "max";

// Allowlist-by-exception: drop whole families of credentials/routing vars instead of
// cherry-picking known-bad keys, so new provider vars cannot leak into the child.
// Matching is case-insensitive because Windows env keys can be lowercase/mixed-case.
const STRIP_PREFIXES = [
  "ANTHROPIC_",
  "CLAUDE_CODE_",
  "CLAUDECODE_",
  "OPENAI_",
  "DEEPSEEK_",
  "GEMINI_",
  "GOOGLE_",
  "GCP_",
  "AWS_",
  "AZURE_",
  "VERTEX_",
  "OPENCODE_",
];

const STRIP_EXACT = new Set(["CLAUDECODE", "GITHUB_TOKEN", "GH_TOKEN", "NPM_TOKEN"]);

const KEEP_EXACT = new Set(["CLAUDE_CONFIG_DIR"]);

export function isStrippedEnvKey(key: string): boolean {
  const normalized = key.toUpperCase();
  if (STRIP_EXACT.has(normalized)) return true;
  if (normalized.startsWith("CLAUDE_")) return !KEEP_EXACT.has(normalized);
  return STRIP_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

export function buildDeepseekEnv(opts: DeepseekEnvOptions = {}): NodeJS.ProcessEnv {
  const key = process.env.OPENCODE_API_KEY?.trim();
  if (!key) {
    throw new Error(
      "OpenCode Go API key required (oc_sk_...). Set OPENCODE_API_KEY in the MCP server env."
    );
  }

  const primary = opts.primaryModel ?? DEFAULT_PRIMARY_MODEL;
  const haiku = opts.haikuModel ?? DEFAULT_HAIKU_MODEL;
  const subagent = opts.subagentModel ?? DEFAULT_SUBAGENT_MODEL;

  const inherited: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (isStrippedEnvKey(k)) continue;
    inherited[k] = v;
  }

  return {
    ...inherited,
    OPENCODE_GO_WORKER: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    ANTHROPIC_BASE_URL: opts.baseUrl ?? DEFAULT_BASE_URL,
    ANTHROPIC_AUTH_TOKEN: key,
    ANTHROPIC_MODEL: primary,
    ANTHROPIC_DEFAULT_OPUS_MODEL: primary,
    ANTHROPIC_DEFAULT_SONNET_MODEL: primary,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: haiku,
    CLAUDE_CODE_SUBAGENT_MODEL: subagent,
    CLAUDE_CODE_EFFORT_LEVEL: opts.effortLevel ?? DEFAULT_EFFORT_LEVEL,
  };
}

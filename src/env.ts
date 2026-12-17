export interface DeepseekEnvOptions {
  apiKey?: string;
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

const STRIP_KEYS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_BEDROCK_BASE_URL",
  "ANTHROPIC_VERTEX_BASE_URL",
  "CLAUDE_CODE_SUBAGENT_MODEL",
  "CLAUDE_CODE_EFFORT_LEVEL",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
];

export function buildDeepseekEnv(opts: DeepseekEnvOptions = {}): NodeJS.ProcessEnv {
  const key = opts.apiKey ?? process.env.OPENCODE_API_KEY;
  if (!key) {
    throw new Error(
      "OpenCode Go API key required (oc_sk_...). Pass api_key in the tool call or set OPENCODE_API_KEY in the MCP server env."
    );
  }

  const primary = opts.primaryModel ?? DEFAULT_PRIMARY_MODEL;
  const haiku = opts.haikuModel ?? DEFAULT_HAIKU_MODEL;
  const subagent = opts.subagentModel ?? DEFAULT_SUBAGENT_MODEL;

  const inherited: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (STRIP_KEYS.includes(k)) continue;
    inherited[k] = v;
  }

  return {
    ...inherited,
    OPENCODE_GO_WORKER: "1",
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

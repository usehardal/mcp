import { z } from "zod";

export const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().default(1922),

  OAUTH_ISSUER: z.string().url().default("http://localhost:1919"),
  BEACON_API_URL: z.string().url().default("http://localhost:1919"),
  MCP_RESOURCE: z.string().url().default("http://localhost:1922"),
  REPORTS_API_RESOURCE: z.string().url().default("http://localhost:1919/v1"),
  MCP_REPORTS_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(2).default(300),
  MCP_REPORTS_TENANT_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(2).default(600),
  MCP_TOOL_DEADLINE_MS: z.coerce.number().int().min(1000).default(20_000),
  MCP_BEACON_AUTH_TIMEOUT_MS: z.coerce.number().int().min(100).default(5_000),
  MCP_PREAUTH_MAX_IN_FLIGHT: z.coerce.number().int().min(1).default(8),
  MCP_CONCURRENCY_WAIT_MS: z.coerce.number().int().min(0).default(2_000),
  MCP_TENANT_MAX_IN_FLIGHT: z.coerce.number().int().min(1).default(3),
  MCP_USER_MAX_IN_FLIGHT: z.coerce.number().int().min(1).default(2),
  MCP_UPSTREAM_BODY_LIMIT_BYTES: z.coerce.number().int().min(1024).default(2 * 1024 * 1024),
  MCP_MAX_REQUEST_BODY_BYTES: z.coerce.number().int().min(1024).default(1024 * 1024),
  MCP_REPORT_SELECTION_KEY: z.union([z.literal(""), z.string().regex(/^[A-Za-z0-9_-]{43}$/)]).optional(),

  SERVICE_CLIENT_ID: z.string().min(1).default("hardal-mcp"),
  SERVICE_PRIVATE_JWK_PATH: z.string().optional(),
  SERVICE_PRIVATE_JWK_VAULT_URL: z.string().url().optional(),

  POSTHOG_ENABLED: z.enum(["true", "false"]).default("false"),
  POSTHOG_PROJECT_TOKEN: z.string().optional(),
  POSTHOG_HOST: z.string().url().default("https://eu.i.posthog.com"),

  OPENAI_APPS_CHALLENGE_TOKEN: z.string().optional(),
  MUSE_CHALLENGE_TOKEN: z.string().optional(),
});

export type AppConfig = ReturnType<typeof loadEnv>;

export function loadEnv() {
  const parsed = envSchema.safeParse(process.env);

  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("\n");
    throw new Error(`Environment validation failed:\n${details}`);
  }

  const env = parsed.data;

  if (env.NODE_ENV === "production" && !env.SERVICE_PRIVATE_JWK_VAULT_URL) {
    throw new Error("SERVICE_PRIVATE_JWK_VAULT_URL is required in production");
  }

  return {
    nodeEnv: env.NODE_ENV,
    server: {
      port: env.PORT,
      maxRequestBodyBytes: env.MCP_MAX_REQUEST_BODY_BYTES,
    },
    reports: {
      rateLimitPerMinute: env.MCP_REPORTS_RATE_LIMIT_PER_MINUTE,
      tenantRateLimitPerMinute: env.MCP_REPORTS_TENANT_RATE_LIMIT_PER_MINUTE,
      toolDeadlineMs: env.MCP_TOOL_DEADLINE_MS,
      concurrencyWaitMs: env.MCP_CONCURRENCY_WAIT_MS,
      tenantMaxInFlight: env.MCP_TENANT_MAX_IN_FLIGHT,
      userMaxInFlight: env.MCP_USER_MAX_IN_FLIGHT,
      upstreamBodyLimitBytes: env.MCP_UPSTREAM_BODY_LIMIT_BYTES,
      selectionKey: env.MCP_REPORT_SELECTION_KEY || undefined,
    },
    oauth: {
      issuer: env.OAUTH_ISSUER,
      beaconApiUrl: env.BEACON_API_URL,
      mcpResource: env.MCP_RESOURCE,
      reportsApiResource: env.REPORTS_API_RESOURCE,
      authTimeoutMs: env.MCP_BEACON_AUTH_TIMEOUT_MS,
      preAuthMaxInFlight: env.MCP_PREAUTH_MAX_IN_FLIGHT,
      protectedResourceMetadataPath: "/.well-known/oauth-protected-resource",
    },
    serviceIdentity: {
      clientId: env.SERVICE_CLIENT_ID,
      privateJwkPath: env.SERVICE_PRIVATE_JWK_PATH,
      privateJwkVaultUrl: env.SERVICE_PRIVATE_JWK_VAULT_URL,
    },
    analytics: {
      enabled: env.POSTHOG_ENABLED === "true",
      projectToken: env.POSTHOG_PROJECT_TOKEN || undefined,
      host: env.POSTHOG_HOST,
    },
    openaiAppsChallengeToken: env.OPENAI_APPS_CHALLENGE_TOKEN || undefined,
    museChallengeToken: env.MUSE_CHALLENGE_TOKEN || undefined,
  };
}

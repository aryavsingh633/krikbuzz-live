export type NodeEnv = 'development' | 'test' | 'production';

export interface AppEnv {
  nodeEnv: NodeEnv;
  port: number;
  databaseUrl: string;
  jwtSecret: string;
  jwtExpiresIn: string;
  jwtIssuer: string;
  jwtAudience: string;
  bcryptRounds: number;
  trustProxy: boolean | number;
  authRateLimitWindowMs: number;
  authRateLimitMaxIp: number;
  authRateLimitMaxLoginAccount: number;
  authMaxConcurrentBcrypt: number;
  simulatorEnabled: boolean;
  simulatorIntervalMs: number;
  simulatorLeaseDurationMs: number;
  simulatorLeaseRenewIntervalMs: number;
  wsHeartbeatIntervalMs: number;
  wsReconcileIntervalMs: number;
  wsMaxConnections: number;
  wsMaxConcurrentUpgrades: number;
  wsMaxPayloadBytes: number;
  wsMaxBufferedBytes: number;
  wsReplayBatchSize: number;
  wsMaxReplayBufferEvents: number;
  wsMaxConcurrentReplays: number;
  wsAllowedOrigins: string[];
  aiProvider: 'groq' | 'openrouter';
  groqApiKey: string;
  groqBaseUrl: string;
  groqModerationModel: string;
  openRouterApiKey: string;
  openRouterBaseUrl: string;
  openRouterModerationModel: string;
  aiModerationTimeoutMs: number;
  aiModerationMaxConcurrent: number;
  aiModerationMaxRequestsPerMinute: number;
}

const VALID_NODE_ENVS: ReadonlySet<string> = new Set([
  'development',
  'test',
  'production',
]);

const MIN_JWT_SECRET_BYTES = 32;
const INSECURE_PLACEHOLDER_SUBSTRINGS = ['change_me', 'replace_with', 'your_secret'];

function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  name: string,
  min: number,
  max: number,
  errors: string[],
): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    errors.push(`${name} must be an integer between ${min} and ${max} (received "${raw}")`);
    return fallback;
  }
  return value;
}

function parseTrustProxy(raw: string | undefined, errors: string[]): boolean | number {
  if (raw === undefined || raw.trim() === '' || raw === 'false') return false;
  if (raw === 'true') return true;
  const hops = Number(raw);
  if (Number.isInteger(hops) && hops >= 0 && hops <= 10) return hops;
  errors.push(`TRUST_PROXY must be false, true, or an integer hop count (0-10)`);
  return false;
}

/**
 * Validates required backend environment variables at runtime.
 * Uses pure TypeScript guards (no Zod) so invalid configs fail fast on startup.
 */
export function parseEnv(raw: NodeJS.ProcessEnv): AppEnv {
  const errors: string[] = [];

  const rawNodeEnv = raw.NODE_ENV ?? 'development';
  if (!VALID_NODE_ENVS.has(rawNodeEnv)) {
    errors.push(
      `NODE_ENV must be one of development, test, production (received "${rawNodeEnv}")`,
    );
  }

  const port = parsePositiveInt(raw.PORT, 4000, 'PORT', 1, 65535, errors);

  const databaseUrl = (raw.DATABASE_URL ?? '').trim();
  if (!databaseUrl) {
    errors.push('DATABASE_URL is required and cannot be empty');
  } else {
    try {
      const parsed = new URL(databaseUrl);
      if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
        errors.push('DATABASE_URL must use postgresql:// or postgres:// protocol');
      }
    } catch {
      errors.push('DATABASE_URL must be a valid URL');
    }
  }

  const jwtSecret = raw.JWT_SECRET ?? '';
  const trimmedSecret = jwtSecret.trim();
  if (!trimmedSecret) {
    errors.push('JWT_SECRET is required and cannot be empty');
  } else if (Buffer.byteLength(trimmedSecret, 'utf8') < MIN_JWT_SECRET_BYTES) {
    errors.push(`JWT_SECRET must be at least ${MIN_JWT_SECRET_BYTES} bytes long`);
  } else if (
    INSECURE_PLACEHOLDER_SUBSTRINGS.some((s) => trimmedSecret.toLowerCase().includes(s))
  ) {
    errors.push('JWT_SECRET must not use an example placeholder value');
  }

  const jwtExpiresIn = (raw.JWT_EXPIRES_IN ?? '24h').trim() || '24h';
  const jwtIssuer = (raw.JWT_ISSUER ?? 'krikbuzz-live').trim() || 'krikbuzz-live';
  const jwtAudience = (raw.JWT_AUDIENCE ?? 'krikbuzz-live-api').trim() || 'krikbuzz-live-api';

  // Cost 12 offers strong offline brute-force resistance while staying practical on modern CPUs.
  // Enforce >=10 in production (cost 4-9 allowed only for fast local/test execution) and <=15 everywhere.
  const minBcryptRounds = rawNodeEnv === 'production' ? 10 : 4;
  const bcryptRounds = parsePositiveInt(
    raw.BCRYPT_ROUNDS,
    12,
    'BCRYPT_ROUNDS',
    minBcryptRounds,
    15,
    errors,
  );
  // Default false prevents trusting arbitrary client-spoofed X-Forwarded-For headers.
  const trustProxy = parseTrustProxy(raw.TRUST_PROXY, errors);

  const authRateLimitWindowMs = parsePositiveInt(
    raw.AUTH_RATE_LIMIT_WINDOW_MS,
    60_000,
    'AUTH_RATE_LIMIT_WINDOW_MS',
    1_000,
    3_600_000,
    errors,
  );
  const authRateLimitMaxIp = parsePositiveInt(
    raw.AUTH_RATE_LIMIT_MAX_IP,
    20,
    'AUTH_RATE_LIMIT_MAX_IP',
    1,
    1_000,
    errors,
  );
  const authRateLimitMaxLoginAccount = parsePositiveInt(
    raw.AUTH_RATE_LIMIT_MAX_LOGIN_ACCOUNT,
    10,
    'AUTH_RATE_LIMIT_MAX_LOGIN_ACCOUNT',
    1,
    1_000,
    errors,
  );
  const authMaxConcurrentBcrypt = parsePositiveInt(
    raw.AUTH_MAX_CONCURRENT_BCRYPT,
    8,
    'AUTH_MAX_CONCURRENT_BCRYPT',
    1,
    100,
    errors,
  );

  const rawSimEnabled = (raw.SIMULATOR_ENABLED ?? 'true').trim().toLowerCase();
  if (rawSimEnabled !== 'true' && rawSimEnabled !== 'false') {
    errors.push(`SIMULATOR_ENABLED must be "true" or "false" (received "${raw.SIMULATOR_ENABLED}")`);
  }
  const simulatorEnabled = rawSimEnabled !== 'false';

  // Clamp normal interval to <=2500ms so normal jitter remains safely under the official 3000ms cadence.
  const simulatorIntervalMs = parsePositiveInt(
    raw.SIMULATOR_INTERVAL_MS,
    2_000,
    'SIMULATOR_INTERVAL_MS',
    100,
    2_500,
    errors,
  );
  const simulatorLeaseDurationMs = parsePositiveInt(
    raw.SIMULATOR_LEASE_DURATION_MS,
    10_000,
    'SIMULATOR_LEASE_DURATION_MS',
    2_000,
    60_000,
    errors,
  );
  const simulatorLeaseRenewIntervalMs = parsePositiveInt(
    raw.SIMULATOR_LEASE_RENEW_INTERVAL_MS,
    3_000,
    'SIMULATOR_LEASE_RENEW_INTERVAL_MS',
    500,
    30_000,
    errors,
  );
  if (simulatorLeaseRenewIntervalMs * 2 >= simulatorLeaseDurationMs) {
    errors.push(
      'SIMULATOR_LEASE_RENEW_INTERVAL_MS must be strictly less than half of SIMULATOR_LEASE_DURATION_MS',
    );
  }

  const wsHeartbeatIntervalMs = parsePositiveInt(
    raw.WS_HEARTBEAT_INTERVAL_MS,
    30_000,
    'WS_HEARTBEAT_INTERVAL_MS',
    1_000,
    120_000,
    errors,
  );
  const wsReconcileIntervalMs = parsePositiveInt(
    raw.WS_RECONCILE_INTERVAL_MS,
    1_000,
    'WS_RECONCILE_INTERVAL_MS',
    200,
    30_000,
    errors,
  );
  const wsMaxConnections = parsePositiveInt(
    raw.WS_MAX_CONNECTIONS,
    500,
    'WS_MAX_CONNECTIONS',
    50,
    10_000,
    errors,
  );
  const wsMaxConcurrentUpgrades = parsePositiveInt(
    raw.WS_MAX_CONCURRENT_UPGRADES,
    100,
    'WS_MAX_CONCURRENT_UPGRADES',
    10,
    1_000,
    errors,
  );
  const wsMaxPayloadBytes = parsePositiveInt(
    raw.WS_MAX_PAYLOAD_BYTES,
    16_384,
    'WS_MAX_PAYLOAD_BYTES',
    1_024,
    1_048_576,
    errors,
  );
  const wsMaxBufferedBytes = parsePositiveInt(
    raw.WS_MAX_BUFFERED_BYTES,
    1_048_576,
    'WS_MAX_BUFFERED_BYTES',
    16_384,
    16_777_216,
    errors,
  );
  const wsReplayBatchSize = parsePositiveInt(
    raw.WS_REPLAY_BATCH_SIZE,
    500,
    'WS_REPLAY_BATCH_SIZE',
    10,
    2_000,
    errors,
  );
  const wsMaxReplayBufferEvents = parsePositiveInt(
    raw.WS_MAX_REPLAY_BUFFER_EVENTS,
    500,
    'WS_MAX_REPLAY_BUFFER_EVENTS',
    10,
    5_000,
    errors,
  );
  const wsMaxConcurrentReplays = parsePositiveInt(
    raw.WS_MAX_CONCURRENT_REPLAYS,
    20,
    'WS_MAX_CONCURRENT_REPLAYS',
    1,
    200,
    errors,
  );

  const rawOrigins = (raw.WS_ALLOWED_ORIGINS ?? '').trim();
  const wsAllowedOrigins = rawOrigins
    ? rawOrigins
        .split(',')
        .map((o) => o.trim())
        .filter(Boolean)
    : rawNodeEnv === 'production'
      ? []
      : ['http://localhost:5173', 'http://127.0.0.1:5173'];
  for (const origin of wsAllowedOrigins) {
    try {
      const parsed = new URL(origin);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        errors.push(`WS_ALLOWED_ORIGINS entry must use http:// or https:// (received "${origin}")`);
      }
    } catch {
      errors.push(`WS_ALLOWED_ORIGINS contains invalid URL "${origin}"`);
    }
  }

  const rawAiProvider = (raw.AI_PROVIDER ?? 'openrouter').trim().toLowerCase();
  if (rawAiProvider !== 'groq' && rawAiProvider !== 'openrouter') {
    errors.push(
      `AI_PROVIDER must be "groq" or "openrouter" (received "${raw.AI_PROVIDER}")`,
    );
  }
  const aiProvider: 'groq' | 'openrouter' = rawAiProvider === 'groq' ? 'groq' : 'openrouter';

  function validateProviderBaseUrl(
    rawUrl: string | undefined,
    defaultUrl: string,
    envName: string,
    allowCustomFlagName: string,
    officialDomain: string,
  ): string {
    const allowCustom = (raw[allowCustomFlagName] ?? 'false').trim().toLowerCase() === 'true';
    const value = (rawUrl ?? defaultUrl).trim().replace(/\/+$/, '');
    if (!value) {
      errors.push(`${envName} cannot be empty`);
      return defaultUrl;
    }
    try {
      const parsed = new URL(value);
      const host = parsed.hostname.toLowerCase();
      const isLoopback =
        host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
      const isOfficialHost = host === officialDomain || host.endsWith(`.${officialDomain}`);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        errors.push(`${envName} must use http:// or https:// protocol`);
      } else if (parsed.username || parsed.password) {
        errors.push(`${envName} must not contain embedded credentials`);
      } else if (rawNodeEnv === 'production' && parsed.protocol !== 'https:') {
        errors.push(`${envName} must use https:// in production`);
      } else if (!allowCustom && !isOfficialHost && !(rawNodeEnv !== 'production' && isLoopback)) {
        errors.push(
          `${envName} must point to ${officialDomain} (set ${allowCustomFlagName}=true for a trusted proxy)`,
        );
      }
    } catch {
      errors.push(`${envName} must be a valid URL (received "${value}")`);
    }
    return value;
  }

  const groqApiKey = (raw.GROQ_API_KEY ?? '').trim();
  const groqBaseUrl = validateProviderBaseUrl(
    raw.GROQ_BASE_URL,
    'https://api.groq.com/openai/v1',
    'GROQ_BASE_URL',
    'GROQ_ALLOW_CUSTOM_BASE_URL',
    'groq.com',
  );
  const groqModerationModel = (raw.GROQ_MODERATION_MODEL ?? '').trim();

  const openRouterApiKey = (raw.OPENROUTER_API_KEY ?? '').trim();
  const openRouterBaseUrl = validateProviderBaseUrl(
    raw.OPENROUTER_BASE_URL,
    'https://openrouter.ai/api/v1',
    'OPENROUTER_BASE_URL',
    'OPENROUTER_ALLOW_CUSTOM_BASE_URL',
    'openrouter.ai',
  );
  const openRouterModerationModel = (raw.OPENROUTER_MODERATION_MODEL ?? '').trim();

  const aiModerationTimeoutMs = parsePositiveInt(
    raw.AI_MODERATION_TIMEOUT_MS,
    10_000,
    'AI_MODERATION_TIMEOUT_MS',
    500,
    30_000,
    errors,
  );
  const aiModerationMaxConcurrent = parsePositiveInt(
    raw.AI_MODERATION_MAX_CONCURRENT,
    aiProvider === 'groq' ? 2 : 8,
    'AI_MODERATION_MAX_CONCURRENT',
    1,
    100,
    errors,
  );
  // Conservative default for Groq free tier (30 RPM official limit for openai/gpt-oss-20b).
  const aiModerationMaxRequestsPerMinute = parsePositiveInt(
    raw.AI_MODERATION_MAX_REQUESTS_PER_MINUTE,
    aiProvider === 'groq' ? 25 : 120,
    'AI_MODERATION_MAX_REQUESTS_PER_MINUTE',
    1,
    10_000,
    errors,
  );

  if (errors.length > 0) {
    throw new Error(`Invalid environment configuration:\n- ${errors.join('\n- ')}`);
  }

  return {
    nodeEnv: rawNodeEnv as NodeEnv,
    port,
    databaseUrl,
    jwtSecret: trimmedSecret,
    jwtExpiresIn,
    jwtIssuer,
    jwtAudience,
    bcryptRounds,
    trustProxy,
    authRateLimitWindowMs,
    authRateLimitMaxIp,
    authRateLimitMaxLoginAccount,
    authMaxConcurrentBcrypt,
    simulatorEnabled,
    simulatorIntervalMs,
    simulatorLeaseDurationMs,
    simulatorLeaseRenewIntervalMs,
    wsHeartbeatIntervalMs,
    wsReconcileIntervalMs,
    wsMaxConnections,
    wsMaxConcurrentUpgrades,
    wsMaxPayloadBytes,
    wsMaxBufferedBytes,
    wsReplayBatchSize,
    wsMaxReplayBufferEvents,
    wsMaxConcurrentReplays,
    wsAllowedOrigins,
    aiProvider,
    groqApiKey,
    groqBaseUrl,
    groqModerationModel,
    openRouterApiKey,
    openRouterBaseUrl,
    openRouterModerationModel,
    aiModerationTimeoutMs,
    aiModerationMaxConcurrent,
    aiModerationMaxRequestsPerMinute,
  };
}

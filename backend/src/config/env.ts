export type NodeEnv = 'development' | 'test' | 'production';

export interface AppEnv {
  nodeEnv: NodeEnv;
  port: number;
  databaseUrl: string;
}

const VALID_NODE_ENVS: ReadonlySet<string> = new Set([
  'development',
  'test',
  'production',
]);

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

  const rawPort = raw.PORT ?? '4000';
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    errors.push(`PORT must be an integer between 1 and 65535 (received "${rawPort}")`);
  }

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

  if (errors.length > 0) {
    throw new Error(`Invalid environment configuration:\n- ${errors.join('\n- ')}`);
  }

  return {
    nodeEnv: rawNodeEnv as NodeEnv,
    port,
    databaseUrl,
  };
}

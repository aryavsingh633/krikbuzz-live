import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'src/__tests__/**/*.test.ts'],
    clearMocks: true,
    restoreMocks: true,
    // Integration suites share krikbuzz_test tables (notably ai_usage_events, which restricts
    // provider to {'groq','openrouter'}). Serializing test files eliminates cross-file races.
    fileParallelism: false,
  },
});

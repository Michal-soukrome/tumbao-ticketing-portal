import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/unit/**/*.test.ts', 'tests/database/**/*.test.ts'],
    environment: 'node',
    // Database tests share one Postgres and some operations are global (the expiry
    // sweeper, the e-mail outbox queue), so test files run one after another.
    fileParallelism: false,
  },
})

import { defineConfig } from 'vitest/config'
export default defineConfig({ test: { include: ['tests/controller/**/*.spec.ts'], retry: 0, fileParallelism: false } })

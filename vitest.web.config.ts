import { defineConfig } from 'vitest/config'
export default defineConfig({ test: { include: ['tests/web/**/*.spec.tsx'], retry: 0 } })

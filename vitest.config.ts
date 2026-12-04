import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    unstubGlobals: true,
    setupFiles: ['./vitest.setup.ts'],
    // The cli-*.test.ts files start the built CLI, up to 18 times in one test,
    // while the other files run beside them. The default of 5 s is then a
    // matter of how busy the machine is.
    testTimeout: 20_000,
  },
})

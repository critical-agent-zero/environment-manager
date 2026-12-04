import { afterEach } from 'vitest'

// The cli-*.test.ts files start the built CLI with execFileSync, and their
// tests and hooks are synchronous. A whole file of them then runs without the
// worker's event loop getting a turn, so the worker cannot read the main
// process's replies. Past 60 s vitest reports `Timeout calling "onTaskUpdate"`
// and the run exits 1 although every test passed. One turn of the event loop
// after each test lets the replies in.
//
// The function is captured here, before any test installs fake timers.
const realSetImmediate = setImmediate

afterEach(() => new Promise<void>((resolve) => { realSetImmediate(resolve) }))

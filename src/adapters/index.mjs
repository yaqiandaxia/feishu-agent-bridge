import { createCodexAdapter } from './codex.mjs'
import { createQoderAdapter } from './qoder.mjs'

// Add new factories here. Each factory matches and resolves only its own conversation IDs.
export const builtins = new Map([
  ['codex', createCodexAdapter],
  ['qoder', createQoderAdapter],
])

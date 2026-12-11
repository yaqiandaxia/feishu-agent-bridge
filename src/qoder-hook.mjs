// Existing Qoder processes may still invoke this path after upgrading.
import { runHook } from './agent-hook.mjs'
runHook('qoder', process.argv[2])

#!/usr/bin/env node
import { runHook } from './agent-hook.mjs'
runHook(process.argv[2], process.argv[3])

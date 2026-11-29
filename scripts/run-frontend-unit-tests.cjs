#!/usr/bin/env node
'use strict'

const { spawnSync } = require('node:child_process')

const shard = String(process.env.VITEST_SHARD || '').trim()
if (shard && !/^[1-9]\d*\/[1-9]\d*$/.test(shard)) {
  console.error(`无效的 VITEST_SHARD: ${shard}（期望形如 1/4）`)
  process.exit(1)
}

const args = ['--prefix', 'frontend', 'run', 'test:unit']
const extraArgs = [...(shard ? [`--shard=${shard}`] : []), ...process.argv.slice(2)]
if (extraArgs.length) args.push('--', ...extraArgs)

const result = spawnSync('npm', args, { stdio: 'inherit' })
if (result.error) {
  console.error(result.error.message)
  process.exit(1)
}
process.exit(result.status ?? 1)

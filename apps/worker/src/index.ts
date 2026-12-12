import { rollupTokenUsage, type TokenUsage } from '@ai-devflow/shared'
import { pathToFileURL } from 'node:url'

export function runCostRollupJob(tokenUsage: TokenUsage[] = []) {
  return {
    projectCost: rollupTokenUsage(tokenUsage, 'projectId'),
    memberCost: rollupTokenUsage(tokenUsage, 'userId'),
    generatedAt: new Date().toISOString(),
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(runCostRollupJob(), null, 2))
}

export * from './runner/job-runner'
export * from './sandbox/sandbox-provider'
export * from './sandbox/command-runner'
export * from './sandbox/docker-sandbox-provider'
export * from './sandbox/local-readonly-sandbox-provider'
export * from './proxy/egress-credential-proxy'
export * from './runner/http-execution-job-queue'
export * from './runner/cloud-native-executor'
export * from './runner/cloud-budget'
export * from './daemon'

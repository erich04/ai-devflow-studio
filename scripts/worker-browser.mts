import { runCloudWorkerCli } from '../apps/worker/src/daemon.ts'
import { runBrowserCheck } from './service-browser.mts'

// Opt-in host entry. Only the Worker holds the operator session and credentials.
await runCloudWorkerCli(process.env, runBrowserCheck)

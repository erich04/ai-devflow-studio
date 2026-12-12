import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

describe('V1.5 packaged GitHub Delivery release gate', () => {
  it('exposes the release-profile gate as one exact package command', () => {
    const packageJson = JSON.parse(readFileSync('package.json', 'utf8')) as {
      scripts?: Record<string, string>
    }

    expect(packageJson.scripts?.['test:v15-github-delivery-packaged-smoke']).toBe(
      'node scripts/v15-github-delivery-packaged-smoke.mjs',
    )
    expect(packageJson.scripts?.['v15-github-delivery-packaged-smoke']).toBeUndefined()
  })

  it('launches the built executable three times through one isolated packaged file renderer', () => {
    const smoke = readFileSync(
      'scripts/v15-github-delivery-packaged-smoke.mjs',
      'utf8',
    )

    expect(smoke).toContain("from '@playwright/test'")
    expect(smoke).toContain('resolveDesktopExecutablePath')
    expect(smoke).toContain('DEVFLOW_USER_DATA_DIR')
    expect(smoke).toContain("startsWith('file://')")
    expect(smoke).toContain('launchPackagedDesktop')
    expect(smoke.match(/await launchPackagedDesktop\(\{/gu)).toHaveLength(3)
    expect(smoke).toContain('restartSnapshot')
    expect(smoke).toContain("'--password-store=gnome-libsecret'")
    expect(smoke).toContain("'--disable-background-networking'")
    expect(smoke).not.toContain("args: ['--password-store=basic'")
    expect(smoke).toContain('safeStorage.isEncryptionAvailable()')
    expect(smoke).toContain("credentialStorage.backend === 'gnome_libsecret'")
    expect(smoke).toContain('session.defaultSession.isSpellCheckerEnabled()')
    expect(smoke).toContain('!credentialStorage.spellCheckerEnabled')
    expect(smoke).not.toContain('credentialStorage.spellCheckerLanguages.length === 0')
    expect(smoke).toContain('await app.whenReady()')
  })

  it('captures the restart effect baseline only after the first packaged process is closed', () => {
    const smoke = readFileSync(
      'scripts/v15-github-delivery-packaged-smoke.mjs',
      'utf8',
    )

    const preCloseEffectsIndex = smoke.indexOf('const gitEffectsBeforeClose =')
    const firstCloseIndex = smoke.indexOf(
      'await firstLaunch.electronApp.close()',
      preCloseEffectsIndex,
    )
    const idleIndex = smoke.indexOf(
      'await gitBoundary.waitForIdle()',
      firstCloseIndex + 1,
    )
    const closeGuardIndex = smoke.indexOf('gitEffectsAfterClose')
    const providerBaselineIndex = smoke.indexOf('const metricsBeforeRestart =')
    const gitBaselineIndex = smoke.indexOf('const gitEffectsBeforeRestart =')
    const secondLaunchIndex = smoke.indexOf('const secondLaunch =')

    expect(preCloseEffectsIndex).toBeGreaterThan(-1)
    expect(firstCloseIndex).toBeGreaterThan(-1)
    expect(preCloseEffectsIndex).toBeLessThan(firstCloseIndex)
    expect(idleIndex).toBeGreaterThan(firstCloseIndex)
    expect(closeGuardIndex).toBeGreaterThan(idleIndex)
    expect(providerBaselineIndex).toBeGreaterThan(firstCloseIndex)
    expect(gitBaselineIndex).toBeGreaterThan(firstCloseIndex)
    expect(secondLaunchIndex).toBeGreaterThan(gitBaselineIndex)
    expect(smoke).toContain('snapshotGitBoundaryEffects(gitBoundary.metrics)')
    expect(smoke).not.toContain('{ ...gitBoundary.metrics }')
  })

  it('binds clarification Gate approval to the exact generated revision', () => {
    const smoke = readFileSync(
      'scripts/v15-github-delivery-packaged-smoke.mjs',
      'utf8',
    )

    expect(smoke).toContain("const clarification = await callDesktop(page, 'completeWorkflowAgentNode'")
    expect(smoke).toContain('const clarificationRevision = clarification.artifact?.clarificationRevision')
    expect(smoke).toContain('expectedClarificationRevision: {')
    expect(smoke).toContain('artifactId: clarification.artifact.id')
    expect(smoke).toContain('revisionDigest: clarificationRevision.revisionDigest')
  })

  it('retains the original packaged launch failure when Electron also writes stderr', () => {
    const smoke = readFileSync(
      'scripts/v15-github-delivery-packaged-smoke.mjs',
      'utf8',
    )

    expect(smoke).toContain("'Packaged Desktop failed to launch.'")
    expect(smoke).toContain("[new Error('Electron also emitted bounded stderr diagnostics.')]")
    expect(smoke).not.toContain("cause: diagnostics.length > 0 ? new Error('Electron emitted diagnostics.') : error")
  })

  it('starts the packaged Coding Agent through the saved main-owned executor configuration', () => {
    const smoke = readFileSync(
      'scripts/v15-github-delivery-packaged-smoke.mjs',
      'utf8',
    )
    const startIndex = smoke.indexOf("const coding = await callDesktop(page, 'runCodingAgent', {")
    const endIndex = smoke.indexOf('\n  })', startIndex)
    const codingAgentCall = smoke.slice(startIndex, endIndex)

    expect(startIndex).toBeGreaterThan(-1)
    expect(endIndex).toBeGreaterThan(startIndex)
    expect(codingAgentCall).toContain('projectId: localProjectId')
    expect(codingAgentCall).not.toContain('providerId:')
  })

  it('persists the paired project runtime budget before starting the packaged Coding Agent', () => {
    const smoke = readFileSync(
      'scripts/v15-github-delivery-packaged-smoke.mjs',
      'utf8',
    )
    const pairingIndex = smoke.indexOf("const pairing = await callDesktop(firstLaunch.page, 'pairDesktop', {")
    const budgetSaveIndex = smoke.indexOf("'saveCodingRuntimeBudgetPolicy'", pairingIndex)
    const budgetReadIndex = smoke.indexOf("'getCodingRuntimeBudgetPolicy'", budgetSaveIndex)
    const workflowIndex = smoke.indexOf('const workflow = await advanceToPr(', budgetReadIndex)

    expect(pairingIndex).toBeGreaterThan(-1)
    expect(budgetSaveIndex).toBeGreaterThan(pairingIndex)
    expect(budgetReadIndex).toBeGreaterThan(budgetSaveIndex)
    expect(workflowIndex).toBeGreaterThan(budgetReadIndex)
    expect(smoke.slice(budgetSaveIndex, budgetReadIndex)).toContain('projectId: localProject.id')
    expect(smoke.slice(budgetSaveIndex, budgetReadIndex)).toContain('enabled: true')
  })

  it('cold-restarts one partial coordination graph without duplicating specialist effects', () => {
    const smoke = readFileSync(
      'scripts/v15-github-delivery-packaged-smoke.mjs',
      'utf8',
    )

    const planStartIndex = smoke.indexOf("'startCoordinationPlan'")
    const taskStartIndex = smoke.indexOf("'startCoordinationTask'")
    const coordinationCloseIndex = smoke.indexOf(
      'await firstLaunch.electronApp.close()',
      taskStartIndex,
    )
    const coordinationRestartIndex = smoke.indexOf(
      "'resumeCoordinationSession'",
      coordinationCloseIndex,
    )
    const coordinationCancelIndex = smoke.indexOf(
      "'cancelCoordinationSession'",
      coordinationRestartIndex,
    )
    const singleAgentIndex = smoke.indexOf('await advanceToPr(', coordinationCancelIndex)

    expect(planStartIndex).toBeGreaterThan(-1)
    expect(taskStartIndex).toBeGreaterThan(planStartIndex)
    expect(coordinationCloseIndex).toBeGreaterThan(taskStartIndex)
    expect(coordinationRestartIndex).toBeGreaterThan(coordinationCloseIndex)
    expect(coordinationCancelIndex).toBeGreaterThan(coordinationRestartIndex)
    expect(singleAgentIndex).toBeGreaterThan(coordinationCancelIndex)
    expect(smoke).toContain('readLocalCoordinationEvidence')
    expect(smoke).toContain('coordinationEffectsBeforeRestart')
    expect(smoke).toContain('coordinationEffectsAfterRestart')
    expect(smoke).toContain('specialistStarts === 1')
    expect(smoke).toContain("confirmation: 'cancel-coordination'")
    expect(smoke).toContain('coordinationRestartDuplicateEffects: 0')
    expect(smoke).toContain("coordinationCancellation: 'passed'")
  })

  it('runs once in both Verify and Release after building the packaged application', () => {
    for (const workflowPath of [
      '.github/workflows/verify.yml',
      '.github/workflows/release.yml',
    ]) {
      const workflow = readFileSync(workflowPath, 'utf8')
      const deterministicCommand = 'corepack pnpm test:v15-github-delivery'
      const gateCommand =
        'dbus-run-session -- node scripts/run-v15-packaged-smoke-linux.mjs'

      expect(workflow.match(
        /^\s*- run: dbus-run-session -- node scripts\/run-v15-packaged-smoke-linux\.mjs$/gmu,
      )).toHaveLength(1)
      expect(workflow.match(
        /^\s*- run: corepack pnpm test:v15-github-delivery$/gmu,
      )).toHaveLength(1)
      const gateIndex = workflow.indexOf(gateCommand)
      const packagedBuildIndex = workflow.lastIndexOf(
        'corepack pnpm build:desktop-pilot',
        gateIndex,
      )
      const deterministicIndex = workflow.lastIndexOf(
        `- run: ${deterministicCommand}`,
        gateIndex,
      )
      expect(deterministicIndex).toBeGreaterThan(-1)
      expect(packagedBuildIndex).toBeGreaterThan(deterministicIndex)
      expect(packagedBuildIndex).toBeLessThan(gateIndex)
      expect(workflow).toContain('DEVFLOW_PACKAGED_SMOKE_DATABASE_ADMIN_URL')
      expect(workflow).toContain('DEVFLOW_PACKAGED_SMOKE_NETWORK_MODE: offline')
      expect(workflow).toContain('DEBIAN_FRONTEND: noninteractive')
      expect(workflow).toContain('NEEDRESTART_MODE: a')
      expect(workflow).not.toMatch(/sudo[^\n]*sed[^\n]*apt-mirrors/u)
      expect(workflow).toContain(
        'sudo -E timeout --signal=TERM --kill-after=10s 240s apt-get update',
      )
      expect(workflow).toContain(
        'sudo -E timeout --signal=TERM --kill-after=10s 240s apt-get install -y --no-install-recommends',
      )
      expect(workflow).toContain('Acquire::Retries=3')
      expect(workflow).toContain('Acquire::ForceIPv4=true')
      expect(workflow).toContain('DPkg::Lock::Timeout=60')
      expect(workflow).toContain('dbus-x11 gnome-keyring libsecret-1-0')
    }
  })

  it('unlocks an ephemeral Linux Secret Service without exposing its password', () => {
    const runner = readFileSync('scripts/run-v15-packaged-smoke-linux.mjs', 'utf8')

    expect(runner).toContain("randomBytes(32)")
    expect(runner).toContain("'gnome-keyring-daemon'")
    expect(runner).toContain("['--unlock', '--components=secrets']")
    expect(runner).toContain("'xvfb-run'")
    expect(runner).toContain("'test:v15-github-delivery-packaged-smoke'")
    expect(runner).not.toContain('DEVFLOW_CI_KEYRING_PASSWORD')
    expect(runner).not.toContain('shell: true')
  })

  it('starts the imported team API exactly once after installing the offline boundary', async () => {
    const { copyFile, mkdir, mkdtemp, rm, writeFile } = await import('node:fs/promises')
    const { spawnSync } = await import('node:child_process')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const root = await mkdtemp(join(tmpdir(), 'packaged-api-'))
    try {
      await mkdir(join(root, 'scripts'))
      await mkdir(join(root, 'apps/api/src'), { recursive: true })
      const runner = 'scripts/v15-github-delivery-packaged-api.mjs'
      await copyFile(runner, join(root, runner))
      await writeFile(join(root, 'apps/api/src/server.ts'), [
        'const boundary = globalThis.fetch',
        'export async function startTeamApiServer() {',
        '  process.stdout.write(boundary.name)',
        '}',
      ].join('\n'))
      const api = spawnSync(process.execPath, [runner], {
        cwd: root, timeout: 5_000, encoding: 'utf8',
        env: {
          DEVFLOW_PACKAGED_SMOKE: 'true',
          DEVFLOW_PACKAGED_SMOKE_NETWORK_MODE: 'offline',
          DEVFLOW_PACKAGED_SMOKE_GITHUB_INSTALLATION_ID: '1',
          DEVFLOW_PACKAGED_SMOKE_GITHUB_REPOSITORY_ID: '2',
          DEVFLOW_PACKAGED_SMOKE_GITHUB_REPOSITORY: 'demo/task',
          DEVFLOW_PACKAGED_SMOKE_GIT_BARE_REPOSITORY: join(root, 'bare.git'),
          DEVFLOW_PACKAGED_SMOKE_GITHUB_EPHEMERAL_CREDENTIAL: 'fixture',
          DEVFLOW_PACKAGED_SMOKE_GITHUB_APP_PRIVATE_KEY_BASE64: 'fixture',
          DEVFLOW_PACKAGED_SMOKE_METRICS_PATH: join(root, 'metrics.json'),
        },
      })
      expect(api.status, api.stderr).toBe(0)
      expect(api.stdout).toBe('fakeGitHubFetch')
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it('fails closed behind disposable Postgres and offline GitHub/Git boundaries', () => {
    const smoke = readFileSync(
      'scripts/v15-github-delivery-packaged-smoke.mjs',
      'utf8',
    )
    const apiBoundary = readFileSync(
      'scripts/v15-github-delivery-packaged-api.mjs',
      'utf8',
    )

    expect(smoke).toContain('CREATE DATABASE')
    expect(smoke).toContain('DROP DATABASE IF EXISTS')
    expect(smoke).toContain("'git', ['http-backend']")
    expect(smoke).toContain('receive.denyNonFastForwards')
    expect(smoke).toContain('force-attempt')
    expect(smoke).toContain('gitAuditEvents')
    expect(smoke).toContain('githubAppPrivateKeyBase64')
    expect(smoke).toContain("getByRole('button'")
    expect(smoke).toContain("name: 'Verify credential revocation'")
    expect(smoke).toContain("disposition: 'blocked'")
    expect(smoke).toContain("outcomeCode: 'binding_inactive'")
    expect(smoke).toContain('githubDeliveryRevocationChecks')
    expect(smoke).not.toMatch(
      /callDesktop\([\s\S]{0,250}'verifyGitHubDeliveryRevocation'/u,
    )
    expect(smoke).not.toMatch(
      /requestJson\([\s\S]{0,500}\/credential-grant/u,
    )
    expect(smoke).toContain('assertNoLeaks(')
    expect(apiBoundary).not.toContain('generateKeyPairSync')
    expect(apiBoundary).toContain('DEVFLOW_PACKAGED_SMOKE_GITHUB_APP_PRIVATE_KEY_BASE64')
    expect(apiBoundary).toContain("url.origin !== 'https://api.github.com'")
    expect(apiBoundary).toContain('unexpectedOutboundRequests')
    expect(apiBoundary).toContain("process.env['DEVFLOW_PACKAGED_SMOKE_NETWORK_MODE']")
    expect(apiBoundary).toContain("const repositoryOwner = repository.split('/')[0]")
    expect(apiBoundary).toContain("const ownerQualifiedHead = String(body['head'] ?? '')")
    expect(apiBoundary).toContain('const expectedHeadPrefix = `${repositoryOwner}:`')
    expect(apiBoundary).toContain('ref: headBranch')
    expect(apiBoundary).toContain("permissions.contents === 'read'")
    expect(apiBoundary).toContain("permissions.pull_requests === 'write'")
  })
})

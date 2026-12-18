import type {
  FullConfig,
  FullResult,
  Reporter,
  Suite,
  TestCase,
  TestResult
} from '@playwright/test/reporter'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

export default class QAReporter implements Reporter {
  private total = 0
  private files: string[] = []
  private results: {
    title: string
    status: string
    expected_status: string
    actual_status: string
    issues: string[]
  }[] = []

  onBegin(_config: FullConfig, suite: Suite): void {
    this.total = suite.allTests().length
    this.files = [
      ...new Set(
        suite.allTests().map((test) => test.location.file.replaceAll('\\', '/').split('/').pop()!)
      )
    ]
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    const status =
      result.status === 'skipped'
        ? 'skipped'
        : result.status === 'failed' && test.expectedStatus === 'failed'
          ? 'known_failure'
          : result.status === 'passed' && test.expectedStatus === 'passed'
            ? 'passed'
            : 'unexpected'
    this.results.push({
      title: test.titlePath().join(' > '),
      status,
      expected_status: test.expectedStatus,
      actual_status: result.status,
      issues: test.annotations
        .filter((item) => item.type === 'issue')
        .map((item) => item.description ?? '')
    })
  }

  onEnd(result: FullResult): void {
    if (this.results.length === 0) {
      console.log(
        `QA inventory: ${this.total} discovered; no tests executed; no result report written`
      )
      return
    }
    const root = resolve(__dirname, '../../..')
    const revision = (...args: string[]): string | null => {
      const response = spawnSync('git', ['-C', root, 'rev-parse', ...args], { encoding: 'utf8' })
      return response.status === 0 ? response.stdout.trim() : null
    }
    const paths = [
      'frontend/src/renderer/src/api/client.ts',
      'frontend/src/renderer/src/api/types.ts',
      'frontend/src/renderer/src/components/CollectionScreen.tsx',
      'frontend/src/renderer/src/components/ExportScreen.tsx',
      'frontend/src/renderer/src/components/TokenGuide.tsx',
      'frontend/src/renderer/src/components/TokenSection.tsx',
      'frontend/src/renderer/src/components/token-guide.css',
      'frontend/src/renderer/src/assets/token-guide-info.svg',
      'frontend/src/renderer/src/assets/token-guide-lock.svg',
      'frontend/src/renderer/src/assets/token-guide-warning.svg',
      'frontend/src/main/export.ts',
      'frontend/src/shared/export.ts',
      'frontend/e2e/helpers/mock-backend.ts',
      'frontend/e2e/helpers/qa-reporter.ts',
      'frontend/e2e/release-contract.spec.ts',
      'frontend/e2e/export-screen.spec.ts',
      'frontend/e2e/token-guide.spec.ts',
      'frontend/e2e/collection-flow.spec.ts',
      'frontend/e2e/collection-screen.spec.ts',
      'frontend/e2e/collection-integration.spec.ts',
      'frontend/e2e/helpers/collection.ts',
      'frontend/src/renderer/src/App.tsx',
      'frontend/src/renderer/src/components/ModelsSection.tsx',
      'frontend/src/preload/index.ts',
      'frontend/e2e/fixtures/api-0.2.6-progress.json',
      'frontend/playwright.config.ts',
      'frontend/package-lock.json',
      'openapi.yaml'
    ]
    const count = (status: string): number =>
      this.results.filter((item) => item.status === status).length
    const known = count('known_failure')
    const status =
      result.status !== 'passed' ||
      this.results.length < this.total ||
      count('unexpected') ||
      count('skipped')
        ? 'failed'
        : known
          ? 'passed_with_known_failure'
          : 'passed'
    const report = {
      created_at: new Date().toISOString(),
      status,
      playwright_status: result.status,
      mode: 'real Electron UI and CSV writer; controlled backend; no live VK or ML',
      git_head: revision('HEAD'),
      merge_head: revision('-q', '--verify', 'MERGE_HEAD'),
      scope_files: this.files,
      source_sha256: Object.fromEntries(
        paths.map((path) => [
          path,
          createHash('sha256')
            .update(readFileSync(resolve(root, path)))
            .digest('hex')
        ])
      ),
      summary: {
        discovered: this.total,
        attempts: this.results.length,
        passed: count('passed'),
        known_failure: known,
        skipped: count('skipped'),
        unexpected: count('unexpected')
      },
      tests: this.results,
      note: 'Known failures are reproduced defects, not passed requirements. Unexpected success requires review.'
    }
    const tokenGuideScope =
      this.files.includes('token-guide.spec.ts') &&
      this.files.every((file) => ['token-guide.spec.ts', 'collection-flow.spec.ts'].includes(file))
    const output = resolve(
      process.env.SNOWBALL_QA_REPORT ??
        resolve(
          root,
          tokenGuideScope
            ? 'docs/qa/results/SNO-17-token-guide-2026-12-18.json'
            : 'docs/qa/results/SNO-17-ui-regression-2026-12-18.json'
        )
    )
    mkdirSync(dirname(output), { recursive: true })
    writeFileSync(output, JSON.stringify(report, null, 2) + '\n', 'utf8')
    console.log(
      `QA RESULT: ${status}; passed=${count('passed')}; known_failure=${known}; report=${output}`
    )
  }
}

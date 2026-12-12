import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchApp, type RunningApp } from './helpers/app'
import { startMockCollection } from './helpers/collection'
import { MOCK } from './helpers/mock-backend'

const fixtures = JSON.parse(
  readFileSync(join(__dirname, 'fixtures', 'api-0.2.6-progress.json'), 'utf8')
) as { base: Record<string, unknown>; cases: { id: string; override: Record<string, unknown> }[] }

let run: RunningApp | undefined

test.afterEach(async () => {
  const current = run
  run = undefined
  await current?.app.close()
})

for (const fixture of fixtures.cases) {
  test(`API 0.2.6: допустимый progress ${fixture.id} не является ошибкой контракта`, async () => {
    const progress = { ...fixtures.base, ...fixture.override }
    const current = await launchApp({ progress: () => ({ status: 200, json: progress }) })
    run = current
    await startMockCollection(current.window)
    const page = current.window
    // Setup failures must remain unexpected. Annotate only after the screen has
    // consumed this valid response; no invented future UI labels are asserted.
    await expect
      .poll(() =>
        current.requests.some(
          (request) => request.path === `/collection/${MOCK.collectionId}/progress`
        )
      )
      .toBe(true)
    await expect(page.getByRole('status')).not.toHaveText('Получаем статус…')
    expect(current.errors).toEqual([])
    test.info().annotations.push({ type: 'issue', description: 'UI-API-026' })
    test.fail(true, 'UI-API-026: клиент отклоняет допустимые состояния/причину API 0.2.6')
    await expect(page.getByRole('alert')).toHaveCount(0)
    await expect(page.getByRole('status')).not.toHaveText('Статус недоступен')
  })
}

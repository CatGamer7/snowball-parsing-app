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
    await expect
      .poll(() =>
        current.requests.some(
          (request) => request.path === `/collection/${MOCK.collectionId}/progress`
        )
      )
      .toBe(true)
    if (['stopped', 'completed'].includes(String(progress.status))) {
      await expect(page.getByRole('heading', { name: 'Экспорт результатов' })).toBeVisible()
      await page.getByRole('button', { name: 'К итогам сбора', exact: true }).click()
    }
    await expect(page.locator('#collection-status')).toHaveText(
      /^(Пауза|Ожидание лимита API|Сбор останавливается…|Сбор остановлен|Сбор завершён)$/
    )
    expect(current.errors).toEqual([])
    await expect(page.getByRole('alert')).toHaveCount(0)
    await expect(
      page.getByText('Ответ сервера не соответствует API-контракту', { exact: true })
    ).toHaveCount(0)
  })
}

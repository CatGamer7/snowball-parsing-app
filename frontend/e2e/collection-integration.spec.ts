/* eslint no-empty-pattern: ["error", { "allowObjectPatternsAsParameters": true }] */
import { expect, test } from '@playwright/test'
import type { CollectionProgress } from '../src/renderer/src/api/types'
import { launchApp, type RunningApp } from './helpers/app'
import { metric, prepareMockCollection, startMockCollection } from './helpers/collection'
import { collectionProgress, MOCK, type MockBackendOptions } from './helpers/mock-backend'

let run: RunningApp | undefined
test.afterEach(async () => {
  const current = run
  run = undefined
  await current?.app.close()
})

function stateful(initial: CollectionProgress, failCommand = false): MockBackendOptions {
  let state = initial
  return {
    progress: () => ({ status: 200, json: state }),
    command: (action, body) => {
      if (failCommand)
        return {
          status: 409,
          json: { error: { code: 'COLLECTION_STATE_CONFLICT', message: 'Состояние изменилось' } }
        }
      if (action === 'token') expect(body).toEqual({ token: MOCK.replacementToken })
      state = {
        ...state,
        status: action === 'pause' ? 'paused' : action === 'stop' ? 'stopped' : 'running',
        pause: null,
        stop_reason: action === 'stop' ? 'user_stopped' : null,
        finished_at: action === 'stop' ? '2026-12-18T10:01:00Z' : null
      }
      return { status: 200, json: state }
    }
  }
}

test('управление: пауза → экспорт → продолжение → остановка сохраняют задание и данные', async () => {
  run = await launchApp(stateful(collectionProgress('running', { records_count: 1 })))
  const page = run.window
  await startMockCollection(page)
  await page.getByRole('button', { name: 'Пауза', exact: true }).click()
  await expect(page.locator('#collection-status')).toHaveText('Пауза')
  await expect(metric(page, 'Собрано записей')).toHaveText('1')
  await page.getByRole('button', { name: 'Экспорт результатов', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Экспорт результатов' })).toBeVisible()
  await page.getByRole('button', { name: 'Продолжить сбор', exact: true }).click()
  await expect(page.locator('#collection-status')).toHaveText('Идёт сбор')
  await page.getByRole('button', { name: 'Остановить', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Экспорт результатов' })).toBeVisible()
  await page.getByRole('button', { name: 'К итогам сбора', exact: true }).click()
  await expect(page.locator('#collection-status')).toHaveText('Сбор остановлен')
  await expect(metric(page, 'Собрано записей')).toHaveText('1')
  expect(
    run.requests
      .filter((r) => r.method === 'POST' && r.path !== '/vk/validate')
      .map((r) => [r.path, r.body])
  ).toEqual([
    ['/collection/start', expect.any(Object)],
    [`/collection/${MOCK.collectionId}/pause`, null],
    [`/collection/${MOCK.collectionId}/resume`, null],
    [`/collection/${MOCK.collectionId}/stop`, null]
  ])
  expect(run.errors).toEqual([])
})

test('управление: конфликт команды показан пользователю, прогресс сохранён', async () => {
  run = await launchApp(stateful(collectionProgress('running'), true))
  const page = run.window
  await startMockCollection(page)
  await page.getByRole('button', { name: 'Пауза', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('Состояние изменилось')
  await expect(metric(page, 'Собрано записей')).toHaveText('59')
  await expect(page.getByRole('button', { name: 'Пауза', exact: true })).toBeEnabled()
})

test('управление: ручная пауза позволяет открыть настройки без нового запуска', async () => {
  run = await launchApp(stateful(collectionProgress('paused')))
  const page = run.window
  await startMockCollection(page)
  await page.getByRole('button', { name: 'К настройкам', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Параметры сбора' })).toBeVisible()
  await expect(page.getByLabel('Значение')).toHaveValue('0.8')
  await expect(page.getByRole('button', { name: 'Начать сбор' })).toHaveCount(0)
  expect(run.requests.filter((r) => r.path === '/collection/start')).toHaveLength(1)
})

test('восстановление: обрыв VK → Повторить → продолжение того же задания', async () => {
  run = await launchApp(
    stateful(
      collectionProgress('paused', {
        pause: { reason: 'vk_retry_required', retry_at: null }
      })
    )
  )
  const page = run.window
  await startMockCollection(page)
  await expect(page.getByText('Нет соединения с VK API', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Повторить', exact: true }).click()
  await expect(page.locator('#collection-status')).toHaveText('Идёт сбор')
  expect(run.requests.filter((r) => r.path.endsWith('/resume'))).toHaveLength(1)
  expect(run.requests.filter((r) => r.path === '/collection/start')).toHaveLength(1)
})

test('восстановление: лимит VK ожидает автоматического продолжения без POST resume', async () => {
  let recovered = false
  run = await launchApp({
    progress: () => ({
      status: 200,
      json: recovered
        ? collectionProgress('running')
        : collectionProgress('paused', {
            pause: {
              reason: 'vk_rate_limit',
              retry_at: new Date(Date.now() + 60_000).toISOString()
            }
          })
    })
  })
  const page = run.window
  await startMockCollection(page)
  await expect(page.locator('#collection-status')).toHaveText('Ожидание лимита API')
  await expect(page.getByRole('button', { name: 'Продолжить сейчас' })).toBeDisabled()
  recovered = true
  await expect(page.locator('#collection-status')).toHaveText('Идёт сбор')
  expect(run.requests.filter((r) => r.path.endsWith('/resume'))).toHaveLength(0)
})

test('восстановление: новый токен проверяется и передаётся в текущее задание', async () => {
  run = await launchApp(
    stateful(
      collectionProgress('paused', {
        pause: { reason: 'vk_token_required', retry_at: null }
      })
    )
  )
  const page = run.window
  await startMockCollection(page)
  await page.getByRole('button', { name: 'Обновить токен', exact: true }).click()
  const update = page.getByRole('button', { name: 'Обновить токен и продолжить' })
  await expect(update).toBeDisabled()
  await page.getByLabel('Токен доступа').fill('vk1.a.invalid-replacement')
  await page.getByRole('button', { name: 'Проверить токен' }).click()
  await expect(page.getByText('Токен VK недействителен', { exact: true })).toBeVisible()
  await expect(update).toBeDisabled()
  expect(run.requests.filter((r) => r.path.endsWith('/token'))).toHaveLength(0)
  await page.getByLabel('Токен доступа').fill(MOCK.replacementToken)
  await page.getByRole('button', { name: 'Проверить токен' }).click()
  await expect(update).toBeEnabled()
  await update.click()
  await expect(page.locator('#collection-status')).toHaveText('Идёт сбор')
  expect(run.requests.filter((r) => r.path.endsWith('/token')).map((r) => r.body)).toEqual([
    { token: MOCK.replacementToken }
  ])
  expect(run.requests.filter((r) => r.path === '/collection/start')).toHaveLength(1)
})

for (const strategy of ['off', 'seed', 'source'] as const) {
  test(`семантический отбор: ${strategy} отправляется в запросе запуска`, async () => {
    run = await launchApp({
      progress: () => ({ status: 200, json: collectionProgress('running') })
    })
    const page = run.window
    await prepareMockCollection(page)
    await page.getByLabel('Метод сравнения текстов').selectOption(strategy)
    if (strategy !== 'off') {
      await page.getByLabel('Порог близости текстов', { exact: true }).fill('0.7')
    }
    await page.getByRole('button', { name: 'Начать сбор' }).click()
    await expect(page.getByRole('heading', { name: 'Извлечение данных' })).toBeVisible()
    const body = run.requests.find((r) => r.path === '/collection/start')?.body as {
      rules: { comparison?: { strategy: string; threshold: number } }
    }
    expect(body.rules.comparison).toEqual(
      strategy === 'off' ? undefined : { strategy, threshold: 0.7 }
    )
  })
}

test('семантический отбор: неверный порог блокирует запуск, границы 0 и 1 допустимы', async () => {
  run = await launchApp()
  const page = run.window
  await prepareMockCollection(page)
  await page.getByLabel('Метод сравнения текстов').selectOption('seed')
  const input = page.getByLabel('Порог близости текстов', { exact: true })
  const start = page.getByRole('button', { name: 'Начать сбор' })
  for (const value of ['-0.1', '1.1', 'abc', '']) {
    await input.fill(value)
    await expect(start).toBeDisabled()
    await expect(input).toHaveAttribute('aria-invalid', 'true')
  }
  for (const value of ['0', '1']) {
    await input.fill(value)
    await expect(start).toBeEnabled()
    await expect(input).toHaveAttribute('aria-invalid', 'false')
  }
  expect(run.requests.filter((r) => r.path === '/collection/start')).toHaveLength(0)
})

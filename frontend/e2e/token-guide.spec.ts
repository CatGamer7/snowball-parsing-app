import { expect, test, type Page } from '@playwright/test'
import { launchApp, type RunningApp } from './helpers/app'
import { startMockCollection } from './helpers/collection'
import { MOCK } from './helpers/mock-backend'

let run: RunningApp | undefined

test.afterEach(async () => {
  const current = run
  run = undefined
  await current?.app.close()
})

async function openApp(): Promise<Page> {
  run = await launchApp()
  await expect(run.window.getByRole('heading', { name: 'Параметры сбора' })).toBeVisible()
  return run.window
}

function posts(): number {
  if (!run) throw new Error('Application not launched')
  return run.requests.filter((request) => request.method === 'POST').length
}

for (const closing of ['крестик', 'кнопка', 'Escape'] as const) {
  test(`инструкция токена: открытие и закрытие — ${closing}`, async () => {
    const page = await openApp()
    const trigger = page.getByRole('button', { name: 'Где взять токен?', exact: true })
    const dialog = page.getByRole('dialog', { name: 'Как получить токен VK' })
    await expect(dialog).not.toBeVisible()
    await page.getByLabel('Токен доступа').fill(MOCK.validToken)
    const before = posts()
    await trigger.click()
    await expect(dialog).toBeVisible()
    await expect(dialog.getByRole('tab', { name: 'Сервисный ключ', exact: true })).toHaveAttribute(
      'aria-selected',
      'true'
    )
    if (closing === 'крестик') {
      await dialog.getByRole('button', { name: 'Закрыть инструкцию', exact: true }).click()
    } else if (closing === 'кнопка') {
      await dialog.getByRole('button', { name: 'Закрыть', exact: true }).click()
    } else {
      await page.keyboard.press('Escape')
      await expect(trigger).toBeFocused()
    }
    await expect(dialog).not.toBeVisible()
    await expect(page.getByLabel('Токен доступа')).toHaveValue(MOCK.validToken)
    expect(posts()).toBe(before)
    expect(run?.errors).toEqual([])
  })
}

test('инструкция токена: вкладки мышью, ссылки и сброс вкладки при повторном открытии', async () => {
  const page = await openApp()
  const trigger = page.getByRole('button', { name: 'Где взять токен?', exact: true })
  await trigger.click()
  const dialog = page.getByRole('dialog', { name: 'Как получить токен VK' })
  const service = dialog.getByRole('tab', { name: 'Сервисный ключ', exact: true })
  const user = dialog.getByRole('tab', { name: 'Пользовательский токен', exact: true })
  const panel = dialog.getByRole('tabpanel')
  await expect(
    panel.getByRole('heading', { name: 'Скопируйте сервисный ключ', exact: true })
  ).toBeVisible()
  await expect(
    panel.getByRole('link', { name: 'Открыть dev.vk.com ↗', exact: true })
  ).toHaveAttribute('href', 'https://dev.vk.com/')
  await user.click()
  await expect(user).toHaveAttribute('aria-selected', 'true')
  await expect(service).toHaveAttribute('aria-selected', 'false')
  await expect(panel).toHaveAttribute('aria-labelledby', (await user.getAttribute('id'))!)
  await expect(
    panel.getByRole('heading', { name: 'Запросите нужные права', exact: true })
  ).toBeVisible()
  await expect(
    panel.getByRole('heading', { name: 'Скопируйте сервисный ключ', exact: true })
  ).toHaveCount(0)
  const link = panel.getByRole('link', { name: 'Открыть инструкцию VK ↗', exact: true })
  await expect(link).toHaveAttribute('href', 'https://vk.com/dev/implicit_flow_user')
  await expect(link).toHaveAttribute('target', '_blank')
  await expect(link).toHaveAttribute('rel', 'noreferrer')
  await expect(dialog.getByRole('link', { name: 'Инструкция VK ↗', exact: true })).toHaveAttribute(
    'href',
    'https://vk.com/dev/access_token'
  )
  await dialog.getByRole('button', { name: 'Закрыть', exact: true }).click()
  await trigger.click()
  await expect(service).toHaveAttribute('aria-selected', 'true')
  await expect(
    panel.getByRole('heading', { name: 'Скопируйте сервисный ключ', exact: true })
  ).toBeVisible()
  expect(posts()).toBe(0)
})

test('инструкция токена: стрелки, Home и End переключают вкладку и фокус', async () => {
  const page = await openApp()
  await page.getByRole('button', { name: 'Где взять токен?', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Как получить токен VK' })
  const service = dialog.getByRole('tab', { name: 'Сервисный ключ', exact: true })
  const user = dialog.getByRole('tab', { name: 'Пользовательский токен', exact: true })
  await service.focus()
  for (const [key, selected, other] of [
    ['ArrowLeft', user, service],
    ['ArrowRight', service, user],
    ['End', user, service],
    ['Home', service, user]
  ] as const) {
    await page.keyboard.press(key)
    await expect(selected).toBeFocused()
    await expect(selected).toHaveAttribute('aria-selected', 'true')
    await expect(selected).toHaveAttribute('tabindex', '0')
    await expect(other).toHaveAttribute('aria-selected', 'false')
    await expect(other).toHaveAttribute('tabindex', '-1')
  }
  await page.keyboard.press('Escape')
  await expect(dialog).not.toBeVisible()
  expect(posts()).toBe(0)
})

test('инструкция токена: проверенный токен сохраняется, сбор запускается после закрытия', async () => {
  const page = await openApp()
  await page.getByLabel('Токен доступа').fill(MOCK.validToken)
  await page.getByRole('button', { name: 'Проверить токен', exact: true }).click()
  await expect(page.getByText('Сервисный ключ проверен', { exact: true })).toBeVisible()
  const before = posts()
  await page.getByRole('button', { name: 'Где взять токен?', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Как получить токен VK' })
  await dialog.getByRole('tab', { name: 'Пользовательский токен', exact: true }).click()
  await dialog.getByRole('button', { name: 'Закрыть', exact: true }).click()
  await expect(page.getByLabel('Токен доступа')).toHaveValue(MOCK.validToken)
  await expect(page.getByText('Сервисный ключ проверен', { exact: true })).toBeVisible()
  expect(posts()).toBe(before)
  await startMockCollection(page)
  await expect(page.getByRole('heading', { name: 'Экспорт результатов' })).toBeVisible()
  expect(run?.requests.filter((request) => request.path === '/collection/start')).toHaveLength(1)
  expect(run?.errors).toEqual([])
})

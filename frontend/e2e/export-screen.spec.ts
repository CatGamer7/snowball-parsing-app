/* eslint no-empty-pattern: ["error", { "allowObjectPatternsAsParameters": true }] */
// Playwright requires a destructured fixture parameter before the testInfo argument.
import { expect, test, type Page } from '@playwright/test'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { CollectionRecord } from '../src/renderer/src/api/types'
import type { ExportApi } from '../src/shared/export'
import { launchApp, type RunningApp } from './helpers/app'
import { metric, startMockCollection } from './helpers/collection'
import { collectionProgress, MOCK, type MockBackendOptions } from './helpers/mock-backend'

let run: RunningApp | undefined

function records(count: number): CollectionRecord[] {
  return Array.from({ length: count }, (_, index) => ({
    source: 'vk',
    kind: 'post',
    id: `-1_${index + 1}`,
    owner_id: -1,
    text: `Запись ${index + 1}`,
    date: 1700000000
  }))
}

async function openExport(options: MockBackendOptions = {}): Promise<Page> {
  const items = options.records ?? records(5)
  run = await launchApp({
    progress: () => ({
      status: 200,
      json: collectionProgress('completed', { records_count: items.length })
    }),
    ...options,
    records: items
  })
  const page = run.window
  await startMockCollection(page)
  await expect(page.getByRole('heading', { name: 'Экспорт результатов' })).toBeVisible()
  if (items.length > 0) {
    for (const name of ['Глубина', 'Оценка близости', 'Связи между записями']) {
      await page.getByRole('checkbox', { name, exact: true }).uncheck()
    }
  }
  return page
}

async function chooseSavePath(path: string | null, expectedName?: string): Promise<void> {
  if (!run) throw new Error('Application is not running')
  // Only the native chooser is replaced. Production IPC, validation and writeFile stay real.
  await run.app.evaluate(
    ({ dialog }, { target, name }) => {
      dialog.showSaveDialog = (async (...args: unknown[]) => {
        const options = args[args.length - 1] as { defaultPath: string }
        if (name && !options.defaultPath.endsWith(name))
          throw new Error('Unexpected default filename')
        return { canceled: target === null, filePath: target ?? '' }
      }) as typeof dialog.showSaveDialog
    },
    { target: path, name: expectedName }
  )
}

async function saveCsv(page: Page, path: string): Promise<Buffer> {
  await chooseSavePath(path)
  await page.getByRole('button', { name: 'Сохранить CSV', exact: true }).click()
  await expect(page.getByText('Файл сохранён', { exact: true })).toBeVisible()
  return readFile(path)
}

test.afterEach(async () => {
  const current = run
  run = undefined
  await current?.app.close()
})

test('API 0.2.6: метаданные depth/origin/similarity попадают в настоящий CSV', async ({}, info) => {
  const items = records(3)
  Object.assign(items[0], { depth: 0, origin: { kind: 'seed_post' }, similarity: null })
  Object.assign(items[1], {
    depth: 1,
    origin: { kind: 'search', entity: 'Томск', entity_confidence: 0.9, source_post_ids: ['-1_1'] },
    similarity: { score: 0.8, reference_post_id: '-1_1' }
  })
  Object.assign(items[2], {
    depth: 0,
    origin: { kind: 'seed_wall', seed_type: 'group', seed_id: '1' },
    similarity: null
  })
  const page = await openExport({ records: items })
  await expect(page.getByRole('table').locator('tbody tr')).toHaveCount(3)
  await expect(page.getByRole('alert')).toHaveCount(0)
  for (const name of ['Глубина', 'Оценка близости', 'Связи между записями']) {
    await page.getByRole('checkbox', { name, exact: true }).check()
  }
  const bytes = await saveCsv(page, info.outputPath('api-0.2.6.csv'))
  expect(bytes.toString('utf8')).toBe(
    '"Текст","Источник","Глубина","Оценка близости","Связи между записями"\r\n' +
      '"Запись 1","https://vk.com/wall-1_1","0","",""\r\n' +
      '"Запись 2","https://vk.com/wall-1_2 · Поиск: Томск","1","0.8","https://vk.com/wall-1_1"\r\n' +
      '"Запись 3","https://vk.com/wall-1_3 · Сообщество 1","0","",""\r\n'
  )
})

test('экспорт: первые три записи, метрики и ссылки на источники', async () => {
  const page = await openExport()
  await expect(page.getByRole('table').locator('tbody tr')).toHaveCount(3)
  await expect(metric(page, 'Собрано записей')).toHaveText('5')
  await expect(metric(page, 'Достигнутая глубина')).toHaveText('2 из 2')
  await expect(page.getByRole('link', { name: 'Пост -1_1' })).toHaveAttribute(
    'href',
    'https://vk.com/wall-1_1'
  )
  await expect(page.getByLabel('Имя файла')).toHaveValue('snowball_result.csv')
})

test('экспорт: все записи, последняя страница и возврат к предпросмотру', async () => {
  const page = await openExport({ records: records(25) })
  await page.getByRole('button', { name: 'Все записи', exact: true }).click()
  await expect(page.getByRole('table').locator('tbody tr')).toHaveCount(20)
  await expect(page.getByRole('button', { name: 'Назад', exact: true })).toBeDisabled()
  await page.getByRole('button', { name: 'Далее', exact: true }).click()
  await expect(page.getByRole('table').locator('tbody tr')).toHaveCount(5)
  await expect(page.getByRole('table')).toContainText('Запись 25')
  await expect(page.getByText('21–25 из 25', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Далее', exact: true })).toBeDisabled()
  await page.getByRole('button', { name: 'Назад', exact: true }).click()
  await expect(page.getByRole('table')).toContainText('Запись 1')
  await page.getByRole('button', { name: 'Первые 3 строки', exact: true }).click()
  await expect(page.getByRole('table').locator('tbody tr')).toHaveCount(3)
})

test('экспорт: пустой результат не разрешает сохранение', async () => {
  const page = await openExport({ records: [] })
  await expect(page.getByRole('heading', { name: 'Нет данных для экспорта' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Сохранить CSV', exact: true })).toBeDisabled()
  await expect(page.getByRole('table')).toHaveCount(0)
})

for (const mode of ['http', 'network', 'foreign-id'] as const) {
  test(`экспорт: ${mode} при загрузке и восстановление по повтору`, async () => {
    let broken = true
    const items = records(5)
    const page = await openExport({
      records: items,
      recordsReply: (offset, limit) => {
        if (broken) {
          if (mode === 'network') return { abort: true }
          if (mode === 'http')
            return {
              status: 503,
              json: { error: { code: 'VK_UNAVAILABLE', message: 'Сервис недоступен' } }
            }
          return {
            status: 200,
            json: {
              collection_id: 'another-job',
              total: 5,
              offset,
              limit,
              items: items.slice(offset, offset + limit)
            }
          }
        }
        return {
          status: 200,
          json: {
            collection_id: MOCK.collectionId,
            total: 5,
            offset,
            limit,
            items: items.slice(offset, offset + limit)
          }
        }
      }
    })
    await expect(page.getByRole('alert')).toBeVisible()
    await expect(page.getByRole('alert')).toContainText(
      mode === 'http'
        ? 'Сервис недоступен'
        : mode === 'network'
          ? 'Не удалось подключиться к серверу'
          : 'Ответ сервера не соответствует API-контракту'
    )
    await expect(page.getByRole('button', { name: 'Сохранить CSV', exact: true })).toBeDisabled()
    broken = false
    await page.getByRole('button', { name: 'Повторить запрос', exact: true }).click()
    await expect(page.getByRole('table').locator('tbody tr')).toHaveCount(3)
    await expect(page.getByRole('alert')).toHaveCount(0)
  })
}

test('CSV: настоящий файл содержит кириллицу, кавычки, переносы и защиту формул', async ({}, info) => {
  const items = records(5)
  items[0].text = 'Томск, «город» и "кавычки"'
  items[1].text = 'Первая строка\nВторая строка'
  items[2].text = '=SUM(1,2)'
  items[3].text = '  +cmd'
  items[4].text = '\tтекст'
  const page = await openExport({ records: items })
  const bytes = await saveCsv(page, info.outputPath('unicode.csv'))
  expect(bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(false)
  expect(bytes.toString('utf8')).toBe(
    '"Текст","Источник"\r\n' +
      '"Томск, «город» и ""кавычки""","https://vk.com/wall-1_1"\r\n' +
      '"Первая строка\nВторая строка","https://vk.com/wall-1_2"\r\n' +
      '"\'=SUM(1,2)","https://vk.com/wall-1_3"\r\n' +
      '"\'  +cmd","https://vk.com/wall-1_4"\r\n' +
      '"\'\tтекст","https://vk.com/wall-1_5"\r\n'
  )
})

for (const [label, delimiter] of [
  ['Запятая', ','],
  ['Точка с запятой', ';'],
  ['Табуляция', '\t']
] as const) {
  test(`CSV: разделитель ${label}, BOM и отключённый источник`, async ({}, info) => {
    const items = records(1)
    items[0].text = 'Текст; с, разделителями\tи "кавычками"'
    const page = await openExport({ records: items })
    await expect(page.getByRole('table')).toBeVisible()
    // First verify the selected separator with both columns.
    await page.getByLabel('Разделитель').selectOption({ label })
    await page.getByLabel('Кодировка').selectOption({ label: 'UTF-8 с BOM' })
    const both = await saveCsv(page, info.outputPath('both.csv'))
    expect(both.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]))
    expect(both.toString('utf8')).toBe(
      '\uFEFF"Текст"' +
        delimiter +
        '"Источник"\r\n"Текст; с, разделителями\tи ""кавычками"""' +
        delimiter +
        '"https://vk.com/wall-1_1"\r\n'
    )
    await page.getByRole('checkbox', { name: 'Источник', exact: true }).uncheck()
    await expect(page.getByRole('columnheader', { name: 'Источник', exact: true })).toHaveCount(0)
    await page.getByLabel('Имя файла').fill('только-текст')
    // Wait for the new request rather than the success banner left by the previous save.
    await chooseSavePath(info.outputPath('text-only.csv'))
    await page.getByRole('button', { name: 'Сохранить CSV', exact: true }).click()
    await expect(page.getByRole('status')).toContainText('text-only.csv')
    expect((await readFile(info.outputPath('text-only.csv'))).toString('utf8')).toBe(
      '\uFEFF"Текст"\r\n"Текст; с, разделителями\tи ""кавычками"""\r\n'
    )
  })
}

test('CSV: экспортирует все 205 записей пакетами по 100, а не только предпросмотр', async ({}, info) => {
  const page = await openExport({ records: records(205) })
  const bytes = await saveCsv(page, info.outputPath('all.csv'))
  const lines = bytes.toString('utf8').split('\r\n')
  expect(lines).toHaveLength(207)
  expect(lines[1]).toBe('"Запись 1","https://vk.com/wall-1_1"')
  expect(lines[205]).toBe('"Запись 205","https://vk.com/wall-1_205"')
  expect(
    run?.requests
      .filter((request) => request.path.endsWith('/records') && request.query?.limit === '100')
      .map((request) => request.query?.offset)
  ).toEqual(['0', '100', '200'])
})

for (const [input, expected] of [
  ['итоги', 'итоги.csv'],
  ['итоги.CSV', 'итоги.CSV']
] as const) {
  test(`CSV: имя ${input} передаётся в диалог как ${expected}`, async ({}, info) => {
    const page = await openExport()
    await expect(page.getByRole('table')).toBeVisible()
    await page.getByLabel('Имя файла').fill(input)
    const path = info.outputPath('name.csv')
    await chooseSavePath(path, expected)
    await page.getByRole('button', { name: 'Сохранить CSV', exact: true }).click()
    await expect(page.getByText('Файл сохранён', { exact: true })).toBeVisible()
    expect((await readFile(path)).length).toBeGreaterThan(0)
  })
}

test('CSV: во время выгрузки настройки, навигация и повторное сохранение заблокированы', async ({}, info) => {
  let release = (): void => undefined
  const barrier = new Promise<void>((resolve) => {
    release = resolve
  })
  const items = records(25)
  const page = await openExport({
    records: items,
    recordsReply: async (offset, limit) => {
      if (limit === 100) await barrier
      return {
        status: 200,
        json: {
          collection_id: MOCK.collectionId,
          total: items.length,
          offset,
          limit,
          items: items.slice(offset, offset + limit)
        }
      }
    }
  })
  try {
    await page.getByRole('button', { name: 'Все записи', exact: true }).click()
    await expect(page.getByRole('table').locator('tbody tr')).toHaveCount(20)
    await chooseSavePath(info.outputPath('busy.csv'))
    await page.getByRole('button', { name: 'Сохранить CSV', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Готовим CSV…', exact: true })).toBeDisabled()
    await expect(page.getByLabel('Имя файла')).toBeDisabled()
    await expect(page.getByLabel('Кодировка')).toBeDisabled()
    await expect(page.getByRole('checkbox', { name: 'Источник', exact: true })).toBeDisabled()
    for (const name of ['Далее', 'К итогам сбора', 'Новый сбор']) {
      await expect(page.getByRole('button', { name, exact: true })).toBeDisabled()
    }
    release()
    await expect(page.getByText('Файл сохранён', { exact: true })).toBeVisible()
    await expect(page.getByLabel('Имя файла')).toBeEnabled()
  } finally {
    release()
  }
})

test('CSV: пустое имя и недопустимый путь показывают ошибки без записи файла', async ({}, info) => {
  const page = await openExport()
  await expect(page.getByRole('table')).toBeVisible()
  const path = info.outputPath('must-not-exist.csv')
  await chooseSavePath(path)
  await page.getByLabel('Имя файла').fill('   ')
  await page.getByRole('button', { name: 'Сохранить CSV', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('Введите имя файла.')
  await page.getByLabel('Имя файла').fill('../bad.csv')
  await page.getByRole('button', { name: 'Сохранить CSV', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('Проверьте имя файла и объём данных.')
  await expect(access(path)).rejects.toThrow()
})

test('CSV: отмена диалога не является ошибкой и позволяет сохранить повторно', async ({}, info) => {
  const page = await openExport()
  await expect(page.getByRole('table')).toBeVisible()
  await chooseSavePath(null)
  await page.getByRole('button', { name: 'Сохранить CSV', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Сохранить CSV', exact: true })).toBeEnabled()
  await expect(page.getByText('Файл сохранён', { exact: true })).toHaveCount(0)
  await expect(page.getByRole('alert')).toHaveCount(0)
  await saveCsv(page, info.outputPath('after-cancel.csv'))
})

test('CSV: ошибка записи на диск отображается и допускает повторное сохранение', async ({}, info) => {
  const page = await openExport()
  await expect(page.getByRole('table')).toBeVisible()
  await chooseSavePath(info.outputPath('missing-folder', 'cannot-save.csv'))
  await page.getByRole('button', { name: 'Сохранить CSV', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('Проверьте доступ к папке')
  await saveCsv(page, info.outputPath('recovered.csv'))
  await expect(page.getByRole('alert')).toHaveCount(0)
})

for (const mode of ['changed-total', 'http-error'] as const) {
  test(`CSV: ${mode} при выгрузке не создаёт неполный файл`, async ({}, info) => {
    const items = records(205)
    const page = await openExport({
      records: items,
      recordsReply: (offset, limit) => {
        if (limit === 100 && offset === 100 && mode === 'http-error') {
          return {
            status: 503,
            json: { error: { code: 'VK_UNAVAILABLE', message: 'Ошибка второй страницы' } }
          }
        }
        return {
          status: 200,
          json: {
            collection_id: MOCK.collectionId,
            total: limit === 100 && offset === 100 && mode === 'changed-total' ? 206 : 205,
            offset,
            limit,
            items: items.slice(offset, offset + limit)
          }
        }
      }
    })
    await expect(page.getByRole('table')).toBeVisible()
    const path = info.outputPath('incomplete.csv')
    await chooseSavePath(path)
    await page.getByRole('button', { name: 'Сохранить CSV', exact: true }).click()
    await expect(page.getByRole('alert')).toContainText(
      mode === 'changed-total' ? 'Количество записей изменилось' : 'Ошибка второй страницы'
    )
    await expect(access(path)).rejects.toThrow()
    await expect(page.getByRole('button', { name: 'Сохранить CSV', exact: true })).toBeEnabled()
  })
}

test('экспорт: возврат к итогам и новый сбор сохраняют параметры формы', async () => {
  const page = await openExport()
  await page.getByRole('button', { name: 'К итогам сбора', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Извлечение данных' })).toBeVisible()
  await page.getByRole('button', { name: 'Экспорт результатов', exact: true }).click()
  await page.getByRole('button', { name: 'Новый сбор', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Параметры сбора' })).toBeVisible()
  await expect(page.getByLabel('Значение')).toHaveValue('0.8')
})

test('CSV: открытие папки вызывает shell с папкой последнего файла и показывает отказ', async ({}, info) => {
  const page = await openExport()
  const path = info.outputPath('folder.csv')
  await saveCsv(page, path)
  if (!run) throw new Error('Application is not running')
  await run.app.evaluate(({ shell }, expected) => {
    shell.openPath = async (folder: string): Promise<string> =>
      folder === expected ? 'test: cannot open folder' : ''
  }, dirname(path))
  await page.getByRole('button', { name: 'Открыть папку', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('Не удалось открыть папку.')
})

async function chooseFolder(path: string | null): Promise<void> {
  if (!run) throw new Error('Application is not running')
  await run.app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = (async () => ({
      canceled: folder === null,
      filePaths: folder ? [folder] : []
    })) as typeof dialog.showOpenDialog
  }, path)
}

test('CSV: выбранная папка используется без диалога сохранения, существующий файл не перезаписывается', async ({}, info) => {
  const page = await openExport()
  await expect(page.getByRole('table')).toBeVisible()
  const folder = info.outputPath('chosen-folder')
  await mkdir(folder, { recursive: true })
  const existing = join(folder, 'existing.csv')
  await writeFile(existing, 'original content', 'utf8')
  await chooseFolder(folder)
  await page.getByRole('button', { name: 'Выбрать', exact: true }).click()
  await expect(page.getByLabel('Папка сохранения', { exact: true })).toHaveValue(folder)
  await run!.app.evaluate(({ dialog }) => {
    dialog.showSaveDialog = (async () => {
      throw new Error('Unexpected save dialog')
    }) as typeof dialog.showSaveDialog
  })
  await page.getByLabel('Имя файла').fill('existing.csv')
  await page.getByRole('button', { name: 'Сохранить CSV', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('Файл уже существует')
  await expect(page.getByLabel('Имя файла')).toHaveAttribute('aria-invalid', 'true')
  expect(await readFile(existing, 'utf8')).toBe('original content')
  await page.getByLabel('Имя файла').fill('fresh.csv')
  await page.getByRole('button', { name: 'Сохранить CSV', exact: true }).click()
  await expect(page.getByText('Файл сохранён', { exact: true })).toBeVisible()
  expect(await readFile(join(folder, 'fresh.csv'), 'utf8')).toContain('Запись 5')
})

test('CSV: отмена выбора папки сохраняет предыдущую папку', async ({}, info) => {
  const page = await openExport()
  const folder = info.outputPath('folder')
  await mkdir(folder, { recursive: true })
  await chooseFolder(folder)
  await page.getByRole('button', { name: 'Выбрать', exact: true }).click()
  await expect(page.getByLabel('Папка сохранения', { exact: true })).toHaveValue(folder)
  await chooseFolder(null)
  await page.getByRole('button', { name: 'Выбрать', exact: true }).click()
  await expect(page.getByLabel('Папка сохранения', { exact: true })).toHaveValue(folder)
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('CSV: отсутствующая выбранная папка подсвечивается, можно выбрать другую', async ({}, info) => {
  const page = await openExport()
  await expect(page.getByRole('table')).toBeVisible()
  await chooseFolder(info.outputPath('does-not-exist'))
  await page.getByRole('button', { name: 'Выбрать', exact: true }).click()
  await page.getByRole('button', { name: 'Сохранить CSV', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('Нет доступа к этой папке')
  await expect(page.getByLabel('Папка сохранения', { exact: true })).toHaveAttribute(
    'aria-invalid',
    'true'
  )
  const folder = info.outputPath('accessible')
  await mkdir(folder, { recursive: true })
  await chooseFolder(folder)
  await page.getByRole('button', { name: 'Выбрать', exact: true }).click()
  await page.getByRole('button', { name: 'Сохранить CSV', exact: true }).click()
  await expect(page.getByText('Файл сохранён', { exact: true })).toBeVisible()
  expect(await readFile(join(folder, 'snowball_result.csv'), 'utf8')).toContain('Запись 5')
})

test('CSV: IPC отклоняет подставленную папку и зарезервированное имя Windows', async ({}, info) => {
  const page = await openExport()
  const forged = info.outputPath('forged.csv')
  const result = await page.evaluate(
    async (folder) =>
      (window as unknown as { api: ExportApi }).api.saveCsv('forged.csv', 'data', folder),
    dirname(forged)
  )
  expect(result).toMatchObject({ status: 'error', field: 'folder' })
  await expect(access(forged)).rejects.toThrow()
  await page.getByLabel('Имя файла').fill('CON.csv')
  await page.getByRole('button', { name: 'Сохранить CSV', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('Проверьте имя файла')
})

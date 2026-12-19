import { _electron as electron } from '@playwright/test'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { TextDecoder } from 'node:util'
import { parseCsv, spreadsheetText } from './csv.mjs'

const frontend = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const token = process.env.SNOWBALL_E2E_TOKEN
const postId = process.env.SNOWBALL_E2E_SEED_POST
const rendererUrl = process.env.SNOWBALL_E2E_RENDERER_URL
const reportPath = process.env.SNOWBALL_E2E_REPORT_PATH
delete process.env.SNOWBALL_E2E_TOKEN
delete process.env.SNOWBALL_E2E_SEED_POST
delete process.env.SNOWBALL_E2E_RENDERER_URL
delete process.env.SNOWBALL_E2E_REPORT_PATH

let app
let exportDirectory
let exportPath
const summary = {
  created_at: new Date().toISOString(),
  status: 'running',
  phase: 'setup',
  mode: 'real Electron + backend + VK + GLiNER + production CSV writer',
  native_dialog: 'path selection automated; no replacement of saveCsv or writeFile',
  checks: {},
  options: { max_depth: 1, threshold: 0.5, labels: ['person', 'organization', 'city'] }
}
function requireCheck(condition, message) {
  if (!condition) throw new Error(message)
}

async function cleanupTemporaryCsv() {
  if (exportPath) {
    try {
      await unlink(exportPath)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  if (exportDirectory) await rmdir(exportDirectory)
}

async function run() {
  requireCheck(
    token && postId && reportPath && rendererUrl === 'http://127.0.0.1:5173',
    'Use npm run test:e2e:live'
  )
  const revision = (...args) => {
    const result = spawnSync('git', ['-C', resolve(frontend, '..'), 'rev-parse', ...args], {
      encoding: 'utf8',
      windowsHide: true
    })
    return result.status === 0 ? result.stdout.trim() : null
  }
  summary.git_head = revision('HEAD')
  summary.merge_head = revision('-q', '--verify', 'MERGE_HEAD')
  const schemaReply = await fetch('http://127.0.0.1:8000/openapi.json', {
    signal: AbortSignal.timeout(5000)
  })
  requireCheck(schemaReply.ok, 'Backend schema is unavailable')
  const schema = await schemaReply.json()
  summary.backend_api_version = schema.info?.version
  requireCheck(summary.backend_api_version === '0.2.6', 'Expected backend API 0.2.6')
  summary.source_sha256 = Object.fromEntries(
    await Promise.all(
      [
        'backend/services/collection.py',
        'backend/core/jobs.py',
        'backend/services/ner.py',
        'backend/api/schemas.py',
        'backend/api/collection_routes.py',
        'frontend/src/renderer/src/api/client.ts',
        'frontend/src/renderer/src/components/CollectionScreen.tsx',
        'frontend/src/renderer/src/components/ExportScreen.tsx',
        'frontend/src/main/export.ts',
        'frontend/e2e/live/scenario.mjs',
        'frontend/e2e/live/run.py',
        'openapi.yaml',
        'frontend/e2e/live/csv.mjs'
      ].map(async (path) => [
        path,
        createHash('sha256')
          .update(await readFile(resolve(frontend, '..', path)))
          .digest('hex')
      ])
    )
  )
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (
      value !== undefined &&
      !['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'DEBUG', 'PWDEBUG'].includes(
        key.toUpperCase()
      )
    )
      env[key] = value
  }
  env.ELECTRON_RENDERER_URL = rendererUrl
  app = await electron.launch({ args: ['.'], cwd: frontend, env })
  summary.runtime = await app.evaluate(() => ({
    electron: process.versions.electron,
    chrome: process.versions.chrome
  }))
  const page = await app.firstWindow()
  page.setDefaultTimeout(30_000)
  let rendererError = false
  page.on('pageerror', () => {
    rendererError = true
  })
  await page.getByRole('heading', { name: 'Параметры сбора' }).waitFor()
  summary.phase = 'token_validation'

  // Без test runner, трассировки, скриншотов и отчётов. Значение ключа не становится
  // названием шага locator.fill и не передаётся в окружение Electron.
  await page.getByLabel('Токен доступа').waitFor()
  await page.evaluate((key) => {
    const field = document.getElementById('vk-token')
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    if (!(field instanceof HTMLInputElement) || !setter) throw new Error('Token field unavailable')
    setter.call(field, key)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  }, token)
  await page.getByRole('button', { name: 'Проверить токен' }).click()
  await page.getByText(/^(Сервисный ключ|Пользовательский токен) проверен$/).waitFor()
  console.log('PASS live token: real backend accepted the key through UI')
  summary.checks.token_accepted_through_ui = true
  summary.phase = 'collection_start'

  await page.getByLabel('Тип', { exact: true }).selectOption('post')
  await page.getByLabel('Ссылка или ID').fill(postId)
  await page.getByRole('button', { name: 'Добавить', exact: true }).click()
  await page.getByRole('checkbox', { name: 'GLiNER multi v2.1' }).check()
  await page.getByLabel('Типы сущностей GLiNER').fill('person, organization, city')
  await page.getByLabel('Значение').fill('0.5')
  await page.getByLabel('Максимальная глубина').selectOption('1')
  const accepted = page.waitForResponse(
    (response) =>
      response.url() === 'http://127.0.0.1:8000/collection/start' &&
      response.request().method() === 'POST'
  )
  await page.getByRole('button', { name: 'Начать сбор' }).click()
  const response = await accepted
  requireCheck(response.status() === 202, `Start returned HTTP ${response.status()}`)
  const start = await response.json()
  requireCheck(
    typeof start.collection_id === 'string' && start.collection_id.length > 0,
    'Missing collection ID'
  )
  await page.getByRole('heading', { name: /^(Извлечение данных|Экспорт результатов)$/ }).waitFor()
  console.log(`PASS live start: extraction screen opened; collection=${start.collection_id}`)
  summary.collection_id = start.collection_id
  summary.seed_post = postId
  summary.checks.collection_started_through_ui = true
  summary.phase = 'collection_progress'

  const deadline = Date.now() + 300_000
  let lastPrint = 0
  while (Date.now() < deadline) {
    if (await page.getByRole('heading', { name: 'Экспорт результатов' }).isVisible()) break
    const status = await page.locator('#collection-status').innerText()
    requireCheck(status !== 'Ошибка сбора', 'Real collection failed; inspect backend diagnostics')
    requireCheck(
      (await page.getByRole('alert').count()) === 0,
      'UI reported a progress request error'
    )
    if (Date.now() - lastPrint >= 10_000) {
      console.log(`Live UI status: ${status}`)
      lastPrint = Date.now()
    }
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  requireCheck(
    await page.getByRole('heading', { name: 'Экспорт результатов' }).isVisible(),
    'Collection wait timed out; backend task may still be running'
  )
  const metric = (name) => page.getByText(name, { exact: true }).locator('..').locator('dd')
  const count = Number((await metric('Собрано записей').innerText()).replace(/\s/g, ''))
  requireCheck(Number.isSafeInteger(count) && count > 0, 'UI did not show collected records')
  const progressReply = await page.request.get(
    `http://127.0.0.1:8000/collection/${start.collection_id}/progress`
  )
  requireCheck(progressReply.status() === 200, 'Progress API is unavailable')
  const progress = await progressReply.json()
  requireCheck(
    progress.collection_id === start.collection_id &&
      progress.status === 'completed' &&
      progress.error === null &&
      progress.records_count === count,
    'UI and progress API do not agree'
  )
  requireCheck(
    ['max_depth', 'no_new_entities', 'no_new_records'].includes(progress.stop_reason),
    'Unexpected stop reason for a text-post GLiNER collection'
  )
  console.log(
    `PASS live progress: completed; records=${count}; stop_reason=${progress.stop_reason}`
  )
  summary.records_count = count
  summary.stop_reason = progress.stop_reason
  const startedAt = Date.parse(progress.started_at)
  const finishedAt = Date.parse(progress.finished_at)
  requireCheck(
    Number.isFinite(startedAt) && Number.isFinite(finishedAt) && finishedAt >= startedAt,
    'Collection timestamps are invalid'
  )
  summary.collection_duration_seconds = (finishedAt - startedAt) / 1000
  summary.checks.ui_and_api_progress_agree = true
  summary.phase = 'records_reference'

  const recordsReply = await page.request.get(
    `http://127.0.0.1:8000/collection/${start.collection_id}/records?limit=3`
  )
  requireCheck(recordsReply.status() === 200, 'Records API is unavailable')
  const records = await recordsReply.json()
  requireCheck(
    records.collection_id === start.collection_id &&
      records.total === count &&
      Array.isArray(records.items) &&
      records.items.length > 0 &&
      records.items.every((item) => typeof item.text === 'string' && item.text.trim()),
    'Collected posts are missing or counts do not agree'
  )
  console.log(`PASS live records: total=${records.total}; returned=${records.items.length}`)

  // Read all pages as an independent reference before asking the UI to export.
  requireCheck(count <= 5000, 'Record count exceeds the supported collection limit')
  const allRecords = []
  for (let offset = 0; offset < count; offset += 100) {
    const reply = await page.request.get(
      `http://127.0.0.1:8000/collection/${start.collection_id}/records?offset=${offset}&limit=100`
    )
    requireCheck(reply.status() === 200, 'Reference records page is unavailable')
    const batch = await reply.json()
    requireCheck(
      batch.collection_id === start.collection_id &&
        batch.total === count &&
        batch.offset === offset &&
        batch.limit === 100 &&
        Array.isArray(batch.items) &&
        batch.items.length === Math.min(100, count - offset),
      'Reference records pagination is inconsistent'
    )
    requireCheck(
      batch.items.every(
        (item) =>
          typeof item.id === 'string' &&
          item.source === 'vk' &&
          item.kind === 'post' &&
          typeof item.text === 'string' &&
          item.text.trim()
      ),
      'Reference records are invalid'
    )
    allRecords.push(...batch.items)
  }
  requireCheck(
    new Set(allRecords.map((item) => item.id)).size === count,
    'Reference IDs are not unique'
  )
  summary.checks.complete_reference_records_loaded = true
  const allIds = new Set(allRecords.map((item) => item.id))
  requireCheck(
    allRecords.every((item) => {
      if (!Number.isInteger(item.depth) || item.depth < 0 || item.depth > 1) return false
      if (item.similarity !== null) return false // comparison remains off for this scenario.
      if (item.origin?.kind === 'seed_post') return item.depth === 0 && item.id === postId
      return (
        item.depth === 1 &&
        item.origin?.kind === 'search' &&
        typeof item.origin.entity === 'string' &&
        item.origin.entity.trim() &&
        typeof item.origin.entity_confidence === 'number' &&
        item.origin.entity_confidence >= 0.5 &&
        item.origin.entity_confidence <= 1 &&
        Array.isArray(item.origin.source_post_ids) &&
        item.origin.source_post_ids.length > 0 &&
        item.origin.source_post_ids.every((id) => allIds.has(id))
      )
    }),
    'Record depth/origin/similarity do not match the one-seed, one-wave API 0.2.6 run'
  )
  summary.checks.record_depth_origin_and_disabled_similarity_match_api_026 = true
  console.log('PASS live metadata: depth, NER sources and disabled similarity match API 0.2.6')
  summary.phase = 'export_screen'
  await page.getByRole('heading', { name: 'Экспорт результатов' }).waitFor()
  const table = page.getByRole('table')
  await table.waitFor()
  requireCheck(
    (await table.locator('tbody tr').count()) === Math.min(3, count),
    'Preview row count is wrong'
  )
  const preview = table.locator('tbody tr')
  for (let index = 0; index < Math.min(3, count); index++) {
    requireCheck(
      (await preview.nth(index).locator('td').first().textContent()) === allRecords[index].text,
      'Preview text does not match API records'
    )
  }
  requireCheck(
    Number((await metric('Собрано записей').innerText()).replace(/\s/g, '')) === count,
    'Export screen count does not agree with API'
  )
  summary.checks.export_preview_matches_api = true
  console.log('PASS live export screen: preview and count match actual API records')

  for (const name of ['Источник', 'Глубина', 'Оценка близости', 'Связи между записями']) {
    await page.getByRole('checkbox', { name, exact: true }).check()
  }
  await page.getByLabel('Кодировка').selectOption({ label: 'UTF-8 с BOM' })
  await page.getByLabel('Разделитель').selectOption({ label: 'Точка с запятой' })
  await page.getByLabel('Имя файла').fill('snowball-live-result.csv')
  exportDirectory = await mkdtemp(join(tmpdir(), 'snowball-live-export-'))
  exportPath = join(exportDirectory, 'snowball-live-result.csv')
  await app.evaluate(({ dialog }, path) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: path })
  }, exportPath)
  summary.phase = 'csv_save'
  await page.getByRole('button', { name: 'Сохранить CSV', exact: true }).click()
  await page.getByText('Файл сохранён', { exact: true }).waitFor()
  const bytes = await readFile(exportPath)
  requireCheck(
    bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])),
    'CSV UTF-8 BOM is missing'
  )
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  const rows = parseCsv(text, ';')
  requireCheck(rows.length === count + 1, 'CSV row count does not agree with API')
  requireCheck(
    JSON.stringify(rows[0]) ===
      JSON.stringify(['Текст', 'Источник', 'Глубина', 'Оценка близости', 'Связи между записями']),
    'CSV header is invalid'
  )
  for (let index = 0; index < count; index++) {
    const row = rows[index + 1]
    const record = allRecords[index]
    const origin = record.origin
    const source =
      `https://vk.com/wall${record.id}` +
      (origin.kind === 'search' ? ` · Поиск: ${origin.entity}` : '')
    // This one-seed live run has only seed_post/search origins, comparison is off.
    const links =
      origin.kind === 'search'
        ? [...new Set(origin.source_post_ids)].map((id) => `https://vk.com/wall${id}`).join(' | ')
        : ''
    const expected = [record.text, source, String(record.depth), '', links].map(spreadsheetText)
    requireCheck(
      JSON.stringify(row) === JSON.stringify(expected),
      'Saved CSV text, source, depth, similarity or links do not match API records'
    )
  }
  summary.csv = {
    records: count,
    columns: rows[0],
    bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    delimiter: ';',
    utf8_bom: true,
    matches_all_api_records: true
  }
  summary.checks.csv_written_and_matches_all_api_records = true
  summary.checks.csv_metadata_columns_match_api = true
  console.log(
    `PASS live CSV: real file verified; records=${count}; bytes=${bytes.length}; UTF-8 BOM; delimiter=semicolon`
  )
  summary.phase = 'return_to_settings'
  await page.getByRole('button', { name: 'К итогам сбора', exact: true }).click()
  await page.getByRole('heading', { name: 'Извлечение данных' }).waitFor()
  await page.getByRole('button', { name: 'К настройкам' }).click()
  await page.getByRole('heading', { name: 'Параметры сбора' }).waitFor()
  await page.getByLabel('Токен доступа').fill('')
  requireCheck(
    (await page.getByLabel('Токен доступа').inputValue()) === '',
    'Token field was not cleared'
  )
  requireCheck(!rendererError, 'Renderer raised an unhandled JavaScript error')
  console.log('PASS live return: settings screen restored')
  summary.checks.settings_restored_and_token_cleared = true
  summary.status = 'passed'
  summary.phase = 'completed'
}

try {
  await run()
} catch (error) {
  const message = error instanceof Error ? error.message : 'Unknown live UI error'
  console.error(`FAIL live E2E: ${token ? message.split(token).join('[TOKEN]') : message}`)
  summary.status = 'failed'
  summary.failure_type = error instanceof Error ? error.name : 'UnknownError'
  process.exitCode = 1
} finally {
  try {
    await app?.close()
  } catch {
    /* Keep the original test failure. */
  }
  try {
    // Delete only the exact file and the empty directory created by this scenario.
    await cleanupTemporaryCsv()
    if (summary.csv) summary.csv.temporary_file_removed = true
  } catch {
    summary.status = 'failed'
    summary.failure_type = 'TemporaryExportCleanupFailed'
    process.exitCode = 1
    console.error('FAIL: temporary export could not be removed')
  }
  summary.finished_at = new Date().toISOString()
  if (reportPath) {
    try {
      await mkdir(dirname(reportPath), { recursive: true })
      await writeFile(reportPath, JSON.stringify(summary, null, 2) + '\n', 'utf8')
      console.log(`Live summary: ${reportPath}`)
    } catch {
      summary.status = 'failed'
      process.exitCode = 1
      console.error('FAIL: could not save the live summary')
    }
  }
  if (summary.status === 'passed')
    console.log('RESULT: real Electron UI + backend + VK + GLiNER + CSV passed')
}

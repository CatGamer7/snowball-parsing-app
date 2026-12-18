import { useEffect, useState } from 'react'
import { ApiError, getCollectionRecords } from '../api'
import type { CollectionProgress, CollectionRecord, CollectionRecords } from '../api'
import './export.css'

interface ExportScreenProps {
  progress: CollectionProgress
  seedCount: number
  maxDepth: number
  duration: string
  onBack: () => void
  onResume?: () => void
  onNewCollection: () => void
  onSettings?: () => void
}

function postUrl(record: CollectionRecord): string {
  return `https://vk.com/wall${record.id}`
}

function recordLinks(record: CollectionRecord): string {
  const sources = record.origin?.kind === 'search' ? record.origin.source_post_ids : []
  const reference = record.similarity?.reference_post_id
  return [...new Set(reference ? [...sources, reference] : sources)]
    .map((id) => `https://vk.com/wall${id}`)
    .join(' | ')
}

function recordSource(record: CollectionRecord): string {
  const source = postUrl(record)
  if (record.origin?.kind === 'seed_wall') {
    const { seed_type: type, seed_id: id } = record.origin
    return `${source} · ${type === 'group' ? 'Сообщество' : 'Пользователь'} ${id}`
  }
  if (record.origin?.kind === 'search') return `${source} · Поиск: ${record.origin.entity}`
  return source
}

const optionalColumns = [
  { title: 'Источник', value: recordSource },
  { title: 'Глубина', value: (record: CollectionRecord) => record.depth?.toString() ?? '' },
  {
    title: 'Оценка близости',
    value: (record: CollectionRecord) => record.similarity?.score.toString() ?? ''
  },
  { title: 'Связи между записями', value: recordLinks }
]

function csvCell(value: string): string {
  const safe = /^(?:[\t\r\n]|\s*[=+\-@＝＋－＠])/u.test(value) ? "'" + value : value
  return '"' + safe.replace(/"/g, '""') + '"'
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof ApiError ? error.message : fallback
}

export default function ExportScreen({
  progress,
  seedCount,
  maxDepth,
  duration,
  onBack,
  onResume,
  onNewCollection,
  onSettings
}: ExportScreenProps): React.JSX.Element {
  const [page, setPage] = useState<CollectionRecords | null>(null)
  const [offset, setOffset] = useState(0)
  const [showAll, setShowAll] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [retry, setRetry] = useState(0)
  const [included, setIncluded] = useState(() => optionalColumns.map(() => true))
  const columns = optionalColumns.filter((_, index) => included[index])
  const [filename, setFilename] = useState('snowball_result.csv')
  const [folder, setFolder] = useState<string>()
  const [choosingFolder, setChoosingFolder] = useState(false)
  const [errorField, setErrorField] = useState<'folder' | 'filename'>()
  const [withBom, setWithBom] = useState(false)
  const [delimiter, setDelimiter] = useState(',')
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [saved, setSaved] = useState<{ filename: string; folder: string; count: number } | null>(
    null
  )
  const limit = showAll ? 20 : 3
  const busy = saving || choosingFolder

  useEffect(() => {
    const controller = new AbortController()
    void getCollectionRecords(progress.collection_id, offset, limit, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) setPage(result)
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setLoadError(errorMessage(error, 'Не удалось получить записи.'))
        }
      })
    return () => controller.abort()
  }, [progress.collection_id, offset, limit, retry])

  function resetPage(): void {
    setPage(null)
    setLoadError('')
  }

  function changePage(next: number): void {
    resetPage()
    setOffset(next)
  }

  async function chooseFolder(): Promise<void> {
    if (busy) return

    setChoosingFolder(true)
    try {
      const picked = await window.api.chooseExportFolder()
      if (picked) {
        setFolder(picked)
        clearSaveResult()
      }
    } catch {
      setSaveError('Не удалось выбрать папку.')
      setErrorField('folder')
    } finally {
      setChoosingFolder(false)
    }
  }

  function clearSaveResult(): void {
    setSaveError('')
    setErrorField(undefined)
    setSaved(null)
  }

  async function save(): Promise<void> {
    if (busy || !page?.total) return
    const name = filename.trim()
    if (!name) {
      setSaveError('Введите имя файла.')
      setErrorField('filename')
      return
    }

    setSaving(true)
    clearSaveResult()
    try {
      const rows = [['Текст', ...columns.map(({ title }) => title)]]
      for (let from = 0; from < page.total; from += 100) {
        const batch = await getCollectionRecords(progress.collection_id, from, 100)
        if (batch.total !== page.total) {
          setSaveError(
            'Количество записей изменилось. Вернитесь к итогам и откройте экспорт заново.'
          )
          return
        }
        for (const record of batch.items) {
          rows.push([record.text, ...columns.map(({ value }) => value(record))])
        }
      }

      const contents =
        (withBom ? '\uFEFF' : '') +
        rows.map((row) => row.map(csvCell).join(delimiter)).join('\r\n') +
        '\r\n'
      const result = await window.api.saveCsv(
        /\.csv$/i.test(name) ? name : name + '.csv',
        contents,
        folder
      )
      if (result.status === 'saved') {
        setSaved({ filename: result.filename, folder: result.folder, count: page.total })
      } else if (result.status === 'error') {
        setSaveError(result.message)
        setErrorField(result.field)
      }
    } catch (error: unknown) {
      setSaveError(errorMessage(error, 'Не удалось сохранить CSV. Попробуйте ещё раз.'))
    } finally {
      setSaving(false)
    }
  }

  async function openFolder(): Promise<void> {
    try {
      if (await window.api.openExportFolder()) return
    } catch {
      // Show the same message if the folder cannot be opened.
    }
    setSaveError('Не удалось открыть папку.')
  }

  return (
    <main className="settings-page collection-page export-page">
      <h1>Экспорт результатов</h1>
      <p className="field-hint collection-step">Шаг 5 из 5</p>

      {saveError && (
        <div className="error-banner" role="alert">
          <strong>Не удалось сохранить файл</strong>
          <p>{saveError}</p>
        </div>
      )}
      {saved && (
        <div className="success-banner export-success" role="status">
          <strong>Файл сохранён</strong>
          <p>
            {saved.filename} · Записей: {saved.count} · {saved.folder}
          </p>
        </div>
      )}

      <section className="settings-card export-card" aria-label="Итоги сбора">
        <div className="collection-heading">
          <h2>
            {progress.status === 'paused'
              ? 'Сбор приостановлен'
              : progress.status === 'stopped'
                ? 'Сбор остановлен'
                : page?.total === 0
                  ? 'Сбор завершён: записей нет'
                  : 'Сбор завершён'}
          </h2>
          <span className="field-hint">Время сбора: {duration}</span>
        </div>
        <dl className="collection-metrics export-metrics">
          {[
            ['Собрано записей', page?.total ?? progress.records_count],
            ['Достигнутая глубина', `${progress.expansion_level} из ${maxDepth}`],
            ['Отклонено порогом', progress.rejected_by_similarity_count ?? 0],
            ['Начальных записей', seedCount]
          ].map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      </section>

      {page?.total === 0 ? (
        <section className="settings-card export-card export-empty">
          <h2>Нет данных для экспорта</h2>
          <p className="field-hint">Попробуйте изменить начальные записи или параметры сбора.</p>
        </section>
      ) : (
        <>
          <section className="settings-card export-card">
            <h2>Что включить в файл</h2>
            <fieldset
              className="fields-group export-options"
              disabled={busy}
              onChange={clearSaveResult}
            >
              <legend className="visually-hidden">Столбцы CSV</legend>
              <label>
                <input type="checkbox" checked disabled /> Тексты записей (обязательно)
              </label>
              {optionalColumns.map(({ title }, index) => (
                <label key={title}>
                  <input
                    type="checkbox"
                    checked={included[index]}
                    onChange={(event) => {
                      const checked = event.target.checked
                      setIncluded((previous) =>
                        previous.map((value, i) => (i === index ? checked : value))
                      )
                    }}
                  />
                  {title}
                </label>
              ))}
            </fieldset>
          </section>

          <section className="settings-card export-card">
            <h2>Параметры файла</h2>
            <fieldset
              className="fields-group export-fields"
              disabled={busy}
              onChange={clearSaveResult}
            >
              <legend className="visually-hidden">Настройки CSV</legend>
              <label>
                <span className="field-label">Имя файла</span>
                <input
                  className={`text-input ${errorField === 'filename' ? 'input-error' : ''}`}
                  aria-invalid={errorField === 'filename'}
                  aria-describedby={errorField === 'filename' ? 'export-filename-error' : undefined}
                  value={filename}
                  maxLength={124}
                  onChange={(event) => setFilename(event.target.value)}
                />
                {errorField === 'filename' && (
                  <span id="export-filename-error" className="field-error">
                    {saveError}
                  </span>
                )}
              </label>
              <div>
                <label className="field-label" htmlFor="export-folder">
                  Папка сохранения
                </label>
                <div className="export-folder">
                  <input
                    id="export-folder"
                    className={`text-input ${errorField === 'folder' ? 'input-error' : ''}`}
                    value={folder ?? saved?.folder ?? ''}
                    placeholder="Выберите папку"
                    title={folder ?? saved?.folder}
                    readOnly
                    aria-invalid={errorField === 'folder'}
                    aria-describedby={errorField === 'folder' ? 'export-folder-error' : undefined}
                  />
                  <button
                    className="button button-outline"
                    type="button"
                    onClick={() => void chooseFolder()}
                  >
                    {choosingFolder ? 'Выбираем…' : 'Выбрать'}
                  </button>
                </div>
                {errorField === 'folder' && (
                  <p id="export-folder-error" className="field-error">
                    {saveError}
                  </p>
                )}
              </div>
              <label>
                <span className="field-label">Кодировка</span>
                <select
                  className="text-input"
                  value={withBom ? 'bom' : 'utf8'}
                  onChange={(event) => setWithBom(event.target.value === 'bom')}
                >
                  <option value="utf8">UTF-8</option>
                  <option value="bom">UTF-8 с BOM</option>
                </select>
              </label>
              <label>
                <span className="field-label">Разделитель</span>
                <select
                  className="text-input"
                  value={delimiter}
                  onChange={(event) => setDelimiter(event.target.value)}
                >
                  <option value=",">Запятая</option>
                  <option value=";">Точка с запятой</option>
                  <option value={'\t'}>Табуляция</option>
                </select>
              </label>
            </fieldset>
          </section>

          <section className="settings-card export-card">
            <div className="collection-heading">
              <h2>{showAll ? 'Собранные записи' : 'Предпросмотр (первые 3 строки)'}</h2>
              {page && (showAll || page.total > 3) && (
                <button
                  className="button-link"
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    resetPage()
                    setOffset(0)
                    setShowAll(!showAll)
                  }}
                >
                  {showAll ? 'Первые 3 строки' : 'Все записи'}
                </button>
              )}
            </div>
            {loadError ? (
              <div role="alert">
                <p className="field-error">{loadError}</p>
                <button
                  className="button button-outline"
                  type="button"
                  onClick={() => {
                    resetPage()
                    setRetry((value) => value + 1)
                  }}
                >
                  Повторить запрос
                </button>
              </div>
            ) : page ? (
              <>
                <div className="export-table-container">
                  <table className="export-table">
                    <thead>
                      <tr>
                        <th scope="col">Текст</th>
                        {columns.map(({ title }) => (
                          <th key={title} scope="col">
                            {title}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {page.items.map((record) => (
                        <tr key={record.id}>
                          <td className={showAll ? 'export-full-text' : 'export-preview-text'}>
                            {record.text}
                          </td>
                          {columns.map(({ title, value }) => (
                            <td key={title}>
                              {value === recordSource ? (
                                <a href={postUrl(record)} target="_blank" rel="noreferrer">
                                  {value(record).replace(postUrl(record), `Пост ${record.id}`)}
                                </a>
                              ) : (
                                value(record) || '—'
                              )}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {showAll && (
                  <div className="collection-actions export-pagination">
                    <button
                      className="button button-outline"
                      type="button"
                      disabled={busy || offset === 0}
                      onClick={() => changePage(offset - limit)}
                    >
                      Назад
                    </button>
                    <span className="field-hint">
                      {offset + 1}–{offset + page.items.length} из {page.total}
                    </span>
                    <button
                      className="button button-outline"
                      type="button"
                      disabled={busy || offset + limit >= page.total}
                      onClick={() => changePage(offset + limit)}
                    >
                      Далее
                    </button>
                  </div>
                )}
              </>
            ) : (
              <p className="field-hint" role="status">
                Загружаем записи…
              </p>
            )}
          </section>
        </>
      )}

      <div className="collection-actions">
        {saved ? (
          <button
            className="button button-primary"
            type="button"
            disabled={busy}
            onClick={() => void openFolder()}
          >
            Открыть папку
          </button>
        ) : (
          <button
            className="button button-primary"
            type="button"
            disabled={busy || !page?.total}
            onClick={() => void save()}
          >
            {saving ? 'Готовим CSV…' : 'Сохранить CSV'}
          </button>
        )}
        {page?.total === 0 && onSettings && (
          <button className="button button-primary" type="button" onClick={onSettings}>
            К настройкам
          </button>
        )}
        <button
          className="button button-outline"
          type="button"
          disabled={busy}
          onClick={onNewCollection}
        >
          Новый сбор
        </button>
        {onResume && (
          <button
            className="button button-outline"
            type="button"
            disabled={busy}
            onClick={onResume}
          >
            Продолжить сбор
          </button>
        )}
        {page?.total !== 0 && (
          <button className="button button-outline" type="button" disabled={busy} onClick={onBack}>
            К итогам сбора
          </button>
        )}
      </div>
    </main>
  )
}

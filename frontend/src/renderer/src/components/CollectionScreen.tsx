import { useEffect, useRef, useState } from 'react'
import { ApiError, getCollectionProgress, updateCollection } from '../api'
import type { CollectionCommand, CollectionProgress, TokenType } from '../api'
import ExportScreen from './ExportScreen'
import TokenSection from './TokenSection'
import './collection.css'

interface CollectionScreenProps {
  collectionId: string
  seedCount: number
  threshold: number
  similarityThreshold?: number
  maxDepth: number
  tokenType: TokenType
  onTokenReplaced: (token: string, type: TokenType) => void
  onSettings: () => void
  onBack: () => void
  onNewCollection: () => void
}

const STATUS_LABELS = {
  queued: 'Задание в очереди',
  running: 'Идёт сбор',
  paused: 'Пауза',
  stopping: 'Сбор останавливается…',
  stopped: 'Сбор остановлен',
  completed: 'Сбор завершён',
  failed: 'Ошибка сбора'
}

const STOP_REASONS = {
  max_depth: 'Достигнута максимальная глубина.',
  no_text_records: 'Не найдено записей с текстом.',
  no_new_entities: 'Новые сущности не найдены.',
  no_new_records: 'Новые записи не найдены.',
  record_limit: 'Достигнут лимит записей.',
  user_stopped: 'Собранные записи доступны для экспорта.',
  no_relevant_records: 'Новые записи не прошли порог близости.'
}

const numbers = new Intl.NumberFormat('ru-RU')

function formatTime(from: string | null, to: string | null, now: number): string {
  if (!from) return '…'
  const seconds = Math.max(0, Math.floor(((to ? Date.parse(to) : now) - Date.parse(from)) / 1000))
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((part) => String(part).padStart(2, '0'))
    .join(':')
}

export default function CollectionScreen({
  collectionId,
  seedCount,
  threshold,
  similarityThreshold,
  maxDepth,
  tokenType,
  onTokenReplaced,
  onSettings,
  onBack,
  onNewCollection
}: CollectionScreenProps): React.JSX.Element {
  const [showExport, setShowExport] = useState(false)
  const [returnedFromExport, setReturnedFromExport] = useState(false)
  const [restartAfterStop, setRestartAfterStop] = useState(false)
  const [showToken, setShowToken] = useState(false)
  const [replacementType, setReplacementType] = useState(tokenType)
  const [replacementVerified, setReplacementVerified] = useState(false)
  const [progress, setProgress] = useState<CollectionProgress | null>(null)
  const [requestError, setRequestError] = useState('')
  const [notFound, setNotFound] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [now, setNow] = useState(Date.now)
  const [pausedAt, setPausedAt] = useState<number | null>(null)
  const [pending, setPending] = useState(false)
  const [actionError, setActionError] = useState('')
  const [replacementToken, setReplacementToken] = useState('')
  const pollController = useRef<AbortController | null>(null)

  const status = progress?.status
  const done = status === 'completed' || status === 'failed' || status === 'stopped'
  const running = status === 'running'
  const paused = status === 'paused'
  const pause = paused ? progress?.pause : null
  const canResume = paused && (!pause || pause.reason === 'vk_retry_required')
  const canStop = running || paused || status === 'queued'
  const autoExport = status === 'completed' || status === 'stopped'
  const canExport =
    autoExport || (paused && !pause) || (status === 'failed' && (progress?.records_count ?? 0) > 0)
  const retryAt = pause?.retry_at ?? null
  const retrySeconds = retryAt ? Math.max(0, Math.ceil((Date.parse(retryAt) - now) / 1000)) : 0

  useEffect(() => {
    if (pending) return
    const controller = new AbortController()
    pollController.current = controller
    let timer: ReturnType<typeof setTimeout>

    async function poll(): Promise<void> {
      try {
        const next = await getCollectionProgress(collectionId, controller.signal)
        if (controller.signal.aborted) return
        const receivedAt = Date.now()
        setProgress(next)
        setNow(receivedAt)
        setPausedAt((previous) => (next.status === 'paused' ? (previous ?? receivedAt) : null))
        if (['queued', 'running', 'paused', 'stopping'].includes(next.status)) {
          timer = setTimeout(() => void poll(), 1200)
        }
      } catch (cause: unknown) {
        if (controller.signal.aborted) return
        const missing = cause instanceof ApiError && cause.status === 404
        setNotFound(missing)
        setRequestError(
          cause instanceof ApiError ? cause.message : 'Не удалось получить состояние сбора'
        )
      }
    }

    void poll()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [collectionId, attempt, pending])

  useEffect(() => {
    if ((!running && !retryAt) || requestError) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [running, retryAt, requestError])

  useEffect(() => {
    if (restartAfterStop && done) onNewCollection()
  }, [restartAfterStop, done, onNewCollection])

  async function sendAction(action: CollectionCommand | 'token', startNew = false): Promise<void> {
    if (pending || (action === 'token' && !replacementVerified)) return
    const token = replacementToken.trim()

    pollController.current?.abort()
    setPending(true)
    setShowExport(false)
    setActionError('')
    setRequestError('')
    try {
      const updated = await updateCollection(
        collectionId,
        action,
        action === 'token' ? { token } : undefined
      )
      const receivedAt = Date.now()
      setProgress(updated)
      if (startNew) setRestartAfterStop(true)
      setNow(receivedAt)
      setPausedAt((previous) => (updated.status === 'paused' ? (previous ?? receivedAt) : null))
      if (action === 'token') {
        onTokenReplaced(token, replacementType)
        setReplacementToken('')
        setReplacementVerified(false)
        setShowToken(false)
      }
    } catch (error: unknown) {
      setActionError(error instanceof ApiError ? error.message : 'Не удалось выполнить команду.')
    } finally {
      setAttempt((value) => value + 1)
      setPending(false)
    }
  }

  const depth = progress?.expansion_level
  const duration = formatTime(
    progress?.started_at ?? null,
    progress?.finished_at ?? null,
    paused ? (pausedAt ?? now) : now
  )
  const metrics = [
    ['Собрано записей', progress?.records_count],
    ['Отклонено порогом', progress ? (progress.rejected_by_similarity_count ?? 0) : undefined],
    ['Запросов к VK API', progress?.vk_requests_count],
    ['Начальных записей', seedCount]
  ] as const

  if (showToken && pause?.reason === 'vk_token_required') {
    return (
      <main className="settings-page">
        <h1>Обновление токена VK</h1>
        <p className="field-hint">Проверьте новый токен, чтобы продолжить текущее задание.</p>
        <TokenSection
          token={replacementToken}
          tokenType={replacementType}
          verified={replacementVerified}
          disabled={pending}
          onTokenTypeChange={setReplacementType}
          onTokenChange={setReplacementToken}
          onVerifiedChange={setReplacementVerified}
        />
        {actionError && (
          <p className="field-error" role="alert">
            {actionError}
          </p>
        )}
        <div className="collection-actions">
          <button
            className="button button-primary"
            type="button"
            disabled={!replacementVerified || pending}
            onClick={() => void sendAction('token')}
          >
            Обновить токен и продолжить
          </button>
          <button
            className="button button-outline"
            type="button"
            disabled={pending}
            onClick={() => {
              setShowToken(false)
              setReplacementToken('')
              setReplacementVerified(false)
              setActionError('')
            }}
          >
            К текущему сбору
          </button>
        </div>
      </main>
    )
  }

  if (
    progress &&
    canExport &&
    !restartAfterStop &&
    (showExport || (autoExport && !returnedFromExport))
  ) {
    return (
      <ExportScreen
        progress={progress}
        seedCount={seedCount}
        maxDepth={maxDepth}
        duration={duration}
        onBack={() => {
          setShowExport(false)
          setReturnedFromExport(true)
        }}
        onResume={canResume ? () => void sendAction('resume') : undefined}
        onNewCollection={() => {
          if (paused) void sendAction('stop', true)
          else onNewCollection()
        }}
        onSettings={done ? onBack : undefined}
      />
    )
  }

  return (
    <main className="settings-page collection-page">
      <h1>Извлечение данных</h1>
      <p className="field-hint collection-step">Шаг 4 из 5</p>
      <ul className="collection-summary" aria-label="Параметры сбора">
        <li>Токен проверен</li>
        <li>Начальных записей: {seedCount}</li>
        <li>Порог уверенности: {numbers.format(threshold)}</li>
        {similarityThreshold !== undefined && (
          <li>Порог близости: {numbers.format(similarityThreshold)}</li>
        )}
        <li>Максимальная глубина: {maxDepth}</li>
      </ul>

      {requestError && (
        <div className="collection-alert" role="alert">
          <strong>Не удалось обновить прогресс</strong>
          <p>{requestError}</p>
          {progress && <p>Показаны последние полученные данные.</p>}
        </div>
      )}

      {actionError && (
        <div className="collection-alert" role="alert">
          <strong>Команда не выполнена</strong>
          <p>{actionError}</p>
        </div>
      )}

      {paused && (
        <div className={pause ? 'collection-alert' : 'info-banner collection-pause'} role="status">
          <strong>
            {pause?.reason === 'vk_rate_limit'
              ? 'Превышен лимит запросов VK API'
              : pause?.reason === 'vk_token_required'
                ? 'Токен недействителен'
                : pause?.reason === 'vk_retry_required'
                  ? 'Нет соединения с VK API'
                  : 'Сбор приостановлен'}
          </strong>
          <p>
            {pause?.reason === 'vk_rate_limit'
              ? retrySeconds > 0
                ? `Сбор продолжится автоматически через ${retrySeconds} с.`
                : 'Ожидаем автоматического продолжения сбора.'
              : pause?.reason === 'vk_retry_required'
                ? 'Нажмите «Повторить», чтобы продолжить сбор.'
                : pause?.reason === 'vk_token_required'
                  ? 'Вставьте новый токен, чтобы продолжить сбор с сохранённого прогресса.'
                  : 'Прогресс сохранён. Нажмите «Продолжить», чтобы идти дальше.'}
          </p>
        </div>
      )}

      {status === 'failed' && (
        <div className="collection-alert" role="alert">
          <strong>Сбор завершился с ошибкой</strong>
          <p>{progress?.error?.message ?? 'Бэкенд не сообщил причину ошибки.'}</p>
        </div>
      )}

      <section className="settings-card collection-card" aria-labelledby="collection-status">
        <div className="collection-heading">
          <h2 id="collection-status" role="status">
            {running && !requestError && <span className="collection-spinner" aria-hidden="true" />}
            {status
              ? pause?.reason === 'vk_rate_limit'
                ? 'Ожидание лимита API'
                : STATUS_LABELS[status]
              : requestError
                ? 'Статус недоступен'
                : 'Получаем статус…'}
          </h2>
          <span className="field-hint">Время сбора: {duration}</span>
        </div>

        <label className="field-label" htmlFor="collection-depth">
          {depth === undefined ? 'Глубина сбора' : `Глубина ${depth} из ${maxDepth}`}
        </label>
        <progress
          id="collection-depth"
          className={
            pause?.reason === 'vk_rate_limit'
              ? 'collection-depth collection-depth-warning'
              : 'collection-depth'
          }
          max={maxDepth}
          value={depth === undefined ? 0 : Math.min(depth, maxDepth)}
        />

        <dl className="collection-metrics">
          {metrics.map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value === undefined ? '…' : numbers.format(value)}</dd>
            </div>
          ))}
        </dl>

        {progress?.stop_reason && (
          <p className="field-hint">{STOP_REASONS[progress.stop_reason]}</p>
        )}

        <div className="collection-actions">
          {canExport && (
            <button
              className="button button-primary"
              type="button"
              disabled={pending || Boolean(requestError)}
              onClick={() => setShowExport(true)}
            >
              Экспорт результатов
            </button>
          )}
          {requestError && !notFound && (
            <button
              className="button button-primary"
              type="button"
              onClick={() => {
                setRequestError('')
                setAttempt((value) => value + 1)
              }}
            >
              Повторить запрос
            </button>
          )}
          {(done || notFound) && !restartAfterStop && (
            <button className="button button-outline" type="button" onClick={onBack}>
              К настройкам
            </button>
          )}
          {!requestError && (
            <>
              {running && (
                <button
                  className="button button-primary"
                  type="button"
                  disabled={pending}
                  onClick={() => void sendAction('pause')}
                >
                  Пауза
                </button>
              )}
              {canResume && (
                <button
                  className="button button-primary"
                  type="button"
                  disabled={pending}
                  onClick={() => void sendAction('resume')}
                >
                  {pause?.reason === 'vk_retry_required' ? 'Повторить' : 'Продолжить'}
                </button>
              )}
              {paused && !pause && (
                <button
                  className="button button-outline"
                  type="button"
                  disabled={pending}
                  onClick={onSettings}
                >
                  К настройкам
                </button>
              )}
              {pause?.reason === 'vk_token_required' && (
                <button
                  className="button button-primary"
                  type="button"
                  disabled={pending}
                  onClick={() => {
                    setReplacementType(tokenType)
                    setShowToken(true)
                  }}
                >
                  Обновить токен
                </button>
              )}
              {pause?.reason === 'vk_rate_limit' && (
                <button className="button button-outline" type="button" disabled>
                  Продолжить сейчас
                </button>
              )}
              {canStop && (
                <button
                  className="button button-outline"
                  type="button"
                  disabled={pending}
                  onClick={() => void sendAction('stop')}
                >
                  Остановить
                </button>
              )}
            </>
          )}
        </div>
      </section>
    </main>
  )
}

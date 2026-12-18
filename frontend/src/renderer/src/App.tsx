import { useCallback, useEffect, useState } from 'react'
import { ApiError, getModels, startCollection } from './api'
import type { Model, Seed, SelectedModels, TokenType } from './api'
import snowballLogo from './assets/snowball-logo.svg'
import CollectionScreen from './components/CollectionScreen'
import ModelsSection from './components/ModelsSection'
import type { ModelSettings } from './components/ModelsSection'
import SeedsSection from './components/SeedsSection'
import TokenSection from './components/TokenSection'
import { MAX_SEEDS, validateThreshold, validateTokenInput } from './validation'

const GLINER_ID = 'urchade/gliner_multi-v2.1'
const WIKINEURAL_ID = 'Babelscape/wikineural-multilingual-ner'

interface StartedCollection {
  id: string
  seedCount: number
  threshold: number
  similarityThreshold?: number
  maxDepth: number
}

function App(): React.JSX.Element {
  const [token, setToken] = useState('')
  const [tokenType, setTokenType] = useState<TokenType>('service')
  const [tokenVerified, setTokenVerified] = useState(false)
  const [seeds, setSeeds] = useState<Seed[]>([])
  const [models, setModels] = useState<Model[]>([])
  const [modelsLoading, setModelsLoading] = useState(true)
  const [modelsError, setModelsError] = useState('')
  const [reloadCount, setReloadCount] = useState(0)
  const [starting, setStarting] = useState(false)
  const [startError, setStartError] = useState('')
  const [started, setStarted] = useState<StartedCollection | null>(null)
  const [showSettings, setShowSettings] = useState(false)

  const [settings, setSettings] = useState<ModelSettings>({
    gliner: false,
    wikineural: false,
    labels: 'person, organization, city',
    threshold: '0.5',
    comparison: 'off',
    similarityThreshold: '0.5',
    maxDepth: 2
  })

  useEffect(() => {
    let active = true

    async function loadModels(): Promise<void> {
      setModelsLoading(true)
      setModelsError('')

      try {
        const catalog = await getModels()

        if (active) {
          setModels(catalog)
        }
      } catch (caught: unknown) {
        if (active) {
          setModels([])
          setModelsError(
            caught instanceof ApiError ? caught.message : 'Не удалось загрузить модели'
          )
        }
      } finally {
        if (active) {
          setModelsLoading(false)
        }
      }
    }

    void loadModels()

    return () => {
      active = false
    }
  }, [reloadCount])

  const finishCollection = useCallback((): void => {
    setStartError('')
    setShowSettings(false)
    setStarted(null)
  }, [])

  const newCollection = useCallback((): void => {
    finishCollection()
    setSeeds([])
  }, [finishCollection])

  function changeToken(value: string): void {
    setToken(value)
    setTokenVerified(false)
    setStartError('')
  }

  function changeSeeds(value: Seed[]): void {
    setSeeds(value)
    setStartError('')
  }

  function changeSettings(value: ModelSettings): void {
    setSettings(value)
    setStartError('')
  }

  const labels = Array.from(
    new Set(
      settings.labels
        .split(',')
        .map((label) => label.trim())
        .filter(Boolean)
    )
  )

  const glinerAvailable = models.some((model) => model.id === GLINER_ID)
  const wikineuralAvailable = models.some((model) => model.id === WIKINEURAL_ID)

  let thresholdValid = true

  try {
    validateThreshold(settings.threshold)
    if (settings.comparison !== 'off') validateThreshold(settings.similarityThreshold)
  } catch {
    thresholdValid = false
  }

  const selectionValid =
    (settings.gliner || settings.wikineural) &&
    (!settings.gliner || (glinerAvailable && labels.length > 0)) &&
    (!settings.wikineural || wikineuralAvailable)

  const canStart =
    !started &&
    !starting &&
    !modelsLoading &&
    !modelsError &&
    tokenVerified &&
    validateTokenInput(token) === null &&
    seeds.length > 0 &&
    seeds.length <= MAX_SEEDS &&
    selectionValid &&
    thresholdValid &&
    Number.isInteger(settings.maxDepth) &&
    settings.maxDepth >= 1 &&
    settings.maxDepth <= 5

  async function handleStart(): Promise<void> {
    if (!canStart) return

    setStarting(true)
    setStartError('')

    try {
      let selectedModels: SelectedModels

      if (settings.gliner) {
        selectedModels = settings.wikineural
          ? {
              'urchade/gliner_multi-v2.1': { labels },
              'Babelscape/wikineural-multilingual-ner': {}
            }
          : {
              'urchade/gliner_multi-v2.1': { labels }
            }
      } else {
        selectedModels = {
          'Babelscape/wikineural-multilingual-ner': {}
        }
      }

      const threshold = validateThreshold(settings.threshold)
      const comparison =
        settings.comparison === 'off'
          ? undefined
          : {
              strategy: settings.comparison,
              threshold: validateThreshold(settings.similarityThreshold)
            }
      const response = await startCollection({
        token,
        seeds,
        rules: {
          models: selectedModels,
          threshold,
          max_depth: settings.maxDepth,
          comparison
        }
      })

      setShowSettings(false)
      setStarted({
        id: response.collection_id,
        seedCount: seeds.length,
        threshold,
        similarityThreshold: comparison?.threshold,
        maxDepth: settings.maxDepth
      })
    } catch (caught: unknown) {
      setStartError(
        caught instanceof ApiError
          ? caught.message
          : 'Не удалось отправить задание. Попробуйте ещё раз'
      )
    } finally {
      setStarting(false)
    }
  }

  return (
    <>
      {started && (
        <div hidden={showSettings}>
          <CollectionScreen
            key={started.id}
            collectionId={started.id}
            seedCount={started.seedCount}
            threshold={started.threshold}
            similarityThreshold={started.similarityThreshold}
            maxDepth={started.maxDepth}
            tokenType={tokenType}
            onTokenReplaced={(value, type) => {
              setToken(value)
              setTokenType(type)
              setTokenVerified(true)
            }}
            onSettings={() => setShowSettings(true)}
            onBack={finishCollection}
            onNewCollection={newCollection}
          />
        </div>
      )}

      {(!started || showSettings) && (
        <main className="settings-page">
          <header className="settings-heading">
            <h1>Параметры сбора</h1>
            <img
              className="settings-logo"
              src={snowballLogo}
              width={546}
              height={133}
              alt="Snowball — сбор данных методом снежного кома"
            />
          </header>
          {started && (
            <div className="settings-card">
              <p className="field-hint">
                Текущее задание сохранено. Изменения параметров применятся при следующем запуске.
              </p>
              <button
                className="button button-outline"
                type="button"
                onClick={() => setShowSettings(false)}
              >
                К текущему сбору
              </button>
            </div>
          )}

          <TokenSection
            token={token}
            tokenType={tokenType}
            verified={tokenVerified}
            disabled={starting}
            onTokenTypeChange={(value) => {
              setTokenType(value)
              setStartError('')
            }}
            onTokenChange={changeToken}
            onVerifiedChange={setTokenVerified}
          />

          <SeedsSection seeds={seeds} disabled={starting} onSeedsChange={changeSeeds} />

          <ModelsSection
            models={models}
            loading={modelsLoading}
            loadError={modelsError}
            disabled={starting}
            settings={settings}
            onSettingsChange={changeSettings}
            onReload={() => {
              setModelsLoading(true)
              setModelsError('')
              setStartError('')
              setReloadCount((previous) => previous + 1)
            }}
          />

          {!started && (
            <div className="start-actions">
              <button
                className="button button-primary"
                type="button"
                disabled={!canStart}
                onClick={() => void handleStart()}
              >
                {starting ? 'Отправляем задание…' : 'Начать сбор'}
              </button>

              {!canStart && !starting && (
                <p className="field-hint">
                  Проверьте токен, добавьте начальные записи и заполните настройки моделей.
                </p>
              )}
            </div>
          )}

          <div aria-live="polite">
            {startError && (
              <div className="error-banner" role="alert">
                {startError}
              </div>
            )}
          </div>
        </main>
      )}
    </>
  )
}

export default App

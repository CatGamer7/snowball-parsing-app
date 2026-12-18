import { API_BASE_URL, API_TIMEOUT_MS } from './config'
import { ApiError } from './errors'
import type {
  ApiErrorCode,
  CollectionCommand,
  CollectionProgress,
  CollectionRecord,
  RecordOrigin,
  CollectionRecords,
  HealthResponse,
  Model,
  StartRequest,
  StartResponse,
  ValidateRequest,
  ValidateResponse
} from './types'

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonBlank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

const ERROR_CODES: ApiErrorCode[] = [
  'INVALID_TOKEN',
  'UNSUPPORTED_TOKEN_TYPE',
  'MODEL_NOT_FOUND',
  'COLLECTION_NOT_FOUND',
  'COLLECTION_STATE_CONFLICT',
  'VALIDATION_ERROR',
  'VK_QUOTA_EXCEEDED',
  'VK_UNAVAILABLE',
  'INTERNAL_ERROR'
]

function isErrorCode(value: unknown): value is ApiErrorCode {
  return ERROR_CODES.some((code) => code === value)
}

function isHealthResponse(value: unknown): value is HealthResponse {
  return isObject(value) && value.status === 'ok'
}

function isValidateResponse(value: unknown): value is ValidateResponse {
  if (!isObject(value)) return false

  if (value.valid !== true || (value.token_type !== 'user' && value.token_type !== 'service')) {
    return false
  }

  if (value.user === undefined) return true

  return (
    isObject(value.user) && Number.isInteger(value.user.id) && typeof value.user.name === 'string'
  )
}

function isModel(value: unknown): value is Model {
  return (
    isObject(value) &&
    isNonBlank(value.id) &&
    isNonBlank(value.name) &&
    typeof value.description === 'string' &&
    value.task === 'ner' &&
    isObject(value.settings_schema)
  )
}

function isModelsResponse(value: unknown): value is Model[] {
  return Array.isArray(value) && value.every(isModel)
}

function isStartResponse(value: unknown): value is StartResponse {
  return isObject(value) && isNonBlank(value.collection_id) && value.status === 'running'
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isNullableDate(value: unknown): boolean {
  return value === null || (typeof value === 'string' && Number.isFinite(Date.parse(value)))
}

function isScore(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value <= 1
}

function isPostId(value: unknown): value is string {
  return typeof value === 'string' && /^-?[1-9]\d*_[1-9]\d*$/.test(value)
}

function isRecordOrigin(value: unknown): value is RecordOrigin {
  if (!isObject(value)) return false
  if (value.kind === 'seed_post') return true
  if (value.kind === 'seed_wall') {
    return (value.seed_type === 'group' || value.seed_type === 'user') && isNonBlank(value.seed_id)
  }
  return (
    value.kind === 'search' &&
    isNonBlank(value.entity) &&
    (value.entity_confidence == null || isScore(value.entity_confidence)) &&
    Array.isArray(value.source_post_ids) &&
    value.source_post_ids.length > 0 &&
    value.source_post_ids.every(isPostId)
  )
}

function isCollectionRecord(item: unknown): item is CollectionRecord {
  return (
    isObject(item) &&
    item.source === 'vk' &&
    item.kind === 'post' &&
    isPostId(item.id) &&
    typeof item.text === 'string' &&
    Number.isSafeInteger(item.owner_id) &&
    Number.isSafeInteger(item.date) &&
    (item.depth === undefined || isNonNegativeInteger(item.depth)) &&
    (item.origin === undefined || isRecordOrigin(item.origin)) &&
    (item.similarity == null ||
      (isObject(item.similarity) &&
        isScore(item.similarity.score) &&
        isPostId(item.similarity.reference_post_id)))
  )
}

function isCollectionProgress(value: unknown): value is CollectionProgress {
  if (!isObject(value) || !isNonBlank(value.collection_id)) return false

  const counts = [
    value.records_count,
    value.expansion_level,
    value.selected_entities_count,
    value.vk_requests_count
  ]
  const { pause, rejected_by_similarity_count: rejected } = value
  const { error, status, stop_reason: reason } = value

  return (
    (status === 'queued' ||
      status === 'running' ||
      status === 'paused' ||
      status === 'stopping' ||
      status === 'stopped' ||
      status === 'completed' ||
      status === 'failed') &&
    counts.every(isNonNegativeInteger) &&
    (rejected === undefined || isNonNegativeInteger(rejected)) &&
    isNullableDate(value.started_at) &&
    isNullableDate(value.finished_at) &&
    (pause == null ||
      (isObject(pause) &&
        (pause.reason === 'vk_rate_limit' ||
          pause.reason === 'vk_token_required' ||
          pause.reason === 'vk_retry_required') &&
        isNullableDate(pause.retry_at))) &&
    (error === null ||
      (isObject(error) &&
        isNonBlank(error.message) &&
        (error.code === 'ML_NOT_AVAILABLE' ||
          error.code === 'ML_ERROR' ||
          error.code === 'VK_ERROR' ||
          error.code === 'INTERNAL_ERROR'))) &&
    (reason === null ||
      reason === 'max_depth' ||
      reason === 'no_text_records' ||
      reason === 'no_new_entities' ||
      reason === 'no_new_records' ||
      reason === 'record_limit' ||
      reason === 'user_stopped' ||
      reason === 'no_relevant_records')
  )
}

async function request<T>(
  path: string,
  method: 'GET' | 'POST',
  expectedStatus: number,
  isValid: (value: unknown) => value is T,
  body?: unknown,
  signal?: AbortSignal
): Promise<T> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), API_TIMEOUT_MS)

  try {
    const response = await fetch(`${API_BASE_URL}${path}`, {
      method,
      signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
      credentials: 'omit',
      cache: 'no-store',
      headers:
        body === undefined
          ? { Accept: 'application/json' }
          : {
              Accept: 'application/json',
              'Content-Type': 'application/json'
            },
      body: body === undefined ? undefined : JSON.stringify(body)
    })

    const text = await response.text()
    let data: unknown

    try {
      data = JSON.parse(text)
    } catch {
      if (!response.ok) {
        throw new ApiError('http', `Сервер вернул ошибку HTTP ${response.status}`, response.status)
      }

      throw new ApiError(
        'invalid_response',
        'Сервер вернул ответ не в формате JSON',
        response.status
      )
    }

    if (!response.ok) {
      let message = `Сервер вернул ошибку HTTP ${response.status}`
      let code: ApiErrorCode | undefined

      if (isObject(data) && isObject(data.error)) {
        if (isNonBlank(data.error.message)) {
          message = data.error.message
        }

        if (isErrorCode(data.error.code)) {
          code = data.error.code
        }
      }

      throw new ApiError('http', message, response.status, code)
    }

    if (response.status !== expectedStatus || !isValid(data)) {
      throw new ApiError(
        'invalid_response',
        'Ответ сервера не соответствует API-контракту',
        response.status
      )
    }

    return data
  } catch (error: unknown) {
    if (error instanceof ApiError) {
      throw error
    }

    if (controller.signal.aborted) {
      throw new ApiError('timeout', 'Сервер не ответил вовремя. Попробуйте ещё раз')
    }

    throw new ApiError('network', 'Не удалось подключиться к серверу. Проверьте, запущен ли бэкенд')
  } finally {
    clearTimeout(timeout)
  }
}

export function checkHealth(): Promise<HealthResponse> {
  return request('/health', 'GET', 200, isHealthResponse)
}

export function validateToken(data: ValidateRequest): Promise<ValidateResponse> {
  return request('/vk/validate', 'POST', 200, isValidateResponse, data)
}

export function getModels(): Promise<Model[]> {
  return request('/collection/models', 'GET', 200, isModelsResponse)
}

export function startCollection(data: StartRequest): Promise<StartResponse> {
  return request('/collection/start', 'POST', 202, isStartResponse, data)
}

export function getCollectionProgress(
  collectionId: string,
  signal?: AbortSignal
): Promise<CollectionProgress> {
  return request(
    `/collection/${encodeURIComponent(collectionId)}/progress`,
    'GET',
    200,
    (value): value is CollectionProgress =>
      isCollectionProgress(value) && value.collection_id === collectionId,
    undefined,
    signal
  )
}

export function updateCollection(
  collectionId: string,
  action: CollectionCommand | 'token',
  token?: ValidateRequest
): Promise<CollectionProgress> {
  return request(
    `/collection/${encodeURIComponent(collectionId)}/${action}`,
    'POST',
    200,
    (value): value is CollectionProgress =>
      isCollectionProgress(value) && value.collection_id === collectionId,
    token
  )
}

export function getCollectionRecords(
  collectionId: string,
  offset: number,
  limit: number,
  signal?: AbortSignal
): Promise<CollectionRecords> {
  return request(
    `/collection/${encodeURIComponent(collectionId)}/records?offset=${offset}&limit=${limit}`,
    'GET',
    200,
    (value): value is CollectionRecords =>
      isObject(value) &&
      value.collection_id === collectionId &&
      value.offset === offset &&
      value.limit === limit &&
      typeof value.total === 'number' &&
      Number.isSafeInteger(value.total) &&
      value.total >= 0 &&
      Array.isArray(value.items) &&
      value.items.length === Math.min(limit, Math.max(0, value.total - offset)) &&
      value.items.every(isCollectionRecord),
    undefined,
    signal
  )
}

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  ArrowLeft,
  BadgeCheck,
  Braces,
  Cookie,
  Database,
  DatabaseZap,
  FileJson,
  Globe2,
  KeyRound,
  MonitorUp,
  Radio,
  Save,
  Send,
  ShieldCheck,
  Timer,
  SlidersHorizontal,
  Sparkles,
  Shuffle,
  BookmarkCheck,
} from 'lucide-react'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { Label } from './ui/label'
import { KVEditor } from './KVEditor'
import { PayloadEditor } from './PayloadEditor'
import { JsonCodeEditor } from './JsonCodeEditor'
import { toast } from './ui/toast'
import { TestConfig, Endpoint, type MockExample, type RequestOptions } from '../types'
import { api, type SendRecord, type SendResponse } from '../lib/api'
import { CodeSnippetDialog } from './dialogs/CodeSnippetDialog'
import { CurlImportDialog } from './dialogs/CurlImportDialog'
import { useConfirmDialog } from './ui/confirm-dialog'
import type { ParsedCurl } from '../lib/curlParser'
import { Terminal, ClipboardPaste } from 'lucide-react'
import ResponseInspector from './ResponseInspector'
import { WebSocketInspector } from './WebSocketInspector'
import { GraphqlEditor } from './graphql/GraphqlEditor'
import { SchemaExplorer } from './graphql/SchemaExplorer'
import { AssertionsEditor, type Assertion } from './AssertionsEditor'
import { QueryParamsEditor } from './QueryParamsEditor'
import { parseQueryParams } from '../lib/queryParams'
import { DYNAMIC_HELPERS, isGeneratorName } from '../lib/templateTokens'
import { addExample, captureExample, patchActive, selectExample } from '../lib/mockExamples'
import { diffLines, headerDiff, prettyBody, type DiffLine } from '../lib/sendDiff'

interface Props {
  testId: string | null
  config: TestConfig
  projectId?: string
  currentProjectName?: string
  currentEnvName?: string
  onCaptureVariable?: (name: string, value: unknown) => Promise<void>
  onClose: () => void
  /** `created` carries the new endpoint when a brand-new one was saved, so the
   *  caller can place it (e.g. inside a folder). Undefined on edits. */
  onSave: (created?: Endpoint) => void
  /** False while this editor sits in a background tab: its keyboard
   *  shortcuts stay off so only the visible editor reacts. */
  active?: boolean
  onDirtyChange?: (dirty: boolean) => void
}

type AuthType = 'none' | 'inherit' | 'bearer' | 'apikey' | 'basic' | 'custom' | 'oauth2'
type EditorSection = 'request' | 'auth' | 'headers' | 'tests' | 'scripts' | 'mock'

const EDITOR_SECTIONS: { id: EditorSection; label: string }[] = [
  { id: 'request', label: 'Request' },
  { id: 'auth', label: 'Auth' },
  { id: 'headers', label: 'Headers' },
  { id: 'tests', label: 'Tests' },
  { id: 'scripts', label: 'Scripts' },
  { id: 'mock', label: 'Mock' },
]

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const
const BODY_TYPES = [
  { value: 'json', label: 'JSON' },
  { value: 'form', label: 'Form' },
  { value: 'multipart', label: 'Multipart' },
  { value: 'raw', label: 'Raw (text/XML/GraphQL)' },
  { value: 'graphql', label: 'GraphQL' },
] as const

const METHOD_STYLES: Record<string, string> = {
  GET: 'text-emerald-600 dark:text-emerald-400',
  POST: 'text-cyan-600 dark:text-cyan-400',
  PUT: 'text-amber-600 dark:text-amber-400',
  PATCH: 'text-violet-600 dark:text-violet-400',
  DELETE: 'text-red-600 dark:text-red-400',
}

const WEB_ACCEPT = 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8'
const WEB_ASSERTIONS = [
  { type: 'status', op: 'eq', value: 200 },
  { type: 'time_ms', op: 'lt', value: 5000 },
  { type: 'header', name: 'content-type', op: 'contains', value: 'text/html' },
]
const TEMPLATE_TOKEN = /\{\{([^{}]+)\}\}/g

function resolvePreview(value: string, variables: Record<string, string>): { value: string; unresolved: string[] } {
  const unresolved = new Set<string>()
  const resolved = value.replace(TEMPLATE_TOKEN, (token, name: string) => {
    if (Object.prototype.hasOwnProperty.call(variables, name)) return String(variables[name])
    if (isGeneratorName(name)) return `<generated:${name}>`
    unresolved.add(name)
    return token
  })
  return { value: resolved, unresolved: [...unresolved] }
}

function getDefaultForm() {
  return {
    name: 'New Endpoint',
    url: '/your-endpoint',
    method: 'POST',
    payload_type: 'json',
    target_type: 'api',
    headers: { 'Content-Type': 'application/json' },
    cookies: {},
    payload: {},
    extractors: {},
  }
}

export default function EndpointEditor({ testId, config, projectId, currentProjectName, currentEnvName, onCaptureVariable, onClose, onSave, active = true, onDirtyChange }: Props) {
  const [form, setForm] = useState<any>(getDefaultForm())
  const [authType, setAuthType] = useState<AuthType>('inherit')
  const [section, setSection] = useState<EditorSection>('request')
  const [sends, setSends] = useState<SendRecord[]>([])
  const [compareOn, setCompareOn] = useState(false)
  const [compareAt, setCompareAt] = useState<number[]>([])
  const [signingIn, setSigningIn] = useState(false)
  const [isSnippetDialogOpen, setIsSnippetDialogOpen] = useState(false)
  const [isCurlImportOpen, setIsCurlImportOpen] = useState(false)
  const [backendBaseUrl, setBackendBaseUrl] = useState('')

  const handleCurlImport = (parsed: ParsedCurl) => {
    setForm((prev: any) => ({
      ...prev,
      url: parsed.url || prev.url,
      method: parsed.method || prev.method,
      headers: { ...prev.headers, ...parsed.headers },
      payload: parsed.payload !== undefined ? parsed.payload : prev.payload,
      payload_type: parsed.payload_type || prev.payload_type,
      request_options: parsed.request_options ? { ...(prev.request_options || {}), ...parsed.request_options } : prev.request_options,
    }))
    toast.success('Imported cURL parameters successfully!')
  }

  useEffect(() => {
    api.getBaseUrl().then((url) => {
      setBackendBaseUrl(url || window.location.origin)
    }).catch(() => {
      setBackendBaseUrl(window.location.origin)
    })
  }, [])
  const [authVar, setAuthVar] = useState('access_token')
  const [basicUser, setBasicUser] = useState('')
  const [basicPassword, setBasicPassword] = useState('')
  const [apiKeyHeader, setApiKeyHeader] = useState('X-API-Key')
  const [saving, setSaving] = useState(false)
  const [sending, setSending] = useState(false)
  const [response, setResponse] = useState<SendResponse | null>(null)
  const [retries, setRetries] = useState(0)
  const [helperSamples, setHelperSamples] = useState<string[]>(() => DYNAMIC_HELPERS.map((h) => h.sample()))
  const [graphqlSchema, setGraphqlSchema] = useState<any>(null)
  const [graphqlSchemaHash, setGraphqlSchemaHash] = useState<string | undefined>(undefined)
  const [graphqlSchemaFetchedAt, setGraphqlSchemaFetchedAt] = useState<number | undefined>(undefined)
  const [graphqlSchemaLoading, setGraphqlSchemaLoading] = useState(false)
  const [loadGen, setLoadGen] = useState(0)
  const [baseline, setBaseline] = useState<{ gen: number; value: string }>({ gen: -1, value: '' })
  const { confirm, confirmationDialog } = useConfirmDialog()

  useEffect(() => {
    if (active) window.scrollTo(0, 0)
  }, [testId, active])

  // Reload only when *this* endpoint's saved data changes. Depending on the
  // whole config would wipe the draft whenever any other tab saves or a
  // background refresh lands.
  const savedEndpoint = testId ? (config.tests as any[]).find((t: any) => t.id === testId) : undefined
  const savedKey = savedEndpoint ? JSON.stringify(savedEndpoint) : ''
  const isDirtyRef = useRef(false)

  useEffect(() => {
    // Never overwrite unsaved edits with a remote change; Save reconciles.
    if (isDirtyRef.current) return
    if (testId) {
      const existing = savedEndpoint
      if (existing) {
        const loaded = {
          ...existing,
          headers: existing.headers || {},
          cookies: existing.cookies || {},
          payload: existing.payload || {},
          extractors: existing.extractors || {},
          target_type: existing.target_type || 'api',
        }
        // GraphQL is persisted as payload {query, variables}; the editor works
        // on the split fields, so reopening must hydrate them or a re-save
        // would overwrite the stored query with an empty one.
        if (existing.payload_type === 'graphql') {
          const gql = existing.payload || {}
          loaded.graphql_query = typeof gql.query === 'string' ? gql.query : ''
          const vars = gql.variables
          loaded.graphql_variables = vars && Object.keys(vars).length ? JSON.stringify(vars, null, 2) : ''
        }
        setForm(loaded)

        // A structured spec is authoritative. Endpoints saved before auth
        // existed are inferred from their Authorization header instead.
        const spec = existing.auth
        if (spec?.type) {
          setAuthType(spec.type as AuthType)
          setAuthVar(spec.token || spec.value || 'access_token')
          setBasicUser(spec.username || '')
          setBasicPassword(spec.password || '')
          setApiKeyHeader(spec.key || 'X-API-Key')
        } else {
          const auth = (existing.headers?.Authorization || '').trim()
          if (!auth) {
            setAuthType('none')
          } else if (auth.startsWith('Bearer {{')) {
            setAuthType('bearer')
            const match = auth.match(/\{\{([^}]+)\}\}/)
            if (match) setAuthVar(match[1])
          } else if (auth.includes('{{')) {
            setAuthType('apikey')
            const match = auth.match(/\{\{([^}]+)\}\}/)
            if (match) setAuthVar(match[1])
          } else {
            setAuthType('custom')
          }
        }
      }
    } else {
      setForm(getDefaultForm())
      setAuthType('inherit')
      setAuthVar('access_token')
      setBasicUser('')
      setBasicPassword('')
      setApiKeyHeader('X-API-Key')
    }
    setLoadGen((g) => g + 1)
  }, [testId, savedKey])

  useEffect(() => {
    if (!testId) {
      setSends([])
      return
    }
    let cancelled = false
    api.listSends(testId).then((res) => { if (!cancelled) setSends(res.items || []) }).catch(() => { if (!cancelled) setSends([]) })
    return () => { cancelled = true }
  }, [testId, response])

  // Unsaved-change tracking: the baseline is captured on the render after the
  // form is (re)loaded (a load bumps `loadGen`; the render that sees the new
  // generation also sees the loaded form), then compared on every later render.
  const snapshot = JSON.stringify([form, authType, authVar, basicUser, basicPassword, apiKeyHeader])
  useEffect(() => {
    if (baseline.gen !== loadGen) setBaseline({ gen: loadGen, value: snapshot })
  }, [baseline.gen, loadGen, snapshot])
  const isDirty = baseline.gen === loadGen && baseline.value !== snapshot
  isDirtyRef.current = isDirty
  const onDirtyChangeRef = useRef(onDirtyChange)
  onDirtyChangeRef.current = onDirtyChange
  useEffect(() => {
    onDirtyChangeRef.current?.(isDirty)
  }, [isDirty])

  useEffect(() => {
    if (!isDirty) return
    const onBeforeUnload = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = '' }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [isDirty])

  const requestClose = async () => {
    if (isDirty) {
      const leave = await confirm({
        title: 'Discard unsaved changes?',
        description: 'This endpoint has edits that have not been saved. Leaving now will discard them.',
        confirmLabel: 'Discard changes',
        cancelLabel: 'Keep editing',
      })
      if (!leave) return
    }
    onClose()
  }

  const headerCount = Object.keys(form.headers || {}).filter(Boolean).length
  const cookieCount = Object.keys(form.cookies || {}).filter(Boolean).length
  const extractorCount = Object.keys(form.extractors || {}).filter(Boolean).length
  const queryParamCount = parseQueryParams(form.url || '').length
  const methodClass = METHOD_STYLES[form.method] || 'text-foreground'
  const isWebTarget = form.target_type === 'web'
  const isWsTarget = form.target_type === 'websocket'
  const isGraphqlTarget = form.payload_type === 'graphql'
  const absoluteUrl = useMemo(() => {
    const url = form.url || ''
    if (!url) return config.base_url || 'base url not set'
    // Any scheme (http, https, ws, wss) marks an absolute URL, as in the backend.
    if (/^[a-z][a-z\d+.-]*:\/\//i.test(url)) return url
    const base = (config.base_url || '').replace(/\/$/, '')
    return base ? `${base}/${url.replace(/^\//, '')}` : url
  }, [config.base_url, form.url])
  const resolvedUrl = useMemo(
    () => resolvePreview(absoluteUrl, config.variables || {}),
    [absoluteUrl, config.variables],
  )

  const handleChange = (field: string, value: any) => {
    setForm((prev: any) => ({ ...prev, [field]: value }))
  }

  // Store only non-default request settings, and drop the object entirely
  // when everything is default, so untouched endpoints keep their shape.
  const setRequestOption = <K extends keyof RequestOptions>(key: K, value: RequestOptions[K] | undefined) => {
    setForm((prev: any) => {
      const next: RequestOptions = { ...(prev.request_options || {}) }
      const isDefault = value === undefined || value === '' || value === true
      if (isDefault) delete next[key]
      else next[key] = value
      return { ...prev, request_options: Object.keys(next).length ? next : undefined }
    })
  }
  const requestOptions: RequestOptions = form.request_options || {}

  const changeTargetType = (targetType: 'api' | 'web' | 'websocket') => {
    setForm((prev: any) => {
      if (targetType === 'web') {
        const untouchedName = !testId && (!prev.name || prev.name === 'New Endpoint')
        const untouchedUrl = !testId && (!prev.url || prev.url === '/your-endpoint')
        const headers = { ...(prev.headers || {}) }
        if (headers['Content-Type'] === 'application/json') delete headers['Content-Type']
        headers.Accept = headers.Accept || WEB_ACCEPT
        return {
          ...prev,
          target_type: 'web',
          name: untouchedName ? 'Website homepage' : prev.name,
          url: untouchedUrl ? 'https://example.com/' : prev.url,
          method: 'GET',
          payload_type: 'none',
          headers,
          assertions: (prev.assertions || []).length > 0 ? prev.assertions : WEB_ASSERTIONS,
        }
      }

      if (targetType === 'websocket') {
        const untouchedName = !testId && (!prev.name || prev.name === 'New Endpoint')
        const untouchedUrl = !testId && (!prev.url || prev.url === '/your-endpoint')
        return {
          ...prev,
          target_type: 'websocket',
          name: untouchedName ? 'WebSocket connection' : prev.name,
          url: untouchedUrl ? 'ws://localhost:8080/ws' : prev.url,
          method: 'GET',
          payload_type: 'none',
          ws_message: prev.ws_message || '',
          ws_message_type: prev.ws_message_type || 'text',
        }
      }

      const headers = { ...(prev.headers || {}) }
      if (headers.Accept === WEB_ACCEPT) delete headers.Accept
      return {
        ...prev,
        target_type: 'api',
        payload_type: prev.payload_type === 'none' ? 'json' : prev.payload_type,
        headers,
      }
    })
  }

  // Auth is stored as a structured spec, not a pre-built header string. The
  // backend encodes Basic credentials at request time (after templating) and
  // resolves `inherit` against the enclosing folder and project.
  const buildAuthSpec = (
    type: AuthType,
    parts: { token?: string; username?: string; password?: string; header?: string },
  ) => {
    const token = parts.token ?? authVar
    switch (type) {
      case 'bearer':
        return { type, token: `{{${token}}}` }
      case 'basic':
        return {
          type,
          username: parts.username ?? basicUser,
          password: parts.password ?? basicPassword,
        }
      case 'apikey':
        return { type, in: 'header', key: parts.header ?? apiKeyHeader, value: `{{${token}}}` }
      case 'custom':
        return { type, header: 'Authorization', value: `{{${token}}}` }
      case 'oauth2':
        return {
          type,
          grant: form.auth?.grant || 'client_credentials',
          token_url: form.auth?.token_url || '',
          auth_url: form.auth?.auth_url || '',
          client_id: form.auth?.client_id || '',
          client_secret: form.auth?.client_secret || '',
          scope: form.auth?.scope || '',
          token_var: form.auth?.token_var || 'access_token',
        }
      default:
        return { type }
    }
  }

  const setOauth = (patch: Record<string, string>) => {
    setAuthType('oauth2')
    setForm((prev: any) => {
      const rest = { ...(prev.headers || {}) }
      delete rest.Authorization
      return {
        ...prev,
        headers: rest,
        auth: {
          type: 'oauth2',
          grant: 'client_credentials',
          token_var: 'access_token',
          ...(prev.auth?.type === 'oauth2' ? prev.auth : {}),
          ...patch,
        },
      }
    })
  }

  const signIn = async () => {
    const auth = form.auth || {}
    const popup = window.open('about:blank', 'beacon-oauth')
    setSigningIn(true)
    try {
      const started = await api.oauthStart({
        auth_url: auth.auth_url || '',
        token_url: auth.token_url || '',
        client_id: auth.client_id || '',
        client_secret: auth.client_secret || '',
        scope: auth.scope || '',
        token_var: auth.token_var || 'access_token',
      })
      if (popup) popup.location.href = started.url
      else window.open(started.url, '_blank', 'noopener')
      const done = await api.oauthFinish(started.id)
      toast.success(`Stored {{${done.token_var}}} for the next request`)
    } catch (e: any) {
      popup?.close()
      toast.error(e?.message || 'Sign-in failed')
    } finally {
      setSigningIn(false)
    }
  }

  const applyAuth = (
    type: AuthType,
    parts: { token?: string; username?: string; password?: string; header?: string } = {},
  ) => {
    setAuthType(type)
    if (parts.token !== undefined) setAuthVar(parts.token)
    if (parts.username !== undefined) setBasicUser(parts.username)
    if (parts.password !== undefined) setBasicPassword(parts.password)
    if (parts.header !== undefined) setApiKeyHeader(parts.header)

    // Drop any legacy hand-written Authorization so the spec is the only
    // source of truth and a stale header can't outlive an auth-type change.
    const { Authorization, ...rest } = form.headers || {}
    setForm((prev: any) => ({ ...prev, headers: rest, auth: buildAuthSpec(type, parts) }))
  }

  // Build the endpoint payload from the form (folds cookies into a Cookie
  // header). Shared by Save and click-to-extract so they persist identically.
  const buildPayload = (): Record<string, unknown> => {
    const headers = { ...(form.headers || {}) }
    const cookies = form.cookies || {}
    if (Object.keys(cookies).length > 0) {
      headers.Cookie = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ')
    }
    const base = { ...form, name: String(form.name || '').trim(), url: String(form.url || '').trim(), headers, cookies: undefined }
    if (form.payload_type === 'graphql') {
      const query = (base.graphql_query as string || '').trim()
      let vars: Record<string, unknown> = {}
      try {
        vars = JSON.parse((base.graphql_variables as string || '{}').trim() || '{}')
      } catch { vars = {} }
      return { ...base, payload: { query, variables: vars }, graphql_query: undefined, graphql_variables: undefined }
    }
    return base
  }

  // Fire one request and show the response. Only for saved endpoints (needs an id).
  const handleSend = async () => {
    if (!testId) return
    setSending(true)
    setResponse(null)
    try {
      // Send what is on screen: unsaved edits travel as a draft and are not
      // persisted, so trying a change no longer requires saving it first.
      setResponse(await api.sendOnce(testId, {
        ...(retries > 0 ? { retries, retry_delay: 0.3 } : {}),
        ...(isDirty ? { draft: buildPayload() } : {}),
      }))
    } catch (e: any) {
      setResponse({ ok: false, error: e?.message || 'Request failed', time_ms: 0 })
    } finally {
      setSending(false)
    }
  }

  const handleFetchGraphqlSchema = async (url: string, headers: Record<string, string>) => {
    setGraphqlSchemaLoading(true)
    try {
      const result = await api.introspectGraphQL(url, headers)
      if (result.ok && result.schema) {
        setGraphqlSchema(result.schema)
        setGraphqlSchemaHash(result.hash)
        setGraphqlSchemaFetchedAt(Date.now() / 1000)
      } else {
        toast.error(result.error || 'Schema introspection failed')
      }
    } catch (e: any) {
      toast.error(e?.message || 'Could not reach the GraphQL endpoint')
    } finally {
      setGraphqlSchemaLoading(false)
    }
    return { ok: true }
  }

  // Cmd/Ctrl+Enter sends the request and Cmd/Ctrl+S saves, from anywhere in the editor.
  const handleSendRef = useRef(handleSend)
  handleSendRef.current = handleSend
  useEffect(() => {
    if (!active) return
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && testId) {
        e.preventDefault()
        handleSendRef.current()
      } else if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === 's') {
        e.preventDefault()
        saveRef.current()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [testId, active])

  // One-click capture: persist the extractor for future sends and immediately
  // save the value currently visible in the response to the active environment.
  const handleExtract = async (varName: string, path: string, value: unknown) => {
    const nextExtractors = { ...(form.extractors || {}), [varName]: path }
    handleChange('extractors', nextExtractors)
    if (!testId) return
    try {
      await api.updateTest(testId, { ...buildPayload(), extractors: nextExtractors } as Partial<Endpoint>)
      if (onCaptureVariable) await onCaptureVariable(varName, value)
      toast.success(`Captured {{${varName}}} from ${path}`)
    } catch (e: any) {
      toast.error(e?.message || 'Failed to save extractor')
      throw e
    }
  }

  const handleSetAsExample = async (res: SendResponse) => {
    let bodyStr = ''
    if (res.json !== undefined && res.json !== null) {
      bodyStr = JSON.stringify(res.json, null, 2)
    } else if (typeof res.body === 'string') {
      bodyStr = res.body
    }
    const contentType = res.headers?.['content-type'] || res.headers?.['Content-Type'] || res.content_type || 'application/json'
    const newMock = captureExample(form.mock_response, {
      status: res.status || 200,
      headers: {
        'Content-Type': contentType,
        ...(form.mock_response?.headers || {}),
      },
      body: bodyStr,
    })
    handleChange('mock_response', newMock)
    if (testId) {
      try {
        await api.updateTest(testId, { ...buildPayload(), mock_response: newMock } as Partial<Endpoint>)
      } catch (err) {
        console.error('Failed to sync mock response to backend', err)
      }
    }
    toast.success(`Saved response (${res.status || 200}) as documented example & mock baseline!`)
  }

  const handleGenerateAssertions = async (res: SendResponse) => {
    const currentAssertions: Assertion[] = [...(form.assertions || [])]
    const added: Assertion[] = []

    if (!currentAssertions.some((a) => a.type === 'status')) {
      const rule: Assertion = {
        type: 'status',
        op: 'eq',
        value: res.status || 200,
        value_type: 'number',
      }
      currentAssertions.push(rule)
      added.push(rule)
    }

    if (!currentAssertions.some((a) => a.type === 'time_ms')) {
      const timeMs = res.time_ms || 200
      const budgetMs = Math.max(1000, Math.ceil((timeMs * 2.5) / 100) * 100)
      const rule: Assertion = {
        type: 'time_ms',
        op: 'lt',
        value: budgetMs,
        value_type: 'number',
      }
      currentAssertions.push(rule)
      added.push(rule)
    }

    const contentType = res.headers?.['content-type'] || res.headers?.['Content-Type'] || res.content_type
    if (
      contentType &&
      !currentAssertions.some((a) => a.type === 'header' && (a.name || '').toLowerCase() === 'content-type')
    ) {
      const mime = contentType.toLowerCase().includes('json') ? 'application/json' : contentType.split(';')[0].trim()
      const rule: Assertion = {
        type: 'header',
        name: 'content-type',
        op: 'contains',
        value: mime,
        value_type: 'string',
      }
      currentAssertions.push(rule)
      added.push(rule)
    }

    if (res.json && typeof res.json === 'object') {
      if (Array.isArray(res.json) && res.json.length > 0 && typeof res.json[0] === 'object' && res.json[0] !== null) {
        const firstKey = Object.keys(res.json[0])[0]
        if (firstKey && !currentAssertions.some((a) => a.type === 'jsonpath' && a.path === `body.0.${firstKey}`)) {
          const rule: Assertion = {
            type: 'jsonpath',
            path: `body.0.${firstKey}`,
            op: 'exists',
          }
          currentAssertions.push(rule)
          added.push(rule)
        }
      } else if (!Array.isArray(res.json)) {
        const preferred = ['id', 'status', 'data', 'success', 'items', 'code']
        const chosen = preferred.find((k) => k in (res.json as Record<string, unknown>)) || Object.keys(res.json)[0]
        if (chosen && !currentAssertions.some((a) => a.type === 'jsonpath' && a.path === `body.${chosen}`)) {
          const rule: Assertion = {
            type: 'jsonpath',
            path: `body.${chosen}`,
            op: 'exists',
          }
          currentAssertions.push(rule)
          added.push(rule)
        }
      }
    }

    handleChange('assertions', currentAssertions)
    if (testId) {
      try {
        await api.updateTest(testId, { ...buildPayload(), assertions: currentAssertions } as Partial<Endpoint>)
      } catch (err) {
        console.error('Failed to sync assertions to backend', err)
      }
    }
    toast.success(`Generated ${added.length} test assertions from live response!`)
  }

  const save = async () => {
    const name = String(form.name || '').trim()
    const urlValue = String(form.url || '').trim()
    if (!name) {
      toast.error('Endpoint name is required')
      return
    }
    if (!urlValue) {
      toast.error(isWebTarget ? 'Website URL is required' : 'Endpoint URL is required')
      return
    }
    if (isWebTarget && !/^https?:\/\//i.test(urlValue)) {
      toast.error('Web Page targets need a full URL starting with http:// or https://')
      return
    }
    if (isWsTarget && !/^wss?:\/\//i.test(urlValue)) {
      toast.error('WebSocket targets need a URL starting with ws:// or wss://')
      return
    }

    if (form.payload_type === 'graphql' && String(form.graphql_variables || '').trim()) {
      try {
        JSON.parse(String(form.graphql_variables))
      } catch {
        toast.error('GraphQL variables must be valid JSON')
        return
      }
    }

    const payloadToSend = buildPayload()

    setSaving(true)
    try {
      // Use the api helper so this hits the resolved backend (in the desktop app
      // the backend runs on an OS-assigned port, not the webview origin). A raw
      // relative fetch() went to the wrong origin, so a created endpoint saved
      // but the subsequent refresh never saw it — it only appeared after an app
      // restart.
      const saved: Endpoint | undefined = testId
        ? await api.updateTest(testId, payloadToSend as Partial<Endpoint>)
        : await api.createTest(payloadToSend as Partial<Endpoint>)
      toast.success(testId ? 'Endpoint updated' : 'Endpoint created')
      setBaseline({ gen: loadGen, value: snapshot })
      onSave(testId ? undefined : saved)
      onClose()
    } catch (e: any) {
      toast.error(e?.message || 'Failed to save endpoint')
    } finally {
      setSaving(false)
    }
  }

  const saveRef = useRef(save)
  saveRef.current = save

  return (
    <div className="w-full min-w-0 bg-background">
      {confirmationDialog}
      <div className="sticky top-0 z-20 border-b border-border bg-background/95 backdrop-blur-xl">
        <div className="flex flex-wrap items-center gap-3 px-4 py-3">
          <Button variant="ghost" size="sm" onClick={() => void requestClose()} className="h-8 gap-1.5 shrink-0">
            <ArrowLeft className="h-4 w-4" /> Back
          </Button>

          <div className="min-w-[220px] flex-1">
            <Input
              value={form.name || ''}
              onChange={(e) => handleChange('name', e.target.value)}
              placeholder="Endpoint name"
              className="h-9 border-0 bg-transparent px-1 text-lg font-bold focus-visible:ring-1"
            />
            <div className="flex flex-wrap items-center gap-2 px-1 text-[11px] text-muted-foreground">
              {currentProjectName && <span>{currentProjectName}</span>}
              {currentEnvName && <span className="text-emerald-600 dark:text-emerald-400">{currentEnvName}</span>}
              <span className="truncate font-mono" title={resolvedUrl.value}>{resolvedUrl.value}</span>
              {resolvedUrl.unresolved.length > 0 && (
                <span className="text-amber-600 dark:text-amber-400" title={`Missing: ${resolvedUrl.unresolved.join(', ')}`}>
                  {resolvedUrl.unresolved.length} unresolved
                </span>
              )}
            </div>
          </div>

          <div className="ml-auto flex items-center gap-2">
            <Button
              variant="ghost"
              size="sm"
              className="gap-1.5"
              onClick={() => setIsSnippetDialogOpen(true)}
              title="Generate code snippets for this request"
            >
              <Terminal className="h-3.5 w-3.5 text-cyan-500" /> Code
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="gap-1.5"
              onClick={() => setIsCurlImportOpen(true)}
              title="Import endpoint parameters from a cURL command"
            >
              <ClipboardPaste className="h-3.5 w-3.5 text-cyan-500" /> Import cURL
            </Button>
            {isDirty && (
              <span
                className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300"
                title="Send uses these edits without saving them"
              >
                <span className="h-1.5 w-1.5 rounded-full bg-amber-500" aria-hidden /> Unsaved
              </span>
            )}
            <Button variant="outline" size="sm" onClick={() => void requestClose()} disabled={saving}>Cancel</Button>
            {testId && (
              <div className="flex items-center gap-1.5">
                <label className="flex items-center gap-1 text-[11px] text-muted-foreground" title="Retry while the request errors or returns a non-2xx">
                  retry
                  <input
                    type="number"
                    min={0}
                    max={10}
                    value={retries}
                    onChange={(e) => setRetries(Math.max(0, Math.min(10, Number(e.target.value) || 0)))}
                    className="h-8 w-12 rounded-md border border-input bg-background px-1.5 text-center text-xs"
                  />
                </label>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleSend}
                  disabled={sending || saving}
                  className="gap-1.5"
                  title={isDirty ? 'Send the current edits once without saving (⌘/Ctrl+Enter)' : 'Send this request once and inspect the response (⌘/Ctrl+Enter)'}
                >
                  <Send className="h-3.5 w-3.5" /> {sending ? 'Sending...' : 'Send'}
                </Button>
              </div>
            )}
            <Button size="sm" onClick={save} disabled={saving} className="gap-1.5" title="Save (⌘/Ctrl+S)">
              <Save className="h-3.5 w-3.5" /> {saving ? 'Saving...' : isWebTarget ? 'Save web page' : 'Save endpoint'}
            </Button>
          </div>
        </div>
      </div>

      <div className="editor-sectioned px-3 pb-8 pt-4" data-editor-tab={section}>
        <div role="tablist" aria-label="Request sections" className="mb-3 flex flex-wrap gap-1">
          {EDITOR_SECTIONS.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={section === item.id}
              onClick={() => setSection(item.id)}
              className={`rounded-md px-2.5 py-1 text-[11px] font-semibold ${section === item.id ? 'bg-cyan-500/15 text-cyan-700 dark:text-cyan-300' : 'text-muted-foreground hover:bg-muted hover:text-foreground'}`}
            >
              {item.label}
            </button>
          ))}
        </div>
      <div className="endpoint-editor-grid">
        <aside className="space-y-3">
          <Panel title="Request" section="request" icon={<Globe2 className="h-4 w-4" />}>
            <div className="space-y-2.5">
              <Field label="Target type">
                <div className="grid grid-cols-3 gap-1 rounded-lg border border-border bg-muted/35 p-1">
                  <button
                    type="button"
                    aria-pressed={!isWebTarget && !isWsTarget}
                    onClick={() => changeTargetType('api')}
                    className={`flex min-h-14 items-center gap-2 rounded-md px-2 text-left transition-colors ${
                      !isWebTarget && !isWsTarget ? 'bg-background text-foreground shadow-sm ring-1 ring-border' : 'text-muted-foreground hover:bg-background/60'
                    }`}
                  >
                    <Braces className="h-4 w-4 shrink-0 text-cyan-500" />
                    <span><span className="block text-[11px] font-bold">API</span><span className="block text-[9px]">JSON, form</span></span>
                  </button>
                  <button
                    type="button"
                    aria-pressed={isWebTarget}
                    onClick={() => changeTargetType('web')}
                    className={`flex min-h-14 items-center gap-2 rounded-md px-2 text-left transition-colors ${
                      isWebTarget ? 'bg-background text-foreground shadow-sm ring-1 ring-border' : 'text-muted-foreground hover:bg-background/60'
                    }`}
                  >
                    <Globe2 className="h-4 w-4 shrink-0 text-cyan-500" />
                    <span><span className="block text-[11px] font-bold">Web</span><span className="block text-[9px]">HTML load</span></span>
                  </button>
                  <button
                    type="button"
                    aria-pressed={isWsTarget}
                    onClick={() => changeTargetType('websocket')}
                    className={`flex min-h-14 items-center gap-2 rounded-md px-2 text-left transition-colors ${
                      isWsTarget ? 'bg-background text-foreground shadow-sm ring-1 ring-border' : 'text-muted-foreground hover:bg-background/60'
                    }`}
                  >
                    <Radio className="h-4 w-4 shrink-0 text-blue-500" />
                    <span><span className="block text-[11px] font-bold">WS</span><span className="block text-[9px]">Streaming</span></span>
                  </button>
                </div>
              </Field>

              {!isWsTarget && (
                <div className="grid grid-cols-5 rounded-lg border border-border bg-muted/35 p-0.5">
                  {METHODS.map((method) => (
                    <button
                      key={method}
                      type="button"
                      disabled={isWebTarget && method !== 'GET'}
                      onClick={() => handleChange('method', method)}
                      className={`h-7 min-w-0 rounded-md px-1 text-center font-mono text-[10px] font-extrabold transition-all ${
                        form.method === method
                          ? 'bg-background shadow-sm ring-1 ring-border ' + METHOD_STYLES[method]
                          : 'text-muted-foreground hover:bg-background/70 disabled:cursor-not-allowed disabled:opacity-30'
                      }`}
                    >
                      {method}
                    </button>
                  ))}
                </div>
              )}

              <Field label={isWebTarget ? 'Website URL' : isWsTarget ? 'WebSocket URL' : 'Request endpoint'}>
                <Input
                  value={form.url || ''}
                  onChange={(e) => handleChange('url', e.target.value)}
                  className="h-9 font-mono text-sm"
                  placeholder={isWebTarget ? 'https://example.com/' : isWsTarget ? 'ws://localhost:8080/ws' : '/api/endpoint'}
                />
              </Field>

              {!isWebTarget && !isWsTarget && <Field label="Body type">
                <select
                  value={form.payload_type}
                  onChange={(e) => handleChange('payload_type', e.target.value)}
                  className="h-9 w-full rounded-md border border-input bg-background px-2 text-xs font-semibold"
                >
                  {BODY_TYPES.map((type) => <option key={type.value} value={type.value}>{type.label}</option>)}
                </select>
              </Field>}

              {isWsTarget && (
                <div className="space-y-2">
                  <Field label="Message type">
                    <div className="grid grid-cols-2 gap-1 rounded-lg border border-border bg-muted/35 p-0.5">
                      <button
                        type="button"
                        aria-pressed={form.ws_message_type !== 'binary'}
                        onClick={() => handleChange('ws_message_type', 'text')}
                        className={`h-7 rounded-md px-2 text-center text-[10px] font-bold transition-all ${
                          form.ws_message_type !== 'binary' ? 'bg-background shadow-sm ring-1 ring-border' : 'text-muted-foreground hover:bg-background/70'
                        }`}
                      >Text</button>
                      <button
                        type="button"
                        aria-pressed={form.ws_message_type === 'binary'}
                        onClick={() => handleChange('ws_message_type', 'binary')}
                        className={`h-7 rounded-md px-2 text-center text-[10px] font-bold transition-all ${
                          form.ws_message_type === 'binary' ? 'bg-background shadow-sm ring-1 ring-border' : 'text-muted-foreground hover:bg-background/70'
                        }`}
                      >Binary (base64)</button>
                    </div>
                  </Field>
                  <Field label="Message payload">
                    <textarea
                      value={form.ws_message || ''}
                      onChange={(e) => handleChange('ws_message', e.target.value)}
                      className="h-24 w-full rounded-md border border-input bg-background px-3 py-2 font-mono text-xs resize-y"
                      placeholder={form.ws_message_type === 'binary' ? 'SGVsbG8gV29ybGQ=' : '{"type": "hello", "data": "world"}'}
                    />
                  </Field>
                </div>
              )}

              {isWebTarget && (
                <div className="rounded-lg border border-cyan-500/20 bg-cyan-500/5 p-3 text-[11px] leading-5 text-muted-foreground">
                  Measures the HTML document request, redirects, response size, TTFB, latency, throughput, and failures. It does not execute JavaScript or download page assets.
                </div>
              )}

              <div className="flex flex-wrap gap-1.5 text-[10px] font-semibold text-muted-foreground">
                <span className="rounded-md border border-border bg-background px-2 py-1">{headerCount} headers</span>
                <span className="rounded-md border border-border bg-background px-2 py-1">{cookieCount} cookies</span>
                <span className="rounded-md border border-border bg-background px-2 py-1">{extractorCount} extractors</span>
                <span className="rounded-md border border-border bg-background px-2 py-1">{queryParamCount} query params</span>
              </div>
            </div>
          </Panel>

          <Panel title="Authorization" section="auth" icon={<KeyRound className="h-4 w-4" />}>
            <div className="space-y-3">
              <Field label="Auth type">
                <select
                  aria-label="Auth type"
                  value={authType}
                  onChange={(e) => applyAuth(e.target.value as AuthType)}
                  className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
                >
                  <option value="inherit">Inherit from folder / project</option>
                  <option value="none">None</option>
                  <option value="bearer">Bearer token</option>
                  <option value="apikey">API key</option>
                  <option value="basic">Basic auth</option>
                  <option value="custom">Custom</option>
                  <option value="oauth2">OAuth 2.0</option>
                </select>
              </Field>

              {(authType === 'bearer' || authType === 'apikey' || authType === 'custom') && (
                <Field label="Variable / value">
                  <div className="flex gap-2">
                    <Input
                      list="beacon-environment-variables"
                      value={authVar}
                      onChange={(e) => applyAuth(authType, { token: e.target.value })}
                      className="h-9 flex-1 font-mono text-sm"
                      placeholder="access_token"
                    />
                    <datalist id="beacon-environment-variables">
                      {Object.keys(config.variables || {}).sort().map((name) => <option key={name} value={name} />)}
                    </datalist>
                    <Button variant="outline" size="sm" className="h-9" onClick={() => applyAuth(authType, { token: 'access_token' })}>token</Button>
                    <Button variant="outline" size="sm" className="h-9" onClick={() => applyAuth(authType, { token: 'api_key' })}>key</Button>
                  </div>
                </Field>
              )}

              {authType === 'apikey' && (
                <Field label="Header name">
                  <Input
                    value={apiKeyHeader}
                    onChange={(e) => applyAuth('apikey', { header: e.target.value })}
                    className="h-9 font-mono text-sm"
                    placeholder="X-API-Key"
                  />
                </Field>
              )}

              {authType === 'oauth2' && (
                <div className="space-y-2">
                  <Field label="Grant">
                    <select
                      aria-label="OAuth grant"
                      value={form.auth?.grant || 'client_credentials'}
                      onChange={(e) => setOauth({ grant: e.target.value })}
                      className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
                    >
                      <option value="client_credentials">Client credentials</option>
                      <option value="authorization_code">Authorization code</option>
                    </select>
                  </Field>
                  <Field label="Token URL">
                    <Input value={form.auth?.token_url || ''} onChange={(e) => setOauth({ token_url: e.target.value })} className="h-9 font-mono text-xs" placeholder="https://idp.example/oauth/token" />
                  </Field>
                  {(form.auth?.grant || 'client_credentials') === 'authorization_code' && (
                    <Field label="Authorization URL">
                      <Input value={form.auth?.auth_url || ''} onChange={(e) => setOauth({ auth_url: e.target.value })} className="h-9 font-mono text-xs" placeholder="https://idp.example/oauth/authorize" />
                    </Field>
                  )}
                  <div className="grid grid-cols-2 gap-2">
                    <Field label="Client ID">
                      <Input value={form.auth?.client_id || ''} onChange={(e) => setOauth({ client_id: e.target.value })} className="h-9 font-mono text-xs" placeholder="{{client_id}}" />
                    </Field>
                    <Field label="Client secret">
                      <Input value={form.auth?.client_secret || ''} onChange={(e) => setOauth({ client_secret: e.target.value })} className="h-9 font-mono text-xs" placeholder="{{client_secret}}" />
                    </Field>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <Field label="Scope">
                      <Input value={form.auth?.scope || ''} onChange={(e) => setOauth({ scope: e.target.value })} className="h-9 font-mono text-xs" placeholder="read write" />
                    </Field>
                    <Field label="Save token as">
                      <Input value={form.auth?.token_var || 'access_token'} onChange={(e) => setOauth({ token_var: e.target.value })} className="h-9 font-mono text-xs" placeholder="access_token" />
                    </Field>
                  </div>
                  {(form.auth?.grant || '') === 'authorization_code' && (
                    <Button type="button" variant="outline" size="sm" disabled={signingIn} onClick={() => void signIn()}>
                      {signingIn ? 'Waiting for the browser…' : 'Sign in'}
                    </Button>
                  )}
                  <p className="text-[11px] leading-5 text-muted-foreground">
                    Client credentials fetches a token on Send. Authorization code uses Sign in once, then refreshes from {`{{${form.auth?.token_var || 'access_token'}_refresh}}`}.
                  </p>
                </div>
              )}

              {authType === 'basic' && (
                <div className="grid grid-cols-2 gap-2">
                  <Field label="Username">
                    <Input
                      value={basicUser}
                      onChange={(e) => applyAuth('basic', { username: e.target.value })}
                      className="h-9 font-mono text-sm"
                      placeholder="{{username}}"
                    />
                  </Field>
                  <Field label="Password">
                    <Input
                      value={basicPassword}
                      onChange={(e) => applyAuth('basic', { password: e.target.value })}
                      className="h-9 font-mono text-sm"
                      placeholder="{{password}}"
                    />
                  </Field>
                </div>
              )}

              <div className="rounded-lg border border-border bg-muted/35 p-3 text-xs">
                {authType === 'basic' ? (
                  <span className="text-muted-foreground">
                    Sent as <code className="font-mono">Authorization: Basic &lt;base64&gt;</code>, encoded at
                    request time. Use <code className="font-mono">{'{{variables}}'}</code> to keep credentials
                    out of the project file.
                  </span>
                ) : form.auth?.type === 'apikey' ? (
                  <code className="break-all font-mono">{apiKeyHeader}: {`{{${authVar}}}`}</code>
                ) : form.auth?.type === 'bearer' ? (
                  <code className="break-all font-mono">Authorization: Bearer {`{{${authVar}}}`}</code>
                ) : form.auth?.type === 'custom' ? (
                  <code className="break-all font-mono">Authorization: {`{{${authVar}}}`}</code>
                ) : form.headers?.Authorization ? (
                  <code className="break-all font-mono">{form.headers.Authorization}</code>
                ) : authType === 'oauth2' ? (
                  <span className="text-muted-foreground">
                    Sent as <code className="font-mono">Authorization: Bearer {`{{${form.auth?.token_var || 'access_token'}}}`}</code> after the token is fetched or refreshed.
                  </span>
                ) : authType === 'inherit' ? (
                  <span className="text-emerald-600 dark:text-emerald-400">
                    Using auth from the enclosing folder, or the project when the folder sets none.
                  </span>
                ) : (
                  <span className="text-muted-foreground">No Authorization header will be sent.</span>
                )}
              </div>
            </div>
          </Panel>

          <Panel title="Request settings" section="request" icon={<Timer className="h-4 w-4" />}>
            <div className="space-y-3">
              <Field label="Timeout (seconds)">
                <Input
                  type="number"
                  min={0.1}
                  step={1}
                  aria-label="Timeout in seconds"
                  value={requestOptions.timeout_s ?? ''}
                  onChange={(e) => setRequestOption('timeout_s', e.target.value === '' ? undefined : Number(e.target.value))}
                  placeholder="Default: 10 s per run request, 30 s for Send"
                  className="h-9 font-mono text-xs"
                />
              </Field>
              <label className="flex items-center gap-2 text-xs font-medium">
                <input
                  type="checkbox"
                  checked={requestOptions.follow_redirects !== false}
                  onChange={(e) => setRequestOption('follow_redirects', e.target.checked)}
                  className="h-4 w-4 rounded border-border bg-background text-cyan-600 focus:ring-cyan-500"
                />
                Follow redirects
              </label>
              <div>
                <label className="flex items-center gap-2 text-xs font-medium">
                  <input
                    type="checkbox"
                    checked={requestOptions.verify_ssl !== false}
                    onChange={(e) => setRequestOption('verify_ssl', e.target.checked)}
                    className="h-4 w-4 rounded border-border bg-background text-cyan-600 focus:ring-cyan-500"
                  />
                  Verify TLS certificates
                </label>
                {requestOptions.verify_ssl === false && (
                  <p className="mt-1.5 rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] leading-4 text-amber-700 dark:text-amber-300">
                    Certificate checks are off. Use this only for test servers you trust, such as a staging host with a self-signed certificate.
                  </p>
                )}
              </div>
              <Field label="Proxy">
                <Input
                  aria-label="Proxy URL"
                  value={requestOptions.proxy ?? ''}
                  onChange={(e) => setRequestOption('proxy', e.target.value)}
                  placeholder="http://127.0.0.1:8888"
                  className="h-9 font-mono text-xs"
                />
                <p className="mt-1 text-[10px] leading-4 text-muted-foreground">
                  Routes HTTP and HTTPS through this proxy (e.g. Charles or Burp). Supports {'{{variables}}'}: keep credentials in one so they stay out of shared project files.
                </p>
              </Field>
              <Field label="Client certificate">
                <Input
                  aria-label="Client certificate file"
                  value={requestOptions.client_cert ?? ''}
                  onChange={(e) => setRequestOption('client_cert', e.target.value)}
                  placeholder="/path/to/client.pem"
                  className="h-9 font-mono text-xs"
                />
              </Field>
              <Field label="Client private key">
                <Input
                  aria-label="Client private key file"
                  value={requestOptions.client_key ?? ''}
                  onChange={(e) => setRequestOption('client_key', e.target.value)}
                  placeholder="/path/to/client.key"
                  className="h-9 font-mono text-xs"
                />
                <p className="mt-1 text-[10px] leading-4 text-muted-foreground">
                  Mutual TLS. Both files are PEM, and the key is PKCS#8 (`BEGIN PRIVATE KEY`). Paths can use {'{{variables}}'}.
                </p>
              </Field>
            </div>
          </Panel>

          <Panel title="Dynamic helpers" section="request" icon={<Sparkles className="h-4 w-4" />}>
            <div className="mb-2 flex items-center justify-between gap-2">
              <p className="text-[10px] leading-relaxed text-muted-foreground">
                Regenerated fresh on every request. Click to copy the token.
              </p>
              <button
                type="button"
                onClick={() => setHelperSamples(DYNAMIC_HELPERS.map((h) => h.sample()))}
                title="Shuffle sample values"
                className="shrink-0 rounded-md border border-border p-1 text-muted-foreground transition-colors hover:text-foreground"
              >
                <Shuffle className="h-3 w-3" />
              </button>
            </div>
            <div className="space-y-1">
              {DYNAMIC_HELPERS.map((h, i) => (
                <button
                  key={h.token}
                  type="button"
                  onClick={() => navigator.clipboard?.writeText(h.token).then(() => toast.success(`Copied ${h.token}`)).catch(() => {})}
                  className="group flex w-full items-center justify-between gap-2 rounded-md border border-border/60 bg-background px-2 py-1.5 text-left transition-colors hover:border-cyan-500/40"
                >
                  <div className="min-w-0">
                    <div className="truncate font-mono text-[11px] text-foreground">{h.token}</div>
                    <div className="text-[9px] text-muted-foreground">{h.label}</div>
                  </div>
                  <code className="max-w-[45%] shrink-0 truncate font-mono text-[10px] text-cyan-600 dark:text-cyan-400" title={helperSamples[i]}>
                    {helperSamples[i]}
                  </code>
                </button>
              ))}
            </div>
          </Panel>
        </aside>

        <main className="min-w-0 space-y-4">
          <div data-editor-panel="request" className="overflow-hidden rounded-xl border border-border bg-card">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border bg-muted/25 px-4 py-3">
              <div>
                <div className="flex items-center gap-2">
                  <span className={`font-mono text-xs font-extrabold ${methodClass}`}>{form.method}</span>
                  <h2 className="text-sm font-bold">{isWebTarget ? 'Web page load' : 'Request builder'}</h2>
                </div>
                <p className="mt-1 max-w-2xl truncate font-mono text-xs text-muted-foreground">{absoluteUrl}</p>
              </div>
              <div className="flex flex-wrap gap-1.5">
                <Pill icon={isWebTarget ? <Globe2 className="h-3 w-3" /> : <BadgeCheck className="h-3 w-3" />} label={isWebTarget ? 'WEB PAGE' : form.payload_type?.toUpperCase?.() || 'JSON'} />
                {isWebTarget
                  ? <Pill icon={<MonitorUp className="h-3 w-3" />} label="HTTP LOAD" />
                  : <Pill icon={<DatabaseZap className="h-3 w-3" />} label={`${extractorCount} extractor${extractorCount === 1 ? '' : 's'}`} />}
              </div>
            </div>

            {isWebTarget ? (
              <div className="grid gap-4 p-4 md:grid-cols-3">
                {[
                  ['Document', 'Requests the final HTML document and follows redirects.'],
                  ['Capacity', 'Use Load, Ramp, Spike, Soak, or Rate Probe from Test Mode.'],
                  ['Boundary', 'This is HTTP load testing, not a JavaScript browser journey.'],
                ].map(([title, body]) => (
                  <div key={title} className="border-l-2 border-cyan-500/40 pl-3">
                    <div className="text-xs font-bold">{title}</div>
                    <p className="mt-1 text-[11px] leading-5 text-muted-foreground">{body}</p>
                  </div>
                ))}
              </div>
            ) : isGraphqlTarget ? (
              <div className="grid gap-0 2xl:grid-cols-[minmax(0,1fr)_340px]">
                <div className="min-w-0 p-4">
                  <GraphqlEditor
                    query={(form.graphql_query as string) || ''}
                    variables={(form.graphql_variables as string) || ''}
                    schemaUrl={absoluteUrl}
                    schemaHash={graphqlSchemaHash}
                    schemaFetchedAt={graphqlSchemaFetchedAt}
                    endpointHeaders={form.headers || {}}
                    onQueryChange={(q) => handleChange('graphql_query', q)}
                    onVariablesChange={(v) => handleChange('graphql_variables', v)}
                    onFetchSchema={handleFetchGraphqlSchema}
                    loading={graphqlSchemaLoading}
                    response={response}
                  />
                </div>
                {graphqlSchema ? (
                  <div className="min-w-0 border-t border-border bg-muted/10 2xl:border-l 2xl:border-t-0">
                    <div className="flex items-center gap-2 border-b border-border px-3 py-2">
                      <Database className="h-3.5 w-3.5 text-violet-500" />
                      <span className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Schema Explorer</span>
                    </div>
                    <SchemaExplorer
                      schema={graphqlSchema}
                      onInsertField={(field) => handleChange('graphql_query', ((form.graphql_query as string) || '') + '\n  ' + field)}
                    />
                  </div>
                ) : (
                  <div className="flex items-center justify-center border-t border-border bg-muted/5 p-6 2xl:border-l 2xl:border-t-0">
                    <div className="text-center">
                      <Database className="mx-auto h-5 w-5 text-muted-foreground/40" />
                      <div className="mt-2 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground/60">Schema Explorer</div>
                      <p className="mt-1 text-[10px] text-muted-foreground/50">Fetch a schema to browse types and fields</p>
                    </div>
                  </div>
                )}
              </div>
            ) : <div className="grid gap-0 2xl:grid-cols-[minmax(0,1fr)_420px]">
              <div className="min-w-0 space-y-4 p-4">
                <SectionTitle icon={<FileJson className="h-4 w-4" />} title="Payload / body" />
                <PayloadEditor value={form.payload || {}} onChange={(p) => handleChange('payload', p)} payloadType={form.payload_type} />
              </div>

              <div className="min-w-0 border-t border-border bg-muted/15 p-4 2xl:border-l 2xl:border-t-0">
                <SectionTitle icon={<Braces className="h-4 w-4" />} title="Response extractors" />
                <KVEditor data={form.extractors || {}} onChange={(e) => handleChange('extractors', e)} />
                <div className="mt-3 rounded-lg border border-emerald-500/20 bg-emerald-500/10 px-3 py-2 text-[11px] text-emerald-700 dark:text-emerald-300">
                  Example: <code className="font-mono">access_token</code> maps to <code className="font-mono">body.access_token</code>
                </div>
              </div>
            </div>}
          </div>

          {!isWebTarget && (
            <Panel title="Query parameters" section="request" icon={<SlidersHorizontal className="h-4 w-4" />}>
              <p className="mb-3 text-[11px] leading-5 text-muted-foreground">
                Paste a URL with <code className="font-mono text-foreground">?key=value</code> above and rows appear automatically. Changes here update the URL immediately.
              </p>
              <QueryParamsEditor url={form.url || ''} onChange={(url) => handleChange('url', url)} />
            </Panel>
          )}

          {!isWsTarget && (
            <Panel title="Scripts" section="scripts" icon={<Terminal className="h-4 w-4" />}>
              <div className="mb-2 flex flex-wrap gap-1.5">
                {[
                  { label: 'Timestamp', snippet: 'beacon.environment.set("timestamp", str(time.time()))' },
                  { label: 'HMAC-SHA256', snippet: 'import hashlib, hmac, json\nbody = json.dumps(beacon.request.body, separators=(",", ":")) if isinstance(beacon.request.body, dict) else str(beacon.request.body)\nsig = hmac.new(b"secret", body.encode(), hashlib.sha256).hexdigest()\nbeacon.request.headers["X-Signature"] = sig' },
                  { label: 'Random ID', snippet: 'import uuid\nbeacon.environment.set("request_id", str(uuid.uuid4()))' },
                ].map(({ label, snippet }) => (
                  <button
                    key={label}
                    type="button"
                    onClick={() => handleChange('pre_request_script', (form.pre_request_script || '') + ('\n' + snippet + '\n').replace(/^\n+/, '\n'))}
                    className="rounded-md border border-border bg-muted/40 px-2 py-1 text-[10px] font-medium text-muted-foreground transition-colors hover:border-cyan-500/40 hover:bg-cyan-500/5 hover:text-cyan-500"
                  >
                    {label}
                  </button>
                ))}
              </div>
              <textarea
                value={form.pre_request_script || ''}
                onChange={(e) => handleChange('pre_request_script', e.target.value)}
                placeholder={`# Python pre-request script
# beacon.request.headers["X-Custom"] = "hello"
# beacon.environment.set("ts", str(time.time()))

`}
                rows={8}
                spellCheck={false}
                className="w-full font-mono text-xs p-3 border border-border rounded-lg bg-[#07090d] text-slate-300 placeholder:text-muted-foreground/40 focus:outline-none focus:ring-1 focus:ring-cyan-500 resize-y min-h-[180px]"
              />
              <p className="mb-2 mt-4 text-[11px] text-muted-foreground">Runs after the response arrives. <code className="font-mono">beacon.response.status</code>, <code className="font-mono">.json</code>, <code className="font-mono">.body</code>, and <code className="font-mono">.headers</code> are available. Use <code className="font-mono">beacon.environment.set</code> to keep a value for the next request.</p>
              <textarea
                value={form.post_request_script || ''}
                onChange={(e) => handleChange('post_request_script', e.target.value)}
                placeholder={'beacon.environment.set("last_id", str(beacon.response.json.get("id")))'}
                rows={6}
                spellCheck={false}
                className="w-full font-mono text-xs p-3 border border-border rounded-lg bg-[#07090d] text-slate-300 placeholder:text-muted-foreground/40 focus:outline-none focus:ring-1 focus:ring-cyan-500 resize-y min-h-[120px]"
              />
            </Panel>
          )}

          <div data-editor-panel="headers" className="grid gap-4 2xl:grid-cols-2">
            <Panel title="Headers" icon={<Braces className="h-4 w-4" />}>
              <KVEditor data={form.headers || {}} onChange={(h) => handleChange('headers', h)} />
            </Panel>
            <Panel title="Cookies" icon={<Cookie className="h-4 w-4" />}>
              <p className="mb-2 text-[11px] leading-5 text-muted-foreground">
                Cookies you type here are sent only on this request. A Set-Cookie from a response is stored automatically and sent on later requests to the same host, unless this request sets its own Cookie header.
              </p>
              <KVEditor data={form.cookies || {}} onChange={(c) => handleChange('cookies', c)} />
            </Panel>
          </div>

          <Panel title="Assertions" section="tests" icon={<ShieldCheck className="h-4 w-4" />}>
            <AssertionsEditor value={form.assertions || []} onChange={(a) => handleChange('assertions', a)} />
          </Panel>

          <Panel title="Response Example & Mock Baseline" section="mock" icon={<Shuffle className="h-4 w-4" />}>
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    id="mock_enabled"
                    checked={form.mock_response?.enabled || false}
                    onChange={(e) => {
                      const mock = form.mock_response || { status: 200, headers: { 'Content-Type': 'application/json' }, body: '' }
                      handleChange('mock_response', { ...mock, enabled: e.target.checked })
                    }}
                    className="h-4 w-4 rounded border-border text-cyan-600 focus:ring-cyan-500 bg-background"
                  />
                  <label htmlFor="mock_enabled" className="text-xs font-bold select-none cursor-pointer">
                    Enable Mock Server response for this endpoint
                  </label>
                </div>
                {form.mock_response?.body ? (
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/20 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-bold text-emerald-500">
                    <BookmarkCheck className="h-3 w-3" />
                    Documented Baseline (HTTP {form.mock_response.status || 200})
                  </span>
                ) : (
                  <span className="text-[11px] text-muted-foreground">
                    Tip: Hit "Send" and click "Set as Example" to capture live response automatically.
                  </span>
                )}
              </div>

              {form.mock_response?.enabled && (
                <div className="space-y-4 border-t border-border pt-3">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {(form.mock_response.examples?.length ? form.mock_response.examples : [{ name: String(form.mock_response.status || 200), status: form.mock_response.status || 200 }]).map((example: Pick<MockExample, 'name' | 'status'>, index: number) => {
                      const selected = (form.mock_response?.active ?? 0) === index || (!form.mock_response?.examples?.length && index === 0)
                      return (
                        <button
                          key={`${example.status}-${index}`}
                          type="button"
                          aria-pressed={selected}
                          onClick={() => handleChange('mock_response', selectExample(form.mock_response, index))}
                          className={`rounded-md border px-2 py-1 font-mono text-[10px] ${selected ? 'border-cyan-500/40 bg-cyan-500/10 text-foreground' : 'border-border text-muted-foreground'}`}
                        >
                          {example.name || example.status}
                        </button>
                      )
                    })}
                    <button
                      type="button"
                      onClick={() => handleChange('mock_response', addExample(form.mock_response))}
                      className="rounded-md border border-dashed border-border px-2 py-1 text-[10px] text-muted-foreground hover:text-foreground"
                    >
                      Add example
                    </button>
                  </div>
                  <div className="grid grid-cols-4 gap-3">
                    <div className="col-span-1">
                      <Label className="text-[10px] font-bold uppercase text-muted-foreground">Status Code</Label>
                      <Input
                        type="number"
                        value={form.mock_response?.status ?? 200}
                        onChange={(e) => {
                          const mock = form.mock_response || { enabled: true, status: 200, headers: {}, body: '' }
                          handleChange('mock_response', patchActive(mock, { status: Number(e.target.value) || 200 }))
                        }}
                        className="h-8 text-xs font-mono mt-1"
                      />
                    </div>
                    <div className="col-span-3">
                      <Label className="text-[10px] font-bold uppercase text-muted-foreground">Mock Server Endpoint URL</Label>
                      <div className="h-8 mt-1 flex items-center px-3 border border-border rounded-md bg-muted/30 font-mono text-[11px] text-muted-foreground truncate select-all" title="Call this URL to receive the mocked response">
                        {`${backendBaseUrl}/mock/projects/${projectId || 'project_id'}/${(form.url || '').replace(/^\//, '')}`}
                      </div>
                    </div>
                  </div>

                  <div>
                    <Label className="text-[10px] font-bold uppercase text-muted-foreground">Response Headers</Label>
                    <div className="mt-1.5 rounded-lg border border-border bg-card/20 p-2">
                      <KVEditor
                        data={form.mock_response?.headers || {}}
                        onChange={(headers) => {
                          const mock = form.mock_response || { enabled: true, status: 200, headers: {}, body: '' }
                          handleChange('mock_response', patchActive(mock, { headers }))
                        }}
                      />
                    </div>
                  </div>

                  <div>
                    <Label className="text-[10px] font-bold uppercase text-muted-foreground">Response Body</Label>
                    <div className="mt-1.5">
                      <JsonCodeEditor
                        value={form.mock_response?.body || ''}
                        onChange={(body) => {
                          const mock = form.mock_response || { enabled: true, status: 200, headers: {}, body: '' }
                          handleChange('mock_response', patchActive(mock, { body }))
                        }}
                        fileName="mock.response.json"
                        placeholder={'{\n  "message": "Mocked API Response",\n  "id": "{{uuid}}"\n}'}
                        minHeight="140px"
                        showHeader={true}
                        showToolbar={true}
                        showStatus={Boolean((form.mock_response?.body || '').trim())}
                      />
                    </div>
                  </div>
                </div>
              )}
            </div>
          </Panel>

          {sends.length > 0 && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Recent sends</span>
                <button
                  type="button"
                  aria-pressed={compareOn}
                  onClick={() => { setCompareOn((on) => !on); setCompareAt([]) }}
                  className={`rounded-md border px-2 py-1 text-[10px] ${compareOn ? 'border-cyan-500/40 bg-cyan-500/10 text-foreground' : 'border-border text-muted-foreground'}`}
                >
                  Compare
                </button>
                {sends.slice(0, 8).map((item) => {
                  const picked = compareAt.includes(item.at)
                  return (
                    <button
                      key={item.at}
                      type="button"
                      aria-pressed={picked}
                      onClick={() => {
                        if (!compareOn) {
                          setResponse({ ok: item.ok, status: item.status, time_ms: item.time_ms || 0, body: item.body, headers: item.headers, target: item.target, error: item.error || undefined })
                          return
                        }
                        setCompareAt((current) => {
                          if (current.includes(item.at)) return current.filter((at) => at !== item.at)
                          const next = [...current, item.at]
                          return next.length > 2 ? next.slice(-2) : next
                        })
                      }}
                      className={`rounded-md border px-2 py-1 font-mono text-[10px] ${picked ? 'border-cyan-500/50 bg-cyan-500/10 text-foreground' : item.ok ? 'border-emerald-500/30 text-emerald-600 dark:text-emerald-400' : 'border-red-500/30 text-red-600 dark:text-red-400'}`}
                      title={item.target || item.error}
                    >
                      {item.status || 'err'} · {Math.round(item.time_ms || 0)}ms
                    </button>
                  )
                })}
              </div>
              {compareOn && compareAt.length === 2 && (
                <SendDiff
                  left={sends.find((item) => item.at === compareAt[0])}
                  right={sends.find((item) => item.at === compareAt[1])}
                />
              )}
            </div>
          )}

          {(sending || response) && isWsTarget ? (
            <WebSocketInspector response={response} loading={sending} />
          ) : (sending || response) ? (
            <ResponseInspector
              response={response}
              loading={sending}
              onExtract={testId ? handleExtract : undefined}
              extractDestinationName={currentEnvName}
              extractors={form.extractors || {}}
              onSetAsExample={handleSetAsExample}
              onGenerateAssertions={handleGenerateAssertions}
            />
          ) : form.mock_response?.body ? (
            <section className="overflow-hidden rounded-xl border border-border bg-card shadow-sm">
              <div className="flex min-h-11 items-center justify-between border-b border-border bg-muted/20 px-4 py-2.5">
                <div className="flex items-center gap-2.5">
                  <span className="grid h-7 w-7 place-items-center rounded-lg bg-emerald-500/10 text-emerald-500">
                    <BookmarkCheck className="h-4 w-4" />
                  </span>
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-bold text-foreground">Documented Example Response</span>
                      <span className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-bold ${
                        (form.mock_response.status || 200) >= 400
                          ? 'bg-amber-500/10 text-amber-500 border border-amber-500/20'
                          : 'bg-emerald-500/10 text-emerald-500 border border-emerald-500/20'
                      }`}>
                        HTTP {form.mock_response.status || 200}
                      </span>
                      {form.mock_response.enabled && (
                        <span className="rounded bg-cyan-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-cyan-600 dark:text-cyan-400">
                          Mock Active
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-muted-foreground">
                      Official response baseline documented for this endpoint. Send request to verify or re-capture.
                    </div>
                  </div>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-8 gap-1.5 text-xs font-medium"
                  onClick={handleSend}
                  disabled={sending}
                >
                  <Send className="h-3 w-3 text-cyan-500" />
                  Test Live
                </Button>
              </div>
              <div className="p-3">
                <JsonCodeEditor
                  value={form.mock_response.body}
                  readOnly={true}
                  fileName="documented-example.json"
                  minHeight="140px"
                  maxHeight="360px"
                  showHeader={true}
                  showToolbar={true}
                  showStatus={true}
                />
              </div>
            </section>
          ) : null}
        </main>
      </div>
      </div>
      <CodeSnippetDialog
        open={isSnippetDialogOpen}
        onOpenChange={setIsSnippetDialogOpen}
        form={form}
        absoluteUrl={absoluteUrl}
      />
      <CurlImportDialog
        open={isCurlImportOpen}
        onOpenChange={setIsCurlImportOpen}
        onImport={handleCurlImport}
      />
    </div>
  )
}

function SendDiff({ left, right }: { left?: SendRecord; right?: SendRecord }) {
  if (!left || !right) return null
  const statusSame = left.status === right.status
  const headersKnown = left.headers !== undefined && right.headers !== undefined
  const bodyLines = diffLines(prettyBody(left.body || ''), prettyBody(right.body || ''))
  const headerLines = headersKnown ? headerDiff(left.headers, right.headers) : []
  return (
    <div className="overflow-hidden rounded-lg border border-border">
      <div className="flex items-center gap-2 border-b border-border bg-muted/20 px-3 py-1.5 font-mono text-[10px]">
        <span className={statusSame ? 'text-muted-foreground' : 'text-amber-600 dark:text-amber-400'}>
          {left.status || 'err'} → {right.status || 'err'}
        </span>
        <span className="text-muted-foreground">{Math.round(left.time_ms || 0)}ms → {Math.round(right.time_ms || 0)}ms</span>
      </div>
      {headersKnown ? <DiffBlock title="Headers" lines={headerLines} /> : (
        <p className="px-3 py-2 text-[10px] text-muted-foreground">Headers were not stored for one of these sends.</p>
      )}
      <DiffBlock title="Body" lines={bodyLines} />
    </div>
  )
}

function DiffBlock({ title, lines }: { title: string; lines: DiffLine[] }) {
  const changed = lines.filter((line) => line.kind !== 'same')
  const shown = changed.length > 0 ? lines : lines.slice(0, 8)
  return (
    <div className="border-t border-border">
      <div className="px-3 py-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">{title}</div>
      <pre className="max-h-48 overflow-auto px-3 pb-2 font-mono text-[10px] leading-4">
        {shown.map((line, index) => (
          <div
            key={index}
            className={line.kind === 'add' ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300' : line.kind === 'del' ? 'bg-red-500/10 text-red-700 dark:text-red-300' : 'text-muted-foreground'}
          >
            {line.kind === 'add' ? '+ ' : line.kind === 'del' ? '- ' : '  '}{line.text || ' '}
          </div>
        ))}
        {changed.length === 0 && <div className="text-muted-foreground">No changes.</div>}
      </pre>
    </div>
  )
}

function Panel({ title, icon, children, section }: { title: string; icon: ReactNode; children: ReactNode; section?: string }) {
  return (
    <section data-editor-panel={section} className="rounded-xl border border-border bg-card">
      <div className="flex items-center gap-2 border-b border-border bg-muted/20 px-4 py-3">
        <span className="text-cyan-500">{icon}</span>
        <h2 className="text-sm font-bold">{title}</h2>
      </div>
      <div className="p-4">{children}</div>
    </section>
  )
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <Label className="text-[10px] font-bold uppercase tracking-wide text-muted-foreground">{label}</Label>
      <div className="mt-1.5">{children}</div>
    </div>
  )
}

function Pill({ icon, label }: { icon: ReactNode; label: string }) {
  return (
    <span className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border bg-background px-2 text-[11px] font-semibold text-muted-foreground">
      {icon}
      {label}
    </span>
  )
}

function SectionTitle({ icon, title }: { icon: ReactNode; title: string }) {
  return (
    <div className="mb-3 flex items-center gap-2 text-sm font-bold">
      <span className="text-cyan-500">{icon}</span>
      {title}
    </div>
  )
}

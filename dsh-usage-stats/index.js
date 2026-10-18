/**
 * Usage statistics: the Host half.
 *
 * The durable session log is the only source of truth for token consumption, so
 * this plugin derives the numbers from `assistant/message` events, which carry
 * both the provider-reported `usage: TokenUsage` and the model identity of the
 * message that produced it. Nothing here polls an agent: each request folds the
 * logs that `sessionQuery` exposes, caching one contribution per session and
 * keying that cache off the persistence `revision` so an unchanged log is never
 * re-read.
 *
 * The result reaches the browser through one read-only exact route on the Web
 * server. That keeps the panel independent of Remote codegen while staying on a
 * documented Host service.
 */

/** Route the browser panel reads. Distinct prefix: the connection gateway owns `/api`. */
const ROUTE = '/plugin-usage-stats/summary'

/** Minimum accepted shape of the row config; missing or malformed values fall back. */
function readSettings(config) {
  const source = config && typeof config === 'object' ? config : {}
  const maxSessions = Number(source.maxSessions)
  const cacheMs = Number(source.cacheMs)
  return {
    maxSessions: Number.isFinite(maxSessions) && maxSessions > 0 ? Math.floor(maxSessions) : 60,
    cacheMs: Number.isFinite(cacheMs) && cacheMs >= 0 ? cacheMs : 20000,
  }
}

/** Coerce a possibly absent counter to a non-negative finite number. */
function num(value) {
  return Number.isFinite(value) && value > 0 ? value : 0
}

/** Clamp the requested window to the values the panel offers. */
function readDays(raw) {
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < 0) return 7
  if (parsed === 0) return 0
  return Math.min(3650, Math.floor(parsed))
}

/** Local-calendar day key, so the chart follows the user's timezone. */
function dayKey(time) {
  const date = new Date(time)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

/** One bucket of usage counters. */
function emptyBucket() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    total: 0,
    requests: 0,
  }
}

/** Add one folded request into a bucket. */
function addToBucket(bucket, entry) {
  bucket.input += entry.input
  bucket.output += entry.output
  bucket.cacheRead += entry.cacheRead
  bucket.cacheWrite += entry.cacheWrite
  bucket.reasoning += entry.reasoning
  bucket.total += entry.total
  bucket.requests += 1
}

/**
 * Fold one session log into request entries.
 * @param events - complete raw event log of one logical session.
 * @param inherited - leading events inherited from a parent session, skipped so a
 *   fork does not report its ancestor's consumption a second time.
 */
function foldEvents(events, inherited) {
  const entries = []
  const start = Math.max(0, Math.min(events.length, inherited))
  for (let index = start; index < events.length; index += 1) {
    const event = events[index]
    if (!event || event.type !== 'assistant/message') continue
    const data = event.data
    const usage = data && data.usage
    if (!usage || typeof usage !== 'object') continue
    const source = (data.message && data.message.source) || {}
    const input = num(usage.inputTokens)
    const output = num(usage.outputTokens)
    entries.push({
      time: num(event.time),
      provider: typeof source.provider === 'string' ? source.provider : '',
      model: typeof source.model === 'string' ? source.model : '',
      input,
      output,
      cacheRead: num(usage.cacheReadTokens),
      cacheWrite: num(usage.cacheWriteTokens),
      reasoning: num(usage.reasoningTokens),
      total: num(usage.totalTokens) || input + output,
    })
  }
  return entries
}

/** Plain-text title of one session, when its log carries one. */
function titleOf(observation) {
  if (!observation || observation.status !== 'fulfilled') return ''
  const snapshot = observation.value && observation.value.title
  if (!snapshot) return ''
  return typeof snapshot.title === 'string' ? snapshot.title : ''
}

/** Send a JSON body with caching disabled; every read is a live fold. */
function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('content-length', String(Buffer.byteLength(body)))
  res.end(body)
}

/** The route owner is a hard dependency: without a Web server there is no panel. */
export const inject = ['webServer']

/**
 * Host half entry point.
 * @param ctx - plugin context; the session readers are resolved optionally so a
 *   profile without them reports a clear reason instead of failing to activate.
 * @param config - this row's config: `maxSessions`, `cacheMs`.
 */
export function apply(ctx, config) {
  const settings = readSettings(config)
  /** sessionId -> { revision, entries } for logs already folded. */
  const folded = new Map()
  /** Last whole report per window, honouring `cacheMs`. */
  const reports = new Map()

  const sessionQuery = () => ctx.get('sessionQuery')
  const sessionPersistence = () => ctx.get('sessionPersistence')

  /** Reuse a session's contribution while its persistence revision is unchanged. */
  async function contributionOf(sessionId) {
    const persistence = sessionPersistence()
    let revision = ''
    if (persistence && typeof persistence.stat === 'function') {
      try {
        const stat = await persistence.stat(sessionId)
        if (stat && stat.revision !== undefined && stat.revision !== null) revision = String(stat.revision)
      } catch {
        revision = ''
      }
    }
    const cached = folded.get(sessionId)
    if (revision && cached && cached.revision === revision) return cached.entries

    const reader = sessionQuery()
    const snapshot = await reader.readSession(sessionId)
    const events = Array.isArray(snapshot && snapshot.events) ? snapshot.events : []
    const inherited = Number(snapshot && snapshot.inheritedEventCount) || 0
    const entries = foldEvents(events, inherited)
    if (revision) folded.set(sessionId, { revision, entries })
    return entries
  }

  /** Build the whole report for one window. */
  async function buildReport(days) {
    const reader = sessionQuery()
    if (!reader || typeof reader.readSession !== 'function') {
      return { available: false, reason: 'sessionQuery' }
    }

    const records = await reader.listSessions()
    const ordered = [...records].sort(
      (left, right) => ((right.header && right.header.createdAt) || 0) - ((left.header && left.header.createdAt) || 0),
    )
    const considered = ordered.slice(0, settings.maxSessions)

    const now = Date.now()
    const from = days === 0 ? 0 : now - days * 86400000

    const totals = emptyBucket()
    const byModel = new Map()
    const byDay = new Map()
    const perSession = []
    let accountedSessions = 0
    let skipped = 0

    for (const record of considered) {
      const header = record.header || {}
      const sessionId = header.id
      if (!sessionId) continue
      let entries
      try {
        entries = await contributionOf(sessionId)
      } catch {
        skipped += 1
        continue
      }
      const bucket = emptyBucket()
      let seen = false
      for (const entry of entries) {
        if (entry.time < from) continue
        seen = true
        addToBucket(bucket, entry)
        addToBucket(totals, entry)

        const modelKey = `${entry.provider}\u0000${entry.model}`
        let modelBucket = byModel.get(modelKey)
        if (!modelBucket) {
          modelBucket = { provider: entry.provider, model: entry.model, ...emptyBucket() }
          byModel.set(modelKey, modelBucket)
        }
        addToBucket(modelBucket, entry)

        const key = dayKey(entry.time)
        let dayBucket = byDay.get(key)
        if (!dayBucket) {
          dayBucket = { date: key, ...emptyBucket() }
          byDay.set(key, dayBucket)
        }
        addToBucket(dayBucket, entry)
      }
      if (!seen) continue
      accountedSessions += 1
      perSession.push({
        id: String(sessionId),
        title: '',
        cwd: typeof header.cwd === 'string' ? header.cwd : '',
        createdAt: num(header.createdAt),
        parentSession: header.parentSession ? String(header.parentSession) : '',
        ...bucket,
      })
    }

    // Session titles are a best-effort decoration: a failure never fails the read.
    if (perSession.length > 0 && typeof reader.readTitleSnapshots === 'function') {
      try {
        const observations = await reader.readTitleSnapshots(perSession.map((row) => row.id))
        const byId = new Map()
        for (const observation of observations) {
          if (observation && observation.sessionId) byId.set(String(observation.sessionId), titleOf(observation))
        }
        for (const row of perSession) row.title = byId.get(row.id) || ''
      } catch {
        /* keep the ids-only rows */
      }
    }

    perSession.sort((left, right) => right.total - left.total)

    const dailyBuckets = [...byDay.values()].sort((left, right) => (left.date < right.date ? -1 : 1))
    const filled = []
    if (days > 0 && days <= 400) {
      const known = new Map(dailyBuckets.map((bucket) => [bucket.date, bucket]))
      for (let offset = days - 1; offset >= 0; offset -= 1) {
        const key = dayKey(now - offset * 86400000)
        filled.push(known.get(key) || { date: key, ...emptyBucket() })
      }
    } else {
      filled.push(...dailyBuckets)
    }

    const models = [...byModel.values()].sort((left, right) => right.total - left.total)

    return {
      available: true,
      generatedAt: now,
      window: { days, from, to: now },
      scanned: {
        sessions: accountedSessions,
        listed: ordered.length,
        limit: settings.maxSessions,
        truncated: ordered.length > considered.length,
        skipped,
      },
      totals: { ...totals, sessions: accountedSessions },
      byModel: models,
      byDay: filled,
      sessions: perSession.slice(0, 50),
    }
  }

  /** Serve one report, reusing the memo while it is fresh. */
  async function handle(req, res) {
    let url
    try {
      url = new URL(req.url || ROUTE, 'http://localhost')
    } catch {
      sendJson(res, 400, { available: false, reason: 'bad-url' })
      return
    }
    const days = readDays(url.searchParams.get('days'))
    const refresh = url.searchParams.get('refresh') === '1'
    const memoKey = String(days)

    const memo = reports.get(memoKey)
    if (!refresh && memo && Date.now() - memo.time < settings.cacheMs) {
      sendJson(res, 200, memo.value)
      return
    }

    try {
      const value = await buildReport(days)
      reports.set(memoKey, { time: Date.now(), value })
      sendJson(res, 200, value)
    } catch (error) {
      sendJson(res, 200, {
        available: false,
        reason: 'read-failed',
        message: error && error.message ? String(error.message) : String(error),
      })
    }
  }

  ctx.effect(() => {
    const off = ctx.webServer.register({ kind: 'exact', path: ROUTE, handler: handle })
    return () => {
      off()
      folded.clear()
      reports.clear()
    }
  })
}

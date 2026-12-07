import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { openBrowserSession } from "./browser.mjs"
import { countResponsesModelTurns, packResponsesHistory } from "./history.mjs"
import { createTurnLimitCache, parseTurnFeedback, turnLimitScope } from "./turn-limits.mjs"
import { inspectStreamTurnLimit } from "./stream-limits.mjs"

const PROVIDER = "omniai"
const SITE = "https://sub.omniai.cc"
const MODEL_SPECS = {
  "gpt-6-astra": { name: "GPT-6 Astra", context: 1050000, output: 128000 },
  "gpt-6.1-sol": { name: "GPT-6.1 Sol", context: 1050000, output: 128000 },
}

class ApiError extends Error {
  constructor(message, status, code) {
    super(message)
    this.status = status
    this.code = code
  }
}

async function requestJson(url, { token, method = "GET", body, signal, panel = false } = {}) {
  const response = await fetch(url, {
    method,
    headers: {
      accept: "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(panel ? { "X-User-UI-Request": "1" } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
    redirect: "error",
  })
  const text = await response.text()
  let payload
  try {
    payload = JSON.parse(text)
  } catch {
    throw new ApiError(`OmniAi 返回了非 JSON 响应（HTTP ${response.status}）`, response.status)
  }
  if (!response.ok || ("code" in payload && payload.code !== 0)) {
    throw new ApiError(
      payload.message ?? payload.error?.message ?? `OmniAi HTTP ${response.status}`,
      response.status,
      payload.code ?? payload.error?.code,
    )
  }
  return "code" in payload ? payload.data : payload
}

function parseTokenInput(raw) {
  const text = String(raw ?? "").trim()
  if (!text) throw new Error("请填写网页 access_token")
  const value = text.startsWith("{") ? JSON.parse(text) : { access_token: text }
  const accessToken = String(value.access_token ?? "").trim()
  if (!accessToken) throw new Error("JSON 中缺少 access_token")
  const expiresAt = Number(value.expires_at ?? 0)
  const jwtExpires = (() => {
    try {
      return JSON.parse(Buffer.from(accessToken.split(".")[1], "base64url").toString()).exp * 1000
    } catch {
      return 0
    }
  })()
  return {
    accessToken,
    refreshToken: String(value.refresh_token ?? "").trim(),
    expiresAt: expiresAt > 0 ? expiresAt : Number.isFinite(jwtExpires) ? jwtExpires : 0,
  }
}

function readCheckin(data) {
  if (!data || typeof data.enabled !== "boolean" || typeof data.checked_in !== "boolean" ||
      typeof data.can_checkin !== "boolean" || !Number.isSafeInteger(data.streak) ||
      !Number.isSafeInteger(data.month_count) || !Number.isFinite(Date.parse(data.next_reset_at))) {
    throw new Error("OmniAi 签到状态格式异常")
  }
  if (![data.amount, data.base_amount, data.month_total].every(value =>
    (typeof value === "number" || typeof value === "string" && value.trim() !== "") &&
    Number.isFinite(Number(value)) && Number(value) >= 0)) {
    throw new Error("OmniAi 签到金额格式异常")
  }
  const amount = Number(data.amount)
  const baseAmount = Number(data.base_amount)
  const monthTotal = Number(data.month_total)
  return {
    enabled: data.enabled,
    checkedIn: data.checked_in,
    canCheckin: data.can_checkin,
    amount,
    baseAmount,
    monthTotal,
    streak: data.streak,
    monthCount: data.month_count,
    until: data.next_reset_at,
    period: data.period_key,
  }
}

function keyOf(auth) {
  return auth?.key ?? auth?.access ?? ""
}

function tokenOf(auth) {
  return auth?.panelToken ?? ""
}

function modelEntry(id, name, baseUrl, group) {
  const spec = MODEL_SPECS[id]
  const reasoning = Boolean(spec)
  const efforts = group?.maxEffort
    ? ["low", "medium", "high", "xhigh", "max"].slice(0, ["low", "medium", "high", "xhigh", "max"].indexOf(group.maxEffort) + 1)
    : ["low", "medium", "high", "xhigh", "max"]
  const display = name ?? spec?.name ?? id
  return {
    id,
    name: group ? `${display} · ${group.rate}×（${group.name}）` : display,
    api: { id, url: baseUrl, npm: "@ai-sdk/openai" },
    limit: { context: spec?.context ?? 128000, output: spec?.output ?? 32768 },
    reasoning,
    tool_call: true,
    modalities: { input: ["text"], output: ["text"] },
    capabilities: {
      temperature: !reasoning,
      reasoning,
      attachment: false,
      toolcall: true,
      input: { text: true },
      output: { text: true },
    },
    variants: reasoning ? Object.fromEntries(efforts.map(effort => [effort, { reasoningEffort: effort }])) : {},
    ...(group ? { rate: group.rate } : {}),
  }
}

export const OmniAiPlugin = async (input = {}, options = {}) => {
  const baseUrl = new URL(options.baseUrl ?? `${SITE}/v1`).href.replace(/\/+$/, "")
  const panelBase = new URL(options.panelBaseUrl ?? new URL(baseUrl).origin).href.replace(/\/+$/, "")
  const loginUrl = `${panelBase}/login`
  const historyPacking = options.historyPacking !== false
  const turnLimits = createTurnLimitCache(input.directory ?? input.worktree)
  const renewing = new Map()
  const renewedSessions = new Map()
  const provisioning = new Map()

  const panelRequest = (path, settings) => requestJson(`${panelBase}/api/v1${path}`, { ...settings, panel: true })

  async function listGroups(token, signal) {
    const groups = await panelRequest("/groups/available", { token, signal })
    if (!Array.isArray(groups) || groups.some(group => !Number.isSafeInteger(group.id) || group.id <= 0)) {
      throw new Error("OmniAi 分组列表格式异常")
    }
    return groups.filter(group => group.status === "active" && group.platform === "openai").map(group => ({
      id: group.id,
      name: group.name,
      rate: group.rate_multiplier,
      maxEffort: group.max_reasoning_effort,
    }))
  }

  async function listKeys(token, signal) {
    const keys = []
    const ids = new Set()
    let total
    let size
    let pages
    for (let page = 1; ; page++) {
      const data = await panelRequest(`/keys?page=${page}&page_size=100`, { token, signal })
      if (!Array.isArray(data?.items) || data.page !== page || !Number.isSafeInteger(data.total) ||
          !Number.isSafeInteger(data.page_size) || data.page_size < 1 ||
          (data.pages !== Math.ceil(data.total / data.page_size) && !(data.total === 0 && data.pages === 1)) ||
          data.items.length !== Math.min(data.page_size, data.total - keys.length)) {
        throw new Error("OmniAi 密钥列表读取不完整，未创建或修改密钥")
      }
      if (page === 1) {
        total = data.total
        size = data.page_size
        pages = data.pages
      }
      if (data.total !== total || data.page_size !== size || data.pages !== pages) {
        throw new Error("OmniAi 密钥列表在读取期间发生变化，未创建或修改密钥")
      }
      for (const key of data.items) {
        if (!Number.isSafeInteger(key.id) || ids.has(key.id) ||
            key.group_id !== null && !Number.isSafeInteger(key.group_id)) {
          throw new Error("OmniAi 密钥列表格式异常")
        }
        ids.add(key.id)
        keys.push(key)
      }
      if (page >= data.pages) return keys
    }
  }

  async function listModels(key, signal) {
    const data = await requestJson(`${baseUrl}/models`, { token: key, signal })
    if (!Array.isArray(data?.data) || data.data.some(model => typeof model.id !== "string")) {
      throw new Error("OmniAi 模型列表格式异常")
    }
    return data.data.filter(model => !model.id.startsWith("gpt-image"))
  }

  async function groupKeys(token, primaryKey, provision, signal) {
    const [groups, keys] = await Promise.all([listGroups(token, signal), listKeys(token, signal)])
    const available = keys.filter(key => key.status === "active")
    const selected = {}
    for (const group of groups) {
      const existing = available.find(key => key.group_id === group.id && key.key === primaryKey) ??
        available.find(key => key.group_id === group.id && key.key)
      if (existing) {
        selected[group.id] = existing.key
        continue
      }
      if (!provision || available.some(key => key.group_id === group.id)) continue
      const created = await panelRequest("/keys", {
        token, method: "POST", body: { name: `magpie-omniai-g${group.id}`, group_id: group.id }, signal,
      })
      if (typeof created?.key !== "string" || !created.key) throw new Error("OmniAi 未返回新建的 API Key")
      selected[group.id] = created.key
    }
    return { groups, keys: selected }
  }

  async function sessionAuth(session, explicitKey, signal) {
    const profile = await panelRequest("/auth/me", { token: session.accessToken, signal })
    if (!profile?.id || typeof profile.email !== "string") throw new Error("OmniAi 未返回账号标识")
    if (explicitKey) {
      const [groups, keys] = await Promise.all([listGroups(session.accessToken, signal), listKeys(session.accessToken, signal)])
      if (!keys.some(key => key.status === "active" && key.key === explicitKey && groups.some(group => group.id === key.group_id))) {
        throw new Error("填写的 API Key 不属于当前网页账号的可用分组")
      }
    }
    const scope = String(profile.id)
    const previous = provisioning.get(scope) ?? Promise.resolve()
    const task = previous.catch(() => {}).then(() => groupKeys(session.accessToken, explicitKey, !explicitKey, signal))
    provisioning.set(scope, task)
    const routes = await task.finally(() => {
      if (provisioning.get(scope) === task) provisioning.delete(scope)
    })
    const primaryGroup = routes.groups.find(group => routes.keys[group.id] === explicitKey)?.id ??
      routes.groups.find(group => routes.keys[group.id])?.id
    if (!primaryGroup) throw new Error("账号没有可用的 OpenAI 分组或 API Key")
    const key = explicitKey || routes.keys[primaryGroup]
    await listModels(key, signal)
    return {
      type: "success",
      access: key,
      refresh: session.refreshToken,
      expires: session.expiresAt,
      panelToken: session.accessToken,
      accountId: profile.email,
      metadata: { userId: profile.id, email: profile.email, groupKeys: routes.keys, primaryGroup, groups: routes.groups },
    }
  }

  async function refreshAuth(auth, signal) {
    if (!auth.refresh) throw new Error("网页会话已过期，请重新登录 OmniAi")
    const previous = renewedSessions.get(keyOf(auth))
    if (previous?.refresh === auth.refresh && previous.auth.expires > Date.now()) return previous.auth
    const pending = renewing.get(auth.refresh)
    if (pending) return pending
    const task = (async () => {
      const data = await panelRequest("/auth/refresh", {
        method: "POST", body: { refresh_token: auth.refresh }, signal,
      })
      if (typeof data?.access_token !== "string" || typeof data.refresh_token !== "string" ||
          !Number.isFinite(data.expires_in) || data.expires_in <= 0) {
        throw new Error("OmniAi 未返回有效的续期会话")
      }
      const renewed = { ...auth, panelToken: data.access_token, refresh: data.refresh_token, expires: Date.now() + data.expires_in * 1000 }
      renewedSessions.set(keyOf(auth), { refresh: auth.refresh, auth: renewed })
      return renewed
    })()
    renewing.set(auth.refresh, task)
    try {
      return await task
    } finally {
      renewing.delete(auth.refresh)
    }
  }

  async function withSession(auth, run, signal) {
    const token = tokenOf(auth)
    try {
      return await run(token)
    } catch (error) {
      if (error.status !== 401) throw error
      if (tokenOf(auth) !== token) return run(tokenOf(auth))
      const renewed = await refreshAuth(auth, signal)
      await input.client?.auth?.set({ path: { id: PROVIDER }, body: renewed })
      return run(tokenOf(renewed))
    }
  }

  const checkinStatus = (auth, signal) => withSession(auth, async token => readCheckin(
    await requestJson(`${panelBase}/api/checkin/status`, { token, signal }),
  ), signal)

  async function loader(getAuth) {
    const auth = await getAuth()
    if (!keyOf(auth)) return {}
    return {
      baseURL: baseUrl,
      apiKey: keyOf(auth),
      async fetch(target, init = {}) {
        const url = new URL(target instanceof Request ? target.url : String(target), baseUrl + "/")
        const headers = new Headers(init.headers ?? (target instanceof Request ? target.headers : undefined))
        if (url.origin !== new URL(baseUrl).origin) {
          headers.delete("authorization")
          headers.delete("x-api-key")
          headers.delete("x-goog-api-key")
          return fetch(target, { ...init, headers, redirect: "manual" })
        }
        const current = await getAuth()
        const key = keyOf(current)
        const source = init.body ?? (target instanceof Request && target.body ? await target.clone().text() : undefined)
        const isResponses = /\/responses\/?$/.test(url.pathname) && !headers.get("content-type")?.includes("multipart")
        const original = isResponses && source != null
          ? JSON.parse(typeof source === "string" ? source : new TextDecoder().decode(source)) : undefined
        const group = original?.model ? current.metadata?.modelGroups?.[original.model] : undefined
        const routedKey = group ? current.metadata.groupKeys[group] : key
        if (!routedKey) throw new Error("该模型的分组 API Key 不可用，请重新登录 OmniAi")
        headers.set("authorization", `Bearer ${routedKey}`)
        headers.delete("x-api-key")
        headers.delete("x-goog-api-key")
        if (options.userAgent) headers.set("user-agent", options.userAgent)
        if (!original || !Array.isArray(original.input)) {
          return fetch(target, { ...init, headers, body: source, redirect: "manual" })
        }
        const userScope = turnLimitScope(baseUrl, routedKey, original.model)
        const modelScope = turnLimitScope(baseUrl, routedKey, original.model, "model")
        const pack = async () => {
          if (!historyPacking) return original
          const [users, models] = await Promise.all([turnLimits.get(userScope), turnLimits.get(modelScope)])
          return { ...original, input: packResponsesHistory(original.input, users, models) }
        }
        const send = async (body, retryable) => {
          headers.delete("content-length")
          const sentModels = countResponsesModelTurns(body.input)
          const remember = async feedback => {
            if (feedback.metric === "user") return turnLimits.remember(userScope, feedback.limit)
            if (feedback.limit === undefined && sentModels === 0) return
            const budget = feedback.limit === undefined
              ? Math.floor(Math.min(feedback.rejectedAt, sentModels) / 2) : Math.max(0, feedback.limit - 5)
            await turnLimits.remember(modelScope, budget, "model")
          }
          const response = await fetch(target, { ...init, headers, body: JSON.stringify(body), redirect: "manual" })
          const inspected = await inspectStreamTurnLimit(response,
            (_limit, feedback) => remember(feedback), { peek: retryable && historyPacking })
          const streamed = inspected.response.headers.get("content-type")?.includes("text/event-stream")
          const payload = !streamed && (!inspected.response.ok || inspected.response.headers.get("content-type")?.includes("application/json"))
            ? await inspected.response.clone().json().catch(() => undefined) : undefined
          const feedback = inspected.feedback ?? (payload?.status !== "completed" ? parseTurnFeedback(payload) : undefined)
          if (!feedback) return inspected.response
          await remember(feedback)
          if (!historyPacking || !retryable || payload?.output?.length || payload?.response?.output?.length) return inspected.response
          const packed = await pack()
          const userCount = value => value.input.filter(item => item?.role === "user").length
          const reduced = feedback.metric === "model"
            ? countResponsesModelTurns(packed.input) < sentModels : userCount(packed) < userCount(body)
          if (!reduced) return inspected.response
          await inspected.response.body?.cancel()
          return send(packed, false)
        }
        return send(await pack(), true)
      },
    }
  }

  return {
    async config(config) {
      config.provider ??= {}
      config.provider[PROVIDER] = {
        ...config.provider[PROVIDER],
        name: "OmniAi", npm: "@ai-sdk/openai", api: baseUrl,
        models: Object.fromEntries(Object.entries(MODEL_SPECS).map(([id, spec]) => [id, modelEntry(id, spec.name, baseUrl)])),
      }
    },
    auth: {
      provider: PROVIDER,
      icon: `data:image/png;base64,${readFileSync(new URL("./icon.png", import.meta.url)).toString("base64")}`,
      methods: [
        {
          type: "oauth",
          label: "OmniAi 浏览器登录（可自动签到）",
          async authorize(_inputs, { signal } = {}) {
            const browser = await openBrowserSession(loginUrl, { signal })
            return {
              url: "", method: "auto", opened: true,
              instructions: "请在独立的 Chrome / Edge 窗口登录 OmniAi，登录后会自动完成。",
              async callback(_code, { signal: callbackSignal } = {}) {
                try {
                  const found = await browser.session(5 * 60 * 1000, callbackSignal)
                  if (!found) return { type: "failed", error: "未取得登录会话，请重新登录" }
                  return await sessionAuth(found, "", callbackSignal ?? signal)
                } catch (error) {
                  return { type: "failed", error: error.message }
                } finally {
                  await browser.close()
                }
              },
            }
          },
        },
        {
          type: "api",
          label: "OmniAi API Key",
          prompts: [{ type: "password", key: "apiKey", message: "API Key", placeholder: "sk-…" }],
          async authorize(values, { signal } = {}) {
            try {
              const key = String(values.apiKey ?? "").trim()
              if (!key) throw new Error("请填写 API Key")
              await listModels(key, signal)
              return { type: "success", key, metadata: { keyId: createHash("sha256").update(key).digest("hex") } }
            } catch (error) {
              return { type: "failed", error: error.message }
            }
          },
        },
        {
          type: "api",
          label: "OmniAi 网页令牌（可自动签到）",
          prompts: [
            { type: "password", key: "accessToken", message: "网页 access_token 或 JSON", placeholder: "localStorage.auth_token" },
            { type: "password", key: "refreshToken", message: "refresh_token（可选，用于续期）" },
            { type: "password", key: "apiKey", message: "API Key（留空则复用或创建）" },
          ],
          async authorize(values, { signal } = {}) {
            try {
              const parsed = parseTokenInput(values.accessToken)
              return await sessionAuth({
                ...parsed, refreshToken: parsed.refreshToken || String(values.refreshToken ?? "").trim(),
              }, String(values.apiKey ?? "").trim(), signal)
            } catch (error) {
              return { type: "failed", error: error.message }
            }
          },
        },
      ],
      refreshLead: 5 * 60 * 1000,
      async refresh(auth) {
        if (!auth.refresh) return {}
        return refreshAuth(auth)
      },
      loader,
      async usage(getAuth) {
        const auth = await getAuth()
        if (!keyOf(auth)) return { error: "账号未登录", windows: [] }
        try {
          const [usage, status] = await Promise.all([
            requestJson(`${baseUrl}/usage`, { token: keyOf(auth) }),
            tokenOf(auth) ? checkinStatus(auth).catch(error => ({ error: error.message })) : undefined,
          ])
          const balance = Number(usage.balance)
          if (!Number.isFinite(balance)) throw new Error("OmniAi 未返回有效余额")
          const windows = [{ name: "账户余额", balance, unit: usage.unit ?? "USD" }]
          const today = usage.usage?.today
          if (today) windows.push({ name: "今日消费", display: `${today.actual_cost.toFixed(4)} USD · ${today.requests} 次请求 · ${today.total_tokens} tokens`, aside: true })
          if (status?.error) windows.push({ name: "每日签到", display: status.error, aside: true })
          if (status && !status.error) windows.push({
            name: "每日签到", aside: true, resetsAt: status.until,
            display: !status.enabled ? "签到已暂停" : status.checkedIn
              ? `今日已签到 · 连续 ${status.streak} 天 · 本月 ${status.monthCount} 天`
              : `今日可领 ${status.amount} USD · 连续 ${status.streak} 天`,
          })
          if (!tokenOf(auth)) windows.push({ name: "每日签到", display: "需浏览器或网页令牌登录", aside: true })
          return { plan: usage.planName ?? "钱包余额", balance: `${balance.toFixed(2)} ${usage.unit ?? "USD"}`, windows }
        } catch (error) {
          return { error: error.message, windows: [] }
        }
      },
      async checkin(getAuth) {
        const auth = await getAuth()
        if (!tokenOf(auth)) return { outcome: "ineligible", message: "请使用浏览器或网页令牌登录后签到" }
        try {
          const state = await checkinStatus(auth)
          if (!state.enabled) return { outcome: "inactive", until: state.until, message: "签到已暂停" }
          if (state.checkedIn) return { outcome: "done", until: state.until, streak: state.streak, message: `今日已签到，连续 ${state.streak} 天` }
          if (!state.canCheckin) return { outcome: "ineligible", until: state.until, message: "当前账号暂不能签到" }
          const currentAuth = await getAuth()
          const result = await withSession(currentAuth, token => requestJson(`${panelBase}/api/checkin`, { token, method: "POST" }))
          if (result?.amount === null || result?.amount === undefined ||
              typeof result.amount !== "number" && typeof result.amount !== "string" ||
              typeof result.amount === "string" && result.amount.trim() === "" ||
              !Number.isFinite(Number(result.amount)) || Number(result.amount) < 0) {
            throw new Error("签到已提交，但奖励金额格式异常，请查询签到状态")
          }
          const amount = Number(result.amount)
          const verified = await checkinStatus(await getAuth()).catch(() => undefined)
          return {
            outcome: "claimed", credit: amount, until: verified?.until ?? state.until,
            ...(verified ? { streak: verified.streak } : {}),
            message: verified?.checkedIn ? `签到成功，获得 ${amount} USD，连续 ${verified.streak} 天` : `已领取 ${amount} USD，状态待刷新`,
          }
        } catch (error) {
          if (error.status === 409) {
            const state = await checkinStatus(await getAuth()).catch(() => undefined)
            return { outcome: "done", ...(state ? { until: state.until, streak: state.streak } : {}), message: "今日已经签到" }
          }
          if (error.status === 403 && /暂停/.test(error.message)) return { outcome: "inactive", message: "签到已暂停" }
          return { outcome: "failed", message: error.status === 401 ? "网页会话已过期，请重新登录 OmniAi" : error.message }
        }
      },
    },
    provider: {
      id: PROVIDER,
      async models(provider, { auth, signal } = {}) {
        if (!keyOf(auth)) return provider.models
        const routes = tokenOf(auth)
          ? await withSession(auth, token => groupKeys(token, keyOf(auth), false, signal), signal)
          : { groups: auth.metadata?.groups ?? [], keys: auth.metadata?.groupKeys ?? {} }
        const primary = auth.metadata?.primaryGroup
        const groups = [...routes.groups].sort((a, b) => Number(b.id === primary) - Number(a.id === primary) || a.rate - b.rate)
        const entries = {}
        const modelGroups = {}
        for (const group of groups) {
          const key = routes.keys[group.id]
          if (!key) continue
          for (const model of await listModels(key, signal)) {
            if (entries[model.id]) continue
            entries[model.id] = modelEntry(model.id, model.display_name, baseUrl, group)
            modelGroups[model.id] = group.id
          }
        }
        if (!Object.keys(entries).length) {
          for (const model of await listModels(keyOf(auth), signal)) {
            entries[model.id] = modelEntry(model.id, model.display_name, baseUrl)
          }
          return entries
        }
        const metadata = { ...auth.metadata, groups: routes.groups, groupKeys: routes.keys, modelGroups }
        if (JSON.stringify(metadata) !== JSON.stringify(auth.metadata)) {
          const renewed = renewedSessions.get(keyOf(auth))
          const current = renewed?.refresh === auth.refresh ? renewed.auth : auth
          await input.client?.auth?.set({ path: { id: PROVIDER }, body: { ...current, metadata } })
        }
        return entries
      },
    },
  }
}

export const _internal = { parseTokenInput, readCheckin }

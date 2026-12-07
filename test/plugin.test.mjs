import { afterEach, expect, test } from "bun:test"
import { createServer } from "node:http"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { OmniAiPlugin, _internal } from "../index.mjs"
import { countResponsesModelTurns } from "../history.mjs"
import { TURN_LIMIT_CACHE_FILE } from "../turn-limits.mjs"

const fixtures = []
afterEach(async () => {
  await Promise.all(fixtures.splice(0).map(async fixture => {
    fixture.server.closeAllConnections()
    await new Promise(done => fixture.server.close(done))
    expect(resolve(fixture.directory).startsWith(resolve(tmpdir()))).toBe(true)
    await rm(fixture.directory, { recursive: true, force: true })
  }))
})

async function site() {
  const directory = await mkdtemp(join(tmpdir(), "omniai-test-"))
  const calls = []
  const state = {
    checkedIn: false, claimCalls: 0, refreshCalls: 0, modelCeiling: 100,
    activeToken: "web-valid", brokenPages: false, failedClaims: false, claimAmount: "328.00000000",
    pagesChange: false, keys: [{ id: 1, key: "sk-fixture", group_id: 2, status: "active" }],
    streamError: false, streamAfterOutput: false, availableKeys: true,
  }
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined
    const url = new URL(request.url, "http://127.0.0.1")
    calls.push({ path: url.pathname, method: request.method, auth: request.headers.authorization, body })
    const json = (value, status = 200) => {
      response.writeHead(status, { "content-type": "application/json" })
      response.end(JSON.stringify(value))
    }
    const panel = data => json({ code: 0, message: "success", data })
    if (url.pathname === "/api/v1/auth/refresh") {
      state.refreshCalls++
      if (body.refresh_token !== "refresh-valid") return json({ code: 401, message: "expired" }, 401)
      state.activeToken = "web-renewed"
      return panel({ access_token: "web-renewed", refresh_token: "refresh-new", expires_in: 3600 })
    }
    if (url.pathname.startsWith("/api/") && request.headers.authorization !== `Bearer ${state.activeToken}`) {
      return json({ code: 401, message: "expired" }, 401)
    }
    if (url.pathname === "/api/v1/auth/me") return panel({ id: 7, email: "omni@example.com" })
    if (url.pathname === "/api/v1/groups/available") return panel([{ id: 2, name: "gpt", platform: "openai", status: "active", rate_multiplier: 1 }])
    if (url.pathname === "/api/v1/keys" && request.method === "POST") return panel({ key: "sk-fixture", group_id: 2 })
    if (url.pathname === "/api/v1/keys" && state.pagesChange) return panel({
      page: 1, page_size: 50, pages: 3, total: 101, items: [],
    })
    if (url.pathname === "/api/v1/keys") return panel({
      page: 1, page_size: state.pagesChange ? 50 : 100, pages: state.pagesChange ? 3 : 1,
      total: state.brokenPages ? 101 : state.availableKeys ? state.keys.length : 0,
      items: state.availableKeys ? state.keys : [],
    })
    if (url.pathname === "/api/checkin/status") return panel({
      enabled: true, checked_in: state.checkedIn, can_checkin: !state.checkedIn,
      amount: "328.00000000", base_amount: "288.00000000", month_total: "1212.00000000",
      streak: state.checkedIn ? 5 : 4, month_count: state.checkedIn ? 5 : 4,
      period_key: "2026-12-07", next_reset_at: "2026-12-08T00:00:00+08:00",
    })
    if (url.pathname === "/api/checkin") {
      state.claimCalls++
      if (state.failedClaims) return json({ code: 503, message: "unavailable" }, 503)
      if (state.checkedIn) return json({ code: 409, message: "duplicate" }, 409)
      state.checkedIn = true
      return panel({ amount: state.claimAmount })
    }
    if (url.pathname.startsWith("/v1/") && request.headers.authorization !== "Bearer sk-fixture") {
      return json({ error: { code: "invalid_api_key", message: "invalid key" } }, 401)
    }
    if (url.pathname === "/v1/models") return json({ data: [{ id: "gpt-6.1-sol", display_name: "GPT-6.1 Sol" }] })
    if (url.pathname === "/v1/usage") return json({
      balance: 50, unit: "USD", planName: "钱包余额",
      usage: { today: { actual_cost: 2.5, requests: 3, total_tokens: 400 } },
    })
    if (url.pathname === "/v1/responses") {
      const error = { code: "session_turn_limit_exceeded", message: `当前会话模型已回复 ${state.modelCeiling} 轮，达到上限。This conversation has reached ${state.modelCeiling} model turns.` }
      const excessive = countResponsesModelTurns(body.input) >= state.modelCeiling
      if (body.stream) {
        response.writeHead(200, { "content-type": "text/event-stream" })
        const event = payload => response.write(`data: ${JSON.stringify(payload)}\n\n`)
        event({ type: "response.created" })
        if (state.streamAfterOutput) event({ type: "response.output_text.delta", delta: "already-visible" })
        if (excessive || state.streamError || state.streamAfterOutput) {
          event({ type: "response.failed", response: { error } })
          return response.end()
        }
        event({ type: "response.completed", response: { status: "completed" } })
        return response.end()
      }
      if (excessive) return json({ error }, 400)
      return json({ status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] }] })
    }
    return json({ message: "not found" }, 404)
  })
  await new Promise(done => server.listen(0, "127.0.0.1", done))
  const origin = `http://127.0.0.1:${server.address().port}`
  const auth = { type: "oauth", access: "sk-fixture", panelToken: "web-valid", refresh: "refresh-valid", expires: 0, metadata: {} }
  const saved = []
  const plugin = await OmniAiPlugin({ directory, client: { auth: { async set({ body }) { Object.assign(auth, body); saved.push(body) } } } }, { baseUrl: origin + "/v1", panelBaseUrl: origin })
  const fixture = { directory, server, origin, state, calls, auth, saved, plugin }
  fixtures.push(fixture)
  return fixture
}

function history(count) {
  const input = [{ role: "user", content: [{ type: "input_text", text: "project=omni-fixture; retry_limit=7" }] }]
  for (let index = 1; index <= count; index++) input.push(
    { type: "function_call", call_id: `step-${index}`, name: "noop", arguments: JSON.stringify({ step: index }) },
    { type: "function_call_output", call_id: `step-${index}`, output: JSON.stringify({ step: index, completed: true }) },
  )
  input.push({ role: "user", content: "Continue from the last completed step." })
  return input
}

test("网页令牌登录验证账号，复用现有 key 并保存完整 OAuth 结构", async () => {
  const fixture = await site()
  const result = await fixture.plugin.auth.methods[2].authorize({ accessToken: JSON.stringify({ access_token: "web-valid", refresh_token: "refresh-valid" }) })
  expect(result.type).toBe("success")
  expect(result.accountId).toBe("omni@example.com")
  expect(result.access).toBe("sk-fixture")
  expect(result.refresh).toBe("refresh-valid")
  expect(result.metadata.primaryGroup).toBe(2)
  expect(fixture.calls.some(call => call.method !== "GET")).toBe(false)
})

test("裸令牌与无 refresh 的登录可用，无效令牌失败且不创建 key", async () => {
  const fixture = await site()
  expect((await fixture.plugin.auth.methods[2].authorize({ accessToken: "web-valid" })).type).toBe("success")
  expect((await fixture.plugin.auth.methods[2].authorize({ accessToken: "wrong" })).type).toBe("failed")
  expect(fixture.calls.filter(call => call.method === "POST")).toHaveLength(0)
})

test("API Key 登录校验真实模型接口，不能使用该凭据签到", async () => {
  const fixture = await site()
  const result = await fixture.plugin.auth.methods[1].authorize({ apiKey: "sk-fixture" })
  expect(result.type).toBe("success")
  expect((await fixture.plugin.auth.methods[1].authorize({ apiKey: "bad-key" })).type).toBe("failed")
  const auth = { type: "api", key: result.key }
  expect((await fixture.plugin.auth.checkin(async () => auth)).outcome).toBe("ineligible")
  const usage = await fixture.plugin.auth.usage(async () => auth)
  expect(usage.balance).toBe("50.00 USD")
  expect(usage.windows[0].balance).toBe(50)
  expect(fixture.state.claimCalls).toBe(0)
})

test("分页不完整时拒绝登录且不创建 API Key", async () => {
  const fixture = await site()
  fixture.state.brokenPages = true
  const result = await fixture.plugin.auth.methods[2].authorize({ accessToken: "web-valid" })
  expect(result.type).toBe("failed")
  expect(fixture.calls.filter(call => call.method === "POST")).toHaveLength(0)
})

test("分页快照变化时拒绝补建 Key", async () => {
  const fixture = await site()
  fixture.state.availableKeys = false
  fixture.state.pagesChange = true
  const result = await fixture.plugin.auth.methods[2].authorize({ accessToken: "web-valid" })
  expect(result.type).toBe("failed")
  expect(result.error).toContain("密钥列表读取不完整")
  expect(fixture.calls.filter(call => call.path === "/api/v1/keys" && call.method === "POST")).toHaveLength(0)
})

test("显式填写错误 Key 时先拒绝，不创建其他分组 Key", async () => {
  const fixture = await site()
  fixture.state.keys = []
  const result = await fixture.plugin.auth.methods[2].authorize({
    accessToken: "web-valid",
    apiKey: "sk-not-on-account",
  })
  expect(result.type).toBe("failed")
  expect(result.error).toContain("不属于当前网页账号")
  expect(fixture.calls.filter(call => call.path === "/api/v1/keys" && call.method === "POST")).toHaveLength(0)
})

test("显式登录可补 key，模型刷新只读且保留上游模型 ID", async () => {
  const fixture = await site()
  fixture.state.availableKeys = false
  const result = await fixture.plugin.auth.methods[2].authorize({ accessToken: "web-valid" })
  expect(result.type).toBe("success")
  expect(fixture.calls.filter(call => call.path === "/api/v1/keys" && call.method === "POST")).toHaveLength(1)
  const models = await fixture.plugin.provider.models({ models: {} }, { auth: fixture.auth })
  expect(models["gpt-6.1-sol"].api.id).toBe("gpt-6.1-sol")
  expect(fixture.calls.filter(call => call.path === "/api/v1/keys" && call.method === "POST")).toHaveLength(1)
})

test("签到将字符串奖励转为数值，核验连续天数，第二次不重复领取", async () => {
  const fixture = await site()
  const result = await fixture.plugin.auth.checkin(async () => fixture.auth)
  expect(result).toMatchObject({ outcome: "claimed", credit: 328, streak: 5, until: "2026-12-08T00:00:00+08:00" })
  expect((await fixture.plugin.auth.checkin(async () => fixture.auth)).outcome).toBe("done")
  expect(fixture.state.claimCalls).toBe(1)
})

test.each([null, "", false])("签到响应金额无效时不冒充 0 奖励：%p", async amount => {
  const fixture = await site()
  fixture.state.claimAmount = amount
  const result = await fixture.plugin.auth.checkin(async () => fixture.auth)
  expect(result.outcome).toBe("failed")
  expect(result.message).toContain("奖励金额格式异常")
  expect(fixture.state.claimCalls).toBe(1)
})

test("查询过期先续期并写回账号，签到失败不重发 POST", async () => {
  const fixture = await site()
  fixture.auth.panelToken = "web-expired"
  fixture.state.failedClaims = true
  expect((await fixture.plugin.auth.checkin(async () => fixture.auth)).outcome).toBe("failed")
  expect(fixture.state.refreshCalls).toBe(1)
  expect(fixture.auth.panelToken).toBe("web-renewed")
  expect(fixture.state.claimCalls).toBe(1)
})

test("并发过期查询共用一次 refresh 请求", async () => {
  const fixture = await site()
  fixture.auth.panelToken = "web-expired"
  await Promise.all([fixture.plugin.auth.usage(async () => fixture.auth), fixture.plugin.auth.usage(async () => fixture.auth)])
  expect(fixture.state.refreshCalls).toBe(1)
  expect(fixture.saved.length).toBeGreaterThan(0)
})

test("模型刷新同时更新路由时不会把已续期的令牌覆盖回旧值", async () => {
  const fixture = await site()
  const snapshot = { ...fixture.auth, panelToken: "web-expired" }
  const entries = await fixture.plugin.provider.models({ models: {} }, { auth: snapshot })
  expect(entries["gpt-6.1-sol"]).toBeDefined()
  expect(fixture.auth.panelToken).toBe("web-renewed")
  expect(fixture.auth.refresh).toBe("refresh-new")
  expect(fixture.auth.metadata.modelGroups["gpt-6.1-sol"]).toBe(2)
})

test("独立账号分别使用自己的模型 Key 和网页会话", async () => {
  const fixture = await site()
  const first = await fixture.plugin.auth.loader(async () => fixture.auth)
  const secondAuth = { type: "api", key: "other-account-key" }
  const second = await fixture.plugin.auth.loader(async () => secondAuth)
  expect((await first.fetch(fixture.origin + "/v1/models")).status).toBe(200)
  expect((await second.fetch(fixture.origin + "/v1/models")).status).toBe(401)
  expect(fixture.calls.at(-2).auth).toBe("Bearer sk-fixture")
  expect(fixture.calls.at(-1).auth).toBe("Bearer other-account-key")
  expect((await fixture.plugin.auth.checkin(async () => secondAuth)).outcome).toBe("ineligible")
  expect(fixture.state.claimCalls).toBe(0)
})

test("105 个原生调用触发学习和一次恢复，重启后使用缓存，缓存不含 key", async () => {
  const fixture = await site()
  const loader = await fixture.plugin.auth.loader(async () => fixture.auth)
  const input = history(105)
  const request = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "gpt-6.1-sol", input, store: false }) }
  const response = await loader.fetch(fixture.origin + "/v1/responses", request)
  expect(response.status).toBe(200)
  const sent = fixture.calls.filter(call => call.path === "/v1/responses")
  expect(sent).toHaveLength(2)
  expect(countResponsesModelTurns(sent[0].body.input)).toBe(105)
  expect(countResponsesModelTurns(sent[1].body.input)).toBe(45)
  expect(JSON.stringify(sent[1].body.input)).toContain("retry_limit=7")
  expect(JSON.stringify(sent[1].body.input)).toContain("step-105")
  expect(input).toEqual(history(105))
  const cache = await readFile(join(fixture.directory, TURN_LIMIT_CACHE_FILE), "utf8")
  expect(cache).not.toContain("sk-fixture")
  const restarted = await OmniAiPlugin({ directory: fixture.directory }, { baseUrl: fixture.origin + "/v1" })
  const next = await restarted.auth.loader(async () => fixture.auth)
  expect((await next.fetch(fixture.origin + "/v1/responses", request)).status).toBe(200)
  expect(fixture.calls.filter(call => call.path === "/v1/responses")).toHaveLength(3)
})

test("流式超限在输出前可恢复，开始输出后保留失败事件并禁止重放", async () => {
  const fixture = await site()
  const loader = await fixture.plugin.auth.loader(async () => fixture.auth)
  const url = fixture.origin + "/v1/responses"
  const request = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "gpt-6.1-sol", input: history(105), stream: true }) }
  expect(await (await loader.fetch(url, request)).text()).toContain("response.completed")
  expect(fixture.calls.filter(call => call.path === "/v1/responses")).toHaveLength(2)
  fixture.state.streamAfterOutput = true
  const response = await loader.fetch(url, { ...request, body: JSON.stringify({ model: "gpt-6.1-sol", input: history(2), stream: true }) })
  const text = await response.text()
  expect(text).toContain("already-visible")
  expect(text).toContain("response.failed")
  expect(fixture.calls.filter(call => call.path === "/v1/responses")).toHaveLength(3)
})

test("关闭历史封装时原样返回超限错误，跨域请求不带任何凭据", async () => {
  const fixture = await site()
  const external = await site()
  const plugin = await OmniAiPlugin({ directory: fixture.directory }, { baseUrl: fixture.origin + "/v1", historyPacking: false })
  const loader = await plugin.auth.loader(async () => fixture.auth)
  const response = await loader.fetch(fixture.origin + "/v1/responses", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "gpt-6.1-sol", input: history(105) }) })
  expect(response.status).toBe(400)
  expect(fixture.calls.filter(call => call.path === "/v1/responses")).toHaveLength(1)
  await loader.fetch(external.origin + "/v1/models", { headers: { authorization: "Bearer leak", "x-api-key": "leak", "x-goog-api-key": "leak" } })
  expect(external.calls[0].auth).toBeUndefined()
})

test("签到金额在入口校验，错误金额不能变成 0 奖励", () => {
  const state = { enabled: true, checked_in: false, can_checkin: true, streak: 4, month_count: 4, amount: "328.00000000", base_amount: "288", month_total: "1212", next_reset_at: "2026-12-08T00:00:00+08:00" }
  expect(_internal.readCheckin(state).amount).toBe(328)
  expect(() => _internal.readCheckin({ ...state, amount: "" })).toThrow()
  expect(() => _internal.readCheckin({ ...state, amount: null })).toThrow()
})

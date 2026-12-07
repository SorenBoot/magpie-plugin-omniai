import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { chmod, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { isAbsolute, join, relative, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { OmniAiPlugin } from "../index.mjs"
import { countResponsesModelTurns } from "../history.mjs"

const SITE = "https://sub.omniai.cc"

function outputText(response) {
  return (response.output ?? []).flatMap(item => item.content ?? [])
    .filter(part => part.type === "output_text").map(part => part.text).join("")
}

export async function saveSmokeSession(sessionFile, auth) {
  const value = {
    access_token: auth.panelToken,
    refresh_token: auth.refresh,
    expires_at: auth.expires,
  }
  const target = resolve(sessionFile)
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temporary, JSON.stringify(value) + "\n", { mode: 0o600 })
  await chmod(temporary, 0o600)
  await rename(temporary, target)
}

export async function runSmoke({ session, sessionFile, apiKey, checkin = false, browser = false, models = true, refresh = false, readOnly = false } = {}) {
  assert.ok(!readOnly || !checkin && !browser, "--read-only 不能与 --checkin 或 --browser 同时使用")
  assert.ok(!refresh || Boolean(session || browser), "--refresh 需要网页登录会话")
  const directory = await mkdtemp(join(tmpdir(), "omniai-smoke-"))
  const report = { at: new Date().toISOString(), checks: [] }
  const saved = { auth: undefined }
  const plugin = await OmniAiPlugin({ directory, client: { auth: { async set({ body }) { saved.auth = body } } } })
  const keep = result => {
    assert.equal(result.type, "success", result.error)
    const { type: _type, ...auth } = result
    saved.auth = { type: "refresh" in auth ? "oauth" : "api", ...auth }
  }
  const transport = globalThis.fetch
  const sent = []
  globalThis.fetch = async (target, init) => {
    const url = String(target instanceof Request ? target.url : target)
    if (url === `${SITE}/v1/responses` && typeof init?.body === "string") {
      const body = JSON.parse(init.body)
      sent.push({ model: body.model, stream: body.stream === true, modelItems: countResponsesModelTurns(body.input) })
    }
    return transport(target, init)
  }
  try {
    if (session) {
      keep(await plugin.auth.methods[2].authorize({ accessToken: JSON.stringify(session), apiKey: apiKey || (!readOnly ? session.apiKey ?? "" : undefined) }))
      report.checks.push({ name: "web-token-login", passed: true, accountIdentified: Boolean(saved.auth.accountId), refreshPresent: Boolean(saved.auth.refresh) })
    }
    if (browser) {
      const authorization = await plugin.auth.methods[0].authorize()
      console.error(authorization.instructions)
      keep(await authorization.callback())
      report.checks.push({ name: "browser-login", passed: true, accountIdentified: Boolean(saved.auth.accountId) })
    }
    const key = apiKey || saved.auth?.access
    assert.ok(key, "请提供 OMNIAI_API_KEY、OMNIAI_SESSION_FILE 或 --browser")
    const keyLogin = await plugin.auth.methods[1].authorize({ apiKey: key })
    assert.equal(keyLogin.type, "success", keyLogin.error)
    report.checks.push({ name: "api-key-login", passed: true })
    if (!saved.auth) keep(keyLogin)
    const getAuth = async () => saved.auth
    const catalog = await plugin.provider.models({ models: {} }, { auth: saved.auth })
    assert.ok(Object.keys(catalog).length)
    report.checks.push({ name: "model-list", models: Object.keys(catalog), passed: true })
    const usage = await plugin.auth.usage(getAuth)
    assert.equal(usage.error, undefined, usage.error)
    report.checks.push({ name: "usage", passed: true, balance: usage.balance, windows: usage.windows.map(window => window.name) })
    if (refresh) {
      saved.auth = await plugin.auth.refresh(saved.auth)
      assert.ok(saved.auth.panelToken)
      assert.ok(saved.auth.expires > Date.now())
      if (session && sessionFile) await saveSmokeSession(sessionFile, saved.auth)
      report.checks.push({ name: "refresh", passed: true })
    }
    if (models) {
      const model = process.env.OMNIAI_MODEL ?? Object.keys(catalog).find(id => id === "gpt-6.1-sol") ?? Object.keys(catalog)[0]
      const loader = await plugin.auth.loader(getAuth)
      const request = async (input, stream, extras = {}) => {
        const response = await loader.fetch(`${SITE}/v1/responses`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ model, input, stream, store: false, reasoning: { effort: "low" }, max_output_tokens: 512, ...extras }),
          signal: AbortSignal.timeout(120000),
        })
        const text = await response.text()
        assert.equal(response.status, 200, text.slice(0, 1200))
        if (!stream) return JSON.parse(text)
        const events = text.split(/\r?\n\r?\n/).flatMap(block => block.split(/\r?\n/)
          .filter(line => line.startsWith("data:")).map(line => line.slice(5).trim()))
          .filter(line => line && line !== "[DONE]").map(line => JSON.parse(line))
        assert.ok(!events.some(event => event.type === "response.failed" || event.type === "error"), text.slice(-2000))
        const completed = events.find(event => event.type === "response.completed")
        assert.ok(completed, "缺少 response.completed")
        return completed.response
      }
      for (const stream of [false, true]) {
        const response = await request([{ role: "user", content: "Reply OK only." }], stream)
        assert.match(outputText(response), /OK/)
        report.checks.push({ name: stream ? "stream" : "response", model, passed: true })
      }
      const tool = { type: "function", name: "noop", description: "Compatibility check; no external effects.", parameters: { type: "object", properties: {}, additionalProperties: false }, strict: true }
      const toolResponse = await request([{ role: "user", content: "Call noop once." }], false, { tools: [tool], tool_choice: { type: "function", name: "noop" } })
      assert.ok(toolResponse.output.some(item => item.type === "function_call" && item.name === "noop"))
      report.checks.push({ name: "tool-call", model, passed: true })
      const marker = `omni-${randomUUID()}`
      for (const [count, stream] of [[105, false], [205, false], [105, true]]) {
        const input = [{ role: "user", content: `Remember project=${marker}; retry_limit=3. All following noop calls have completed. Do not repeat them.` },
          { role: "user", content: "Correction: retry_limit=7. Keep this correction for the final answer." }]
        for (let step = 1; step <= count; step++) input.push(
          { type: "function_call", call_id: `omni_step_${step}`, name: "noop", arguments: "{}" },
          { type: "function_call_output", call_id: `omni_step_${step}`, output: JSON.stringify({ step, result: "completed" }) },
        )
        input.push({ role: "user", content: 'Return only a JSON object with project, retry_limit (latest corrected value), and step (last completed tool result). Do not call tools.' })
        const before = sent.length
        const response = await request(input, stream, { tools: [tool], tool_choice: "none" })
        const value = JSON.parse(outputText(response).replace(/^```(?:json)?\s*|\s*```$/g, ""))
        assert.deepEqual(value, { project: marker, retry_limit: 7, step: count })
        assert.ok(!response.output.some(item => item.type === "function_call"))
        report.checks.push({ name: "long-history", model, historyCalls: count, stream, passed: true, attempts: sent.slice(before) })
      }
    }
    if (checkin) {
      const result = await plugin.auth.checkin(getAuth)
      assert.ok(["claimed", "done"].includes(result.outcome), JSON.stringify(result))
      const verify = await plugin.auth.checkin(getAuth)
      assert.equal(verify.outcome, "done")
      report.checks.push({ name: "checkin", passed: true, result, verification: verify.outcome })
    }
    return report
  } finally {
    globalThis.fetch = transport
    const target = await realpath(directory)
    const within = relative(await realpath(tmpdir()), target)
    assert.ok(!isAbsolute(within) && within.startsWith("omniai-smoke-"))
    await rm(target, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const session = process.env.OMNIAI_SESSION_FILE
    ? JSON.parse(await readFile(process.env.OMNIAI_SESSION_FILE, "utf8"))
    : process.env.OMNIAI_ACCESS_TOKEN ? { access_token: process.env.OMNIAI_ACCESS_TOKEN, refresh_token: process.env.OMNIAI_REFRESH_TOKEN ?? "" } : undefined
  console.log(JSON.stringify(await runSmoke({
    session, sessionFile: session ? process.env.OMNIAI_SESSION_FILE : undefined,
    apiKey: process.env.OMNIAI_API_KEY,
    checkin: process.argv.includes("--checkin"), browser: process.argv.includes("--browser"),
    refresh: process.argv.includes("--refresh"), readOnly: process.argv.includes("--read-only"),
    models: !process.argv.includes("--read-only"),
  }), null, 2))
}

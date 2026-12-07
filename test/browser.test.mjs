import { expect, test } from "bun:test"
import { createServer } from "node:http"
import { browserArgs, browserProfileDir, cdpTarget, waitForBrowserSession } from "../browser.mjs"

test("浏览器会话只接受配置 origin，不接受相似域名和跳转站点", async () => {
  const server = createServer((_request, response) => {
    response.setHeader("content-type", "application/json")
    response.end(JSON.stringify([
      { type: "page", url: "https://sub.omniai.cc.evil.example/login", webSocketDebuggerUrl: "ws://bad" },
      { type: "page", url: "https://sub.omniai.cc@evil.example/login", webSocketDebuggerUrl: "ws://bad" },
      { type: "page", url: "https://sub.omniai.cc/dashboard", webSocketDebuggerUrl: "ws://expected" },
    ]))
  })
  await new Promise(done => server.listen(0, "127.0.0.1", done))
  try {
    expect((await cdpTarget(server.address().port, "https://sub.omniai.cc/")).webSocketDebuggerUrl).toBe("ws://expected")
  } finally {
    server.closeAllConnections()
    await new Promise(done => server.close(done))
  }
})

test("读取网页会话保留令牌和过期时间，取消及时退出", async () => {
  const found = await waitForBrowserSession(async () => ({ access: "web", refresh: "refresh", user: '{"email":"test@example.com"}', expiresAt: "2000000000000" }), 100)
  expect(found).toEqual({ accessToken: "web", refreshToken: "refresh", email: "test@example.com", expiresAt: 2000000000000 })
  const controller = new AbortController()
  controller.abort()
  await expect(waitForBrowserSession(async () => null, 1000, { signal: controller.signal })).rejects.toThrow()
})

test("浏览器参数固定独立 profile 与回环调试端口，支持 Omni 环境变量", () => {
  const args = browserArgs("C:\\temporary\\profile", 9333, "https://sub.omniai.cc/login")
  expect(args).toContain("--remote-debugging-address=127.0.0.1")
  expect(args).toContain("--remote-debugging-port=9333")
  expect(args).toContain("--user-data-dir=C:\\temporary\\profile")
  expect(browserProfileDir({ OMNIAI_PROFILE: "C:\\omni-profiles" }, "win32")).toBe("C:\\omni-profiles")
})

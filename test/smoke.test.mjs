import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runSmoke, saveSmokeSession } from "../scripts/smoke.mjs"

test("只读检查拒绝浏览器和签到操作", async () => {
  for (const options of [{ browser: true }, { checkin: true }]) {
    await expect(runSmoke({ readOnly: true, ...options })).rejects.toThrow("--read-only")
  }
})

test("续期需要网页登录会话", async () => {
  await expect(runSmoke({ readOnly: true, refresh: true, models: false })).rejects.toThrow("--refresh")
})

test("续期结果写入会话文件且保持 0600 权限", async () => {
  const directory = await mkdtemp(join(tmpdir(), "omniai-smoke-test-"))
  const sessionFile = join(directory, "session.json")
  try {
    await saveSmokeSession(sessionFile, {
      panelToken: "web-valid",
      refresh: "sk-fixture",
      expires: 2000000000000,
    })
    expect(JSON.parse(await readFile(sessionFile, "utf8"))).toEqual({
      access_token: "web-valid",
      refresh_token: "sk-fixture",
      expires_at: 2000000000000,
    })
    if (process.platform !== "win32") expect((await stat(sessionFile)).mode & 0o777).toBe(0o600)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

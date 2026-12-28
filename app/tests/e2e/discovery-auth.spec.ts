import { test, expect } from "@playwright/test"
import { startRobot, getStats, sleep, openHome, type RunningRobot } from "./helpers"

test.describe.configure({ mode: "serial" })

let demo: RunningRobot
let mcu: RunningRobot
let keyRobot: RunningRobot
let accountRobot: RunningRobot

test.beforeAll(async () => {
  demo = await startRobot({
    kind: "demo",
    port: 4401,
    env: { ROBOT_ID: "demo-robot", ROBOT_NAME: "Rover Alpha", AUTH_MODE: "none", DISCOVERY_TTL_MS: "1200" },
  })
  mcu = await startRobot({
    kind: "mcu",
    port: 4402,
    env: { DISCOVERY_TTL_MS: "1200" },
  })
  keyRobot = await startRobot({
    kind: "demo",
    port: 4403,
    env: {
      ROBOT_ID: "key-robot",
      ROBOT_NAME: "Key Robot",
      AUTH_MODE: "key",
      PANELS_KEY: "secret-key",
      BROADCAST: "0",
    },
  })
  accountRobot = await startRobot({
    kind: "demo",
    port: 4404,
    env: {
      ROBOT_ID: "account-robot",
      ROBOT_NAME: "Account Robot",
      AUTH_MODE: "account",
      PANELS_USER: "admin",
      PANELS_PASS: "secret",
      BROADCAST: "0",
    },
  })
})

test.afterAll(async () => {
  await Promise.all([demo?.stop(), mcu?.stop(), keyRobot?.stop(), accountRobot?.stop()])
})

test("discovers robots via UDP beacons, shows online/offline transitions, and reconnects", async ({ page }) => {
  await openHome(page)
  const logo = page.getByTestId("panels-logo")
  await expect(logo).toHaveAttribute("data-edition", "")
  await expect(logo.locator("text")).toHaveCount(0)
  await expect(page.getByTestId("robot-row-demo-robot")).toBeVisible()
  await expect(page.getByTestId("robot-row-mcu-robot")).toBeVisible()
  await expect(page.getByTestId("robot-status-demo-robot")).toHaveAttribute("data-online", "true")
  await expect(page.getByTestId("robot-status-mcu-robot")).toContainText("Online")

  // Beacon metadata from the demo robot is reflected in the discovered row.
  const demoRow = page.getByTestId("robot-row-demo-robot")
  await expect(demoRow).toContainText("Rover Alpha")
  await expect(demoRow).toContainText("Full · HTTP+WS")
  await expect(demoRow).toContainText("max 6 req · 60 Hz")
  const mcuRow = page.getByTestId("robot-row-mcu-robot")
  await expect(mcuRow).toContainText("Pico Sensor Node")
  await expect(mcuRow).toContainText("MCU · declarative")
  await expect(mcuRow).toContainText("max 2 req · 5 Hz")

  // Stop the demo robot: after TTL expiry the discovered entry goes offline.
  await demo.stop()
  await expect(page.getByTestId("robot-status-demo-robot")).toHaveAttribute("data-online", "false", {
    timeout: 8000,
  })
  await expect(page.getByTestId("robot-status-demo-robot")).toContainText("Offline")
  // MCU stays online.
  await expect(page.getByTestId("robot-status-mcu-robot")).toHaveAttribute("data-online", "true")

  // Restarting the robot transitions the same row back online without duplication.
  demo = await startRobot({
    kind: "demo",
    port: 4401,
    env: { ROBOT_ID: "demo-robot", ROBOT_NAME: "Rover Alpha", AUTH_MODE: "none", DISCOVERY_TTL_MS: "1200" },
  })
  await expect(page.getByTestId("robot-status-demo-robot")).toHaveAttribute("data-online", "true", {
    timeout: 8000,
  })
  await expect(page.getByTestId("robot-row-demo-robot")).toHaveCount(1)
})

test("manual address auto-detection connects, saves profile, and renders the dashboard", async ({ page }) => {
  await openHome(page)
  await page.getByTestId("manual-address").fill("127.0.0.1:4401")
  await page.getByTestId("manual-connect").click()
  await expect(page.getByTestId("robot-switcher")).toContainText("Rover Alpha", { timeout: 12000 })
  await expect(page.getByTestId("robot-switcher")).toContainText("online")
  await expect(page.getByTestId("panels-logo")).toHaveAttribute("data-edition", "Demo Edition")
  await expect(page.getByTestId("panels-logo")).toContainText("Demo Edition")
  await expect(page.getByTestId("robot-switcher").locator("img.robot-icon")).toBeVisible()
  await expect(page.locator('[data-widget="demo-svelte"]')).toBeVisible()
  await expect(page.locator('[data-widget="demo-react"]')).toBeVisible()
  await expect(page.getByTestId("connection-navlet")).toContainText("Rover Alpha")

  const profile = await page.evaluate(() => JSON.parse(localStorage.getItem("panels-profiles") || "[]"))
  expect(profile).toHaveLength(1)
  expect(profile[0].id).toBe("demo-robot")
  expect(profile[0].transport).toBe("http")
  expect(profile[0].lastAddress).toBe("http://127.0.0.1:4401")
  expect(profile[0].authMode).toBe("none")
  expect(profile[0].icon).toMatch(/^(data:|http)/)

  const stats = await getStats(4401)
  expect(stats.requestCounts["/panels/v1/info"]).toBeGreaterThanOrEqual(2)
})

test("key auth: rejects missing/wrong key, accepts bearer key, persists across reload", async ({ page }) => {
  await openHome(page)
  await page.getByTestId("manual-address").fill("127.0.0.1:4403")
  await page.getByTestId("manual-connect").click()

  await expect(page.getByTestId("auth-modal")).toBeVisible()
  await expect(page.getByTestId("auth-key")).toBeVisible()

  await page.getByTestId("auth-key").fill("wrong-key")
  await page.getByTestId("auth-submit").click()
  // Modal stays open with an updated rejection message.
  await expect(page.getByTestId("auth-modal")).toBeVisible()
  await expect(page.getByTestId("auth-modal")).toContainText(/rejected|invalid/i, { timeout: 8000 })
  expect((await getStats(4403)).authFailures).toBeGreaterThanOrEqual(1)

  await page.getByTestId("auth-key").fill("secret-key")
  await page.getByTestId("auth-submit").click()
  await expect(page.getByTestId("auth-modal")).toHaveCount(0)
  await expect(page.locator('[data-widget="demo-svelte"]')).toBeVisible({ timeout: 12000 })
  await expect(page.locator('[data-widget="demo-svelte"]')).toContainText(/Battery\s*\d/, { timeout: 8000 })
  await expect(page.getByTestId("robot-switcher")).toContainText("Key Robot")

  // Credentials are persisted per robot profile.
  const profile = await page.evaluate(() =>
    JSON.parse(localStorage.getItem("panels-profiles") || "[]").find((p: any) => p.id === "key-robot"),
  )
  expect(profile.authMode).toBe("key")
  expect(profile.credentials.key).toBe("secret-key")

  // Reload reconnects automatically using the persisted key (no auth modal, no re-prompt).
  await page.reload()
  await expect(page.locator('[data-widget="demo-svelte"]')).toBeVisible({ timeout: 15000 })
  await expect(page.getByTestId("auth-modal")).toHaveCount(0)
  await expect(page.getByTestId("robot-switcher")).toContainText("Key Robot")
})

test("account auth: login form, wrong credentials, persistence, and clean 401 re-auth", async ({ page }) => {
  await openHome(page)
  await page.getByTestId("manual-address").fill("127.0.0.1:4404")
  await page.getByTestId("manual-connect").click()
  await expect(page.getByTestId("auth-modal")).toBeVisible()
  await expect(page.getByTestId("auth-username")).toBeVisible()

  await page.getByTestId("auth-username").fill("admin")
  await page.getByTestId("auth-password").fill("nope")
  await page.getByTestId("auth-submit").click()
  await expect(page.getByTestId("auth-error")).toContainText("Invalid credentials")

  await page.getByTestId("auth-password").fill("secret")
  await page.getByTestId("auth-submit").click()
  await expect(page.getByTestId("auth-modal")).toHaveCount(0)
  await expect(page.locator('[data-widget="demo-svelte"]')).toBeVisible({ timeout: 12000 })
  await expect(page.locator('[data-widget="demo-svelte"]')).toContainText(/Battery\s*\d/, { timeout: 8000 })
  await expect(page.getByTestId("robot-switcher")).toContainText("Account Robot")

  const stored = await page.evaluate(() =>
    JSON.parse(localStorage.getItem("panels-profiles") || "[]").find((p: any) => p.id === "account-robot"),
  )
  expect(stored.credentials.token).toMatch(/^[a-f0-9]+$/)

  await page.reload()
  await expect(page.locator('[data-widget="demo-svelte"]')).toBeVisible({ timeout: 15000 })
  await expect(page.getByTestId("auth-modal")).toHaveCount(0)

  // Expire the server session, then trigger an authenticated request: UI must prompt for re-login.
  await fetch("http://127.0.0.1:4404/panels/v1/_test/expire-tokens", { method: "POST" })
  await page.getByTestId("settings-button").click()
  await expect(page.getByTestId("settings-overlay")).toBeVisible()
  const labelInput = page.getByTestId("setting-label")
  await labelInput.fill("Trigger 401")
  await labelInput.blur()
  await expect(page.getByTestId("auth-modal")).toBeVisible({ timeout: 8000 })
  await expect(page.getByTestId("auth-username")).toBeVisible()

  await page.getByTestId("auth-username").fill("admin")
  await page.getByTestId("auth-password").fill("secret")
  await page.getByTestId("auth-submit").click()
  await expect(page.getByTestId("auth-modal")).toHaveCount(0, { timeout: 12000 })
  await expect(page.locator('[data-widget="demo-svelte"]')).toBeVisible({ timeout: 12000 })

  // After re-auth, authenticated requests work again (settings PATCH succeeds with the new token).
  const labelInput2 = page.getByTestId("setting-label")
  await labelInput2.fill("After Reauth")
  await labelInput2.blur()
  await expect
    .poll(async () => {
      const token = await page.evaluate(
        () =>
          JSON.parse(localStorage.getItem("panels-profiles") || "[]").find((p: any) => p.id === "account-robot")
            ?.credentials?.token,
      )
      const res = await fetch("http://127.0.0.1:4404/panels/v1/settings", {
        headers: { authorization: `Bearer ${token}` },
      })
      return (await res.json()).label
    })
    .toBe("After Reauth")
  const stats = await getStats(4404)
  expect(stats.logins).toBeGreaterThanOrEqual(2)
  await sleep(100)
})

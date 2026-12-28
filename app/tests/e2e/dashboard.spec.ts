import { test, expect } from "@playwright/test"
import { startRobot, getStats, resetStats, bumpAssets, sleep, openHome, type RunningRobot } from "./helpers"

test.describe.configure({ mode: "serial" })

let demo: RunningRobot
let mcu: RunningRobot

async function connectManual(page: import("@playwright/test").Page, address: string) {
  await openHome(page)
  await page.getByTestId("manual-address").fill(address)
  await page.getByTestId("manual-connect").click()
  await expect(page.getByTestId("robot-switcher")).toContainText("online", { timeout: 12000 })
}

async function dragWidgetDown(page: import("@playwright/test").Page, innerSelector: string, pixels = 150) {
  const group = page.locator(`[data-widget-group]:has(${innerSelector})`)
  const handle = group.locator("[data-drag-handle]")
  const box = await handle.boundingBox()
  if (!box) throw new Error("drag handle has no bounding box")
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width / 2 + 4, box.y + box.height / 2 + pixels, { steps: 8 })
  await page.mouse.up()
  await expect(group).not.toHaveAttribute("data-widget-y", "0")
}

test.beforeAll(async () => {
  demo = await startRobot({
    kind: "demo",
    port: 4411,
    env: { ROBOT_ID: "demo-robot", ROBOT_NAME: "Rover Alpha", AUTH_MODE: "none", BROADCAST: "1", DISCOVERY_TTL_MS: "2000" },
  })
  mcu = await startRobot({
    kind: "mcu",
    port: 4412,
    env: { BROADCAST: "1", DISCOVERY_TTL_MS: "2000" },
  })
})

test.afterAll(async () => {
  await Promise.all([demo?.stop(), mcu?.stop()])
})

test("multi-robot switching swaps UI cleanly, isolates layouts, and unsubscribes old robot", async ({ page }) => {
  await connectManual(page, "127.0.0.1:4411")
  await expect(page.getByTestId("panels-logo")).toHaveAttribute("data-edition", "Demo Edition")
  await expect(page.locator('[data-widget="demo-svelte"]')).toBeVisible({ timeout: 12000 })
  await expect(page.locator('[data-widget="demo-react"]')).toBeVisible()
  await expect(page.locator("[data-navlet='demo-navlet']")).toBeVisible()
  await expect(page.locator('[data-widget="demo-svelte"]')).toContainText("build v", { timeout: 8000 })
  await expect(page.locator('[data-topic="telemetry"]').first()).toContainText("%", { timeout: 8000 })

  // Move the demo widget and ensure the per-robot layout is persisted under layout:demo-robot.
  await dragWidgetDown(page, '[data-widget="demo-svelte"]')
  const demoY = await page
    .locator('[data-widget-group]:has([data-widget="demo-svelte"])')
    .getAttribute("data-widget-y")
  expect(Number(demoY)).toBeGreaterThan(0)
  const demoLayoutRaw = await page.evaluate(() => localStorage.getItem("layout:demo-robot"))
  expect(demoLayoutRaw).toBeTruthy()
  expect(await page.evaluate(() => localStorage.getItem("layout:mcu-robot"))).toBeNull()

  // Switch to the MCU robot via the topbar robot picker.
  await page.getByTestId("robot-switcher").click()
  await page.getByTestId("robot-connect-mcu-robot").click()
  await expect(page.getByTestId("telemetry-widget").first()).toBeVisible({ timeout: 12000 })
  await expect(page.getByTestId("robot-switcher")).toContainText("Pico Sensor Node")
  await expect(page.getByTestId("panels-logo")).toHaveAttribute("data-edition", "MCU Edition")
  await expect(page.locator('[data-widget="demo-svelte"]')).toHaveCount(0)
  await expect(page.locator('[data-widget="demo-react"]')).toHaveCount(0)
  await expect(page.locator("[data-navlet='demo-navlet']")).toHaveCount(0)

  // Zero-JS declarative widgets and built-in navlets are rendered from the manifest.
  await expect(page.getByTestId("telemetry-widget").first()).toContainText("°C", { timeout: 8000 })
  await expect(page.getByTestId("plot-widget")).toBeVisible()
  await expect(page.getByTestId("controls-widget")).toBeVisible()
  await expect(page.getByTestId("joystick-widget")).toBeVisible()
  await expect(page.getByTestId("badge-navlet")).toContainText("V", { timeout: 8000 })
  await expect(page.getByTestId("connection-navlet")).toContainText("online")

  // MCU layout starts independently from the demo robot's moved layout.
  const mcuGroup = page.locator('[data-widget-group]:has([data-testid="telemetry-widget"])')
  await expect(mcuGroup).toHaveAttribute("data-widget-y", "0")
  await dragWidgetDown(page, '[data-testid="telemetry-widget"]')
  expect(await page.evaluate(() => localStorage.getItem("layout:mcu-robot"))).toBeTruthy()

  // Controls publish commands over HTTP (no batching, no WS).
  await page.getByTestId("control-button-0").click()
  await expect
    .poll(async () => (await getStats(4412)).lastCommand?.topic)
    .toBe("command")
  expect((await getStats(4412)).lastCommand.payload).toEqual({ led: "toggle" })

  // Virtual joystick publishes drive vectors.
  const pad = page.getByTestId("joystick-pad")
  const padBox = await pad.boundingBox()
  expect(padBox).toBeTruthy()
  await page.mouse.move(padBox!.x + padBox!.width / 2, padBox!.y + padBox!.height / 2)
  await page.mouse.down()
  await page.mouse.move(padBox!.x + padBox!.width * 0.8, padBox!.y + padBox!.height * 0.2, { steps: 4 })
  await page.mouse.up()
  await expect.poll(async () => (await getStats(4412)).lastCommand?.topic).toBe("drive")

  // MCU schema-driven settings + action endpoint.
  await page.getByTestId("settings-button").click()
  await expect(page.getByTestId("settings-overlay")).toBeVisible()
  await expect(page.getByTestId("setting-sampleRate")).toBeVisible()
  await page.getByTestId("setting-nodeName").fill("Pico-E2E")
  await page.getByTestId("setting-nodeName").blur()
  await expect
    .poll(async () => (await (await fetch("http://127.0.0.1:4412/panels/v1/settings")).json()).nodeName)
    .toBe("Pico-E2E")
  await page.getByTestId("setting-reboot").click()
  await expect.poll(async () => (await getStats(4412)).actions ?? 0).toBe(1)
  await page.keyboard.press("Escape")
  await expect(page.getByTestId("settings-overlay")).toHaveCount(0)

  // The old robot's WS client and subscriptions are fully torn down.
  await expect
    .poll(async () => {
      const s = await getStats(4411)
      return { ws: s.wsClientsOpen, subs: s.subscriptions, topics: s.activeTopics }
    })
    .toEqual({ ws: 0, subs: 0, topics: [] })

  // Polling fallback is throttled/stopped for the disconnected MCU robot, and
  // the concurrency budget was never exceeded.
  const mcuStats = await getStats(4412)
  expect(mcuStats.batchAttempts).toBe(0)
  expect(mcuStats.concurrencyViolations).toBe(0)
  expect(mcuStats.httpPeak).toBeLessThanOrEqual(2)
  expect(mcuStats.pollTopics.sensors).toBeGreaterThan(0)

  // Switch back to demo: previous layout + custom widgets restore, MCU polling stops.
  await page.getByTestId("robot-switcher").click()
  await page.getByTestId("robot-connect-demo-robot").click()
  await expect(page.locator('[data-widget="demo-svelte"]')).toBeVisible({ timeout: 12000 })
  await expect(page.getByTestId("robot-switcher")).toContainText("Rover Alpha")
  await expect(page.getByTestId("panels-logo")).toHaveAttribute("data-edition", "Demo Edition")
  await expect(
    page.locator('[data-widget-group]:has([data-widget="demo-svelte"])'),
  ).toHaveAttribute("data-widget-y", demoY!)
  const mcuPollsAfterSwitch = (await getStats(4412)).pollRequests
  await sleep(700)
  expect((await getStats(4412)).pollRequests).toBe(mcuPollsAfterSwitch)
})

test("hot reload remounts widgets, preserves layout, and downloads only changed assets; cache hit downloads zero", async ({ page }) => {
  await connectManual(page, "127.0.0.1:4411")
  const svelteWidget = page.locator('[data-widget="demo-svelte"]')
  await expect(svelteWidget).toBeVisible({ timeout: 12000 })
  await expect(svelteWidget).toContainText("build v")
  await dragWidgetDown(page, '[data-widget="demo-svelte"]')
  const movedY = await page
    .locator('[data-widget-group]:has([data-widget="demo-svelte"])')
    .getAttribute("data-widget-y")
  const beforeTag = await svelteWidget.getAttribute("data-build-tag")
  expect(beforeTag).toMatch(/^v\d+$/)

  await resetStats(4411)
  const bumped = await bumpAssets(4411)
  expect(bumped.assetsVersion).not.toBe(beforeTag)

  // Widgets remount in place with the new bundle without a page reload.
  await expect(svelteWidget).not.toHaveAttribute("data-build-tag", beforeTag!, { timeout: 12000 })
  const afterTag = await svelteWidget.getAttribute("data-build-tag")
  expect(afterTag).not.toBe(beforeTag)
  await expect(page.locator('[data-widget="demo-react"]')).toHaveAttribute("data-build-tag", afterTag!)
  await expect(
    page.locator('[data-widget-group]:has([data-widget="demo-svelte"])'),
  ).toHaveAttribute("data-widget-y", movedY!)
  await expect(svelteWidget).toContainText("Battery", { timeout: 8000 })
  await expect(svelteWidget).not.toContainText("Battery\n—", { timeout: 8000 })

  await expect
    .poll(async () => {
      const s = await getStats(4411)
      return {
        downloads: s.assetDownloads,
        svelte: s.requestCounts["/panels/v1/assets/svelte-widget.js"] ?? 0,
        react: s.requestCounts["/panels/v1/assets/react-widget.js"] ?? 0,
        icon: s.requestCounts["/panels/v1/assets/icon.svg"] ?? 0,
        css: s.requestCounts["/panels/v1/assets/demo-theme.css"] ?? 0,
        bundleCss: s.requestCounts["/panels/v1/assets/panels-demo-robot.css"] ?? 0,
      }
    })
    .toEqual({ downloads: 2, svelte: 1, react: 1, icon: 0, css: 0, bundleCss: 0 })

  // Reload in the same browser context: same assetsVersion hits the on-disk cache with zero downloads.
  await resetStats(4411)
  await page.reload()
  await expect(page.locator('[data-widget="demo-svelte"]')).toBeVisible({ timeout: 15000 })
  await expect(page.locator('[data-widget="demo-svelte"]')).toHaveAttribute("data-build-tag", afterTag!)
  await expect(page.getByTestId("robot-switcher")).toContainText("online")
  await expect
    .poll(async () => {
      const s = await getStats(4411)
      return {
        downloads: s.assetDownloads,
        svelte: s.requestCounts["/panels/v1/assets/svelte-widget.js"] ?? 0,
        react: s.requestCounts["/panels/v1/assets/react-widget.js"] ?? 0,
      }
    })
    .toEqual({ downloads: 0, svelte: 0, react: 0 })
})

test("batched deduplication, visibility streaming, latency mode sync, schema settings, and themes", async ({ page }) => {
  await resetStats(4411)
  await connectManual(page, "127.0.0.1:4411")
  await expect(page.locator('[data-widget="demo-svelte"]')).toBeVisible({ timeout: 12000 })
  await expect(page.getByTestId("telemetry-widget")).toHaveCount(2)

  // Two KPI widgets request the same endpoint; the batcher deduplicates them into 1 request.
  await expect
    .poll(async () => (await getStats(4411)).batchCalls, { timeout: 8000 })
    .toBe(1)
  const batchStats = await getStats(4411)
  expect(batchStats.batchSubrequestCount).toBe(1)
  expect(batchStats.batchPaths).toEqual([["/panels/v1/status"]])

  // Initial client.context includes active topics and visible widgets.
  await expect
    .poll(async () => (await getStats(4411)).clientContexts?.[0]?.activeTopics ?? [])
    .toEqual(expect.arrayContaining(["telemetry", "panels.logs"]))
  const initialContext = (await getStats(4411)).clientContexts[0]
  expect(initialContext.visibleWidgets).toEqual(
    expect.arrayContaining(["demo-svelte", "demo-react", "demo-status", "demo-logs"]),
  )

  // Switching workspace hides off-workspace widgets -> unsubscribes panels.logs and updates client.context.
  await page.getByRole("button", { name: "Go to workspace 2", exact: true }).click()
  await expect
    .poll(async () => {
      const s = await getStats(4411)
      const ctx = s.clientContexts?.[0]
      return {
        activeTopics: [...(ctx?.activeTopics ?? [])].sort(),
        hasLogs: ctx?.activeTopics?.includes("panels.logs") ?? false,
        hasWidget: ctx?.visibleWidgets?.includes("demo-logs") ?? false,
        subs: s.subscriptions,
      }
    })
    .toEqual({ activeTopics: ["telemetry"], hasLogs: false, hasWidget: false, subs: 1 })

  // Returning to workspace 1 restores subscriptions/visibility (WS unsubscribe actually happened).
  await page.getByRole("button", { name: "Go to workspace 1", exact: true }).click()
  await expect
    .poll(async () => {
      const s = await getStats(4411)
      return { topics: s.clientContexts?.[0]?.activeTopics ?? [], subs: s.subscriptions }
    })
    .toEqual({ topics: expect.arrayContaining(["telemetry", "panels.logs"]), subs: 2 })

  // Robot WS push notification appears in the notification history.
  await fetch("http://127.0.0.1:4411/panels/v1/_test/notification", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "Robot says hi", level: "warning" }),
  })
  await page.getByTestId("notifications-button").click()
  await expect(page.getByRole("dialog", { name: "Notifications" })).toContainText("Robot says hi")
  await page.locator(".notifications-modal .close").click()

  // Global latency mode + overrides are pushed immediately through client.context.
  await page.getByTestId("settings-button").click()
  await expect(page.getByTestId("settings-overlay")).toBeVisible()
  await page.getByTestId("latency-balanced").click()
  await expect
    .poll(async () => (await getStats(4411)).clientContexts?.[0]?.latencyMode)
    .toBe("balanced")
  await page.getByTestId("latency-minimal").click()
  await expect
    .poll(async () => (await getStats(4411)).clientContexts?.[0]?.latencyMode)
    .toBe("minimal")
  await page.getByTestId("override-max-hz").fill("12")
  await page.getByTestId("override-max-hz").blur()
  await expect
    .poll(async () => (await getStats(4411)).clientContexts?.[0]?.overrides?.maxTelemetryHz)
    .toBe(12)

  // Schema-driven robot settings populate the overlay and PATCH the robot.
  await expect(page.getByTestId("setting-enabled")).toBeVisible()
  await expect(page.getByTestId("setting-maxSpeed")).toBeVisible()
  await expect(page.getByTestId("setting-playbackRate")).toBeVisible()
  await expect(page.getByTestId("setting-mode")).toBeVisible()
  await expect(page.getByTestId("setting-label")).toBeVisible()
  await expect(page.getByTestId("setting-calibrate")).toBeVisible()

  await page.getByTestId("setting-label").fill("E2E Rover")
  await page.getByTestId("setting-label").blur()
  await expect
    .poll(async () => (await (await fetch("http://127.0.0.1:4411/panels/v1/settings")).json()).label)
    .toBe("E2E Rover")

  await page.getByTestId("setting-mode").selectOption("manual")
  await expect
    .poll(async () => (await (await fetch("http://127.0.0.1:4411/panels/v1/settings")).json()).mode)
    .toBe("manual")

  await page.getByTestId("setting-enabled").uncheck()
  await expect
    .poll(async () => (await (await fetch("http://127.0.0.1:4411/panels/v1/settings")).json()).enabled)
    .toBe(false)

  const actionsBefore = (await getStats(4411)).actions
  await page.getByTestId("setting-calibrate").click()
  await expect
    .poll(async () => (await getStats(4411)).actions)
    .toBe(actionsBefore + 1)

  // All 8 themes are available and apply immediately + persist.
  for (const theme of ["graphite", "midnight", "forest", "oxblood", "violet", "ocean", "copper", "contrast"]) {
    await expect(page.getByTestId(`theme-${theme}`)).toBeVisible()
  }
  await page.getByTestId("theme-midnight").click()
  await expect(page.locator("html")).toHaveAttribute("data-theme", "midnight")
  await page.getByTestId("theme-contrast").click()
  await expect(page.locator("html")).toHaveAttribute("data-theme", "contrast")
  expect(await page.evaluate(() => localStorage.getItem("panels-theme"))).toBe("contrast")
  await page.keyboard.press("Escape")
  await expect(page.getByTestId("settings-overlay")).toHaveCount(0)
})

test("offline cached dashboard viewing and clean reconnect", async ({ page }) => {
  let offlineRobot = await startRobot({
    kind: "demo",
    port: 4413,
    env: {
      ROBOT_ID: "offline-bot",
      ROBOT_NAME: "Offline Rover",
      AUTH_MODE: "none",
      BROADCAST: "0",
    },
  })
  try {
    await connectManual(page, "127.0.0.1:4413")
    const widget = page.locator('[data-widget="demo-svelte"]')
    await expect(widget).toBeVisible({ timeout: 12000 })
    const cachedTag = await widget.getAttribute("data-build-tag")
    expect(cachedTag).toMatch(/^v\d+$/)

    // Stop the robot, reload: the app should render the cached dashboard with an offline banner.
    await offlineRobot.stop()
    await page.reload()
    await expect(page.getByTestId("offline-banner")).toBeVisible({ timeout: 15000 })
    await expect(page.getByTestId("offline-banner")).toContainText("Offline Rover")
    await expect(page.getByTestId("panels-logo")).toHaveAttribute("data-edition", "Demo Edition")
    await expect(page.locator('[data-widget="demo-svelte"]')).toBeVisible()
    await expect(page.locator('[data-widget="demo-svelte"]')).toHaveAttribute("data-build-tag", cachedTag!)
    await expect(page.getByTestId("connection-status")).toContainText("offline")
    await expect(page.getByTestId("connection-navlet")).toContainText("offline")

    // The saved robot row in the switcher offers direct offline viewing.
    await page.getByTestId("robot-switcher").click()
    await expect(page.getByTestId("robot-open-offline-offline-bot")).toBeVisible()
    await page.getByTestId("robot-open-offline-offline-bot").click()
    await expect(page.getByTestId("offline-banner")).toBeVisible({ timeout: 8000 })

    // Restart the robot and reconnect cleanly without a page reload.
    offlineRobot = await startRobot({
      kind: "demo",
      port: 4413,
      env: {
        ROBOT_ID: "offline-bot",
        ROBOT_NAME: "Offline Rover",
        AUTH_MODE: "none",
        BROADCAST: "0",
      },
    })
    await page.getByTestId("offline-reconnect").click()
    await expect(page.getByTestId("offline-banner")).toHaveCount(0, { timeout: 15000 })
    await expect(page.getByTestId("connection-status")).toContainText("online", { timeout: 15000 })
    await expect(page.locator('[data-widget="demo-svelte"]')).toContainText(/Events\s*[1-9]/, {
      timeout: 10000,
    })
    await expect(page.getByTestId("connection-navlet")).toContainText("online")
  } finally {
    await offlineRobot.stop()
  }
})

test("built-in Gamepad widget normalizes Gamepad and Switch input", async ({ page }) => {
  await page.addInitScript(() => {
    const fakePad = {
      id: "Mock Pad",
      connected: true,
      axes: [0.5, 0, 0, 0],
      buttons: Array.from({ length: 17 }, (_, i) => ({
        pressed: i === 0 || i === 4,
        value: i === 0 || i === 4 ? 1 : 0,
      })),
    }
    Object.defineProperty(navigator, "getGamepads", {
      configurable: true,
      value: () => [fakePad],
    })
  })
  await connectManual(page, "127.0.0.1:4411")
  await expect(page.locator('[data-widget="demo-svelte"]')).toBeVisible({ timeout: 12000 })

  // Add the built-in Gamepad widget from the widget picker.
  await page.locator('[aria-label="Add widget"]').first().click()
  await page.locator(".panel").getByText("Gamepad", { exact: true }).click()
  const gamepad = page.getByTestId("gamepad-widget")
  await expect(gamepad).toBeVisible()
  await expect(page.getByTestId("gamepad-status")).toContainText("Connected · gamepad")
  await expect(page.getByTestId("gamepad-id")).toContainText("Mock Pad")
  await expect(page.getByTestId("gamepad-buttons")).toContainText("A")
  await expect(page.getByTestId("gamepad-buttons")).toContainText("LB")

  // Feed a native Switch snapshot through the unified input bridge.
  await page.evaluate(() => {
    window.dispatchEvent(
      new CustomEvent("panels-switch-input", {
        detail: {
          deviceName: "Switch Pro Controller",
          snapshot: {
            buttons: { pressed: ["A", "ZL"] },
            axes: { leftX: 1, leftY: 0, r2: 0.5 },
            timestamp: Date.now(),
          },
        },
      }),
    )
  })
  await expect(page.getByTestId("gamepad-status")).toContainText("Connected · switch")
  await expect(page.getByTestId("gamepad-id")).toContainText("Switch Pro Controller")
  await expect(page.getByTestId("gamepad-buttons")).toContainText("LT")

  // Switch snapshots go stale and the poller returns to the Gamepad source.
  await expect(page.getByTestId("gamepad-status")).toContainText("Connected · gamepad", { timeout: 5000 })
})

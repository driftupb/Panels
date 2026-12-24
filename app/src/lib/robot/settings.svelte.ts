import type { SettingValue } from "@panels/sdk"

class RobotSettingsStore {
  values = $state<Record<string, SettingValue>>({})
  schema = $state<import("@panels/sdk").SettingsSchema | undefined>(undefined)
  loading = $state(false)
  saving = $state<string | null>(null)
  lastAction = $state<string | null>(null)
  private generation = 0
  private listeners = new Set<(values: Record<string, SettingValue>) => void>()
  private setter: ((key: string, value: SettingValue) => Promise<void>) | null = null
  private actionRunner: ((key: string) => Promise<unknown>) | null = null

  configure(
    schema: import("@panels/sdk").SettingsSchema | undefined,
    values: Record<string, SettingValue>,
    setter: (key: string, value: SettingValue) => Promise<void>,
    actionRunner: (key: string) => Promise<unknown>,
  ) {
    this.generation += 1
    this.schema = schema
    this.values = { ...values }
    this.setter = setter
    this.actionRunner = actionRunner
    this.notify()
  }

  clear() {
    this.generation += 1
    this.schema = undefined
    this.values = {}
    this.setter = null
    this.actionRunner = null
    this.lastAction = null
    this.notify()
  }

  subscribe(handler: (values: Record<string, SettingValue>) => void) {
    this.listeners.add(handler)
    return () => this.listeners.delete(handler)
  }

  private notify() {
    const snapshot = { ...this.values }
    for (const listener of [...this.listeners]) {
      try {
        listener(snapshot)
      } catch {
        // listener failures must not break settings updates
      }
    }
  }

  get<T = SettingValue>(key: string): T | undefined {
    return this.values[key] as T | undefined
  }

  all(): Record<string, SettingValue> {
    return { ...this.values }
  }

  replace(values: Record<string, SettingValue>) {
    this.values = { ...this.values, ...values }
    this.notify()
  }

  async loadFrom(getter: () => Promise<Record<string, SettingValue>>) {
    this.loading = true
    try {
      const values = await getter()
      if (values && typeof values === "object") {
        this.values = { ...values }
        this.notify()
      }
    } finally {
      this.loading = false
    }
  }

  async set(key: string, value: SettingValue) {
    const setter = this.setter
    if (!setter) return
    const generation = this.generation
    this.saving = key
    try {
      await setter(key, value)
      if (generation !== this.generation) return
      this.values[key] = value
      this.notify()
    } finally {
      if (generation === this.generation) this.saving = null
    }
  }

  async performAction(key: string) {
    const runner = this.actionRunner
    if (!runner) return
    const generation = this.generation
    this.saving = key
    try {
      const result = await runner(key)
      if (generation === this.generation) this.lastAction = `${key}: ${JSON.stringify(result)}`
      return result
    } finally {
      if (generation === this.generation) this.saving = null
    }
  }
}

export const robotSettings = new RobotSettingsStore()

import type { SettingValue, SettingsSchema } from "@panels/sdk"

/** Build initial robot settings values from a schema's defaults. */
export function defaultSettingsFromSchema(
  schema: SettingsSchema | undefined,
): Record<string, SettingValue> {
  const values: Record<string, SettingValue> = {}
  if (!schema) return values
  for (const section of schema.sections) {
    for (const field of section.fields) {
      if (field.type === "action") continue
      if (field.default !== undefined && field.default !== null) {
        values[field.key] = field.default as SettingValue
      } else if (field.type === "boolean") values[field.key] = false
      else if (field.type === "number" || field.type === "range") {
        values[field.key] = Number(field.min ?? 0)
      } else if (field.type === "select" && field.options?.length) {
        values[field.key] = field.options[0].value
      } else if (field.type === "string") values[field.key] = ""
    }
  }
  return values
}

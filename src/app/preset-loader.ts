import { readFile } from 'node:fs/promises'
import { parse } from 'yaml'
import type { PluginRef, PresetDefinition } from '../core/preset/index.ts'

/** Default preset file, relative to the process working directory. */
export const DEFAULT_PRESET_FILE = 'src/core/preset/standard.yml'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requiredString(value: unknown, field: string, index: number): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`preset plugin[${index}].${field} must be a non-empty string`)
  }
  return value.trim()
}

/** Parse a preset YAML document into the Core preset vocabulary. */
export function parsePreset(text: string): PresetDefinition {
  const raw: unknown = parse(text)
  if (!isRecord(raw)) throw new Error('preset must be a YAML object')

  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  if (id.length === 0) throw new Error('preset.id must be a non-empty string')
  if (!Array.isArray(raw.plugins)) {
    throw new Error(`preset ${id}: plugins must be an array`)
  }

  const ids = new Set<string>()
  const plugins: PluginRef[] = raw.plugins.map((entry, index) => {
    if (!isRecord(entry)) {
      throw new Error(`preset ${id}: plugin[${index}] must be an object`)
    }

    const pluginId = requiredString(entry.id, 'id', index)
    if (ids.has(pluginId)) {
      throw new Error(`preset ${id}: duplicate plugin id "${pluginId}"`)
    }
    ids.add(pluginId)

    const name = requiredString(entry.name, 'name', index)
    if (entry.disabled !== undefined && typeof entry.disabled !== 'boolean') {
      throw new Error(`preset ${id}: plugin[${index}].disabled must be a boolean`)
    }

    return {
      id: pluginId,
      name,
      ...(entry.config === undefined ? {} : { config: entry.config }),
      ...(entry.disabled === true ? { disabled: true } : {}),
    }
  })

  return { id, plugins }
}

/** Load and validate one preset YAML file. */
export async function loadPresetFile(
  path = process.env.PRESET_FILE?.trim() || DEFAULT_PRESET_FILE,
): Promise<PresetDefinition> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    throw new Error(`failed to read preset "${path}": ${(error as Error).message}`)
  }
  return parsePreset(text)
}

import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import type { PluginRef, PresetDefinition } from '../core/preset/index.ts'

/**
 * Directory of this module: `src/app` from source, `lib/app` after build.
 *
 * A relative `name` in the preset is resolved from here, not from the YAML
 * file, so plugins can live in the same tree as the host in both modes.
 */
const HOST_APP_DIR = fileURLToPath(new URL('.', import.meta.url))

/**
 * Default preset file.
 *
 * Resolved from this module rather than the working directory, so the same
 * default works when the CLI is started from another directory.
 */
export const DEFAULT_PRESET_FILE = presetSourcePath('src/core/preset/standard.yml')

/**
 * Resolve a preset file under the repo's `src/` tree.
 *
 * `tsc` does not copy YAML into `lib/`, so presets are always read from the
 * source tree. HOST_APP_DIR is `<repo>/src/app` or `<repo>/lib/app`, so two
 * levels up is the repo root in both cases.
 */
function presetSourcePath(relative: string): string {
  return resolve(HOST_APP_DIR, '../..', relative)
}

/** Preset used by Harness Bench mode; it belongs to the app, not core. */
export const BENCH_PRESET_FILE = presetSourcePath('src/app/presets/bench.yml')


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

/** A relative plugin path, distinguished from a built-in resolver key. */
export function isPathRef(name: string): boolean {
  return name.startsWith('./') || name.startsWith('../')
}

/**
 * Resolve a relative plugin `name` to an absolute module specifier.
 *
 * Relative paths are resolved from the host's `app` directory, so the same
 * preset works when running from source (`tsx`) and from the build (`node`).
 */
export function resolvePresetPath(name: string): string {
  return resolve(HOST_APP_DIR, name)
}

// 来源：deepseek-ai/deepseek-harness packages/core/session/src/surface.ts
// 版本：dsh-v0.2.2-rc.1；许可证：MIT
// 按上游实现复制；本项目适配仅限 import 路径。

/**
 * Surface layer on top of the session event log: an ordered view of events
 * that produce LLM messages. The append-only log remains the source of truth.
 *
 * Browser-safe: web clients consume this subpath export, so it must stay free
 * of `node:` imports (they break the vite bundle).
 *
 * @module @deepseek-ai/dsh-session/surface
 */

import type { Message } from '../llm/index.ts'
import { SessionLogOffset, SessionSeq } from './types.ts'
import { KNOWN_SESSION_EVENT_TYPES } from './known-event-types.ts'
import type {
  SessionEvent,
  SessionSeqCursor,
  SurfaceOp,
} from './types.ts'

/** Runtime counterpart of the message-producing event union. */
const SURFACE_EVENT_TYPES = new Set<string>([
  'system/message',
  'user/message',
  'assistant/message',
  'tool/result',
])

/**
 * Whether an event type can join the model-visible surface.
 * @param type - event type to test.
 * @returns true for one of the message-producing event types.
 */
export function isSurfaceEligibleType(type: string): boolean {
  return SURFACE_EVENT_TYPES.has(type)
}

/**
 * Project a single event into the LLM message it derives to, or null when it
 * produces none — a non-surface event (attempt, boundary, log-only record) or an
 * empty-content system or assistant message. Messages are immutable and
 * unchanged content retains its durable identity.
 * @param event - the event to project.
 * @returns the derived message, or null when the event produces none.
 */
export function deriveEventMessage(event: SessionEvent): Message | null {
  // Intentionally non-exhaustive: only message-producing events derive
  // history; turn/step boundaries, failed attempts, and errors are trace/replay
  // data.
  switch (event.type) {
    // Ordinary prompts and injected context retain producer-owned framing.
    // See Derived history in packages/core/session/README.md.
    case 'user/message': {
      return event.data
    }
    // Empty system nodes retain their surface positions without adding wire
    // messages. An empty assistant event hosts a max-tokens step's usage and
    // must not inject a content-less turn into the provider transcript.
    case 'system/message':
    case 'assistant/message': {
      if (event.data.message.content.length === 0) return null
      return event.data.message
    }
    case 'tool/result': {
      return event.data.message
    }
    default:
      // A non-surface event (boundary, attempt, log-only record) projects to
      // no message. Merge-extensible union: no assertNever here.
      return null
  }
}

/** Whether a payload field is a JSON object rather than an array or scalar. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Reject contradictory tool failure metadata.
 * This does not validate complete event payloads.
 * @param event - event whose locally related payload fields are inspected.
 * @param subject - event location to include in validation errors.
 * @throws when tool failure metadata is contradictory.
 */
export function validateSessionEventData(
  event: Pick<SessionEvent, 'type' | 'data'>,
  subject: string,
): void {
  if (event.type !== 'tool/result') return
  const data: unknown = event.data
  if (!isRecord(data)) throw new Error(`${subject} data must be an object`)
  if (data['error'] === undefined) return
  const message = data['message']
  if (!isRecord(message) || message['isError'] !== true) {
    throw new Error(`${subject} error requires message.isError === true`)
  }
}

/** Readonly live projection of the message-producing session events. */
export interface SessionSurface {
  /** Current surface event sequences in model-visible order. */
  readonly nodes: readonly SessionSeq[]
}

/** Mutable state shared by incremental folds. */
interface SurfaceFoldState {
  nodes: SessionSeq[]
}

/** One validated surface transition that has not mutated fold state yet. */
type SurfacePlan = { kind: 'append'; seq: SessionSeq }

/** Create an empty surface fold state. */
function createFoldState(): SurfaceFoldState {
  return { nodes: [] }
}

/** Validate event-local surface eligibility and return its operation. */
function surfaceOpOf(event: SessionEvent): SurfaceOp | undefined {
  const raw: { surfaceOp?: unknown } = event
  if (!isSurfaceEligibleType(event.type)) {
    // Unknown ignorable records retain opaque metadata without affecting history.
    if (!KNOWN_SESSION_EVENT_TYPES.has(event.type) && event.ignorable === true) return
    if (raw.surfaceOp !== undefined) {
      throw new Error(`session event "${event.type}" is not surface-eligible and cannot carry surfaceOp`)
    }
    return
  }
  if (raw.surfaceOp !== 'append') {
    throw new Error(`session event "${event.type}" carries an invalid surfaceOp`)
  }
  return 'append'
}

/**
 * Validate one event's surface metadata without checking membership in a log or surface.
 * @param event - event whose marker is inspected.
 * Unknown ignorable records retain opaque metadata and never change the surface.
 * @returns the validated append operation, or undefined for a log-only or unknown ignorable event.
 * @throws when metadata violates event-local eligibility or marker rules.
 */
export function validateSurfaceMetadata(event: SessionEvent): SurfaceOp | undefined {
  return surfaceOpOf(event)
}

/** Validate one event at its replay boundary and prepare its fold transition. */
function planSurfaceEvent(
  event: SessionEvent,
  expectedSeq: SessionSeq,
): SurfacePlan | undefined {
  if (event.seq !== expectedSeq) {
    throw new Error(`session event seq ${event.seq} is not contiguous; expected ${expectedSeq}`)
  }
  const surfaceOp = validateSurfaceMetadata(event)
  if (surfaceOp === undefined) return
  return { kind: 'append', seq: event.seq }
}

/** Apply one event to the append-only surface. */
function applySurfaceEvent(
  state: SurfaceFoldState,
  event: SessionEvent,
  expectedSeq: SessionSeq,
): void {
  applySurfacePlan(state, planSurfaceEvent(event, expectedSeq))
}

/** Commit one previously validated surface transition. */
function applySurfacePlan(
  state: SurfaceFoldState,
  plan: SurfacePlan | undefined,
): void {
  if (plan?.kind === 'append') state.nodes.push(plan.seq)
}

/** Incremental ordered surface view and append-boundary validator. */
export class SurfaceManager implements SessionSurface {
  private _state = createFoldState()
  /** Last processed absolute seq. */
  private _lastProcessedSeq: SessionSeqCursor
  /** Candidate already validated by `validateNext`, pending exact log admission. */
  private _pendingPlan: { event: SessionEvent; expectedSeq: SessionSeq; plan: SurfacePlan | undefined } | undefined

  /**
   * @param log - Contiguous complete log or loaded event window.
   * @param baseSeq - Absolute sequence of the window's first event.
   */
  constructor(
    private log: readonly SessionEvent[],
    private readonly baseSeq: SessionLogOffset = SessionLogOffset(0),
  ) {
    this._lastProcessedSeq = baseSeq === 0 ? -1 : SessionSeq(baseSeq - 1)
  }

  /**
   * Validate the next candidate without mutating the committed surface.
   * @param event - candidate event that has not entered the log yet.
   */
  validateNext(event: SessionEvent): void {
    if (this._lastProcessedSeq < this.baseSeq + this.log.length - 1) this._processDelta()
    const expectedSeq = SessionSeq(this.baseSeq + this.log.length)
    this._pendingPlan = {
      event,
      expectedSeq,
      plan: planSurfaceEvent(event, expectedSeq),
    }
  }

  /**
   * Project one message.
   * @param event - message-producing or log-only event.
   * @returns its immutable message, or null when it produces none.
   */
  deriveEventMessage(event: SessionEvent): Message | null {
    if (this._lastProcessedSeq < this.baseSeq + this.log.length - 1) this._processDelta()
    return deriveEventMessage(event)
  }

  /** Surface event sequences in model-visible order. */
  get nodes(): readonly SessionSeq[] {
    if (this._lastProcessedSeq < this.baseSeq + this.log.length - 1) this._processDelta()
    return this._state.nodes
  }

  /** Fold events appended since the previous access. */
  private _processDelta(): void {
    const tailSeq = this.baseSeq + this.log.length - 1
    for (let seq = this._lastProcessedSeq + 1; seq <= tailSeq; seq++) {
      const index = seq - this.baseSeq
      // oxlint-disable-next-line typescript/no-non-null-assertion -- bounded by the loop condition
      const event = this.log[index]!
      const pending = this._pendingPlan
      if (pending?.event === event && pending.expectedSeq === seq) {
        applySurfacePlan(this._state, pending.plan)
      } else {
        applySurfaceEvent(this._state, event, SessionSeq(seq))
      }
      if (pending !== undefined && pending.expectedSeq <= seq) this._pendingPlan = undefined
      this._lastProcessedSeq = SessionSeq(seq)
    }
  }
}

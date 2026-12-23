import { fromZonedTime } from 'date-fns-tz'
import { gatewayClientId } from './gateway'

const DATABRIDGE_URL = 'https://api-prod.phila.gov/databridge-api/v1/get'

/** The gateway caps one reply at this many rows. */
const PAGE_SIZE = 999

/** One row from a databridge table: column name → value. Dataset code turns these into its own records. */
export type DatabridgeRow = Record<string, unknown>

/** Returns a column as text; null and undefined become "", an object becomes its JSON. */
export function toText(value: unknown): string {
  if (value == null) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return JSON.stringify(value)
}

interface DatabridgeResponse {
  data: { features: { properties: DatabridgeRow }[] }
}

/** A table-style query: which table, and a SQL WHERE clause (without the word WHERE). */
export interface TableQuery {
  table: string
  where: string
}

// Every timestamp in a record is spelled one way: real UTC ending in 'Z', e.g.
// '2022-06-15T04:00:00Z' for a permit issued June 15 in Philadelphia. One spelling means
// the sorts that compare timestamps as text stay correct, and formatDate shows the value as
// a Philadelphia date wherever the viewer is. The gateway sends two forms:
//
// - Labeled, since 2026-10-23: '2022-06-15T04:00:00+00:00' from PostgREST, or '…Z' / '….000Z'
//   from Carto. Already the right instant; only the spelling changes.
// - Bare, e.g. '2022-06-15T00:00:00': the Philadelphia clock reading with no zone, which the
//   gateway sent everywhere before 2026-10-23 and still sends when it fails over to ArcGIS
//   Online. A bare reading means "whatever zone the reader is in", so it's read as New York
//   time, explicitly.
const BARE_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/
const LABELED_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/

export const PHILADELPHIA = 'America/New_York'

/** Spells an instant as UTC ending in 'Z', without milliseconds when they are zero. */
function toUtcText(instant: Date): string {
  return instant.toISOString().replace('.000Z', 'Z')
}

/** Reads a bare clock reading like "2022-06-15T00:00:00" as Philadelphia time; returns real UTC. */
function philadelphiaClockToUtc(clock: string): string {
  return toUtcText(fromZonedTime(clock, PHILADELPHIA))
}

/**
 * Returns a copy of the row with every timestamp-looking string spelled as UTC ending in 'Z':
 * labeled forms are respelled without shifting, bare forms are read as Philadelphia clock
 * time. The row passed in is left untouched.
 */
export function normalizeTimestamps(row: DatabridgeRow): DatabridgeRow {
  const normalized: DatabridgeRow = { ...row }
  for (const key of Object.keys(normalized)) {
    const value = normalized[key]
    if (typeof value !== 'string') continue
    if (BARE_TIMESTAMP.test(value)) {
      normalized[key] = philadelphiaClockToUtc(value)
    } else if (LABELED_TIMESTAMP.test(value)) {
      normalized[key] = toUtcText(new Date(value))
    }
  }
  return normalized
}

/** Fetches one page of rows. Throws if the gateway doesn't answer 2xx. */
async function fetchPage(table: string, where: string): Promise<DatabridgeRow[]> {
  const params = new URLSearchParams({ table, where, limit: String(PAGE_SIZE) })
  if (gatewayClientId) {
    params.set('client_id', gatewayClientId)
  }
  const response = await fetch(`${DATABRIDGE_URL}?${params}`)
  if (!response.ok) {
    throw new Error(`databridge request for ${table} failed with status ${response.status}`)
  }
  const { data } = (await response.json()) as DatabridgeResponse
  return data.features.map((feature) => feature.properties)
}

/**
 * Fetches EVERY row matching the query, however many. The gateway caps one reply at
 * PAGE_SIZE rows, so this walks pages: each one asks for rows with objectid greater than
 * the last one seen, until a short page ends the set. Rows come back objectid-ascending;
 * callers sort them however they like.
 */
export async function fetchAllRows(query: TableQuery): Promise<DatabridgeRow[]> {
  const rows: DatabridgeRow[] = []
  let lastId: number | null = null

  while (true) {
    const where = lastId === null ? query.where : `(${query.where}) AND objectid > ${lastId}`
    const page = await fetchPage(query.table, where)
    for (const row of page) {
      rows.push(normalizeTimestamps(row))
    }
    if (page.length < PAGE_SIZE) return rows

    const nextId = Number(page[page.length - 1]?.objectid)
    if (!Number.isFinite(nextId)) {
      throw new Error(`databridge rows for ${query.table} have no usable objectid to page on`)
    }
    lastId = nextId
  }
}

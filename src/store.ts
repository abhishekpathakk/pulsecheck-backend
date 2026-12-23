import pg from 'pg'
import type { CheckResult, Status } from './check/check.ts'

export interface Monitor {
  id: string
  url: string
  checks: { at: number; status: Status; ms: number; reason?: string }[]
}

export type Store = ReturnType<typeof createStore>

const MAX_MONITORS = 50

export function createStore(connectionString: string) {
  const pool = new pg.Pool({ connectionString, max: 10, connectionTimeoutMillis: 3000 })

  return {
    pool,

    async ping() {
      await pool.query('SELECT 1')
    },

    /** Every monitor with its last 60 checks, oldest check first. */
    async listMonitors(): Promise<Monitor[]> {
      const { rows } = await pool.query<Monitor>(`
        SELECT m.id, m.url, coalesce(c.checks, '[]') AS checks
        FROM monitors m
        LEFT JOIN LATERAL (
          SELECT json_agg(json_strip_nulls(row_to_json(recent)) ORDER BY recent.at) AS checks
          FROM (
            SELECT floor(extract(epoch FROM at) * 1000)::bigint AS at, status, ms, reason
            FROM checks WHERE monitor_id = m.id ORDER BY checks.at DESC LIMIT 60
          ) recent
        ) c ON true
        ORDER BY m.created_at DESC`)
      return rows
    },

    async addMonitor(url: string): Promise<Monitor | 'duplicate' | 'full'> {
      const { rows: [count] } = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM monitors')
      if (count!.n >= MAX_MONITORS) return 'full'
      const { rows } = await pool.query<{ id: string }>(
        'INSERT INTO monitors (url) VALUES ($1) ON CONFLICT (url) DO NOTHING RETURNING id', [url])
      return rows[0] ? { id: rows[0].id, url, checks: [] } : 'duplicate'
    },

    async removeMonitor(id: string): Promise<boolean> {
      const { rowCount } = await pool.query('DELETE FROM monitors WHERE id = $1', [id])
      return rowCount === 1
    },

    async getUrl(id: string): Promise<string | undefined> {
      const { rows } = await pool.query<{ url: string }>('SELECT url FROM monitors WHERE id = $1', [id])
      return rows[0]?.url
    },

    async monitorIds(): Promise<string[]> {
      const { rows } = await pool.query<{ id: string }>('SELECT id FROM monitors')
      return rows.map((row) => row.id)
    },

    /** Does nothing when the monitor was removed while its check was running. */
    async saveCheck(monitorId: string, result: CheckResult) {
      await pool.query(`
        INSERT INTO checks (monitor_id, at, status, code, ms, reason)
        SELECT id, to_timestamp($2::float8 / 1000), $3, $4, $5, $6 FROM monitors WHERE id = $1
        ON CONFLICT DO NOTHING`,
        [monitorId, result.at, result.status, result.code ?? null, result.totalMs, result.reason ?? null])
    },

    async deleteOldChecks(days = 30): Promise<number> {
      const { rowCount } = await pool.query('DELETE FROM checks WHERE at < now() - make_interval(days => $1)', [days])
      return rowCount ?? 0
    },

    close: () => pool.end(),
  }
}

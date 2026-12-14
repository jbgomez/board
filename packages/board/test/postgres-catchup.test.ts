import { createServer } from 'experimental-a2/server'
import { expect, it } from 'vitest'
import { postgres } from '../src/backend-postgres/index.ts'
import { boardContract } from '../src/contract/contract.ts'
import { BOARD_SESSION } from '../src/contract/events.ts'
import { memoryBlob } from '../src/server/blob.ts'
import type { PgPool, PgQueryable } from '../src/store/postgres-db.ts'
import { postgresStore } from '../src/store/postgres.ts'
import { board, BOARD_URL } from './harness.ts'
import { freshPoolWithTables, POSTGRES, TEST_DATABASE_URL } from './postgres-harness.ts'

/** Count writes to board's projections separately from the log's own consumer bookkeeping. */
function measured(pool: PgPool) {
  const io = { queries: 0, writes: 0, transactions: 0 }
  function observe(client: PgQueryable): PgQueryable['query'] {
    let inTransaction = false
    let writing = false
    return (text, values) => {
      io.queries++
      if (/^\s*begin\b/i.test(text)) inTransaction = true
      if (/^\s*(commit|rollback)\b/i.test(text)) inTransaction = writing = false
      if (/\b(?:insert into|update|delete from|merge into) board_\w+/i.test(text)) {
        io.writes++
        if (!writing) io.transactions++
        writing = inTransaction
      }
      return client.query(text, values)
    }
  }
  const observed: PgPool = {
    query: observe(pool),
    async connect() {
      const client = await pool.connect()
      return { query: observe(client), release: () => client.release() }
    },
    end: () => pool.end(),
  }
  return { observed, io }
}

// As after a crash between appending to the log and applying those events to the tables.
async function recover(pool: PgPool, start: number, count: number) {
  const store = postgresStore(pool)
  const by = { actor: 'vercel:user:u_ada', principal: 'vercel:user:u_ada', profile: null }
  const posts = Array.from({ length: count }, (_, n) => {
    const id = `post-${start + n}`
    return {
      id, type: 'message.posted' as const,
      payload: { channel: 'dev', text: id, re: null, replyTo: null, thread: id, labels: {}, noSync: false, by, origin: null, from: null },
    }
  })
  try {
    await createServer({ contract: boardContract, store: store.log }).session(BOARD_SESSION).append(...posts)
    expect(await store.tables.position()).toBe(start)
  } finally {
    await store.close()
  }

  const { observed, io } = measured(pool)
  const backend = postgres({ pool: observed, blob: memoryBlob() })
  const team = board({ backend, url: BOARD_URL })
  try {
    const at = performance.now()
    const first = await team.thread('1')
    const coldMs = performance.now() - at
    const cold = { ...io }
    expect(first.message.text).toBe('post-0')
    const warm = performance.now()
    const again = await team.thread('1')
    const warmMs = performance.now() - warm
    if (process.env.BENCH_CATCHUP) console.log(JSON.stringify({ count, ...cold, coldMs, warmMs, warmQueries: io.queries - cold.queries }))
    expect(again).toEqual(first)
    const listed = await team.threads({ channel: 'dev', limit: 500 })
    expect(listed.threads.map(({ message }) => message.text)).toEqual(Array.from({ length: start + count }, (_, i) => `post-${i}`))
    expect(io.writes).toBe(cold.writes)
    return cold
  } finally {
    await backend.close()
  }
}

// BENCH_CATCHUP=1 pnpm exec vitest run test/postgres-catchup.test.ts
it(`catches up a page of pending posts in one projection transaction on ${POSTGRES}`, async () => {
  const pool = await freshPoolWithTables()
  // PGlite has one connection. Check a role with only the documented runtime grants.
  if (!TEST_DATABASE_URL) await pool.query(`
    create role reader_writer;
    grant select, insert, update, delete on all tables in schema public to reader_writer;
    grant execute on function a2_batch(text[], jsonb) to reader_writer;
    set role reader_writer`)
  const one = await recover(pool, 0, 1)
  const hundred = await recover(pool, 1, 100)
  const more = await recover(pool, 101, 257)
  if (process.env.BENCH_CATCHUP) await traffic(pool)
  expect(one.writes).toBeGreaterThan(0)
  expect(one.transactions).toBe(1)
  expect(hundred.writes).toBeGreaterThan(0)
  expect(hundred.transactions).toBe(1)
  expect(hundred.writes).toBeLessThanOrEqual(one.writes)
  expect(more.transactions).toBeGreaterThan(1)
  expect(more.transactions).toBeLessThanOrEqual(3)
  expect(more.writes).toBeLessThanOrEqual(3 * one.writes)
}, 60_000)

it('resumes one event at a time when the database rejects a page', async () => {
  const pool = await freshPoolWithTables()
  // A sequence, unlike table rows, survives a rollback.
  await pool.query(`
    create sequence failures;
    create function interrupt() returns trigger language plpgsql as $$
    begin
      if (select count(*) from versions) > 1 then
        perform nextval('failures');
        raise exception 'interrupted';
      end if;
      return null;
    end $$;
    create trigger interrupt after insert on board_versions referencing new table as versions
      for each statement execute function interrupt()`)
  await recover(pool, 0, 8)
  expect((await pool.query('select last_value::int, is_called from failures')).rows).toEqual([{ last_value: 1, is_called: true }])
}, 20_000)

// Run separately from the recovery measurements, with both instances serving requests.
async function traffic(pool: PgPool) {
  const { observed, io } = measured(pool)
  const backends = [postgres({ pool: observed, blob: memoryBlob() }), postgres({ pool: observed, blob: memoryBlob() })]
  const handles = backends.map((backend) => board({ backend, url: BOARD_URL }))
  try {
    await Promise.all(handles.map((team) => team.thread('1')))
    const before = { ...io }
    const start = performance.now()
    for (let i = 0; i < 10; i++) {
      await Promise.all(handles.map(async (team) => {
        await team.reply('1', 'reply ' + i)
        for (let n = 0; n < 5; n++) await team.thread('1')
      }))
    }
    console.log(JSON.stringify({ replies: 20, reads: 100, ms: performance.now() - start,
      queries: io.queries - before.queries, writes: io.writes - before.writes }))
    expect((await handles[0]!.thread('1')).replies).toHaveLength(20)
  } finally {
    await Promise.all(backends.map((backend) => backend.close()))
  }
}

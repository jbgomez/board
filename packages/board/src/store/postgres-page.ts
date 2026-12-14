import type { BoardEvent } from '../contract/events.ts'
import type { Message } from '../contract/folds.ts'
import { concernedMessageId, project, projectSync, syncReads } from './project.ts'
import { clean, payload, TABLES_CONSUMER, type Db, type Sql } from './sql.ts'

const sql = (text: string, ...values: unknown[]): Sql => ({ text, values })
type Row = Record<string, unknown>

/** One set of rows per table. The position claim below fences these reads against competing writers. */
export async function applyPage(db: Db, events: readonly BoardEvent[]): Promise<boolean> {
  const first = events[0]
  if (!first || events.some((e, i) => e.index !== first.index + i || e.sessionId !== first.sessionId)) return false

  // Check before reading anything we fold onto. A preceding page must already be visible,
  // even if it would finish in time for our claim. The first page claims an absent position.
  if (first.index > 1) {
    const [row] = await db.all(sql('select log_index from board_positions where consumer = $1', TABLES_CONSUMER))
    if (Number(row?.log_index) !== first.index - 1) return false
  }

  const ids = new Set<number>()
  const removed = new Set<number>()
  for (const event of events) {
    const id = event.type === 'message.posted' ? event.payload.re : concernedMessageId(event)
    if (id !== null && id < first.index) ids.add(id)
    if (event.type === 'message.deleted') removed.add(event.payload.id)
  }
  const keys = events.map(syncReads)
  const threads = keys.flatMap((k) => k.thread === null ? [] : [clean(k.thread)])
  const copies = keys.flatMap((k) => k.copy ? [{ message_id: k.copy[0], target: clean(k.copy[1]) }] : [])
  const targets = keys.flatMap((k) => k.external === undefined ? [] : [clean(k.external)])
  const [existing, synced, copied, owners] = await Promise.all([
    // Only look back through a thread if its last reply goes away. The final
    // summary must also skip replies deleted later in the same page.
    ids.size ? db.all(sql(`select m.*, case when m.re is null and m.at = any($2::bigint[]) then
      (select r.id from board_messages r where r.re = m.id and not r.deleted and r.id <> all($2::bigint[])
        order by r.id desc limit 1) else m.at end as previous_last
      from board_messages m where m.id in (
        select unnest($1::bigint[]) union select re from board_messages where id = any($1::bigint[]) and re is not null)`,
      [...ids], [...removed])) : [],
    threads.length ? db.all(sql('select * from board_sync_threads where thread = any($1::text[])', threads)) : [],
    copies.length ? db.all(sql(`select c.* from board_copies c join jsonb_to_recordset($1)
      as k(message_id bigint, target text) using (message_id, target)`, JSON.stringify(copies))) : [],
    targets.length ? db.all(sql('select * from board_external_threads where external = any($1::text[])', targets)) : [],
  ])

  const rows = new Map(existing.map((r) => [Number(r.id), r]))
  const latest = new Map<number, number>()
  // A reply both posted and removed in this page has no stored row to find its
  // root by. Keep the root's old last reply unless the page removes it too.
  for (const row of existing) {
    if (row.re === null && row.previous_last != null) latest.set(Number(row.id), Number(row.previous_last))
  }
  const copyKey = (id: unknown, target: unknown) => JSON.stringify([Number(id), target])
  const threadOf = new Map(synced.map((r) => [String(r.thread), String(r.data)]))
  const copyOf = new Map(copied.map((r) => [copyKey(r.message_id, r.target), String(r.data)]))
  const ownerOf = new Map(owners.map((r) => [String(r.external), String(r.thread)]))

  const messages = new Map<number, Row>()
  const versions: Row[] = []
  let versionBytes = 0
  const terms = new Map<number, Row[]>()
  const changedThreads = new Map<string, Row>()
  const changedOwners = new Map<string, Row>()
  const changedCopies = new Map<string, Row>()
  const externalMessages = new Map<string, Row>()
  for (const event of events) {
    const key = syncReads(event)
    const thread = key.thread === null ? undefined : threadOf.get(clean(key.thread))
    const copy = key.copy && copyOf.get(copyKey(key.copy[0], clean(key.copy[1])))
    const sync = projectSync({
      thread: thread ? JSON.parse(thread) : undefined,
      copy: copy ? JSON.parse(copy) : undefined,
      owner: key.external === undefined ? undefined : ownerOf.get(clean(key.external)),
    }, event)
    const id = concernedMessageId(event)
    const row = id === null ? undefined : rows.get(id)
    const message: Message | undefined = row && JSON.parse(String(row.data))
    const rootId = event.type === 'message.posted' ? event.payload.re : message?.re
    const root = rootId == null ? undefined : rows.get(rootId)
    const change = project({
      message,
      root: root && { replies: Number(root.replies), at: Number(root.at) },
      previousLast: rootId == null ? null : latest.get(rootId) ?? null,
    }, event)
    const written = payload(event, change, sync)
    const m = written.message
    if (m) {
      // A small edit can copy a large message into every version. Fall back
      // to individual events before serializing an oversized batch.
      versionBytes += Buffer.byteLength(m.data)
      if (versionBytes > 8 * 1024 * 1024) throw new RangeError('Too much message history for one page')
      const next = { ...m, event_id: row?.event_id ?? m.event_id, replies: row?.replies ?? 0, at: row?.at ?? null }
      rows.set(m.id, next)
      messages.set(m.id, next)
      versions.push({ log_index: event.index, message_id: m.id, data: m.data })
      if (written.terms) terms.set(m.id, written.terms.map(([term, value]) => ({ message_id: m.id, term, value })))
    }
    if (change.summary) {
      const { root, replies, at } = change.summary
      const summary = rows.get(root)!
      summary.replies = replies
      summary.at = at
      messages.set(root, summary)
      if (event.type === 'message.posted' && event.payload.re !== null && !removed.has(event.index)) latest.set(root, event.index)
    }

    if (!written.sync) continue
    if (written.sync.thread) {
      const { key: thread, data } = written.sync.thread
      threadOf.set(thread, data)
      changedThreads.set(thread, { thread, data })
    }
    for (const [external, thread] of written.sync.external_threads) {
      ownerOf.set(external, thread)
      changedOwners.set(external, { external, thread })
    }
    for (const [message_id, target, data] of written.sync.copies) {
      const key = copyKey(message_id, target)
      copyOf.set(key, data)
      changedCopies.set(key, { message_id, target, data })
    }
    for (const [key, message_id] of written.sync.external_messages) externalMessages.set(key, { key, message_id })
  }

  const writes: Sql[] = []
  // Explicit columns let a newer release add a column with a default during a rolling deploy.
  function insert(table: string, columns: string, records: Iterable<Row>, conflict = '') {
    const values = Array.from(records)
    if (values.length) writes.push(sql(`insert into ${table} (${columns})
      select ${columns} from jsonb_populate_recordset(null::${table}, $1) ${conflict}`, JSON.stringify(values)))
  }
  insert('board_messages', 'id, event_id, channel, re, by_actor, by_principal, by_profile, from_key, no_sync, text_lower, deleted, created_at, replies, at, data',
    messages.values(), `on conflict (id) do update set data = excluded.data, text_lower = excluded.text_lower,
      deleted = excluded.deleted, replies = excluded.replies, at = excluded.at`)
  insert('board_versions', 'log_index, message_id, data', versions)
  insert('board_sync_threads', 'thread, data', changedThreads.values(), 'on conflict (thread) do update set data = excluded.data')
  insert('board_external_threads', 'external, thread', changedOwners.values(), 'on conflict (external) do update set thread = excluded.thread')
  insert('board_copies', 'message_id, target, data', changedCopies.values(), 'on conflict (message_id, target) do update set data = excluded.data')
  insert('board_external_messages', 'key, message_id', externalMessages.values(), 'on conflict (key) do update set message_id = excluded.message_id')
  if (terms.size) {
    const values = [...terms.values()].flat()
    const replace = [...terms.keys()].filter((id) => id < first.index)
    if (!replace.length) insert('board_terms', 'message_id, term, value', values)
    else writes.push(sql(`with desired as (select * from jsonb_populate_recordset(null::board_terms, $1)),
      obsolete as (delete from board_terms t where message_id = any($2::bigint[])
        and not exists (select 1 from desired d where (d.message_id, d.term, d.value) = (t.message_id, t.term, t.value)))
      insert into board_terms (message_id, term, value) select message_id, term, value from desired on conflict do nothing`,
      JSON.stringify(values), replace))
  }

  const end = events.at(-1)!.index
  const claim = first.index === 1
    ? sql('insert into board_positions (consumer, log_index) values ($1, $2) on conflict do nothing returning 1', TABLES_CONSUMER, end)
    : sql('update board_positions set log_index = $2 where consumer = $1 and log_index = $3 returning 1', TABLES_CONSUMER, end, first.index - 1)
  return db.commit(claim, writes)
}

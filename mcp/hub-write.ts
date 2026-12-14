/**
 * Zapis do danych huba z serwera MCP (docs/PLAN-MCP.md, etapy 2–3).
 *
 * Jedna funkcja dla wszystkich kolekcji: `applyChanges`. Zmiana to dopisanie
 * rekordu albo ustawienie wybranych pól istniejącego (usunięcie = `deletedAt`,
 * zawsze miękkie). Dlaczego to jest bezpieczne przy otwartym hubie: każdy zapis
 * aplikacji to „odczytaj plik → zmień JEDEN rekord → zapisz" (`v3-store.ts`),
 * więc zmiany innych rekordów przeżywają, a hub dobiera je po powrocie do okna.
 *
 * Bezpieczniki:
 *  - plik, którego nie da się odczytać, zatrzymuje zapis (nigdy „pusta kolekcja"),
 *  - rekord musi przejść schemat aplikacji BEZ cichych poprawek (jak `npm run data -- apply`);
 *    przy zmianie sprawdzane są zmieniane pola, reszta rekordu zostaje bajt w bajt,
 *  - kopia do `backups/` przed zapisem; bez kopii nie ma zapisu,
 *  - zapis przez plik tymczasowy i zmianę nazwy (hub nie zobaczy połowy pliku),
 *  - plik zmieniony między odczytem a zapisem (hub właśnie zapisał) = od nowa na świeżej treści,
 *  - każda operacja trafia do dziennika `agent-journal.json` (wartości przed i po),
 *    z którego `undoEntry` potrafi ją cofnąć.
 */

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { z } from 'zod'
import { clientDetailsSchema } from '../lib/client-details'
import { clientGroupSchema } from '../lib/client-groups'
import { clientKey } from '../lib/clients'
import { companySchema } from '../lib/company-settings-core'
import { crewMemberSchema, crewRoleSchema } from '../lib/crew-types'
import { eventSchema } from '../lib/event-types'
import { ksefDecisionSchema } from '../lib/ksef-reconcile'
import { campaignSchema } from '../lib/marketing-types'
import { equipmentItemSchema, fixedCostSchema, gearKitSchema, projectSchema, type Project } from '../lib/project-types'
import { rentalItemSchema } from '../lib/rental-types'
import { subscriptionSchema } from '../lib/subscription-types'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnySchema = z.ZodType<any, z.ZodTypeDef, any>

/** Kolekcje, do których serwer umie pisać. Nowa kolekcja = nowy wpis tutaj. */
export const WRITABLE: Record<string, AnySchema> = {
  'projects.json': projectSchema,
  'events.json': eventSchema,
  'crew.json': crewMemberSchema,
  // Zapis z KSeF (`ksef-tools.ts`): dane klienta z faktury i decyzje przypisania.
  'client-details.json': clientDetailsSchema,
  'ksef-decisions.json': ksefDecisionSchema,
  // Pozostałe zakładki (`tab-tools.ts`): Finanse, Marketing, Klienci, Sprzęt.
  'finances.json': fixedCostSchema,
  'subscriptions.json': subscriptionSchema,
  'campaigns.json': campaignSchema,
  'client-groups.json': clientGroupSchema,
  'equipment.json': equipmentItemSchema,
  'rental-items.json': rentalItemSchema,
  // Ustawienia i słowniki (`setup-tools.ts`): role ekipy, zestawy sprzętu, ustawienia firmy.
  'crew-roles.json': crewRoleSchema,
  'gear-kits.json': gearKitSchema,
  'company.json': companySchema,
}

/**
 * Pliki, w których hub usuwa rekordy naprawdę (nie zna tam `deletedAt`): decyzja z
 * `deletedAt` dalej by obowiązywała. Tu cofnięcie dodania = usunięcie rekordu, a
 * usunięty rekord zostaje w całości w dzienniku i cofnięcie go przywraca.
 */
export const HARD_DELETE = new Set(['client-details.json', 'ksef-decisions.json', 'campaigns.json', 'equipment.json', 'gear-kits.json', 'crew-roles.json'])

export const JOURNAL_FILE = 'agent-journal.json'
const BACKUP_PREFIX = 'mcp-'
const BACKUPS_KEPT = 40

export type Item = Record<string, unknown> & { id: string }

export type Change =
  | { op: 'add'; file: string; item: Item; label: string }
  | { op: 'update'; file: string; id: string; set: Record<string, unknown>; unset?: string[]; label: string }
  | { op: 'remove'; file: string; id: string; label: string }

/** Znacznik rekordu zapisanego przez agenta — po nim hub pokaże „dodane przez agenta". */
export interface AgentSource {
  type: 'mcp'
  tool: string
  at: string
  note?: string
}

export interface JournalChange {
  file: string
  id: string
  op: 'add' | 'update' | 'remove'
  label: string
  /** Tylko zmienione pola; pole, którego wcześniej nie było, jest na liście `absentBefore`. */
  before?: Record<string, unknown>
  after?: Record<string, unknown>
  absentBefore?: string[]
}

export interface JournalEntry {
  id: string
  at: string
  tool: string
  note?: string
  changes: JournalChange[]
  /** Wpis cofnięty (ISO) i przez który wpis. */
  undoneAt?: string
  undoneBy?: string
  /** Ten wpis JEST cofnięciem innego. */
  undoes?: string
}

export interface WriteMeta {
  tool: string
  note?: string
  now?: Date
  undoes?: string
  attempts?: number
}

export interface WriteResult {
  journalId: string
  backups: string[]
  changes: JournalChange[]
}

const issues = (error: z.ZodError): string => error.issues.map((i) => `${i.path.join('.') || 'rekord'}: ${i.message}`).join('; ')

/** Rekord przechodzi schemat i wskazane pola wracają z niego identyczne (żadne `.catch` nic nie podmieniło). */
export function strictRecord(file: string, item: Record<string, unknown>, keys?: string[]): void {
  const schema = WRITABLE[file]
  if (!schema) throw new Error(`serwer nie zapisuje do ${file}`)
  const parsed = schema.safeParse(item)
  if (!parsed.success) throw new Error(`${file}: rekord nie przechodzi schematu — ${issues(parsed.error)}`)
  const input = JSON.parse(JSON.stringify(item)) as Record<string, unknown>
  const output = JSON.parse(JSON.stringify(parsed.data)) as Record<string, unknown>
  for (const key of keys ?? Object.keys(input)) {
    if (input[key] === undefined) continue
    if (!isDeepStrictEqual(input[key], output[key])) {
      throw new Error(`${file}: schemat poprawiłby pole „${key}" (${JSON.stringify(input[key])?.slice(0, 120)}) — nic nie zapisano`)
    }
  }
}

export function strictProject(project: Project): Project {
  strictRecord('projects.json', project as unknown as Record<string, unknown>)
  return project
}

interface RawFile {
  exists: boolean
  version: number
  items: Item[]
  mtimeMs: number
}

function readRaw(dir: string, file: string): RawFile {
  const path = join(dir, file)
  if (!existsSync(path)) {
    // Brak pliku projektów to nie „pusta firma", tylko zły folder — nie zakładamy go po cichu.
    if (file === 'projects.json') throw new Error(`brak ${file} w ${dir} — otwórz hub przynajmniej raz`)
    return { exists: false, version: 1, items: [], mtimeMs: 0 }
  }
  const mtimeMs = statSync(path).mtimeMs
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    throw new Error(`${file} jest w trakcie zapisu albo uszkodzony — nic nie zapisano, spróbuj ponownie za chwilę`)
  }
  const data = raw as { version?: unknown; items?: unknown }
  if (!Array.isArray(data.items)) throw new Error(`${file}: nieznany format (brak „items") — nic nie zapisano`)
  return { exists: true, version: typeof data.version === 'number' ? data.version : 1, items: data.items as Item[], mtimeMs }
}

const stampOf = (now: Date): string => now.toISOString().replace(/[:.]/g, '-')

function backup(dir: string, file: string, stamp: string): string {
  const backupDir = join(dir, 'backups')
  mkdirSync(backupDir, { recursive: true })
  const prefix = `${BACKUP_PREFIX}${file.replace(/\.json$/, '')}.`
  const target = join(backupDir, `${prefix}${stamp}.json`)
  copyFileSync(join(dir, file), target)
  if (!existsSync(target)) throw new Error(`nie udało się zrobić kopii ${file} — nic nie zapisano`)
  // Sprzątamy tylko WŁASNE kopie tego pliku; cudzych (hub, `npm run data`) nie ruszamy.
  const mine = readdirSync(backupDir).filter((name) => name.startsWith(prefix)).sort()
  mine.slice(0, Math.max(0, mine.length - BACKUPS_KEPT)).forEach((name) => rmSync(join(backupDir, name), { force: true }))
  return target
}

/** Nakłada zmiany jednego pliku na jego świeżą zawartość. Czysta — niczego nie zapisuje. */
function applyToItems(file: string, items: Item[], changes: Change[], nowIso: string): { items: Item[]; journal: JournalChange[] } {
  const next = [...items]
  const journal: JournalChange[] = []
  for (const change of changes) {
    if (change.op === 'add') {
      if (next.some((item) => item?.id === change.item.id)) throw new Error(`${file}: rekord ${change.item.id} już istnieje`)
      strictRecord(file, change.item)
      next.push(change.item)
      // Plik z twardym usuwaniem: cofnięcie usuwa rekord naprawdę, więc pamiętamy, co dodano, żeby nie skasować późniejszych zmian.
      journal.push({ file, id: change.item.id, op: 'add', label: change.label, ...(HARD_DELETE.has(file) ? { after: change.item } : {}) })
      continue
    }
    const index = next.findIndex((item) => item?.id === change.id)
    if (index < 0) throw new Error(`${file}: nie ma rekordu ${change.id}`)
    const current = next[index]
    if (change.op === 'remove') {
      if (!HARD_DELETE.has(file)) throw new Error(`${file}: rekordy usuwa się tu przez deletedAt`)
      next.splice(index, 1)
      journal.push({ file, id: change.id, op: 'remove', label: change.label, before: current })
      continue
    }
    const unset = change.unset ?? []
    const keys = [...Object.keys(change.set), ...unset]
    if (keys.includes('id')) throw new Error(`${file}: id rekordu się nie zmienia`)
    const changed = keys.filter((key) => !isDeepStrictEqual(current[key], unset.includes(key) ? undefined : change.set[key]))
    if (changed.length === 0) continue
    const updated: Item = { ...current, ...change.set, updatedAt: nowIso, agentRev: nowIso }
    unset.forEach((key) => delete updated[key])
    strictRecord(file, updated, Object.keys(change.set))
    next[index] = updated
    const before: Record<string, unknown> = {}
    const after: Record<string, unknown> = {}
    const absentBefore: string[] = []
    changed.forEach((key) => {
      if (key in current) before[key] = current[key]
      else absentBefore.push(key)
      if (!unset.includes(key)) after[key] = change.set[key]
    })
    journal.push({ file, id: change.id, op: 'update', label: change.label, before, after, ...(absentBefore.length ? { absentBefore } : {}) })
  }
  return { items: next, journal }
}

function writeFile(dir: string, file: string, changes: Change[], now: Date, attempts: number): { backup: string | null; journal: JournalChange[] } {
  const path = join(dir, file)
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const raw = readRaw(dir, file)
    const applied = applyToItems(file, raw.items, changes, now.toISOString())
    if (applied.journal.length === 0) return { backup: null, journal: [] }
    const copy = raw.exists ? backup(dir, file, stampOf(now)) : null
    const tmp = join(dir, `.${file}.mcp.tmp`)
    writeFileSync(tmp, JSON.stringify({ version: raw.version, items: applied.items }, null, 2))
    // Hub zapisał plik w międzyczasie — nasza kopia jest nieaktualna, zaczynamy od nowa.
    if (raw.exists && statSync(path).mtimeMs !== raw.mtimeMs) {
      rmSync(tmp, { force: true })
      continue
    }
    renameSync(tmp, path)
    return { backup: copy, journal: applied.journal }
  }
  throw new Error(`hub zapisuje ${file} bez przerwy — nic nie zapisano, spróbuj ponownie za chwilę`)
}

// ── Dziennik ─────────────────────────────────────────────────────────────────

export function readJournal(dir: string): JournalEntry[] {
  const path = join(dir, JOURNAL_FILE)
  if (!existsSync(path)) return []
  const raw = JSON.parse(readFileSync(path, 'utf8')) as { items?: unknown }
  if (!Array.isArray(raw.items)) throw new Error(`${JOURNAL_FILE}: nieznany format`)
  return raw.items as JournalEntry[]
}

function writeJournal(dir: string, entries: JournalEntry[]): void {
  const tmp = join(dir, `.${JOURNAL_FILE}.tmp`)
  writeFileSync(tmp, JSON.stringify({ version: 1, items: entries }, null, 2))
  renameSync(tmp, join(dir, JOURNAL_FILE))
}

const newJournalId = (now: Date): string => `aj-${now.getTime()}-${Math.random().toString(36).slice(2, 8)}`

/**
 * Zapisuje zmiany (w jednym albo kilku plikach) i dopisuje wpis do dziennika.
 * Wszystkie zmiany są sprawdzane na świeżych plikach PRZED pierwszym zapisem,
 * więc błąd w trzeciej zmianie nie zostawia zapisanych dwóch pierwszych.
 */
export function applyChanges(dir: string, changes: Change[], meta: WriteMeta): WriteResult {
  if (changes.length === 0) throw new Error('nie ma nic do zapisania')
  const now = meta.now ?? new Date()
  const files = [...new Set(changes.map((change) => change.file))]
  files.forEach((file) => {
    if (!WRITABLE[file]) throw new Error(`serwer nie zapisuje do ${file}`)
  })
  // Próba na sucho: wszystkie pliki, bez zapisu.
  files.forEach((file) => applyToItems(file, readRaw(dir, file).items, changes.filter((c) => c.file === file), now.toISOString()))
  // Dziennik musi dać się odczytać, zanim cokolwiek zmienimy.
  const journal = readJournal(dir)

  const backups: string[] = []
  const done: JournalChange[] = []
  for (const file of files) {
    const written = writeFile(dir, file, changes.filter((c) => c.file === file), now, meta.attempts ?? 4)
    if (written.backup) backups.push(written.backup)
    done.push(...written.journal)
  }
  const entry: JournalEntry = {
    id: newJournalId(now),
    at: now.toISOString(),
    tool: meta.tool,
    ...(meta.note ? { note: meta.note } : {}),
    ...(meta.undoes ? { undoes: meta.undoes } : {}),
    changes: done,
  }
  if (done.length > 0) {
    writeJournal(dir, [
      ...journal.map((old) => (meta.undoes && old.id === meta.undoes ? { ...old, undoneAt: entry.at, undoneBy: entry.id } : old)),
      entry,
    ])
  }
  return { journalId: entry.id, backups, changes: done }
}

/** Czy rekord jest w pliku (kontrola po zapisie). */
export function hasRecord(dir: string, file: string, id: string): boolean {
  try {
    return readRaw(dir, file).items.some((item) => item?.id === id)
  } catch {
    return false
  }
}

export const hasProject = (dir: string, id: string): boolean => hasRecord(dir, 'projects.json', id)

/**
 * Cofa wpis dziennika: dodany rekord dostaje `deletedAt` (miękko), zmienione
 * pola wracają do wartości sprzed zmiany. Odmawia, gdy ktoś zmienił te pola
 * później (w hubie albo kolejnym zapisem) — cofnięcie nie nadpisuje cudzej pracy.
 */
export function undoEntry(dir: string, entryId: string, meta: { note?: string; now?: Date } = {}): WriteResult {
  const entry = readJournal(dir).find((e) => e.id === entryId)
  if (!entry) throw new Error(`nie ma wpisu dziennika ${entryId}`)
  if (entry.undoneAt) throw new Error(`wpis ${entryId} jest już cofnięty (${entry.undoneAt})`)
  if (entry.undoes) throw new Error(`wpis ${entryId} sam jest cofnięciem — zmianę wprowadź od nowa odpowiednim narzędziem`)
  const now = meta.now ?? new Date()
  const conflicts: string[] = []
  const changes: Change[] = []
  for (const change of [...entry.changes].reverse()) {
    const current = readRaw(dir, change.file).items.find((item) => item?.id === change.id)
    if (change.op === 'remove') {
      if (current) conflicts.push(`${change.label}: rekord został później zapisany na nowo`)
      else changes.push({ op: 'add', file: change.file, item: change.before as Item, label: `cofnięcie: ${change.label}` })
      continue
    }
    if (!current) {
      // W pliku z twardym usuwaniem brak dodanego rekordu znaczy, że hub już go usunął.
      if (change.op === 'add' && HARD_DELETE.has(change.file)) continue
      conflicts.push(`${change.label}: rekordu nie ma już w pliku`)
      continue
    }
    if (change.op === 'add') {
      if (HARD_DELETE.has(change.file)) {
        const added = change.after
        const skip = new Set(['updatedAt', 'agentRev'])
        const moved = added ? [...new Set([...Object.keys(added), ...Object.keys(current)])].filter((key) => !skip.has(key) && !isDeepStrictEqual(current[key], added[key])) : []
        if (moved.length) {
          conflicts.push(`${change.label}: rekord zmieniony później (${moved.join(', ')}) — usuń go w hubie, jeśli ma zniknąć`)
          continue
        }
        changes.push({ op: 'remove', file: change.file, id: change.id, label: `cofnięcie: ${change.label}` })
        continue
      }
      if (current.deletedAt) continue
      changes.push({ op: 'update', file: change.file, id: change.id, set: { deletedAt: now.toISOString() }, label: `cofnięcie: ${change.label}` })
      continue
    }
    const after = change.after ?? {}
    const before = change.before ?? {}
    if (current.deletedAt && !('deletedAt' in after)) {
      conflicts.push(`${change.label}: rekord został później usunięty`)
      continue
    }
    const absent = change.absentBefore ?? []
    const touched = [...new Set([...Object.keys(after), ...Object.keys(before), ...absent])]
    const moved = touched.filter((key) => !isDeepStrictEqual(current[key], after[key]))
    if (moved.length) {
      conflicts.push(`${change.label}: pola zmienione później (${moved.join(', ')})`)
      continue
    }
    changes.push({ op: 'update', file: change.file, id: change.id, set: before, unset: absent, label: `cofnięcie: ${change.label}` })
  }
  if (conflicts.length) throw new Error(`nie cofam — ${conflicts.join('; ')}. Nic nie zmieniono.`)
  if (changes.length === 0) throw new Error('nie ma czego cofać — rekordy są już w stanie sprzed zmiany')
  return applyChanges(dir, changes, { tool: 'agent_undo', note: meta.note, now, undoes: entryId })
}

// ── Nowy projekt ─────────────────────────────────────────────────────────────

export interface AddProjectResult {
  backup: string
  total: number
  journalId: string
}

/** Żywy projekt o tej samej nazwie i kliencie (ochrona przed powtórzonym wywołaniem). */
export function projectTwin(dir: string, name: string, client: string): Item | undefined {
  return readRaw(dir, 'projects.json').items.find(
    (item) => !item?.deletedAt && clientKey(String(item?.name ?? '')) === clientKey(name) && clientKey(String(item?.client ?? '')) === clientKey(client)
  )
}

/** Dopisuje nowy projekt. Odmawia, gdy id albo żywy bliźniak (nazwa + klient) już jest. */
export function addProject(
  dir: string,
  project: Project,
  options: { allowSameName?: boolean; tool?: string; note?: string; now?: Date; extra?: Change[] } = {}
): AddProjectResult {
  const record = strictProject(project)
  const twin = projectTwin(dir, record.name, record.client)
  if (twin && twin.id !== record.id && !options.allowSameName) {
    throw new Error(`projekt „${record.name}" dla klienta „${record.client}" już istnieje (id ${String(twin.id)}) — zmień nazwę albo podaj allowSameName`)
  }
  const written = applyChanges(
    dir,
    [{ op: 'add', file: 'projects.json', item: record as unknown as Item, label: `projekt „${record.name}"` }, ...(options.extra ?? [])],
    { tool: options.tool ?? 'quote_save', note: options.note, now: options.now }
  )
  return { backup: written.backups[0], total: readRaw(dir, 'projects.json').items.length, journalId: written.journalId }
}

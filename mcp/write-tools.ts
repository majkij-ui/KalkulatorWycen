/**
 * Narzędzia zapisu (docs/PLAN-MCP.md, etap 3): wydarzenia (kalendarz, leady,
 * faktury, wpłaty, dosprzedaż), pola projektu, nowy projekt, ludzie z ekipy.
 *
 * Tu powstaje tylko PLAN zmian (`Change[]`) — czysto, z danych huba. Zapis,
 * kopię i dziennik robi `hub-write.ts`. Reguły biznesowe są regułami aplikacji:
 * rejestr rodzajów wydarzeń (`event-kinds.ts`), zmiana statusu z zamrożeniem
 * ceny (`approved-price.ts`), wydarzenie „Zlecenie potwierdzone" (`won-event.ts`).
 */

import type { z } from 'zod'
import { statusChangePatch } from '../lib/approved-price'
import { clientKey } from '../lib/clients'
import { createCrewMember, normalizeRoleRates, type CrewMember } from '../lib/crew-types'
import { eventKind, isKnownKind, statusSuggestion } from '../lib/event-kinds'
import { createEventId, type TimelineEvent } from '../lib/event-types'
import { PROJECT_STATUS_LABELS, PROJECT_STATUSES, type Project, type ProjectStatus } from '../lib/project-types'
import { asksWhichVariant } from '../lib/quote-variants'
import { wonEventToAdd } from '../lib/won-event'
import type { HubData } from './hub-data'
import type { AgentSource, Change, Item, JournalEntry } from './hub-write'
import { pick } from './quote-brief'

const EVENTS = 'events.json'
const PROJECTS = 'projects.json'
const CREW = 'crew.json'

const DATE = /^\d{4}-\d{2}-\d{2}$/
const TIME = /^\d{2}:\d{2}$/

export interface Planned {
  changes: Change[]
  /** Krótkie opisy tego, co zostanie zapisane — do odpowiedzi. */
  summary: Record<string, unknown>[]
  /** Rzeczy do powiedzenia użytkownikowi (podpowiedź statusu, brak faktury do wpłaty). */
  hints: string[]
}

export interface PlanMeta {
  tool: string
  now: Date
  note?: string
}

/** Projekt po id, dokładnej nazwie albo jednoznacznym fragmencie nazwy. */
export function findProject(hub: HubData, query: string): Project {
  return pick(hub.projects, query, 'projektu')
}

// ── Wydarzenia ───────────────────────────────────────────────────────────────

/**
 * Pola `data`, które hub zapisuje poza formularzem (import KSeF, wyciąg z banku,
 * faktury w EUR) — dozwolone, żeby agent mógł wpisać fakturę tak samo jak import.
 */
const EXTRA_DATA_KEYS: Record<string, string[]> = {
  invoice_sent: ['currency', 'amountEur', 'fxRate', 'fxDate', 'issueDate', 'ksefNumber', 'buyerId'],
  invoice_paid: ['amountEur', 'amountGross', 'ksefNumber'],
}

function checkData(kindKey: string, data: Record<string, unknown>): Record<string, unknown> {
  const kind = eventKind(kindKey)
  const shape = (kind.data as z.ZodObject<z.ZodRawShape>).shape ?? {}
  const allowed = [...Object.keys(shape), ...(EXTRA_DATA_KEYS[kindKey] ?? [])]
  const clean: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined || value === null || value === '') continue
    if (!allowed.includes(key)) {
      throw new Error(`wydarzenie „${kind.label}" nie ma pola data.${key}. Dozwolone: ${allowed.join(', ') || '(żadne)'}`)
    }
    clean[key] = value
  }
  const parsed = kind.data.safeParse(clean)
  const read = (parsed.success ? parsed.data : {}) as Record<string, unknown>
  for (const key of Object.keys(clean)) {
    if (!(key in shape)) continue
    if (read[key] === undefined) throw new Error(`data.${key} = ${JSON.stringify(clean[key])} nie pasuje do wydarzenia „${kind.label}" (zły typ albo wartość)`)
    clean[key] = read[key]
  }
  return clean
}

export interface EventInput {
  kind: string
  /** `YYYY-MM-DD` */
  date: string
  /** Ostatni dzień włącznie (tylko rodzaje wielodniowe). */
  endDate?: string
  /** `HH:mm` (tylko rodzaje z godziną: lead, odpowiedź, follow-up). */
  time?: string
  /** Projekt: id albo nazwa. */
  project?: string
  title?: string
  notes?: string
  data?: Record<string, unknown>
  /** Stały identyfikator źródła (np. id wiadomości) — drugi zapis z tym samym `ref` jest odrzucany. */
  ref?: string
  allowDuplicate?: boolean
}

function eventStart(kindKey: string, date: string, time: string | undefined, endDate: string | undefined): { start: string; end?: string } {
  const kind = eventKind(kindKey)
  if (!DATE.test(date)) throw new Error(`data „${date}" — oczekiwano YYYY-MM-DD`)
  if (time !== undefined) {
    if (!TIME.test(time)) throw new Error(`godzina „${time}" — oczekiwano HH:mm`)
    if (!kind.timed) throw new Error(`wydarzenie „${kind.label}" nie ma godziny`)
  }
  if (endDate !== undefined && endDate !== date) {
    if (!DATE.test(endDate)) throw new Error(`data końca „${endDate}" — oczekiwano YYYY-MM-DD`)
    if (!kind.range) throw new Error(`wydarzenie „${kind.label}" jest jednodniowe`)
    if (endDate < date) throw new Error('data końca jest przed datą początku')
    return { start: date, end: endDate }
  }
  return { start: time ? `${date}T${time}` : date }
}

const invoiceNumber = (event: Pick<TimelineEvent, 'data'>): string => clientKey(String(event.data?.number ?? ''))

export function planEvents(hub: HubData, inputs: EventInput[], meta: PlanMeta): Planned {
  if (inputs.length === 0) throw new Error('podaj co najmniej jedno wydarzenie')
  const nowIso = meta.now.toISOString()
  const planned: TimelineEvent[] = []
  const hints: string[] = []
  const summary: Record<string, unknown>[] = []

  inputs.forEach((input, index) => {
    const where = inputs.length > 1 ? `wydarzenie ${index + 1}: ` : ''
    try {
      if (!isKnownKind(input.kind)) throw new Error(`nieznany rodzaj „${input.kind}"`)
      if (input.kind === 'gear_purchase') throw new Error('zakup sprzętu żyje w katalogu sprzętu, nie w wydarzeniach — tego serwer jeszcze nie zapisuje')
      const kind = eventKind(input.kind)
      const project = input.project ? findProject(hub, input.project) : null
      if (kind.scope === 'project' && !project) throw new Error(`wydarzenie „${kind.label}" musi należeć do projektu`)
      if (kind.scope === 'business' && project) throw new Error(`wydarzenie „${kind.label}" jest firmowe — bez projektu`)
      const { start, end } = eventStart(input.kind, input.date, input.time, input.endDate)
      const data = checkData(input.kind, input.data ?? {})
      if (input.kind === 'invoice_sent' && (!data.number || data.amountNetto === undefined)) {
        throw new Error('faktura wymaga data.number i data.amountNetto (kwota netto w zł)')
      }

      const all = [...hub.allEvents, ...planned]
      const alive = all.filter((e) => !e.deletedAt)
      if (input.ref) {
        const seen = all.find((e) => e.source?.ref === input.ref)
        if (seen) throw new Error(`źródło „${input.ref}" jest już w hubie (${seen.id}${seen.deletedAt ? ', usunięte przez użytkownika' : ''}) — nie zapisuję drugi raz`)
      }
      if (!input.allowDuplicate) {
        if (input.kind === 'invoice_sent') {
          const twin = alive.find((e) => e.kind === 'invoice_sent' && invoiceNumber(e) === clientKey(String(data.number)))
          if (twin) throw new Error(`faktura ${String(data.number)} już jest w hubie (${twin.id}, ${twin.start}) — popraw ją przez event_update albo podaj allowDuplicate`)
        }
        const same = alive.find((e) => e.kind === input.kind && e.projectId === (project?.id ?? null) && e.start === start && (e.end ?? '') === (end ?? '') && e.title === (input.title ?? ''))
        if (same && input.kind !== 'invoice_sent') throw new Error(`takie samo wydarzenie już jest (${same.id}) — podaj allowDuplicate, jeśli ma być drugie`)
      }
      if (input.kind === 'invoice_paid' && project) {
        const number = clientKey(String(data.number ?? ''))
        const invoices = alive.filter((e) => e.kind === 'invoice_sent' && e.projectId === project.id)
        if (!number) hints.push(`${where}wpłata bez numeru faktury — hub nie sparuje jej z konkretną fakturą.`)
        else if (!invoices.some((e) => invoiceNumber(e) === number)) hints.push(`${where}w projekcie „${project.name}" nie ma faktury ${String(data.number)} — wpłata zostanie niesparowana.`)
      }

      const event: TimelineEvent = {
        id: createEventId(),
        kind: input.kind,
        projectId: project?.id ?? null,
        start,
        ...(end ? { end } : {}),
        title: input.title ?? '',
        notes: input.notes ?? '',
        data,
        source: { type: 'mcp', ...(input.ref ? { ref: input.ref } : {}), tool: meta.tool, ...(meta.note ? { note: meta.note } : {}) },
        createdAt: nowIso,
        updatedAt: nowIso,
      }
      planned.push(event)
      summary.push({ id: event.id, kind: kind.label, date: start, end, project: project?.name, title: event.title || undefined, data: Object.keys(data).length ? data : undefined })
      if (project) {
        const suggested = statusSuggestion(project.status, input.kind)
        if (suggested) hints.push(`${where}„${kind.label}" zwykle oznacza status „${PROJECT_STATUS_LABELS[suggested]}" (projekt „${project.name}" ma „${PROJECT_STATUS_LABELS[project.status]}"). Statusu nie zmieniam sam — zapytaj i użyj project_update.`)
      }
    } catch (error) {
      throw new Error(`${where}${error instanceof Error ? error.message : String(error)}`)
    }
  })

  return {
    changes: planned.map((event) => ({ op: 'add', file: EVENTS, item: event as unknown as Item, label: `${eventKind(event.kind).label} ${event.start}` })),
    summary,
    hints: [...new Set(hints)],
  }
}

export interface EventPatch {
  id: string
  date?: string
  endDate?: string | null
  time?: string | null
  project?: string | null
  title?: string
  notes?: string
  /** Scalane z istniejącymi polami; `null` usuwa pole. */
  data?: Record<string, unknown>
}

function liveEvent(hub: HubData, id: string): TimelineEvent {
  const event = hub.allEvents.find((e) => e.id === id)
  if (!event) throw new Error(`nie ma wydarzenia ${id}`)
  if (event.deletedAt) throw new Error(`wydarzenie ${id} jest usunięte`)
  return event
}

export function planEventUpdate(hub: HubData, patch: EventPatch): Planned {
  const event = liveEvent(hub, patch.id)
  const kind = eventKind(event.kind)
  const set: Record<string, unknown> = {}
  const unset: string[] = []

  if (patch.date !== undefined || patch.time !== undefined || patch.endDate !== undefined) {
    const [oldDate, oldTime] = event.start.split('T')
    const date = patch.date ?? oldDate
    const time = patch.time === null ? undefined : (patch.time ?? oldTime)
    const endDate = patch.endDate === null ? undefined : (patch.endDate ?? event.end)
    const { start, end } = eventStart(event.kind, date, time, endDate)
    set.start = start
    if (end) set.end = end
    else if (event.end) unset.push('end')
  }
  if (patch.project !== undefined) {
    const project = patch.project === null ? null : findProject(hub, patch.project)
    if (kind.scope === 'project' && !project) throw new Error(`wydarzenie „${kind.label}" musi należeć do projektu`)
    if (kind.scope === 'business' && project) throw new Error(`wydarzenie „${kind.label}" jest firmowe — bez projektu`)
    set.projectId = project?.id ?? null
  }
  if (patch.title !== undefined) set.title = patch.title
  if (patch.notes !== undefined) set.notes = patch.notes
  if (patch.data) {
    const merged: Record<string, unknown> = { ...event.data }
    const incoming: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(patch.data)) {
      if (value === null) delete merged[key]
      else incoming[key] = value
    }
    set.data = { ...merged, ...checkData(event.kind, incoming) }
    if (event.kind === 'invoice_sent') {
      const data = set.data as Record<string, unknown>
      if (!data.number || data.amountNetto === undefined) throw new Error('faktura wymaga data.number i data.amountNetto')
      const twin = hub.events.find((e) => e.id !== event.id && e.kind === 'invoice_sent' && invoiceNumber(e) === clientKey(String(data.number)))
      if (twin) throw new Error(`faktura ${String(data.number)} już jest w hubie (${twin.id})`)
    }
  }
  if (Object.keys(set).length + unset.length === 0) throw new Error('nie podano żadnej zmiany')
  return {
    changes: [{ op: 'update', file: EVENTS, id: event.id, set, unset, label: `${kind.label} ${event.start}` }],
    summary: [{ id: event.id, kind: kind.label, changed: [...Object.keys(set), ...unset] }],
    hints: [],
  }
}

export function planEventDelete(hub: HubData, ids: string[], now: Date): Planned {
  if (ids.length === 0) throw new Error('podaj id wydarzeń')
  const events = [...new Set(ids)].map((id) => liveEvent(hub, id))
  return {
    changes: events.map((event) => ({ op: 'update', file: EVENTS, id: event.id, set: { deletedAt: now.toISOString() }, label: `usunięcie: ${eventKind(event.kind).label} ${event.start}` })),
    summary: events.map((event) => ({ id: event.id, kind: eventKind(event.kind).label, date: event.start, title: event.title || undefined, deleted: true })),
    hints: ['Usunięcie jest miękkie — agent_undo albo „Cofnij" w hubie je przywraca.'],
  }
}

// ── Projekty ─────────────────────────────────────────────────────────────────

export interface ProjectFields {
  name?: string
  client?: string
  status?: ProjectStatus
  /** Data księgowa `YYYY-MM-DD`. */
  date?: string
  notes?: string
  leadSource?: string
  contact?: { name?: string; email?: string; phone?: string }
}

const newProjectId = (now: Date): string => `p-${now.getTime()}-${Math.random().toString(36).slice(2, 9)}`

/** Rekord nowego projektu bez wyceny (wycenę dokłada `quote_save` albo hub). */
export function newProject(hub: HubData, fields: ProjectFields & { name: string; client: string }, meta: PlanMeta): Project {
  const name = fields.name.trim()
  const client = fields.client.trim()
  if (!name) throw new Error('podaj nazwę projektu')
  if (!client) throw new Error('podaj klienta')
  if (fields.date !== undefined && !DATE.test(fields.date)) throw new Error(`data „${fields.date}" — oczekiwano YYYY-MM-DD`)
  const nowIso = meta.now.toISOString()
  const source: AgentSource = { type: 'mcp', tool: meta.tool, at: nowIso, ...(meta.note ? { note: meta.note } : {}) }
  return {
    id: newProjectId(meta.now),
    name,
    client,
    status: fields.status ?? 'quote',
    date: fields.date ?? hub.today,
    createdAt: nowIso,
    updatedAt: nowIso,
    quote: null,
    financials: null,
    equipment: [],
    notes: fields.notes ?? '',
    ...(fields.leadSource ? { leadSource: fields.leadSource } : {}),
    ...(fields.contact ? { contact: { name: fields.contact.name ?? '', email: fields.contact.email ?? '', phone: fields.contact.phone ?? '' } } : {}),
    // Bezpiecznik (plan §1, decyzja 3): rekord zapisany przez agenta jest oznaczony.
    agentSource: source,
  } as unknown as Project
}

/**
 * Zmiana pól projektu. Status idzie regułami aplikacji: przyjęcie zlecenia
 * zamraża zatwierdzoną cenę i dopisuje „Zlecenie potwierdzone"; przy kilku
 * wariantach wyceny wybór wariantu należy do M.J. w hubie.
 */
export function planProjectUpdate(hub: HubData, query: string, fields: ProjectFields, meta: PlanMeta): Planned {
  const project = findProject(hub, query)
  const set: Record<string, unknown> = {}
  const changes: Change[] = []
  const hints: string[] = []

  if (fields.name !== undefined) {
    if (!fields.name.trim()) throw new Error('nazwa projektu nie może być pusta')
    set.name = fields.name.trim()
  }
  if (fields.client !== undefined) {
    if (!fields.client.trim()) throw new Error('klient nie może być pusty')
    set.client = fields.client.trim()
    const known = hub.projects.some((p) => p.id !== project.id && clientKey(p.client) === clientKey(fields.client ?? ''))
    if (!known) hints.push(`„${fields.client.trim()}" to nowy klient w hubie — jeśli miał być istniejący, sprawdź pisownię w hub_clients.`)
  }
  if (fields.date !== undefined) {
    if (!DATE.test(fields.date)) throw new Error(`data „${fields.date}" — oczekiwano YYYY-MM-DD`)
    set.date = fields.date
  }
  if (fields.notes !== undefined) set.notes = fields.notes
  if (fields.leadSource !== undefined) set.leadSource = fields.leadSource
  if (fields.contact) {
    const current = (project.contact ?? {}) as Record<string, unknown>
    set.contact = { name: '', email: '', phone: '', ...current, ...Object.fromEntries(Object.entries(fields.contact).filter(([, v]) => v !== undefined)) }
  }
  if (fields.status !== undefined && fields.status !== project.status) {
    if (!PROJECT_STATUSES.includes(fields.status)) throw new Error(`nieznany status „${fields.status}"`)
    if (asksWhichVariant(project, fields.status)) {
      throw new Error(`projekt „${project.name}" ma kilka wariantów wyceny — który przyjął klient, wybiera M.J. w hubie (zmiana statusu tam zapyta o wariant)`)
    }
    const patch = statusChangePatch(project, fields.status, meta.now)
    Object.assign(set, patch)
    if (patch.quote) hints.push('Przyjęcie zlecenia: zatwierdzona cena została zamrożona na dzisiejszej sumie PDF (jak przy zmianie statusu w hubie).')
    const won = wonEventToAdd(project, hub.allEvents, fields.status, hub.today)
    if (won) {
      const nowIso = meta.now.toISOString()
      const event: TimelineEvent = { id: createEventId(), ...won, notes: '', source: { type: 'mcp', tool: meta.tool }, createdAt: nowIso, updatedAt: nowIso }
      changes.push({ op: 'add', file: EVENTS, item: event as unknown as Item, label: `Zlecenie potwierdzone ${won.start}` })
      hints.push('Dopisano wydarzenie „Zlecenie potwierdzone" z dzisiejszą datą (z niego eksport do Google Ads bierze datę wygranej).')
    }
  }
  if (Object.keys(set).length === 0) throw new Error('nie podano żadnej zmiany')
  changes.unshift({ op: 'update', file: PROJECTS, id: project.id, set, label: `projekt „${project.name}"` })
  return {
    changes,
    summary: [{ id: project.id, name: (set.name as string) ?? project.name, changed: Object.keys(set).filter((k) => k !== 'quote' && k !== 'financials'), status: set.status ? PROJECT_STATUS_LABELS[set.status as ProjectStatus] : undefined }],
    hints,
  }
}

// ── Ekipa ────────────────────────────────────────────────────────────────────

export interface CrewInput {
  /** Istniejąca osoba (id albo imię i nazwisko) — brak = nowa osoba. */
  person?: string
  name?: string
  /** Role: id albo nazwy z hub_price_list. */
  roles?: string[]
  /** Ile bierze ode mnie za dzień (zł netto). */
  rate?: number
  /** Własne stawki w konkretnych rolach. */
  roleRates?: { role: string; rate: number; note?: string }[]
  phone?: string
  email?: string
  city?: string
  notes?: string
}

export function planCrew(hub: HubData, input: CrewInput, meta: PlanMeta): Planned {
  const roles = hub.crewRoles.filter((role) => !role.retiredAt)
  const roleId = (query: string): string => pick(roles, query, 'roli').id
  const roleIds = input.roles?.map(roleId)
  const roleRates = input.roleRates ? normalizeRoleRates(input.roleRates.map((r) => ({ roleId: roleId(r.role), rate: r.rate, ...(r.note ? { note: r.note } : {}) }))) : undefined

  if (!input.person) {
    const name = input.name?.trim()
    if (!name) throw new Error('nowa osoba wymaga imienia i nazwiska (name)')
    const twin = hub.crew.find((member) => clientKey(member.name) === clientKey(name))
    if (twin) throw new Error(`osoba „${twin.name}" już jest w ekipie (${twin.id}) — podaj ją w polu person, żeby zmienić dane`)
    const member = createCrewMember(
      { name, roleIds, rate: input.rate, roleRates, contact: { ...(input.phone ? { phone: input.phone } : {}), ...(input.email ? { email: input.email } : {}) }, city: input.city, notes: input.notes },
      meta.now
    )
    const source: AgentSource = { type: 'mcp', tool: meta.tool, at: meta.now.toISOString(), ...(meta.note ? { note: meta.note } : {}) }
    const record = { ...member, agentSource: source } as CrewMember
    return {
      changes: [{ op: 'add', file: CREW, item: record as unknown as Item, label: `osoba „${name}"` }],
      summary: [{ id: member.id, name, roles: roleIds, rate: member.rate, added: true }],
      hints: roleIds?.length ? [] : ['Osoba bez roli nie pojawi się na górze list wyboru w wycenie — dodaj role, jeśli je znasz.'],
    }
  }

  const member = pick(hub.crew, input.person, 'osoby')
  const set: Record<string, unknown> = {}
  if (input.name !== undefined) {
    if (!input.name.trim()) throw new Error('imię i nazwisko nie może być puste')
    set.name = input.name.trim()
  }
  if (roleIds) set.roleIds = [...new Set(roleIds)]
  if (input.rate !== undefined) set.rate = input.rate
  if (roleRates) set.roleRates = roleRates
  if (input.phone !== undefined || input.email !== undefined) {
    set.contact = { ...(member.contact ?? {}), ...(input.phone !== undefined ? { phone: input.phone } : {}), ...(input.email !== undefined ? { email: input.email } : {}) }
  }
  if (input.city !== undefined) set.city = input.city
  if (input.notes !== undefined) set.notes = input.notes
  if (Object.keys(set).length === 0) throw new Error('nie podano żadnej zmiany')
  return {
    changes: [{ op: 'update', file: CREW, id: member.id, set, label: `osoba „${member.name}"` }],
    summary: [{ id: member.id, name: (set.name as string) ?? member.name, changed: Object.keys(set) }],
    hints: set.rate !== undefined || set.roleRates ? ['Nowa stawka działa w nowych wycenach; zapisane wyceny trzymają swoje stawki.'] : [],
  }
}

// ── Dziennik ─────────────────────────────────────────────────────────────────

/** Zwarty widok dziennika: najnowsze na górze. */
export function journalView(entries: JournalEntry[], arg: { limit?: number; since?: string; file?: string; includeUndone?: boolean } = {}) {
  const limit = Math.min(Math.max(arg.limit ?? 20, 1), 100)
  const rows = [...entries]
    .reverse()
    .filter((entry) => (arg.includeUndone === false ? !entry.undoneAt && !entry.undoes : true))
    .filter((entry) => !arg.since || entry.at.slice(0, 10) >= arg.since)
    .filter((entry) => !arg.file || entry.changes.some((change) => change.file === arg.file))
  return {
    total: rows.length,
    shown: Math.min(rows.length, limit),
    entries: rows.slice(0, limit).map((entry) => ({
      id: entry.id,
      at: entry.at,
      tool: entry.tool,
      note: entry.note,
      undone: entry.undoneAt ? `cofnięty ${entry.undoneAt}` : undefined,
      undoes: entry.undoes,
      changes: entry.changes.map((change) => ({
        what: change.label,
        op: change.op === 'add' ? 'dodano' : change.op === 'remove' ? 'usunięto' : 'zmieniono',
        id: change.id,
        file: change.file,
        fields: change.op === 'update' ? [...new Set([...Object.keys(change.after ?? {}), ...Object.keys(change.before ?? {})])].filter((k) => k !== 'quote' && k !== 'financials') : undefined,
      })),
    })),
  }
}

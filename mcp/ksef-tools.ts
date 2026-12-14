/**
 * Faktury sprzedaży z KSeF dla agenta (docs/PLAN-MCP.md, etap 3; docs/PLAN-KSEF.md §7).
 *
 * To jest ekran Finanse → „Zgodność z KSeF" wystawiony przez MCP: ta sama
 * funkcja `reconcileKsef` zestawia kopię faktur z KSeF z projektami huba i
 * proponuje zmiany; tu je tylko pokazujemy zwięźle (`ksefReview`) i zamieniamy
 * na plan zapisu dla wskazanych projektów (`planKsefApply`). Żadnej własnej
 * reguły dopasowania ani kwoty tu nie ma.
 *
 * KSeF pozostaje tylko do odczytu: kopię odświeża istniejące `ksef-sync`
 * (token z Pęku kluczy, samo „Przeglądanie faktur"); niczego nie wystawiamy.
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { clientDetailsSchema } from '../lib/client-details'
import { createEventId, type TimelineEvent } from '../lib/event-types'
import { KSEF_DIR, KSEF_SALES_FILE, parseKsefCache, type KsefCache } from '../lib/ksef-cache'
import {
  applyEventUpdate,
  KSEF_DECISIONS_FILE,
  KSEF_FROM,
  ksefDecisionSchema,
  MATCH_REASON_TEXT,
  reconcileKsef,
  type KsefChange,
  type KsefDecision,
  type KsefDocument,
  type ReconcileResult,
  type ReconcileRow,
} from '../lib/ksef-reconcile'
import { PROJECT_STATUS_LABELS } from '../lib/project-types'
import { readCollection, type HubData } from './hub-data'
import type { Change, Item } from './hub-write'
import { findProject, type Planned, type PlanMeta } from './write-tools'

const DETAILS_FILE = 'client-details.json'
const round = (n: number | null | undefined): number | null => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 100) / 100 : null)

export function readSalesCache(dir: string, file: string = KSEF_SALES_FILE): KsefCache | null {
  const path = join(dir, KSEF_DIR, file)
  if (!existsSync(path)) return null
  try {
    return parseKsefCache(JSON.parse(readFileSync(path, 'utf8')))
  } catch {
    return null
  }
}

/** Zapisane decyzje z nałożonymi nowymi (to samo `id` = nowa wygrywa). */
export function decisionsWith(dir: string, extra: KsefDecision[] = []): KsefDecision[] {
  const overridden = new Set(extra.map((d) => d.id))
  return [...readCollection(dir, KSEF_DECISIONS_FILE, ksefDecisionSchema).filter((d) => !overridden.has(d.id)), ...extra]
}

/** Zapis decyzji: zmiana istniejącej albo nowy rekord (jak `upsertKsefDecision` w hubie). */
export function decisionChange(dir: string, decision: KsefDecision, label: string): Change {
  const exists = readCollection(dir, KSEF_DECISIONS_FILE, ksefDecisionSchema).some((d) => d.id === decision.id)
  if (!exists) return { op: 'add', file: KSEF_DECISIONS_FILE, item: decision as unknown as Item, label }
  const { id, ...fields } = decision
  // Pola, których nowa decyzja nie ma, znikają — inaczej stary numer faktury albo kwota zostałyby w rekordzie.
  const unset = ['ksefNumber', 'eventId', 'amount', 'category'].filter((key) => !(key in fields))
  return { op: 'update', file: KSEF_DECISIONS_FILE, id, set: fields, unset, label }
}

/** Zestawienie jak na ekranie; `extraDecisions` = przypisania, które użytkownik właśnie zatwierdził. */
export function reconcile(hub: HubData, cache: KsefCache, from: string, to: string, extraDecisions: KsefDecision[] = []): ReconcileResult {
  return reconcileKsef({
    projects: hub.projects.map((p) => ({ id: p.id, name: p.name, client: p.client ?? '', status: p.status, date: p.date ?? '' })),
    expected: new Map([...hub.money].map(([id, m]) => [id, m.expected])),
    extras: new Map([...hub.money].map(([id, m]) => [id, m.extras.map((e) => ({ id: e.id, amount: e.amount, what: e.what }))])),
    events: hub.allEvents,
    invoices: cache.invoices,
    details: readCollection(hub.dir, DETAILS_FILE, clientDetailsSchema),
    decisions: decisionsWith(hub.dir, extraDecisions),
    inPeriod: (day) => !!day && day >= from && day <= to,
    now: new Date().toISOString(),
  })
}

const invoiceRow = (document: KsefDocument) => ({
  number: document.sale.invoiceNumber,
  ksefNumber: document.sale.ksefNumber,
  issued: document.sale.issueDate,
  buyer: document.sale.counterpartyName,
  net: round(document.amount),
  currency: document.sale.currency === 'PLN' ? undefined : document.sale.currency,
  corrections: document.corrections.length || undefined,
  match: MATCH_REASON_TEXT[document.reason],
})

function changeText(change: KsefChange): string {
  if (change.kind === 'create') return `dopisze fakturę ${String(change.data.number ?? '')} z ${change.start} na ${String(change.data.amountNetto ?? '?')} zł netto`
  if (change.kind === 'update') {
    return `poprawi wpis faktury: ${change.fields.map((f) => `${f.field.replace(/^data\./, '')} ${JSON.stringify(f.before ?? null)} → ${JSON.stringify(f.after ?? null)}`).join(', ')}`
  }
  if (change.kind === 'details') return `zapisze dane klienta: ${change.record.legalName}${change.record.nip ? `, NIP ${change.record.nip}` : ''}`
  return `(tylko w hubie) propozycja zmiany nazwy klienta „${change.from}” → „${change.to}”`
}

const STATUS_TEXT: Record<ReconcileRow['status'], string> = {
  ok: 'zgodne',
  changes: 'do zapisania',
  amount: 'różnica kwot — do decyzji',
  accepted: 'różnica przyjęta',
  awaiting: 'czeka na korektę',
  missing: 'zakończony, brak faktury w KSeF',
  no_invoice: 'bez faktury (decyzja)',
  waiting: 'w realizacji, jeszcze bez faktury',
}

export interface ReviewArg {
  /** Daty wystawienia `YYYY-MM-DD`; domyślnie od startu KSeF do dziś. */
  from?: string
  to?: string
  /** Także wiersze zgodne (domyślnie tylko to, co wymaga uwagi). */
  includeOk?: boolean
}

export function ksefReview(hub: HubData, arg: ReviewArg = {}) {
  const cache = readSalesCache(hub.dir)
  if (!cache) throw new Error('w hubie nie ma jeszcze kopii faktur z KSeF — uruchom ksef_sync')
  const result = reconcile(hub, cache, arg.from ?? KSEF_FROM, arg.to ?? '9999-12-31')
  const names = new Map(hub.projects.map((p) => [p.id, p.name]))
  const writable = (row: ReconcileRow) => row.changes.some((c) => c.kind !== 'client')
  const rows = result.rows.filter((row) => arg.includeOk || row.status !== 'ok' || writable(row))
  const count = (status: ReconcileRow['status']) => result.rows.filter((r) => r.status === status).length
  return {
    copy: {
      fetchedAt: cache.fetchedAt,
      syncedTo: cache.syncedTo,
      salesInvoices: cache.invoices.length,
      withoutDetailsYet: result.pendingDetails || undefined,
    },
    summary: {
      ok: count('ok'),
      toSave: result.rows.filter(writable).length,
      amountDifference: count('amount'),
      doneWithoutInvoice: count('missing'),
      inProgressWithoutInvoice: count('waiting'),
      invoicesWithoutProject: result.unassigned.length,
    },
    projects: rows.map((row) => ({
      projectId: row.project.id,
      project: row.project.name,
      client: row.project.client,
      projectStatus: PROJECT_STATUS_LABELS[row.project.status],
      state: STATUS_TEXT[row.status],
      hubValue: round(row.hubValue),
      ksefTotal: round(row.ksefTotal),
      difference: row.diff ? round(row.diff) : undefined,
      invoices: row.documents.map(invoiceRow),
      wouldSave: row.changes.filter((c) => c.kind !== 'client').map(changeText),
      alsoSuggested: row.changes.filter((c) => c.kind === 'client').map(changeText),
      needsCheck: row.documents.some((d) => d.reason === 'suggested') ? 'dopasowanie tylko po kwocie — potwierdź projekt z użytkownikiem' : undefined,
      hubInvoicesNotInKsef: row.extraHubInvoices.map((e) => `${String(e.data?.number ?? e.title)} (${e.start})`),
      matchingUnassignedInvoices: row.invoiceCandidates.map((c) => ({ ksefNumber: c.id, why: c.reasons })),
    })),
    invoicesWithoutProject: result.unassigned.map(({ document, detached, candidates }) => ({
      ...invoiceRow(document),
      match: undefined,
      detachedByUser: detached || undefined,
      candidates: candidates.map((c) => ({ projectId: c.id, project: names.get(c.id), why: c.reasons })),
    })),
    howToSave: 'Pokaż listę użytkownikowi. Po jego zgodzie: ksef_apply z id projektów; fakturę bez projektu przypisz przez assign [{ksefNumber, project}]. Różnice kwot i zmiany nazw klientów rozstrzyga się w hubie (Finanse → Zgodność z KSeF).',
  }
}

export interface ApplyArg {
  /** Projekty (id albo nazwa), których zmiany z przeglądu zapisać. */
  projects?: string[]
  /** Przypisanie faktury bez projektu: numer KSeF → projekt. Zapisuje decyzję i fakturę. */
  assign?: { ksefNumber: string; project: string }[]
}

/** Zamienia zatwierdzone wiersze przeglądu na plan zapisu — te same zmiany, które robi przycisk „Zastosuj". */
export function planKsefApply(hub: HubData, arg: ApplyArg, meta: PlanMeta): Planned {
  const cache = readSalesCache(hub.dir)
  if (!cache) throw new Error('w hubie nie ma jeszcze kopii faktur z KSeF — uruchom ksef_sync')
  const nowIso = meta.now.toISOString()
  const assigned = (arg.assign ?? []).map(({ ksefNumber, project }) => {
    if (!cache.invoices.some((i) => i.ksefNumber === ksefNumber)) throw new Error(`w kopii KSeF nie ma faktury o numerze KSeF ${ksefNumber}`)
    return { ksefNumber, project: findProject(hub, project) }
  })
  const decisions: KsefDecision[] = assigned.map(({ ksefNumber, project }) => ({ id: `assign:${ksefNumber}`, kind: 'assign', projectId: project.id, ksefNumber, at: nowIso }))
  const wanted = [...new Set([...(arg.projects ?? []).map((q) => findProject(hub, q).id), ...assigned.map((a) => a.project.id)])]
  if (wanted.length === 0) throw new Error('podaj projekty do zapisania albo przypisania faktur')

  const result = reconcile(hub, cache, '0000-01-01', '9999-12-31', decisions)
  const changes: Change[] = []
  const summary: Record<string, unknown>[] = []
  const hints: string[] = []

  decisions.forEach((decision) => changes.push(decisionChange(hub.dir, decision, `przypisanie faktury ${decision.ksefNumber} do projektu`)))

  const savedDetails = new Set(readCollection(hub.dir, DETAILS_FILE, clientDetailsSchema).map((d) => d.id))
  for (const projectId of wanted) {
    const row = result.rows.find((r) => r.project.id === projectId)
    const name = hub.projects.find((p) => p.id === projectId)?.name ?? projectId
    if (!row || row.documents.length === 0) throw new Error(`projekt „${name}” nie ma w KSeF faktury do zapisania — sprawdź ksef_review`)
    const saved: string[] = []
    for (const change of row.changes) {
      if (change.kind === 'create') {
        const event: TimelineEvent = {
          id: createEventId(),
          kind: 'invoice_sent',
          projectId,
          start: change.start,
          title: change.title,
          notes: change.notes,
          data: change.data,
          // Jak przycisk „Zastosuj" w hubie (źródło KSeF), z dopiskiem, że zrobił to agent.
          source: { type: 'ksef', ref: `ksef:${change.ksefNumber}`, via: 'mcp', tool: meta.tool, ...(meta.note ? { note: meta.note } : {}) },
          createdAt: nowIso,
          updatedAt: nowIso,
        }
        changes.push({ op: 'add', file: 'events.json', item: event as unknown as Item, label: `${change.title} (${name})` })
      } else if (change.kind === 'update') {
        const event = hub.allEvents.find((e) => e.id === change.eventId)
        if (!event) continue
        const next = applyEventUpdate(event, change, nowIso)
        changes.push({
          op: 'update',
          file: 'events.json',
          id: event.id,
          set: { projectId: next.projectId, start: next.start, data: next.data, updatedFrom: next.updatedFrom },
          label: `poprawka faktury z KSeF (${name})`,
        })
      } else if (change.kind === 'details') {
        const record = change.record as unknown as Item
        // Dwa projekty tego samego klienta w jednym wywołaniu: dane klienta zapisujemy raz.
        if (changes.some((c) => c.file === DETAILS_FILE && (c.op === 'add' ? c.item.id : c.id) === record.id)) continue
        const { id, ...fields } = record
        if (savedDetails.has(record.id)) changes.push({ op: 'update', file: DETAILS_FILE, id, set: fields, label: `dane klienta ${change.record.legalName}` })
        else changes.push({ op: 'add', file: DETAILS_FILE, item: record, label: `dane klienta ${change.record.legalName}` })
      } else {
        hints.push(`„${name}”: ${changeText(change)} — do decyzji w hubie.`)
        continue
      }
      saved.push(changeText(change))
    }
    if (saved.length === 0 && !assigned.some((a) => a.project.id === projectId)) throw new Error(`projekt „${name}” jest już zgodny z KSeF — nie ma czego zapisywać`)
    if (row.status === 'amount') hints.push(`„${name}”: faktury ${round(row.ksefTotal)} zł, w hubie ${round(row.hubValue)} zł (różnica ${round(row.diff)} zł) — rozstrzygnij w hubie: Finanse → Zgodność z KSeF.`)
    if (row.documents.some((d) => d.reason === 'suggested')) hints.push(`„${name}”: faktura dopasowana tylko po kwocie (inna nazwa klienta).`)
    summary.push({ projectId, project: name, saved, invoices: row.documents.map((d) => `${d.sale.invoiceNumber} · ${round(d.amount)} ${d.sale.currency}`) })
  }
  return { changes, summary, hints }
}

/**
 * Faktury zakupowe z KSeF i wyciąg z banku dla agenta (docs/PLAN-MCP.md, etap 3).
 *
 * Zakupy: `purchaseBook` (Sprzęt → „Zakupy KSeF") rozpisuje faktury na wiersze, a
 * rozstrzygnięcia to te same decyzje, które zapisuje hub: kategoria wydatku
 * (`purchase_category`), „nie dotyczy firmy" i udział VAT do odliczenia
 * (`purchase_vat`). Przypisania wiersza do pozycji sprzętu tu nie ma — to zapis w
 * katalogu sprzętu.
 *
 * Bank: `matchPayments` + `paymentChanges` (Finanse → „Zgodność z KSeF") — która
 * faktura jest zapłacona i jaką wpłatę zapisać w projekcie. Podatki i ZUS hub liczy
 * wprost z wyciągu (`taxSummary`), więc po wczytaniu pliku nie ma czego zapisywać.
 *
 * Żadnej własnej reguły dopasowania ani kwoty tu nie ma.
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'
import {
  bankDecisionId,
  matchPayments,
  payableInvoices,
  PAYMENT_REASON_TEXT,
  paymentChanges,
  paymentView,
  applyPaymentUpdate,
  type BankMatchResult,
  type PaymentChange,
} from '../lib/bank-match'
import {
  BANK_DIR,
  BANK_FILE,
  bankCopyFile,
  bankCoveredTo,
  decodeBankFile,
  EMPTY_BANK,
  mergeBankFile,
  parseBankCopy,
  parseMbankList,
  type BankCopy,
  type BankOperation,
} from '../lib/bank-statement'
import { createEventId, type TimelineEvent } from '../lib/event-types'
import { KSEF_PURCHASES_FILE } from '../lib/ksef-cache'
import {
  categoryDecision,
  categoryDecisionIds,
  lineCategoryDecisionId,
  PURCHASE_BUCKET_LABEL,
  PURCHASE_CATEGORIES,
  purchaseBook,
  purchaseTotals,
  type PurchaseCategory,
  type PurchaseEntry,
  type PurchaseLine,
} from '../lib/ksef-purchases'
import { KSEF_DECISIONS_FILE, KSEF_FROM, type KsefDecision } from '../lib/ksef-reconcile'
import { purchaseVatDecisionId, purchaseVatShare, taxSummary } from '../lib/taxes'
import type { HubData } from './hub-data'
import type { Change, Item } from './hub-write'
import { decisionChange, decisionsWith, readSalesCache, reconcile } from './ksef-tools'
import { findProject, type Planned, type PlanMeta } from './write-tools'

const round = (n: number | null | undefined): number | null => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 100) / 100 : null)
const inRange = (from: string, to: string) => (day: string) => !!day && day >= from && day <= to

// ── Zakupy ───────────────────────────────────────────────────────────────────

export function purchaseEntries(hub: HubData, extra: KsefDecision[] = []): PurchaseEntry[] {
  const cache = readSalesCache(hub.dir, KSEF_PURCHASES_FILE)
  if (!cache) throw new Error('w hubie nie ma jeszcze kopii faktur zakupu z KSeF — uruchom ksef_sync')
  return purchaseBook({ invoices: cache.invoices, decisions: decisionsWith(hub.dir, extra), items: hub.equipment })
}

function lineState(line: PurchaseLine): string {
  if (line.returned) return 'zwrócone (korekta)'
  const status = line.status
  if (status.kind === 'gear') return `sprzęt: ${status.items.map((item) => item.name).join(', ')}`
  if (status.kind === 'category') {
    const how = { line: 'wiersz', invoice: 'cała faktura', seller: 'reguła sprzedawcy', rule: 'rozpoznane przez hub' }[status.source]
    return `${PURCHASE_BUCKET_LABEL[status.category]} (${how})`
  }
  return status.kind === 'private' ? 'nie dotyczy firmy' : 'DO DECYZJI'
}

export interface PurchasesArg {
  from?: string
  to?: string
  /** Także faktury już rozstrzygnięte (domyślnie tylko te z wierszami do decyzji). */
  all?: boolean
  /** Fragment nazwy albo NIP sprzedawcy. */
  seller?: string
  limit?: number
}

export function purchasesReview(hub: HubData, arg: PurchasesArg = {}) {
  const cache = readSalesCache(hub.dir, KSEF_PURCHASES_FILE)
  const decisions = decisionsWith(hub.dir)
  const within = inRange(arg.from ?? KSEF_FROM, arg.to ?? '9999-12-31')
  const needle = arg.seller?.toLocaleLowerCase('pl')
  const period = purchaseEntries(hub).filter(
    (entry) =>
      within(entry.invoice.issueDate) &&
      (!needle || entry.invoice.counterpartyName.toLocaleLowerCase('pl').includes(needle) || entry.invoice.counterpartyNip === arg.seller),
  )
  const totals = purchaseTotals(period)
  const shown = period.filter((entry) => arg.all || entry.todo > 0)
  const limit = arg.limit ?? 40
  return {
    copy: { fetchedAt: cache?.fetchedAt, purchaseInvoices: cache?.invoices.length },
    totals: {
      invoices: totals.invoices,
      companyCost: round(totals.company),
      linesToDecide: totals.todo,
      byBucket: Object.fromEntries(Object.entries(totals.byBucket).map(([bucket, value]) => [PURCHASE_BUCKET_LABEL[bucket as keyof typeof PURCHASE_BUCKET_LABEL], round(value)])),
      note: 'Koszt = netto (przed VAT-em firmy brutto); paliwo wchodzi do kosztu firmy w połowie; „nie dotyczy firmy” nie wchodzi.',
    },
    invoices: shown.slice(0, limit).map((entry) => {
      const vat = purchaseVatShare(entry.invoice, decisions)
      return {
        ksefNumber: entry.invoice.ksefNumber,
        number: entry.invoice.invoiceNumber,
        issued: entry.invoice.issueDate,
        seller: entry.invoice.counterpartyName,
        sellerNip: entry.invoice.counterpartyNip || undefined,
        cost: round(entry.cost),
        vatDeductiblePercent: vat.percent,
        vatWhy: { decision: 'decyzja', fuel: 'paliwo rozpoznane przez hub', default: 'domyślnie' }[vat.source],
        linesToDecide: entry.todo || undefined,
        corrections: entry.corrections.length || undefined,
        lines: entry.lines.map((line) => ({ line: line.index, name: line.name.length > 90 ? `${line.name.slice(0, 90)}…` : line.name, quantity: line.quantity, cost: round(line.cost), state: lineState(line) })),
      }
    }),
    notShown: shown.length > limit ? shown.length - limit : undefined,
    categories: Object.fromEntries(PURCHASE_CATEGORIES.map((c) => [c.key, c.label])),
    howToDecide:
      'Pokaż listę użytkownikowi. Po jego decyzji: ksef_purchase_decide — category (wiersz, cała faktura albo wszystkie faktury sprzedawcy), notCompany (faktura nie dotyczy firmy), vatPercent (0/50/100). Wiersz będący sprzętem przypisuje się do katalogu w hubie (Sprzęt → Zakupy KSeF).',
  }
}

export interface PurchaseDecisionInput {
  /** Numer KSeF faktury albo jej numer (gdy jednoznaczny). */
  invoice: string
  /** Numer wiersza z przeglądu; bez niego decyzja dotyczy całej faktury. */
  line?: number
  category?: PurchaseCategory
  /** Kategoria dla wszystkich faktur tego sprzedawcy (także przyszłych). */
  allFromSeller?: boolean
  /** `true` = faktura nie dotyczy firmy; `false` = cofa to. */
  notCompany?: boolean
  vatPercent?: 0 | 50 | 100
  /** Usuwa decyzje agenta/użytkownika dla tej faktury (albo wiersza): wraca „do decyzji". */
  clear?: boolean
}

export function findPurchase(entries: PurchaseEntry[], query: string): PurchaseEntry {
  const exact = entries.filter((entry) => entry.invoice.ksefNumber === query)
  const hits = exact.length ? exact : entries.filter((entry) => entry.invoice.invoiceNumber === query)
  if (hits.length === 1) return hits[0]
  if (hits.length === 0) throw new Error(`w kopii KSeF nie ma faktury zakupu „${query}” — podaj numer KSeF z ksef_purchases`)
  throw new Error(`numer „${query}” ma ${hits.length} faktur (${hits.map((h) => h.invoice.counterpartyName).join(', ')}) — podaj numer KSeF`)
}

export function planPurchaseDecisions(hub: HubData, inputs: PurchaseDecisionInput[], meta: PlanMeta): Planned {
  const entries = purchaseEntries(hub)
  const saved = new Map(decisionsWith(hub.dir).map((d) => [d.id, d]))
  const at = meta.now.toISOString()
  const changes: Change[] = []
  const summary: Record<string, unknown>[] = []
  const hints: string[] = []
  const touched = new Set<string>()
  const put = (decision: KsefDecision, label: string) => {
    if (touched.has(decision.id)) throw new Error(`dwie decyzje w jednym wywołaniu dotyczą tego samego (${decision.id})`)
    touched.add(decision.id)
    changes.push(decisionChange(hub.dir, decision, label))
  }
  const drop = (id: string, label: string) => {
    if (!saved.has(id) || touched.has(id)) return false
    touched.add(id)
    changes.push({ op: 'remove', file: KSEF_DECISIONS_FILE, id, label })
    return true
  }

  for (const input of inputs) {
    const entry = findPurchase(entries, input.invoice)
    const { ksefNumber, invoiceNumber, counterpartyName, counterpartyNip } = entry.invoice
    const what = `${invoiceNumber} · ${counterpartyName}`
    const line = input.line === undefined ? null : entry.lines.find((l) => l.index === input.line)
    if (input.line !== undefined && !line) throw new Error(`faktura ${what} nie ma wiersza ${input.line} (są: ${entry.lines.map((l) => l.index).join(', ')})`)
    const done: string[] = []

    if (input.clear) {
      const ids = line ? [lineCategoryDecisionId(ksefNumber, line.index)] : [...categoryDecisionIds(entry), purchaseVatDecisionId(ksefNumber)]
      const removed = ids.filter((id) => drop(id, `usunięcie decyzji (${what})`)).length
      if (removed === 0) throw new Error(`faktura ${what} nie ma własnych decyzji do usunięcia`)
      done.push(`usunięto decyzje: ${removed}`)
    }
    if (input.category) {
      if (!PURCHASE_CATEGORIES.some((c) => c.key === input.category)) {
        throw new Error(`nieznana kategoria „${input.category}” — dozwolone: ${PURCHASE_CATEGORIES.map((c) => c.key).join(', ')}`)
      }
      if (input.allFromSeller && !counterpartyNip) throw new Error(`sprzedawca z faktury ${what} nie ma NIP-u — regułę sprzedawcy da się zapisać tylko po NIP-ie`)
      const scope = input.allFromSeller ? 'seller' : line ? 'line' : 'invoice'
      const label = PURCHASE_BUCKET_LABEL[input.category]
      put(categoryDecision(scope, entry, line ?? null, input.category, at), `kategoria „${label}” (${what})`)
      done.push(scope === 'seller' ? `wszystkie faktury sprzedawcy → ${label}` : scope === 'line' ? `wiersz ${line!.index} „${line!.name}” → ${label}` : `cała faktura → ${label}`)
      const gear = (line ? [line] : entry.lines).filter((l) => l.status.kind === 'gear')
      if (gear.length) hints.push(`${what}: ${gear.length} wiersz(y) to sprzęt z katalogu — kategoria ich nie zmienia.`)
    }
    if (input.notCompany !== undefined || input.vatPercent !== undefined) {
      if (line) throw new Error('„nie dotyczy firmy” i udział VAT dotyczą całej faktury — pomiń numer wiersza')
      if (input.notCompany === true && input.vatPercent) throw new Error('faktura, która nie dotyczy firmy, ma 0% VAT do odliczenia — nie podawaj innego udziału')
      const id = purchaseVatDecisionId(ksefNumber)
      if (input.notCompany === false && input.vatPercent === undefined) {
        if (saved.get(id)?.amount !== 0) throw new Error(`faktura ${what} nie jest oznaczona jako „nie dotyczy firmy”`)
        drop(id, `faktura znów dotyczy firmy (${what})`)
        done.push('znów dotyczy firmy')
      } else {
        const percent = input.notCompany ? 0 : input.vatPercent!
        if (![0, 50, 100].includes(percent)) throw new Error('udział VAT do odliczenia to 0, 50 albo 100')
        put({ id, kind: 'purchase_vat', projectId: '', ksefNumber, amount: percent, at }, `VAT do odliczenia ${percent}% (${what})`)
        done.push(percent === 0 ? 'nie dotyczy firmy (VAT 0%, poza kosztami firmy)' : `VAT do odliczenia ${percent}%`)
      }
    }
    if (done.length === 0) throw new Error(`faktura ${what}: podaj category, notCompany, vatPercent albo clear`)
    summary.push({ ksefNumber, invoice: what, cost: round(entry.cost), done })
  }
  return { changes, summary, hints }
}

// ── Bank ─────────────────────────────────────────────────────────────────────

const bankPath = (dir: string) => join(dir, BANK_DIR, BANK_FILE)

export function readBank(dir: string): BankCopy {
  const path = bankPath(dir)
  if (!existsSync(path)) return EMPTY_BANK
  const copy = parseBankCopy(JSON.parse(readFileSync(path, 'utf8')))
  if (!copy) throw new Error(`${BANK_DIR}/${BANK_FILE}: nieznany format kopii wyciągów`)
  return copy
}

export interface BankImportArg {
  /** Pełna ścieżka do pliku „Lista operacji" z mBanku (CSV). */
  path?: string
  /** Albo treść tego pliku. */
  text?: string
  name?: string
}

/** Dokłada plik z banku do kopii w hubie — to samo co „Wczytaj wyciąg" w Finansach. Znane operacje się nie dublują. */
export function importBank(dir: string, arg: BankImportArg, now: Date) {
  if (!arg.path === !arg.text) throw new Error('podaj path (ścieżka do pliku CSV z mBanku) albo text (treść pliku) — jedno z dwóch')
  if (arg.path && !isAbsolute(arg.path)) throw new Error('path musi być pełną ścieżką do pliku')
  if (arg.path && !existsSync(arg.path)) throw new Error(`nie ma pliku ${arg.path}`)
  const text = arg.path ? decodeBankFile(new Uint8Array(readFileSync(arg.path))) : arg.text!
  const parsed = parseMbankList(text)
  const before = readBank(dir)
  const merged = mergeBankFile(before, parsed, arg.name ?? (arg.path ? basename(arg.path) : 'z rozmowy z agentem'), now.toISOString())
  const path = bankPath(dir)
  let backup: string | undefined
  if (merged.added > 0 || !existsSync(path)) {
    mkdirSync(join(dir, BANK_DIR), { recursive: true })
    if (existsSync(path)) {
      mkdirSync(join(dir, 'backups'), { recursive: true })
      backup = join(dir, 'backups', `mcp-bank-operacje.${now.toISOString().replace(/[:.]/g, '-')}.json`)
      copyFileSync(path, backup)
    }
    const tmp = join(dir, BANK_DIR, `.${BANK_FILE}.mcp.tmp`)
    writeFileSync(tmp, JSON.stringify(bankCopyFile(merged.copy), null, 2))
    renameSync(tmp, path)
  }
  return {
    saved: merged.added > 0,
    filePeriod: { from: parsed.from, to: parsed.to },
    operationsInFile: parsed.operations.length,
    added: merged.added,
    alreadyKnown: parsed.operations.length - merged.added,
    totalInHub: merged.copy.operations.length,
    coveredTo: bankCoveredTo(merged.added > 0 ? merged.copy : before) || undefined,
    backup,
    next: 'bank_review pokaże, które faktury są zapłacone i co zapisać w projektach.',
  }
}

interface BankState {
  matched: BankMatchResult
  changes: Map<string, PaymentChange[]>
  documents: ReturnType<typeof reconcile>['documents']
  bank: BankCopy
}

function bankState(hub: HubData, extra: KsefDecision[] = []): BankState {
  const cache = readSalesCache(hub.dir)
  if (!cache) throw new Error('w hubie nie ma jeszcze kopii faktur z KSeF — uruchom ksef_sync')
  const bank = readBank(hub.dir)
  if (bank.operations.length === 0) throw new Error('w hubie nie ma jeszcze wyciągu z banku — wczytaj plik przez bank_import')
  const { documents } = reconcile(hub, cache, '0000-01-01', '9999-12-31', extra)
  const matched = matchPayments({ invoices: payableInvoices(documents.map((d) => d.document)), operations: bank.operations, decisions: decisionsWith(hub.dir, extra) })
  return { matched, changes: paymentChanges({ documents, payments: matched.byInvoice, events: hub.allEvents }), documents, bank }
}

const operationRow = (operation: BankOperation) => ({
  operationId: operation.id,
  date: operation.date,
  amount: round(operation.amount),
  currency: operation.currency === 'PLN' ? undefined : operation.currency,
  description: operation.description.slice(0, 140),
})

function paymentChangeText(change: PaymentChange): string {
  if (change.kind === 'create') return `dopisze wpłatę z ${change.start}: ${change.title} (${String(change.data.amountGross)} brutto)`
  return `poprawi wpłatę: ${change.fields.map((f) => `${f.field.replace(/^data\./, '')} ${JSON.stringify(f.before ?? null)} → ${JSON.stringify(f.after ?? null)}`).join(', ')}`
}

const TAX_KIND: Partial<Record<BankOperation['kind'], string>> = { tax_vat: 'VAT', tax_flat: 'ryczałt', zus: 'ZUS' }

export interface BankReviewArg {
  from?: string
  to?: string
}

export function bankReview(hub: HubData, arg: BankReviewArg = {}) {
  const { matched, changes, documents, bank } = bankState(hub)
  const from = arg.from ?? KSEF_FROM
  const to = arg.to ?? '9999-12-31'
  const within = inRange(from, to)
  const coveredTo = bankCoveredTo(bank)
  const names = new Map(hub.projects.map((p) => [p.id, p.name]))
  const projectOf = new Map(documents.map((d) => [d.document.sale.ksefNumber, d.projectId]))
  const invoices = [...matched.byInvoice.values()]
    .filter((payment) => within(payment.invoice.issueDate))
    .sort((a, b) => b.invoice.issueDate.localeCompare(a.invoice.issueDate))
    .map((payment) => {
      const view = paymentView(payment, hub.today, coveredTo)
      const state =
        view.state === 'paid'
          ? `zapłacona ${view.day}${view.daysLate ? ` (${view.daysLate} dni po terminie)` : ''}`
          : view.state === 'partial'
            ? `częściowo: wpłacono ${view.paid}, brakuje ${view.left}`
            : view.state === 'overdue'
              ? `PO TERMINIE ${view.daysLate} dni`
              : view.state === 'waiting'
                ? view.daysLeft !== null && view.daysLeft < 0
                  ? `brak wpłaty w wyciągu (sięga do ${coveredTo}); termin minął ${-view.daysLeft} dni temu — wczytaj nowszy wyciąg`
                  : `czeka${view.daysLeft === null ? '' : ` (termin za ${view.daysLeft} dni)`}`
                : 'nieznane — wyciąg nie sięga tej faktury'
      const projectId = projectOf.get(payment.invoice.key) ?? null
      return {
        number: payment.invoice.number,
        ksefNumber: payment.invoice.key,
        payer: payment.invoice.payer,
        gross: round(payment.invoice.gross),
        currency: payment.invoice.currency === 'PLN' ? undefined : payment.invoice.currency,
        issued: payment.invoice.issueDate,
        due: payment.invoice.dueDate || undefined,
        project: projectId ? names.get(projectId) : 'BEZ PROJEKTU (ksef_review)',
        state,
        transfers: payment.operations.map(({ operation, reason }) => ({ operationId: operation.id, date: operation.date, amount: round(operation.amount), why: PAYMENT_REASON_TEXT[reason] })),
        needsConfirm: payment.confident ? undefined : 'dopasowanie po samej kwocie — potwierdź z użytkownikiem (bank_apply confirm)',
      }
    })
  const months: string[] = []
  const last = (to < hub.today ? to : hub.today).slice(0, 7)
  for (let month = from.slice(0, 7); month <= last; ) {
    months.push(month)
    const [year, m] = month.split('-').map(Number)
    month = m === 12 ? `${year + 1}-01` : `${year}-${String(m + 1).padStart(2, '0')}`
  }
  const purchases = readSalesCache(hub.dir, KSEF_PURCHASES_FILE)?.invoices ?? []
  const taxes = taxSummary({ months, bank, sales: readSalesCache(hub.dir)?.invoices ?? [], purchases, decisions: decisionsWith(hub.dir) })
  return {
    statements: { files: bank.imports.length, operations: bank.operations.length, coveredFrom: bank.imports.map((i) => i.from).sort()[0], coveredTo },
    summary: {
      paid: invoices.filter((i) => i.state.startsWith('zapłacona')).length,
      overdue: invoices.filter((i) => i.state.startsWith('PO TERMINIE')).length,
      waiting: invoices.filter((i) => i.state.startsWith('czeka') || i.state.startsWith('częściowo') || i.state.startsWith('brak wpłaty')).length,
      unknown: invoices.filter((i) => i.state.startsWith('nieznane')).length,
      projectsWithPaymentsToSave: changes.size,
      incomesWithoutInvoice: matched.unmatched.filter((o) => within(o.date)).length,
    },
    toSave: [...changes].map(([projectId, list]) => ({ projectId, project: names.get(projectId), wouldSave: list.map(paymentChangeText) })),
    invoices,
    incomesWithoutInvoice: matched.unmatched.filter((o) => within(o.date)).slice(0, 40).map(operationRow),
    taxTransfers: bank.operations
      .filter((operation) => TAX_KIND[operation.kind] && within(operation.date))
      .map((operation) => ({ date: operation.date, what: TAX_KIND[operation.kind], amount: round(-operation.amount) })),
    taxByMonth: taxes.months
      .filter((m) => m.zus || m.flatTaxPaid || m.vatPaid)
      .map((m) => ({ month: m.month, zusPaidInMonth: round(m.zus) || undefined, flatTaxPaidForMonth: round(m.flatTaxPaid) ?? 'wyciąg nie sięga', vatPaidForMonth: m.vatApplies ? (round(m.vatPaid) ?? 'wyciąg nie sięga') : undefined })),
    notes: 'Podatki i ZUS hub liczy wprost z wyciągu (Finanse) — nie trzeba ich zapisywać. Ryczałt i VAT „za miesiąc” to przelewy z następnego miesiąca.',
    howToSave:
      'Pokaż listę użytkownikowi. Po jego zgodzie: bank_apply z projektami z toSave. Dopasowanie niepewne: confirm [{operationId, ksefNumber}]. Wpłata, która nie jest zapłatą faktury: notInvoice [operationId]; do pominięcia: ignore [operationId].',
  }
}

export interface BankApplyArg {
  /** Projekty z `toSave` (id albo nazwa). */
  projects?: string[]
  /** Wszystkie projekty z `toSave` (tylko pewne dopasowania — tak liczy hub). */
  allConfident?: boolean
  /** Potwierdzenie albo ręczne wskazanie: ten przelew to zapłata tej faktury. */
  confirm?: { operationId: string; ksefNumber: string }[]
  /** Ten przelew nie jest zapłatą żadnej faktury (odpina dopasowanie). */
  notInvoice?: string[]
  /** Pomiń ten przelew na liście wpłat bez faktury. */
  ignore?: string[]
}

export function planBankApply(hub: HubData, arg: BankApplyArg, meta: PlanMeta): Planned {
  const nowIso = meta.now.toISOString()
  const first = bankState(hub)
  const operations = new Map(first.bank.operations.map((operation) => [operation.id, operation]))
  const operation = (id: string) => {
    const found = operations.get(id)
    if (!found) throw new Error(`w wyciągu nie ma operacji ${id} — weź operationId z bank_review`)
    if (found.kind !== 'income') throw new Error(`operacja ${id} nie jest wpłatą`)
    return found
  }
  const decisions: { decision: KsefDecision; label: string }[] = []
  for (const { operationId, ksefNumber } of arg.confirm ?? []) {
    const payment = first.matched.byInvoice.get(ksefNumber)
    if (!payment) throw new Error(`w kopii KSeF nie ma faktury sprzedaży ${ksefNumber}`)
    const found = operation(operationId)
    decisions.push({
      decision: { id: bankDecisionId(operationId), kind: 'bank_assign', projectId: '', ksefNumber, at: nowIso },
      label: `wpłata ${found.date} ${found.amount} → faktura ${payment.invoice.number}`,
    })
  }
  for (const id of arg.notInvoice ?? []) {
    const found = operation(id)
    decisions.push({ decision: { id: bankDecisionId(id), kind: 'bank_assign', projectId: '', ksefNumber: '', at: nowIso }, label: `wpłata ${found.date} ${found.amount} nie jest zapłatą faktury` })
  }
  for (const id of arg.ignore ?? []) {
    const found = operation(id)
    decisions.push({ decision: { id: bankDecisionId(id), kind: 'bank_ignore', projectId: '', at: nowIso }, label: `pominięta wpłata ${found.date} ${found.amount}` })
  }
  const ids = decisions.map((d) => d.decision.id)
  if (new Set(ids).size !== ids.length) throw new Error('ta sama operacja jest w wywołaniu dwa razy')

  const state = decisions.length ? bankState(hub, decisions.map((d) => d.decision)) : first
  const confirmedProjects = (arg.confirm ?? []).flatMap(({ ksefNumber }) => state.documents.find((d) => d.document.sale.ksefNumber === ksefNumber)?.projectId ?? [])
  const wanted = [
    ...new Set([...(arg.projects ?? []).map((q) => findProject(hub, q).id), ...confirmedProjects.filter((id) => state.changes.has(id)), ...(arg.allConfident ? [...state.changes.keys()] : [])]),
  ]
  if (wanted.length === 0 && decisions.length === 0) throw new Error('podaj projekty do zapisania wpłat (z bank_review toSave), allConfident albo decyzje o przelewach')

  const changes: Change[] = decisions.map(({ decision, label }) => decisionChange(hub.dir, decision, label))
  const summary: Record<string, unknown>[] = decisions.map(({ label }) => ({ decision: label }))
  const hints: string[] = []
  for (const projectId of wanted) {
    const name = hub.projects.find((p) => p.id === projectId)?.name ?? projectId
    const list = state.changes.get(projectId)
    if (!list?.length) throw new Error(`projekt „${name}” nie ma wpłat do zapisania z wyciągu — sprawdź bank_review`)
    for (const change of list) {
      if (change.kind === 'create') {
        const event: TimelineEvent = {
          id: createEventId(),
          kind: 'invoice_paid',
          projectId,
          start: change.start,
          title: change.title,
          notes: '',
          data: change.data,
          // Jak przycisk „Zastosuj" w hubie (źródło: wyciąg), z dopiskiem, że zrobił to agent.
          source: { type: 'bank', ref: `ksef:${change.ksefNumber}`, via: 'mcp', tool: meta.tool, ...(meta.note ? { note: meta.note } : {}) },
          createdAt: nowIso,
          updatedAt: nowIso,
        }
        changes.push({ op: 'add', file: 'events.json', item: event as unknown as Item, label: `${change.title} (${name})` })
      } else {
        const event = hub.allEvents.find((e) => e.id === change.eventId)
        if (!event) continue
        const next = applyPaymentUpdate(event, change, nowIso)
        changes.push({ op: 'update', file: 'events.json', id: event.id, set: { start: next.start, data: next.data, updatedFrom: next.updatedFrom }, label: `poprawka wpłaty z wyciągu (${name})` })
      }
    }
    summary.push({ projectId, project: name, saved: list.map(paymentChangeText) })
    const project = hub.projects.find((p) => p.id === projectId)
    if (project?.status === 'won') hints.push(`„${name}” jest „W realizacji” — po wpłacie można zmienić status na „Zakończony” (project_update), jeśli użytkownik tego chce.`)
  }
  for (const { ksefNumber } of arg.confirm ?? []) {
    const payment = state.matched.byInvoice.get(ksefNumber)
    const projectId = state.documents.find((d) => d.document.sale.ksefNumber === ksefNumber)?.projectId
    if (!projectId) hints.push(`Faktura ${payment?.invoice.number ?? ksefNumber} nie ma projektu — wpłata zapisze się w projekcie po przypisaniu faktury (ksef_review).`)
    else if (payment?.state !== 'paid') hints.push(`Faktura ${payment?.invoice.number ?? ksefNumber} nie jest jeszcze zapłacona w całości — hub zapisuje wpłatę dopiero przy pełnej kwocie.`)
  }
  return { changes, summary, hints }
}

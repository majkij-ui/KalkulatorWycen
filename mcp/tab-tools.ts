/**
 * Zapis w pozostałych zakładkach huba (docs/PLAN-MCP.md, etap 3b): koszty stałe i
 * subskrypcje (Finanse), kampanie i ich wydatki (Marketing), dane i grupy klientów,
 * katalog sprzętu razem z przypięciem wiersza faktury zakupu.
 *
 * Każdy planer składa zmiany dla `applyChanges` z TYCH SAMYCH funkcji, których
 * używają formularze huba (`createFixedCost`, `subscriptionCorrection`,
 * `pastChargesToKeep`, `createCampaign`, `addGroupMembers`, `newItemFromLine`,
 * `linkLine`…). Własnych reguł liczenia tu nie ma — są tylko odmowy tam, gdzie
 * formularz pyta użytkownika (podwójny koszt, nowa cena subskrypcji).
 */

import { clientKey } from '../lib/clients'
import { addGroupMembers, createClientGroup, groupOfClient, liveGroups, removeGroupMember, type ClientGroup } from '../lib/client-groups'
import { createEquipmentItem } from '../lib/equipment-catalog'
import { categoryFields, COST_CATEGORY_KEYS, COST_CATEGORY_LABELS, fixedCostCategory, isCostCategory, type CostCategory } from '../lib/fixed-cost-categories'
import { createFixedCost, monthRange } from '../lib/finances-store'
import { invoicesCoverItem, lineUnits, linkLine, newItemFromLine, purchaseLineKey, unlinkLine, type PurchaseEntry, type PurchaseLine } from '../lib/ksef-purchases'
import { createCampaign, type BudgetStep, type Campaign } from '../lib/marketing-types'
import { EQUIPMENT_CATEGORIES, isLiveFixedCost, type EquipmentItem, type FixedCost } from '../lib/project-types'
import {
  changesPrice,
  chargeInMonth,
  chargePln,
  pastChargesToKeep,
  possibleDoubles,
  subscriptionCategory,
  subscriptionCorrection,
  subscriptionProblem,
} from '../lib/subscriptions'
import { createSubscription, isSubscriptionCadence, isSubscriptionCurrency, type Subscription } from '../lib/subscription-types'
import type { HubData } from './hub-data'
import type { AgentSource, Change, Item } from './hub-write'
import { findPurchase, purchaseEntries } from './money-in-out-tools'
import { pick } from './quote-brief'
import type { Planned, PlanMeta } from './write-tools'

const FINANCES = 'finances.json'
const SUBSCRIPTIONS = 'subscriptions.json'
const CAMPAIGNS = 'campaigns.json'
const GROUPS = 'client-groups.json'
const DETAILS = 'client-details.json'
const EQUIPMENT = 'equipment.json'

const MONTH = /^\d{4}-\d{2}$/
const DAY = /^\d{4}-\d{2}-\d{2}$/
const round2 = (n: number): number => Math.round(n * 100) / 100

export const agentMark = (meta: PlanMeta): AgentSource => ({ type: 'mcp', tool: meta.tool, at: meta.now.toISOString(), ...(meta.note ? { note: meta.note } : {}) })
const asItem = (record: unknown): Item => JSON.parse(JSON.stringify(record)) as Item

function category(value: string | undefined): CostCategory | undefined {
  if (value === undefined) return undefined
  if (!isCostCategory(value)) throw new Error(`nieznana kategoria „${value}” — dozwolone: ${COST_CATEGORY_KEYS.map((key) => `${key} (${COST_CATEGORY_LABELS[key]})`).join(', ')}`)
  return value
}

const liveSubscriptions = (hub: HubData): Subscription[] => hub.subscriptions.filter((sub) => !sub.deletedAt)
const findSubscription = (hub: HubData, query: string): Subscription => pick(liveSubscriptions(hub), query, 'subskrypcji')
const findCampaign = (hub: HubData, query: string): Campaign => pick(hub.campaigns, query, 'kampanii')

// ── Koszty stałe ─────────────────────────────────────────────────────────────

export interface FixedCostInput {
  /** Istniejąca pozycja (id z hub_rows fixed_costs) — zmiana albo usunięcie. */
  id?: string
  delete?: boolean
  /** `YYYY-MM`; z `monthTo` ta sama pozycja w każdym miesiącu zakresu. */
  month?: string
  monthTo?: string
  category?: string
  /** Kwota za miesiąc, zł netto. */
  amount?: number
  label?: string
  /** Rachunek spoza wczytanych wyciągów (np. „ERSTE"). */
  paidFrom?: string
  /** Subskrypcja (id albo nazwa): pozycja jest POPRAWKĄ jej raty za ten miesiąc. */
  subscription?: string
  /** Kampania (id albo nazwa): pozycja jest wydatkiem kampanii za ten miesiąc. */
  campaign?: string
  clicks?: number
  impressions?: number
  /** Zapisz mimo możliwego dubla z ratą subskrypcji albo identyczną pozycją. */
  allowDouble?: boolean
}

function costLabel(cost: Pick<FixedCost, 'month' | 'label' | 'amount'>): string {
  return `koszt ${cost.month} „${cost.label || '—'}” ${round2(cost.amount)} zł`
}

/**
 * Ręczna pozycja, którą miesiąc policzyłby drugi raz obok raty subskrypcji:
 * nazwa subskrypcji w opisie, ZUS przy subskrypcji ZUS albo ta sama kategoria i
 * kwota bliska racie (±15%). Sama zgodność kategorii to tylko podpowiedź (`loose`).
 */
function doubleWithSubscription(hub: HubData, month: string, cat: CostCategory, label: string, amount: number): { sub: Subscription; sure: boolean } | null {
  const text = label.toLocaleLowerCase('pl')
  let loose: Subscription | null = null
  for (const sub of liveSubscriptions(hub)) {
    const charge = chargeInMonth(sub, month)
    if (!charge) continue
    const name = sub.name.trim().toLocaleLowerCase('pl')
    const sameCategory = cat !== 'other' && subscriptionCategory(sub) === cat
    const closeAmount = charge.amount > 0 && Math.abs(amount - charge.amount) <= charge.amount * 0.15
    if ((name.length >= 3 && text.includes(name)) || (sameCategory && (cat === 'zus' || closeAmount))) return { sub, sure: true }
    if (sameCategory) loose = loose ?? sub
  }
  return loose ? { sub: loose, sure: false } : null
}

export function planFixedCosts(hub: HubData, inputs: FixedCostInput[], meta: PlanMeta): Planned {
  const changes: Change[] = []
  const summary: Record<string, unknown>[] = []
  const hints: string[] = []
  const mark = agentMark(meta)

  for (const input of inputs) {
    if (input.id) {
      const cost = hub.fixedCosts.find((c) => c.id === input.id)
      if (!cost) throw new Error(`nie ma kosztu ${input.id} (id z hub_rows, zestaw fixed_costs)`)
      if (input.delete) {
        changes.push({ op: 'update', file: FINANCES, id: cost.id, set: { deletedAt: meta.now.toISOString() }, label: `usunięcie: ${costLabel(cost)}` })
        summary.push({ id: cost.id, deleted: costLabel(cost) })
        if (cost.subscriptionId) hints.push(`${cost.month}: usunięta poprawka — miesiąc znów liczy ratę z subskrypcji.`)
        continue
      }
      if (input.subscription !== undefined || input.campaign !== undefined || input.monthTo !== undefined) {
        throw new Error('przy zmianie pozycji podaj tylko month, amount, label, category, paidFrom, clicks, impressions — powiązania z subskrypcją i kampanią się nie zmienia')
      }
      const set: Record<string, unknown> = {}
      if (input.month !== undefined) {
        if (!MONTH.test(input.month)) throw new Error('month: oczekiwano YYYY-MM')
        set.month = input.month
      }
      if (input.amount !== undefined) set.amount = input.amount
      if (input.label !== undefined) set.label = input.label
      if (input.paidFrom !== undefined) set.paidFrom = input.paidFrom
      if (input.clicks !== undefined) set.clicks = input.clicks
      if (input.impressions !== undefined) set.impressions = input.impressions
      const cat = category(input.category)
      const unset: string[] = []
      if (cat) {
        if (cost.subscriptionId || cost.campaignId) throw new Error('kategoria tej pozycji wynika z subskrypcji albo kampanii')
        const fields = categoryFields(cat)
        set.type = fields.type
        if (fields.category) set.category = fields.category
        else unset.push('category')
      }
      if (Object.keys(set).length === 0 && unset.length === 0) throw new Error(`koszt ${cost.id}: nie podano żadnej zmiany`)
      changes.push({ op: 'update', file: FINANCES, id: cost.id, set, unset, label: costLabel(cost) })
      summary.push({ id: cost.id, changed: [...Object.keys(set), ...unset] })
      continue
    }

    if (input.delete) throw new Error('usunięcie wymaga id pozycji')
    if (!input.month || !MONTH.test(input.month)) throw new Error('nowy koszt wymaga miesiąca (month, YYYY-MM)')
    if (input.amount === undefined) throw new Error('nowy koszt wymaga kwoty (amount, zł netto)')
    if (input.subscription && input.campaign) throw new Error('pozycja jest poprawką subskrypcji ALBO wydatkiem kampanii — nie oboma')
    const months = input.monthTo ? monthRange(input.month, input.monthTo) : [input.month]
    if (months.length === 0) throw new Error('monthTo musi być nie wcześniej niż month (YYYY-MM)')
    if (months.length > 36) throw new Error('najwyżej 36 miesięcy w jednym wywołaniu')

    if (input.subscription) {
      const sub = findSubscription(hub, input.subscription)
      for (const month of months) {
        const charge = chargeInMonth(sub, month)
        const existing = hub.fixedCosts.find((c) => c.subscriptionId === sub.id && c.month === month)
        if (existing) {
          changes.push({ op: 'update', file: FINANCES, id: existing.id, set: { amount: input.amount }, label: `poprawka raty „${sub.name}” ${month}` })
          summary.push({ id: existing.id, month, subscription: sub.name, amount: input.amount, was: existing.amount, updated: true })
          continue
        }
        if (!charge) hints.push(`${month}: subskrypcja „${sub.name}” nie ma raty w tym miesiącu — pozycja liczy się jako dodatkowa.`)
        const record = { ...subscriptionCorrection(sub, month, input.amount), ...(input.paidFrom ? { paidFrom: input.paidFrom } : {}), agentSource: mark }
        changes.push({ op: 'add', file: FINANCES, item: asItem(record), label: `poprawka raty „${sub.name}” ${month}` })
        summary.push({ id: record.id, month, subscription: sub.name, amount: input.amount, replacesCharge: charge ? round2(charge.amount) : undefined, added: true })
      }
      continue
    }

    if (input.campaign) {
      const campaign = findCampaign(hub, input.campaign)
      for (const month of months) {
        const existing = hub.fixedCosts.find((c) => c.campaignId === campaign.id && c.month === month)
        const counts = { ...(input.clicks !== undefined ? { clicks: input.clicks } : {}), ...(input.impressions !== undefined ? { impressions: input.impressions } : {}) }
        if (existing) {
          changes.push({ op: 'update', file: FINANCES, id: existing.id, set: { amount: input.amount, ...counts }, label: `wydatek kampanii „${campaign.name}” ${month}` })
          summary.push({ id: existing.id, month, campaign: campaign.name, amount: input.amount, was: existing.amount, updated: true })
          continue
        }
        const record = {
          ...createFixedCost({ month, type: 'marketing', amount: input.amount, label: input.label ?? campaign.name }),
          campaignId: campaign.id,
          ...counts,
          agentSource: mark,
        }
        changes.push({ op: 'add', file: FINANCES, item: asItem(record), label: `wydatek kampanii „${campaign.name}” ${month}` })
        summary.push({ id: record.id, month, campaign: campaign.name, amount: input.amount, added: true })
      }
      continue
    }

    const cat = category(input.category) ?? 'other'
    const label = input.label?.trim() ?? ''
    if (!label) throw new Error('nowy koszt wymaga opisu (label), np. „ZUS”, „Księgowa”')
    for (const month of months) {
      if (!input.allowDouble) {
        const double = doubleWithSubscription(hub, month, cat, label, input.amount)
        if (double?.sure) {
          const sub = double.sub
          throw new Error(
            `${month}: subskrypcja „${sub.name}” już liczy ratę w tym miesiącu (${round2(chargeInMonth(sub, month)!.amount)} zł) — to byłby drugi raz ten sam koszt. Jeśli to ta sama opłata w innej kwocie, podaj subscription: "${sub.name}" (poprawka raty); jeśli osobny wydatek, allowDouble: true. Nic nie zapisano.`
          )
        }
        if (double) hints.push(`${month}: w kategorii „${COST_CATEGORY_LABELS[cat]}” liczy się też rata subskrypcji „${double.sub.name}” — upewnij się z użytkownikiem, że to osobny wydatek.`)
        const twin = hub.fixedCosts.find((c) => c.month === month && fixedCostCategory(c) === cat && c.amount === input.amount && clientKey(c.label) === clientKey(label))
        if (twin) throw new Error(`${month}: taka pozycja już jest (${twin.id}: „${twin.label}” ${twin.amount} zł) — podaj allowDouble, jeśli to drugi taki wydatek. Nic nie zapisano.`)
      }
      const fields = categoryFields(cat)
      const record = {
        ...createFixedCost({ month, type: fields.type, amount: input.amount, label, category: fields.category }),
        ...(input.paidFrom ? { paidFrom: input.paidFrom } : {}),
        agentSource: mark,
      }
      changes.push({ op: 'add', file: FINANCES, item: asItem(record), label: costLabel(record) })
      summary.push({ id: record.id, month, category: COST_CATEGORY_LABELS[cat], label, amount: input.amount, added: true })
    }
  }
  return { changes, summary, hints }
}

// ── Subskrypcje ──────────────────────────────────────────────────────────────

export interface SubscriptionInput {
  /** Istniejąca subskrypcja (id albo nazwa) — brak = nowa. */
  subscription?: string
  delete?: boolean
  name?: string
  category?: string
  /** Kwota jednej raty w walucie `currency`. */
  amount?: number
  currency?: string
  /** Ile złotych za 1 jednostkę waluty (EUR / USD). */
  rate?: number
  cadence?: string
  everyMonths?: number
  startDate?: string
  /** Ostatni dzień, w którym rata może wpaść; '' = znów trwa. */
  endDate?: string
  notes?: string
  /** Przy nowej cenie: `now` = minione miesiące zostają po starej cenie, `all` = wszystkie miesiące po nowej. */
  priceFrom?: 'now' | 'all'
}

function checkSubscription(sub: Subscription): void {
  if (!isSubscriptionCurrency(sub.currency)) throw new Error(`nieznana waluta „${sub.currency}” (PLN, EUR, USD)`)
  if (!isSubscriptionCadence(sub.cadence)) throw new Error(`nieznany cykl „${sub.cadence}” (monthly, yearly, custom)`)
  if (sub.endDate && sub.endDate < sub.startDate) throw new Error('endDate jest przed startDate')
  const problem = subscriptionProblem(sub)
  if (problem) {
    throw new Error({ start: 'podaj startDate (YYYY-MM-DD) — dzień pierwszej raty', cadence: 'cykl custom wymaga everyMonths (co ile miesięcy)', rate: `waluta ${sub.currency} wymaga kursu (rate: ile zł za 1 ${sub.currency})` }[problem])
  }
}

export function planSubscription(hub: HubData, input: SubscriptionInput, meta: PlanMeta): Planned {
  const nowIso = meta.now.toISOString()
  const cat = category(input.category)
  const fields = {
    ...(input.name !== undefined ? { name: input.name.trim() } : {}),
    ...(cat ? { category: cat } : {}),
    ...(input.amount !== undefined ? { amount: input.amount } : {}),
    ...(input.currency !== undefined ? { currency: input.currency } : {}),
    ...(input.rate !== undefined ? { rate: input.rate } : {}),
    ...(input.cadence !== undefined ? { cadence: input.cadence } : {}),
    ...(input.everyMonths !== undefined ? { everyMonths: input.everyMonths } : {}),
    ...(input.startDate !== undefined ? { startDate: input.startDate } : {}),
    ...(input.notes !== undefined ? { notes: input.notes } : {}),
  }

  if (!input.subscription) {
    if (input.delete) throw new Error('usunięcie wymaga wskazania subskrypcji')
    if (!fields.name) throw new Error('nowa subskrypcja wymaga nazwy (name)')
    if (input.amount === undefined) throw new Error('nowa subskrypcja wymaga kwoty raty (amount)')
    if (!input.startDate || !DAY.test(input.startDate)) throw new Error('nowa subskrypcja wymaga dnia pierwszej raty (startDate, YYYY-MM-DD)')
    const twin = liveSubscriptions(hub).find((sub) => clientKey(sub.name) === clientKey(fields.name!))
    if (twin) throw new Error(`subskrypcja „${twin.name}” już jest (${twin.id}) — podaj ją w polu subscription, żeby ją zmienić`)
    const sub = createSubscription({ ...fields, name: fields.name, startDate: input.startDate, ...(input.endDate ? { endDate: input.endDate } : {}) }, nowIso)
    checkSubscription(sub)
    const doubles = possibleDoubles(sub, hub.fixedCosts)
    return {
      changes: [{ op: 'add', file: SUBSCRIPTIONS, item: asItem({ ...sub, agentSource: agentMark(meta) }), label: `subskrypcja „${sub.name}”` }],
      summary: [{ id: sub.id, name: sub.name, chargePln: chargePln(sub), cadence: sub.cadence, startDate: sub.startDate, added: true }],
      hints: doubles.length
        ? [`Uwaga, możliwy podwójny koszt: ${doubles.length} ręcznych pozycji wygląda na tę samą opłatę w miesiącach rat (${doubles.slice(0, 6).map((c) => `${c.month} „${c.label}” ${c.amount} zł [${c.id}]`).join('; ')}). Pokaż je użytkownikowi: albo usuń ręczne (cost_save z delete), albo zacznij subskrypcję później.`]
        : [],
    }
  }

  const before = findSubscription(hub, input.subscription)
  const label = `subskrypcja „${before.name}”`
  if (input.delete) {
    return {
      changes: [{ op: 'update', file: SUBSCRIPTIONS, id: before.id, set: { deletedAt: nowIso }, label: `usunięcie: ${label}` }],
      summary: [{ id: before.id, name: before.name, deleted: true }],
      hints: ['Usunięta subskrypcja przestaje liczyć raty we WSZYSTKICH miesiącach, także minionych (zostają tylko ręczne poprawki). Jeśli opłata po prostu się skończyła, cofnij to i ustaw endDate.'],
    }
  }
  const set: Record<string, unknown> = { ...fields }
  const unset: string[] = []
  if (input.endDate !== undefined) {
    if (input.endDate === '') unset.push('endDate')
    else if (!DAY.test(input.endDate)) throw new Error('endDate: oczekiwano YYYY-MM-DD albo pustego tekstu')
    else set.endDate = input.endDate
  }
  if (Object.keys(set).length === 0 && unset.length === 0) throw new Error('nie podano żadnej zmiany')
  const after = { ...before, ...set } as Subscription
  unset.forEach((key) => delete (after as Record<string, unknown>)[key])
  checkSubscription(after)

  const changes: Change[] = [{ op: 'update', file: SUBSCRIPTIONS, id: before.id, set, unset, label }]
  const hints: string[] = []
  if (changesPrice(before, after)) {
    if (!input.priceFrom) {
      throw new Error(
        `to nowa cena subskrypcji „${before.name}” (${chargePln(before)} zł → ${chargePln(after)} zł za ratę). Zapytaj użytkownika i podaj priceFrom: "now" (minione miesiące zostają po starej cenie) albo "all" (wszystkie miesiące po nowej — poprawka pomyłki). Nic nie zapisano.`
      )
    }
    if (input.priceFrom === 'now') {
      const keep = pastChargesToKeep(before, hub.fixedCosts, hub.today.slice(0, 7))
      keep.forEach((cost) => changes.push({ op: 'add', file: FINANCES, item: asItem({ ...cost, agentSource: agentMark(meta) }), label: `rata „${before.name}” ${cost.month} po starej cenie` }))
      hints.push(`Nowa cena od ${hub.today.slice(0, 7)}; ${keep.length} minionych rat zapisanych po starej cenie.`)
    } else hints.push('Nowa cena liczy się we wszystkich miesiącach bez ręcznej poprawki, także minionych.')
  }
  return { changes, summary: [{ id: before.id, name: after.name, changed: [...Object.keys(set), ...unset], chargePln: chargePln(after) }], hints }
}

// ── Kampanie ─────────────────────────────────────────────────────────────────

export interface CampaignInput {
  /** Istniejąca kampania (id albo nazwa) — brak = nowa. */
  campaign?: string
  delete?: boolean
  name?: string
  platform?: string
  startDate?: string
  /** Ostatni dzień emisji włącznie; '' = kampania znów trwa. */
  endDate?: string
  /** Budżet dzienny z panelu (zł). */
  dailyBudget?: number
  /** Od którego dnia obowiązuje nowy budżet; domyślnie dziś (nowa kampania: od startu). */
  budgetFrom?: string
  notes?: string
}

export function planCampaign(hub: HubData, input: CampaignInput, meta: PlanMeta): Planned {
  const day = (value: string | undefined, field: string): void => {
    if (value !== undefined && value !== '' && !DAY.test(value)) throw new Error(`${field}: oczekiwano YYYY-MM-DD`)
  }
  day(input.startDate, 'startDate')
  day(input.endDate, 'endDate')
  day(input.budgetFrom, 'budgetFrom')

  if (!input.campaign) {
    if (input.delete) throw new Error('usunięcie wymaga wskazania kampanii')
    const name = input.name?.trim()
    if (!name) throw new Error('nowa kampania wymaga nazwy (name)')
    if (!input.startDate) throw new Error('nowa kampania wymaga dnia startu (startDate)')
    if (input.dailyBudget === undefined) throw new Error('nowa kampania wymaga budżetu dziennego (dailyBudget; 0 = nieznany)')
    if (input.endDate && input.endDate < input.startDate) throw new Error('endDate jest przed startDate')
    const twin = hub.campaigns.find((c) => clientKey(c.name) === clientKey(name))
    if (twin) throw new Error(`kampania „${twin.name}” już jest (${twin.id}) — podaj ją w polu campaign, żeby ją zmienić`)
    const created = createCampaign({ name, platform: input.platform, startDate: input.startDate, endDate: input.endDate || undefined, dailyBudget: input.dailyBudget, notes: input.notes })
    const record = { ...created, createdAt: meta.now.toISOString(), updatedAt: meta.now.toISOString(), agentSource: agentMark(meta) }
    return {
      changes: [{ op: 'add', file: CAMPAIGNS, item: asItem(record), label: `kampania „${name}”` }],
      summary: [{ id: record.id, name, platform: record.platform, startDate: record.startDate, endDate: record.endDate, dailyBudget: input.dailyBudget, added: true }],
      hints: ['Wydatek z panelu za miesiąc zapisz przez cost_save z polem campaign; leady przypina się polem campaignId wydarzenia lead_in.'],
    }
  }

  const campaign = findCampaign(hub, input.campaign)
  const label = `kampania „${campaign.name}”`
  if (input.delete) {
    const leads = hub.leads.filter((lead) => lead.campaignId === campaign.id).length
    const spend = hub.fixedCosts.filter((cost) => cost.campaignId === campaign.id).length
    if (leads || spend) throw new Error(`kampania „${campaign.name}” ma ${leads} leadów i ${spend} pozycji wydatków — nie usuwam, bo straciłyby powiązanie. Zakończ ją datą (endDate).`)
    return { changes: [{ op: 'remove', file: CAMPAIGNS, id: campaign.id, label: `usunięcie: ${label}` }], summary: [{ id: campaign.id, name: campaign.name, deleted: true }], hints: [] }
  }
  const set: Record<string, unknown> = {}
  const unset: string[] = []
  if (input.name !== undefined) {
    if (!input.name.trim()) throw new Error('nazwa kampanii nie może być pusta')
    set.name = input.name.trim()
  }
  if (input.platform !== undefined) set.platform = input.platform
  if (input.startDate !== undefined) set.startDate = input.startDate
  if (input.notes !== undefined) set.notes = input.notes
  if (input.endDate !== undefined) {
    if (input.endDate === '') unset.push('endDate')
    else set.endDate = input.endDate
  }
  const start = (set.startDate as string | undefined) ?? campaign.startDate
  const end = input.endDate === '' ? undefined : ((set.endDate as string | undefined) ?? campaign.endDate)
  if (end && start && end < start) throw new Error('endDate jest przed startDate')
  if (input.dailyBudget !== undefined) {
    const from = input.budgetFrom ?? hub.today
    const steps: BudgetStep[] = campaign.budgets.filter((step) => step.from !== from)
    // Pierwsza pozycja obowiązuje od startu kampanii: zmiana „od startu" ją zastępuje.
    const next = from <= start && steps.length ? [{ from: steps[0].from, daily: input.dailyBudget }, ...steps.slice(1)] : [...steps, { from, daily: input.dailyBudget }]
    set.budgets = next.sort((a, b) => a.from.localeCompare(b.from))
  } else if (input.budgetFrom !== undefined) throw new Error('budgetFrom ma sens tylko razem z dailyBudget')
  if (Object.keys(set).length === 0 && unset.length === 0) throw new Error('nie podano żadnej zmiany')
  return { changes: [{ op: 'update', file: CAMPAIGNS, id: campaign.id, set, unset, label }], summary: [{ id: campaign.id, name: (set.name as string) ?? campaign.name, changed: [...Object.keys(set), ...unset], budgets: set.budgets }], hints: [] }
}

// ── Klienci ──────────────────────────────────────────────────────────────────

export interface ClientInput {
  /** Nazwa wyświetlana klienta — taka jak w projektach. */
  client: string
  nip?: string
  /** Pełna nazwa z faktury. */
  legalName?: string
  /** Grupa klientów (id albo nazwa): klient do niej dołącza; nieznana nazwa = nowa grupa. */
  group?: string
  /** Wyjmuje klienta z jego grupy. */
  leaveGroup?: boolean
}

/** Zmiany pliku grup jako różnica dwóch pełnych list (funkcje huba zwracają całą listę). */
function groupChanges(before: ClientGroup[], after: ClientGroup[], label: string, mark: AgentSource): Change[] {
  const old = new Map(before.map((group) => [group.id, group]))
  return after.flatMap((group): Change[] => {
    const was = old.get(group.id)
    if (!was) return [{ op: 'add', file: GROUPS, item: asItem({ ...group, agentSource: mark }), label: `grupa „${group.name}” (${label})` }]
    if (JSON.stringify(was.members) === JSON.stringify(group.members)) return []
    return [{ op: 'update', file: GROUPS, id: group.id, set: { members: group.members }, label: `grupa „${group.name}” (${label})` }]
  })
}

export function planClient(hub: HubData, input: ClientInput, meta: PlanMeta): Planned {
  const key = clientKey(input.client)
  const known = hub.projects.find((project) => clientKey(project.client ?? '') === key)
  if (!key || !known) {
    throw new Error(`nie ma klienta „${input.client}” — klient w hubie to pole „klient” projektu, więc powstaje razem z pierwszym projektem (project_add albo quote_save). Lista: hub_clients.`)
  }
  const name = known.client
  const nowIso = meta.now.toISOString()
  const changes: Change[] = []
  const summary: Record<string, unknown>[] = []
  const hints: string[] = []

  if (input.nip !== undefined || input.legalName !== undefined) {
    const nip = input.nip?.replace(/[\s-]/g, '')
    if (nip !== undefined && !/^\d{10}$/.test(nip)) throw new Error('NIP to 10 cyfr (firmy zagraniczne dopisuje ekran „Zgodność z KSeF” z faktury)')
    const own = hub.clientDetails.filter((d) => clientKey(d.client) === key)
    const target = nip ? hub.clientDetails.find((d) => d.nip === nip || d.id === `Nip:${nip}`) : own.length === 1 ? own[0] : undefined
    if (target && clientKey(target.client) !== key) {
      throw new Error(`NIP ${nip} jest już przypisany klientowi „${target.client}” — jeden NIP to jedna nazwa wyświetlana. Jeśli to ta sama firma, scal nazwy w hubie (Klienci → „Scal nazwy”).`)
    }
    if (target) {
      const set: Record<string, unknown> = {}
      if (input.legalName !== undefined && input.legalName.trim() !== target.legalName) set.legalName = input.legalName.trim()
      if (Object.keys(set).length) {
        changes.push({ op: 'update', file: DETAILS, id: target.id, set, label: `dane klienta „${name}”` })
        summary.push({ client: name, nip: target.nip, legalName: set.legalName, updated: true })
      } else hints.push(`Dane klienta „${name}” (NIP ${target.nip}) są już takie.`)
    } else {
      if (!nip) throw new Error(own.length ? `klient „${name}” ma ${own.length} firm w danych z faktur — podaj NIP tej, którą zmieniasz` : 'podaj NIP — bez niego nie ma jak rozpoznać firmy na fakturze')
      const record = { id: `Nip:${nip}`, client: name, legalName: input.legalName?.trim() ?? '', nip, updatedAt: nowIso, agentSource: agentMark(meta) }
      changes.push({ op: 'add', file: DETAILS, item: asItem(record), label: `dane klienta „${name}” (NIP ${nip})` })
      summary.push({ client: name, nip, legalName: record.legalName || undefined, added: true })
      if (own.length) hints.push(`Klient „${name}” ma już ${own.length} inną firmę w danych z faktur — teraz ma ich ${own.length + 1}.`)
    }
  }

  if (input.group !== undefined && input.leaveGroup) throw new Error('podaj group albo leaveGroup, nie oba')
  if (input.group !== undefined) {
    const groups = liveGroups(hub.groups)
    const wanted = groups.find((g) => g.id === input.group) ?? groups.find((g) => clientKey(g.name) === clientKey(input.group!))
    const current = groupOfClient(hub.groups, key)
    if (wanted && current?.id === wanted.id) hints.push(`Klient „${name}” jest już w grupie „${wanted.name}”.`)
    else {
      const after = wanted ? addGroupMembers(hub.groups, wanted.id, [key], nowIso) : createClientGroup(hub.groups, { name: input.group, members: [key] }, nowIso).groups
      changes.push(...groupChanges(hub.groups, after, `klient „${name}”`, agentMark(meta)))
      summary.push({ client: name, group: wanted?.name ?? input.group.trim(), newGroup: wanted ? undefined : true, movedFrom: current?.name })
    }
  }
  if (input.leaveGroup) {
    const current = groupOfClient(hub.groups, key)
    if (!current) throw new Error(`klient „${name}” nie jest w żadnej grupie`)
    changes.push(...groupChanges(hub.groups, removeGroupMember(hub.groups, current.id, key, nowIso), `klient „${name}” wychodzi`, agentMark(meta)))
    summary.push({ client: name, leftGroup: current.name })
  }
  if (changes.length === 0 && hints.length === 0) throw new Error('podaj nip / legalName, group albo leaveGroup')
  if (changes.length === 0) throw new Error(hints.join(' '))
  return { changes, summary, hints }
}

// ── Sprzęt ───────────────────────────────────────────────────────────────────

export interface InvoiceLineRef {
  /** Numer KSeF faktury zakupu albo jej numer (z ksef_purchases). */
  invoice: string
  line: number
}

export interface GearInput {
  /** Istniejąca pozycja katalogu (id albo nazwa) — brak = nowa. */
  item?: string
  name?: string
  category?: string
  /** Cena zakupu JEDNEJ sztuki, zł netto. */
  purchasePrice?: number
  /** Średnia cena rentalowa jednej sztuki za dzień, zł netto. */
  rentalDayRate?: number
  quantity?: number
  purchaseDate?: string
  notes?: string
  /** false = zaplecze i drobiazgi (nie jeździ na plan). */
  onSet?: boolean
  /** Wycofany (zepsuty, oddany): `YYYY-MM-DD`; '' = wraca do użytku. */
  retiredAt?: string
  /** Sprzedany: dzień i cena razem; soldDate '' = cofa sprzedaż. */
  soldDate?: string
  soldPrice?: number
  /** Wiersz faktury zakupu: nowa pozycja powstaje z niego, istniejąca dostaje go jako dowód zakupu. */
  fromInvoice?: InvoiceLineRef
  /** Przy istniejącej pozycji: cena i data zakupu przechodzą na te z przypiętych faktur. */
  adoptPrice?: boolean
  /** Odpina wiersz faktury od pozycji. */
  unlinkInvoice?: InvoiceLineRef
  allowSameName?: boolean
}

function purchaseLine(hub: HubData, ref: InvoiceLineRef): { entry: PurchaseEntry; line: PurchaseLine } {
  const entry = findPurchase(purchaseEntries(hub), ref.invoice)
  const line = entry.lines.find((l) => l.index === ref.line)
  if (!line) throw new Error(`faktura ${entry.invoice.invoiceNumber} nie ma wiersza ${ref.line} (są: ${entry.lines.map((l) => l.index).join(', ')})`)
  return { entry, line }
}

export function planGear(hub: HubData, input: GearInput, meta: PlanMeta): Planned {
  const day = (value: string | undefined, field: string): void => {
    if (value !== undefined && value !== '' && !DAY.test(value)) throw new Error(`${field}: oczekiwano YYYY-MM-DD`)
  }
  day(input.purchaseDate, 'purchaseDate')
  day(input.retiredAt, 'retiredAt')
  day(input.soldDate, 'soldDate')
  if (input.quantity !== undefined && (!Number.isInteger(input.quantity) || input.quantity < 1)) throw new Error('quantity to liczba całych sztuk (co najmniej 1)')
  const hints: string[] = []
  if (input.category !== undefined && !(EQUIPMENT_CATEGORIES as readonly string[]).includes(input.category)) {
    hints.push(`Kategoria „${input.category}” jest spoza listy huba (${EQUIPMENT_CATEGORIES.join(', ')}) — pokaże się dosłownie, na końcu list.`)
  }
  const linked = input.fromInvoice ? purchaseLine(hub, input.fromInvoice) : null
  if (linked) {
    const { entry, line } = linked
    if (line.returned) throw new Error(`wiersz ${line.index} faktury ${entry.invoice.invoiceNumber} jest zwrócony korektą — nie przypinam go do sprzętu`)
    if (line.status.kind === 'gear') throw new Error(`wiersz ${line.index} faktury ${entry.invoice.invoiceNumber} jest już przypięty do: ${line.status.items.map((i) => `${i.name} [${i.id}]`).join(', ')}`)
    if (entry.invoice.currency !== 'PLN') hints.push(`Faktura jest w ${entry.invoice.currency}: hub nie przelicza ceny zakupu — podaj purchasePrice w zł, jeśli ją znasz.`)
  }

  if (!input.item) {
    if (input.unlinkInvoice) throw new Error('unlinkInvoice wymaga wskazania pozycji (item)')
    const base = linked ? newItemFromLine(linked.entry, linked.line, input.onSet ?? true) : null
    const name = (input.name ?? base?.name ?? '').trim()
    if (!name) throw new Error('nowa pozycja sprzętu wymaga nazwy (name) albo wiersza faktury (fromInvoice)')
    const twin = hub.equipment.find((item) => clientKey(item.name) === clientKey(name))
    if (twin && !input.allowSameName) {
      throw new Error(`pozycja „${twin.name}” już jest w katalogu (${twin.id}, ${twin.quantity ?? 1} szt.) — kolejną sztukę dopisz zmianą quantity tej pozycji${linked ? ' i przypnij fakturę (item + fromInvoice)' : ''}, a osobną pozycję zapisz z allowSameName`)
    }
    const item = createEquipmentItem({
      name,
      category: input.category ?? base?.category ?? 'inne',
      purchasePrice: input.purchasePrice ?? base?.purchasePrice,
      rentalDayRate: input.rentalDayRate,
      quantity: input.quantity ?? base?.quantity,
      purchaseDate: input.purchaseDate ?? base?.purchaseDate,
      notes: input.notes,
      onSet: input.onSet ?? base?.onSet,
      purchaseInvoices: base?.purchaseInvoices,
    })
    const record: Record<string, unknown> = { ...item, agentSource: agentMark(meta) }
    if (input.retiredAt) record.retiredAt = input.retiredAt
    if (input.soldDate) {
      if (input.soldPrice === undefined) throw new Error('sprzedaż wymaga dnia i ceny (soldDate + soldPrice)')
      record.soldDate = input.soldDate
      record.soldPrice = input.soldPrice
    }
    if (item.onSet !== false && !item.rentalDayRate) hints.push('Bez ceny rentalowej za dzień (rentalDayRate) pozycja nie policzy zarobku ani spłaty.')
    return {
      changes: [{ op: 'add', file: EQUIPMENT, item: asItem(record), label: `sprzęt „${name}”` }],
      summary: [{ id: item.id, name, category: item.category, purchasePrice: item.purchasePrice, quantity: item.quantity ?? 1, purchaseDate: item.purchaseDate || undefined, onSet: item.onSet !== false, fromInvoice: linked ? `${linked.entry.invoice.invoiceNumber}, wiersz ${linked.line.index}` : undefined, added: true }],
      hints,
    }
  }

  const item = pick(hub.equipment, input.item, 'pozycji sprzętu')
  let next: EquipmentItem = { ...item }
  if (input.unlinkInvoice) {
    const { entry, line } = purchaseLine(hub, input.unlinkInvoice)
    const key = purchaseLineKey(entry.invoice.ksefNumber, line.index)
    const had = (item.purchaseInvoices ?? []).length
    next = unlinkLine(next, key)
    if ((next.purchaseInvoices ?? []).length === had) throw new Error(`pozycja „${item.name}” nie ma przypiętego wiersza ${line.index} faktury ${entry.invoice.invoiceNumber}`)
  }
  if (linked) {
    // Jak w hubie: cena z faktur zastępuje wpisaną dopiero, gdy faktury pokrywają wszystkie sztuki pozycji.
    const sized: EquipmentItem = input.quantity !== undefined ? { ...next, quantity: input.quantity > 1 ? input.quantity : undefined } : next
    if (input.adoptPrice && !invoicesCoverItem(sized, lineUnits(linked.line))) {
      throw new Error(`pozycja „${item.name}” ma ${sized.quantity ?? 1} szt., a przypięte faktury pokryją mniej — cena z faktur byłaby niepełna. Przypnij bez adoptPrice albo popraw liczbę sztuk.`)
    }
    next = linkLine(next, linked.entry, linked.line, input.adoptPrice ?? false)
  }
  else if (input.adoptPrice) throw new Error('adoptPrice działa razem z fromInvoice')
  if (input.name !== undefined) {
    if (!input.name.trim()) throw new Error('nazwa nie może być pusta')
    next.name = input.name.trim()
  }
  if (input.category !== undefined) next.category = input.category
  if (input.purchasePrice !== undefined) next.purchasePrice = input.purchasePrice
  if (input.rentalDayRate !== undefined) next.rentalDayRate = input.rentalDayRate
  if (input.purchaseDate !== undefined) next.purchaseDate = input.purchaseDate
  if (input.notes !== undefined) next.notes = input.notes
  const raw = next as Record<string, unknown>
  if (input.quantity !== undefined) {
    if (input.quantity > 1) raw.quantity = input.quantity
    else delete raw.quantity
  }
  if (input.onSet !== undefined) {
    if (input.onSet) delete raw.onSet
    else raw.onSet = false
  }
  if (input.retiredAt !== undefined) {
    if (input.retiredAt) raw.retiredAt = input.retiredAt
    else delete raw.retiredAt
  }
  if (input.soldDate !== undefined) {
    if (input.soldDate === '') {
      delete raw.soldDate
      delete raw.soldPrice
    } else {
      const price = input.soldPrice ?? item.soldPrice
      if (price === undefined) throw new Error('sprzedaż wymaga dnia i ceny (soldDate + soldPrice)')
      raw.soldDate = input.soldDate
      raw.soldPrice = price
    }
  } else if (input.soldPrice !== undefined) {
    if (!item.soldDate) throw new Error('soldPrice wymaga soldDate')
    raw.soldPrice = input.soldPrice
  }

  const before = item as Record<string, unknown>
  const keys = [...new Set([...Object.keys(before), ...Object.keys(raw)])].filter((key) => JSON.stringify(before[key]) !== JSON.stringify(raw[key]))
  if (keys.length === 0) throw new Error(`pozycja „${item.name}”: nie podano żadnej zmiany`)
  const set = Object.fromEntries(keys.filter((key) => raw[key] !== undefined).map((key) => [key, raw[key]]))
  const unset = keys.filter((key) => raw[key] === undefined)
  if (input.soldDate) hints.push('Sprzedaż nie jest przychodem firmy: jej kwota pomniejsza koszt sprzętu w Finansach; pozycja zostaje w statystykach i znika z list wyboru.')
  if (keys.includes('purchasePrice') || keys.includes('purchaseDate')) hints.push('Zmiana ceny albo daty zakupu przelicza koszt sprzętu w Finansach (rozłożenie zakupu) i spłatę pozycji.')
  return {
    changes: [{ op: 'update', file: EQUIPMENT, id: item.id, set, unset, label: `sprzęt „${item.name}”` }],
    summary: [{ id: item.id, name: next.name, changed: keys, purchasePrice: keys.includes('purchasePrice') ? next.purchasePrice : undefined, invoices: keys.includes('purchaseInvoices') ? (next.purchaseInvoices ?? []).length : undefined }],
    hints,
  }
}

// ── Odczyt do tych narzędzi ──────────────────────────────────────────────────

/** Subskrypcje z ratą w złotych i ręcznymi poprawkami — to, czego `hub_rows` nie pokazuje. */
export function subscriptionsView(hub: HubData) {
  return {
    today: hub.today,
    subscriptions: liveSubscriptions(hub).map((sub) => ({
      id: sub.id,
      name: sub.name,
      category: COST_CATEGORY_LABELS[subscriptionCategory(sub)],
      amount: sub.amount,
      currency: sub.currency,
      rate: sub.rate,
      chargePln: chargePln(sub),
      cadence: sub.cadence,
      everyMonths: sub.everyMonths,
      startDate: sub.startDate,
      endDate: sub.endDate,
      problem: subscriptionProblem(sub) ?? undefined,
      corrections: hub.fixedCosts.filter((cost) => isLiveFixedCost(cost) && cost.subscriptionId === sub.id).map((cost) => ({ id: cost.id, month: cost.month, amount: cost.amount })),
    })),
    categories: Object.fromEntries(COST_CATEGORY_KEYS.map((key) => [key, COST_CATEGORY_LABELS[key]])),
    note: 'Raty subskrypcji nie są zapisane — hub liczy je przy odczycie. Miesiąc z inną kwotą to poprawka (cost_save z polem subscription). Ręczne koszty: hub_rows, zestaw fixed_costs.',
  }
}

/** Katalog sprzętu z cenami zakupu, fakturami i stanem (hub_price_list pokazuje tylko to, co do wyceny). */
export function gearView(hub: HubData, arg: { search?: string; includeRetired?: boolean } = {}) {
  const needle = arg.search ? clientKey(arg.search) : ''
  const items = hub.equipment.filter((item) => (arg.includeRetired || (!item.retiredAt && !item.soldDate)) && (!needle || clientKey(item.name).includes(needle) || clientKey(item.category) === needle))
  return {
    total: hub.equipment.length,
    shown: items.length,
    items: items.map((item) => ({
      id: item.id,
      name: item.name,
      category: item.category,
      quantity: item.quantity ?? 1,
      purchasePrice: item.purchasePrice,
      purchaseDate: item.purchaseDate || undefined,
      rentalDayRate: item.rentalDayRate,
      backstage: item.onSet === false || undefined,
      retiredAt: item.retiredAt,
      soldDate: item.soldDate,
      soldPrice: item.soldPrice,
      invoices: (item.purchaseInvoices ?? []).map((ref) => `${ref.number} (${ref.seller}, ${ref.date}, ${ref.quantity} szt., ${ref.net} zł)`),
      notes: item.notes || undefined,
    })),
    categories: EQUIPMENT_CATEGORIES,
  }
}

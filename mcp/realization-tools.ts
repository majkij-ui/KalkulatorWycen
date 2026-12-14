/**
 * Realizacja projektu dla agenta (docs/PLAN-MCP.md, etap 3b): koszty rzeczywiste
 * w `Project.costs` — odczyt w układzie zakładki i zapis zmian wierszy.
 *
 * Zapis idzie dokładnie drogą ekranu (`components/realization/project-realization.tsx`):
 *  - projekt w trybie `draft` (Realizacja pokazuje plan z wyceny, nic nie zapisane)
 *    przy pierwszej zmianie zapisuje CAŁY szkic jako wiersze (`startFromQuote`) i
 *    dopiero potem tę zmianę — od tej chwili Realizacja jest prawdą dla Finansów;
 *  - zmiana wiersza z planu dostaje `edited` (`editPatch`), usunięcie jest miękkie;
 *  - koszt przypięty do dnia z kalendarza najpierw zapisuje dni (`gearDaysForSave`);
 *  - pozycje wynajmu całego projektu wypełniają wpisaną kwotę (`rebalanceRental`).
 *
 * Wszystko trafia do pliku jedną zmianą projektu, więc cofnięcie wpisu dziennika
 * przywraca całą listę kosztów sprzed wywołania.
 */

import { clientKey } from '../lib/clients'
import { costRowPersonPatch } from '../lib/crew-rates'
import { costAmount, liveCosts, makeCost, softDeleteCost, totalActualCosts, totalOwnWork, type NewCost } from '../lib/project-costs'
import { COST_CATEGORIES, COST_CATEGORY_LABELS, PROJECT_STATUS_LABELS, type GearDay, type Project, type ProjectCost } from '../lib/project-types'
import {
  applyPatch,
  draftCosts,
  editPatch,
  isDraftId,
  quotePlanRows,
  realizationMode,
  startFromQuote,
  type RealizationMode,
} from '../lib/realization-costs'
import { gearDaysForSave, REALIZATION_KIND_LABELS, resolveRealizationDays, type DayInfo } from '../lib/realization-days'
import { createRentalItemId } from '../lib/rental-types'
import { isRental, rebalanceRental, RENTAL_CATEGORY } from '../lib/rentals'
import type { FinancialsSource } from '../lib/quote-financials'
import type { HubData } from './hub-data'
import type { Change, Item } from './hub-write'
import { agentMark } from './tab-tools'
import { findProject, type Planned, type PlanMeta } from './write-tools'

const PROJECTS = 'projects.json'
const RENTAL_ITEMS = 'rental-items.json'
const DAY = /^\d{4}-\d{2}-\d{2}$/
const round2 = (n: number): number => Math.round(n * 100) / 100

const MODE_NOTE: Record<RealizationMode, string> = {
  draft: 'szkic: Realizacja pokazuje plan z wyceny, nic nie jest zapisane; Finanse liczą plan. Pierwsza zmiana zapisze cały szkic jako wiersze.',
  quote: 'zapisana: wiersze powstały z wyceny; późniejsze zmiany wyceny nie wchodzą same. Finanse liczą z nich koszty, gdy projekt jest zakończony albo wpisy dogoniły plan.',
  legacy: 'wpisana ręcznie (sprzed startu z wyceny): liczy się dokładnie to, co jest w wierszach.',
}

interface Stage {
  project: Project
  mode: RealizationMode
  days: GearDay[]
  info: Map<string, DayInfo>
  shootDayIds: string[]
  /** Wiersze do pokazania: zapisane albo szkic z planu. */
  shown: ProjectCost[]
  plan: ReturnType<typeof quotePlanRows>
}

function stage(hub: HubData, query: string): Stage {
  const project = findProject(hub, query)
  const { days, info } = resolveRealizationDays(project, hub.allEvents)
  const shootDayIds = days.filter((d) => (info.get(d.id)?.kind ?? 'shoot_day') === 'shoot_day').map((d) => d.id)
  const plan = project.quote ? quotePlanRows(project.quote as FinancialsSource) : { rows: [], quoteDayIds: [] }
  const mode = realizationMode(project)
  const shown = mode === 'draft' ? draftCosts(plan.rows, shootDayIds) : liveCosts(project.costs)
  return { project, mode, days, info, shootDayIds, shown, plan }
}

function dayName(st: Stage, id: string | undefined): string | undefined {
  if (!id) return undefined
  const index = st.days.findIndex((d) => d.id === id)
  if (index === -1) return undefined
  const day = st.days[index]
  return [day.label || `Dzień ${index + 1}`, day.date].filter(Boolean).join(' · ')
}

function rowView(st: Stage, cost: ProjectCost) {
  return {
    row: cost.id,
    day: dayName(st, cost.dayId),
    category: cost.category,
    label: cost.label || undefined,
    person: cost.person || undefined,
    role: cost.role || undefined,
    quantity: cost.quantity ?? 1,
    unitCost: cost.unitCost,
    amount: round2(costAmount(cost)),
    notCounted: cost.skipped || undefined,
    ownWork: cost.ownWork || undefined,
    fromPlan: cost.planKey ? true : undefined,
    edited: cost.edited || undefined,
    vendor: cost.vendor || undefined,
    rentalDays: cost.rentalDays,
  }
}

export function realizationView(hub: HubData, query: string) {
  const st = stage(hub, query)
  const money = hub.money.get(st.project.id)
  return {
    projectId: st.project.id,
    project: st.project.name,
    client: st.project.client,
    status: PROJECT_STATUS_LABELS[st.project.status],
    mode: st.mode,
    modeNote: MODE_NOTE[st.mode],
    days: st.days
      .filter((d) => !d.deletedAt)
      .map((d, index) => {
        const i = st.info.get(d.id)
        return { id: d.id, name: d.label || `Dzień ${index + 1}`, date: d.date || undefined, kind: REALIZATION_KIND_LABELS[i?.kind ?? 'shoot_day'], inCalendar: i?.link === 'calendar' || undefined, saved: i?.saved ?? false }
      }),
    rows: st.shown.map((cost) => rowView(st, cost)),
    totals: {
      externalCosts: round2(totalActualCosts(st.shown)),
      ownWork: round2(totalOwnWork(st.shown)),
      finance: money ? { costs: money.costs === null ? null : round2(money.costs), costsBasis: money.costsBasis, revenue: money.revenue === null ? null : round2(money.revenue) } : undefined,
    },
    categories: Object.fromEntries(COST_CATEGORIES.map((key) => [key, COST_CATEGORY_LABELS[key]])),
    howToChange:
      'realization_save: zmiana wiersza przez row (id z tej listy), nowy wiersz bez row, usunięcie przez delete. notCounted = „tego nie było” (wiersz zostaje widoczny, nie liczy się); ownWork = moja praca (nie jest kosztem).',
  }
}

export interface CostChange {
  /** Wiersz z realization_view (także `draft:…`) — brak = nowy wiersz. */
  row?: string
  delete?: boolean
  category?: string
  label?: string
  /** Stawka za jednostkę, zł netto. */
  unitCost?: number
  quantity?: number
  /** Kwota wiersza jedną liczbą (ilość 1 × kwota). */
  amount?: number
  /** Osoba: imię i nazwisko z Ekipy (stawka i rola z bazy) albo dowolny tekst. */
  person?: string
  role?: string
  /** Dzień realizacji: id albo data `YYYY-MM-DD`; '' = koszt całego projektu. */
  day?: string
  /** false = „tego nie było” (nie liczy się, zostaje widoczny). */
  counted?: boolean
  /** true = moja praca (nie jest kosztem zewnętrznym). */
  ownWork?: boolean
  /** Wynajem: wypożyczalnia, liczba dni i pozycja ze słownika wynajmu. */
  vendor?: string
  rentalDays?: number
  rentalItem?: string
}

const sameName = (a: string, b: string) => clientKey(a) === clientKey(b)

export function planRealization(hub: HubData, query: string, inputs: CostChange[], meta: PlanMeta): Planned {
  if (inputs.length === 0) throw new Error('podaj przynajmniej jedną zmianę')
  const st = stage(hub, query)
  const { project } = st
  if (project.status === 'lost') throw new Error(`projekt „${project.name}” ma status „${PROJECT_STATUS_LABELS[project.status]}” — nie wpisuję do niego kosztów`)
  // Wycena jeszcze się zmienia: start Realizacji zamroziłby jej plan w wierszach. Wpisaną już Realizację można poprawiać.
  if (project.status === 'quote' && st.mode === 'draft' && st.plan.rows.length > 0) {
    throw new Error(`projekt „${project.name}” ma status „Wycena” i Realizacja jest jeszcze szkicem z wyceny — pierwszy zapis zamroziłby plan, a wycena może się zmienić. Najpierw przyjęcie zlecenia (project_update, status won) albo wpisz koszt w hubie.`)
  }
  const hints: string[] = []
  const extra: Change[] = []
  const summary: Record<string, unknown>[] = []
  const set: Record<string, unknown> = {}

  // Pierwsza zmiana w szkicu zapisuje cały plan jako wiersze (jak ekran).
  let list = [...(project.costs ?? [])]
  let draftIds = new Map<string, string>()
  let saveDays = false
  if (st.mode === 'draft' && st.plan.rows.length > 0) {
    const started = startFromQuote(list, st.plan.rows, st.shootDayIds, meta.now)
    list = started.costs
    draftIds = started.ids
    set.costsFromQuoteAt = started.startedAt
    saveDays = true
    hints.push(`Realizacja wystartowała z wyceny: ${st.plan.rows.length} pozycji planu zapisanych jako wiersze (suma ${round2(totalActualCosts(list))} zł); zmiany wyceny nie wchodzą już same.`)
  }
  const dayIds = st.days.map((d) => d.id)

  const targetId = (row: string): string => {
    if (isDraftId(row)) {
      const id = draftIds.get(row.slice('draft:'.length))
      if (!id) throw new Error(`wiersz ${row} to szkic, którego już nie ma (Realizacja jest zapisana) — pobierz realization_view jeszcze raz`)
      return id
    }
    if (!list.some((c) => c.id === row && !c.deletedAt)) throw new Error(`projekt „${project.name}” nie ma wiersza ${row} — lista: realization_view`)
    return row
  }
  const dayId = (value: string): string | undefined => {
    if (value === '') return undefined
    const live = st.days.filter((d) => !d.deletedAt)
    const hits = live.filter((d) => d.id === value || (DAY.test(value) && d.date === value))
    if (hits.length !== 1) {
      throw new Error(`dzień „${value}” ${hits.length ? 'pasuje do kilku dni' : 'nie istnieje w Realizacji'} — dni: ${live.map((d) => `${d.id}${d.date ? ` (${d.date})` : ''}`).join(', ') || 'brak; dodaj dzień zdjęciowy wydarzeniem shoot_day'}`)
    }
    saveDays = true
    return hits[0].id
  }
  const rentalItemId = (name: string): string => {
    const known = hub.rentalItems.find((item) => !item.deletedAt && (item.id === name || sameName(item.name, name)))
    if (known) return known.id
    const pending = extra.find((change) => change.op === 'add' && sameName(String(change.item.name), name))
    if (pending && pending.op === 'add') return pending.item.id
    const record = { id: createRentalItemId(), name: name.trim(), createdAt: meta.now.toISOString(), agentSource: agentMark(meta) }
    extra.push({ op: 'add', file: RENTAL_ITEMS, item: record as unknown as Item, label: `wynajmowana pozycja „${record.name}”` })
    hints.push(`„${record.name}” dopisane do słownika wynajmowanego sprzętu.`)
    return record.id
  }

  /** Pola zmiany jako łatka wiersza; `current` = wiersz przed zmianą (dla osoby i roli). */
  const patchOf = (input: CostChange, current: Pick<ProjectCost, 'role' | 'unitCost' | 'category'>): Partial<ProjectCost> => {
    const patch: Record<string, unknown> = {}
    if (input.category !== undefined) patch.category = input.category
    if (input.label !== undefined) patch.label = input.label
    if (input.role !== undefined) patch.role = input.role
    if (input.person !== undefined) {
      const member = hub.crew.filter((m) => m.id === input.person || sameName(m.name, input.person!))
      if (member.length > 1) throw new Error(`osoba „${input.person}” pasuje do kilku w Ekipie — podaj id`)
      if (member.length === 1) {
        Object.assign(patch, costRowPersonPatch({ role: input.role ?? current.role, unitCost: current.unitCost }, member[0], hub.crewRoles))
        if ((member[0] as { self?: boolean }).self && input.ownWork === undefined) patch.ownWork = true
      } else {
        patch.person = input.person
        patch.personId = undefined
        if (input.person) hints.push(`„${input.person}” nie ma w Ekipie — wpisane tekstem, bez stawki z bazy (osobę dodaje crew_save).`)
      }
    }
    if (input.amount !== undefined) {
      if (input.unitCost !== undefined || input.quantity !== undefined) throw new Error('podaj amount ALBO unitCost z quantity')
      patch.quantity = 1
      patch.unitCost = input.amount
    }
    if (input.unitCost !== undefined) patch.unitCost = input.unitCost
    if (input.quantity !== undefined) patch.quantity = input.quantity
    if (input.day !== undefined) patch.dayId = dayId(input.day)
    if (input.counted !== undefined) patch.skipped = input.counted ? undefined : true
    if (input.ownWork !== undefined) patch.ownWork = input.ownWork ? true : undefined
    if (input.vendor !== undefined) patch.vendor = input.vendor || undefined
    if (input.rentalDays !== undefined) patch.rentalDays = input.rentalDays
    if (input.rentalItem !== undefined) {
      if ((input.category ?? current.category) !== RENTAL_CATEGORY) throw new Error('rentalItem dotyczy tylko wierszy kategorii „wynajem”')
      patch.rentalItemId = input.rentalItem ? rentalItemId(input.rentalItem) : undefined
    }
    return patch as Partial<ProjectCost>
  }

  for (const input of inputs) {
    const before = list
    if (input.row) {
      const id = targetId(input.row)
      const current = list.find((c) => c.id === id)!
      if (input.delete) {
        list = softDeleteCost(list, id, meta.now.toISOString())
        summary.push({ row: id, deleted: `${current.label || current.person || current.category} ${round2(costAmount(current))} zł` })
      } else {
        const patch = patchOf(input, current)
        if (Object.keys(patch).length === 0) throw new Error(`wiersz ${input.row}: nie podano żadnej zmiany`)
        list = list.map((c) => (c.id === id ? applyPatch(c, editPatch(c, patch)) : c))
        const after = list.find((c) => c.id === id)!
        summary.push({ row: id, changed: Object.keys(patch), amount: round2(costAmount(after)), was: round2(costAmount(current)), counted: !after.skipped })
      }
      if (isRental(current) && !current.dayId) list = rebalanceRental(before, list, dayIds)
      continue
    }
    if (input.delete) throw new Error('usunięcie wymaga wskazania wiersza (row)')
    const category = input.category ?? (input.person !== undefined || input.role !== undefined ? 'ekipa' : undefined)
    if (!category) throw new Error(`nowy wiersz wymaga kategorii: ${COST_CATEGORIES.join(', ')}`)
    const patch = patchOf({ ...input, category }, { role: '', unitCost: 0, category })
    if (patch.unitCost === undefined) throw new Error('nowy wiersz wymaga kwoty (amount albo unitCost)')
    if (category !== 'ekipa' && !patch.label && !patch.rentalItemId) throw new Error('nowy wiersz wymaga opisu (label), np. „Paliwo Poznań”')
    const init = Object.fromEntries(Object.entries({ ...(category === 'ekipa' ? { person: '', role: '' } : {}), ...patch }).filter(([, value]) => value !== undefined)) as NewCost
    const cost = makeCost(init, meta.now)
    list = [...list, cost]
    if (isRental(cost) && !cost.dayId) list = rebalanceRental(before, list, dayIds)
    summary.push({ row: cost.id, added: true, category, label: cost.label || cost.person || undefined, day: dayName(st, cost.dayId), amount: round2(costAmount(cost)), ownWork: cost.ownWork || undefined })
  }

  set.costs = list
  if (saveDays) {
    const unsaved = st.days.some((d) => {
      const i = st.info.get(d.id)
      return !i?.saved || i.pendingLink
    })
    if (unsaved) set.gearDays = gearDaysForSave(st.days, project.gearDays)
  }
  const was = hub.money.get(project.id)
  hints.push('Finanse biorą koszty z Realizacji, gdy projekt jest zakończony albo wpisy (koszty + moja praca) dogoniły plan; do tego czasu liczą plan. Aktualną podstawę pokaże hub_realization (totals.finance.costsBasis).')
  summary.push({ project: project.name, externalCostsAfter: round2(totalActualCosts(list)), ownWorkAfter: round2(totalOwnWork(list)), costsInFinanceBefore: was?.costs === null || was?.costs === undefined ? null : round2(was.costs), basisBefore: was?.costsBasis })
  return {
    changes: [{ op: 'update', file: PROJECTS, id: project.id, set, label: `Realizacja „${project.name}”` }, ...extra],
    summary,
    hints,
  }
}

/**
 * Zwarte widoki danych huba dla agentów (docs/PLAN-MCP.md §2).
 *
 * Każda funkcja bierze `HubData` i zwraca mały, gotowy do odczytu obiekt albo
 * tekst. Zasady:
 *  - żadnych surowych plików: `projects.json` + `events.json` to ~1 MB, widok
 *    ma mieć kilka–kilkanaście kB i podawać `id` do zejścia głębiej,
 *  - żadnych własnych rachunków pieniędzy: liczby pochodzą z modułów `lib/`
 *    (pętla pieniędzy, raport okresu, statystyki klientów, marketing) — tych
 *    samych, z których czytają ekrany,
 *  - kwoty zaokrąglone do złotówki, puste pola pominięte.
 *
 * Plik nie wie nic o transporcie MCP — te same widoki pójdą kiedyś przez HTTP.
 */

import { clientKey } from '../lib/clients'
import { clientListRows, listClientRows, clientStats, CLIENT_SORTS, type ClientSort } from '../lib/client-stats'
import { liveGroups } from '../lib/client-groups'
import { eventData, eventKind, EVENT_KINDS } from '../lib/event-kinds'
import type { TimelineEvent } from '../lib/event-types'
import { isInPeriod, periodContaining, periodLabel, type Period, type PeriodKind } from '../lib/finance-calc'
import { campaignWindow, originBreakdown, summarizeCampaign, leadsInPeriod, type CampaignSummary } from '../lib/marketing-calc'
import { openInvoices, type ProjectMoney } from '../lib/money-loop'
import { buildPeriodReport } from '../lib/period-report'
import { reportToMarkdown } from '../lib/period-report-markdown'
import { filterProjectList, listMoney } from '../lib/project-list'
import { PROJECT_STATUS_LABELS, type Project, type ProjectStatus } from '../lib/project-types'
import { docFromSnapshot } from '../lib/quote-documents'
import { buildQuoteBreakdown, computeQuoteTotals } from '../lib/quote-financials'
import type { HubData } from './hub-data'

// ── Pomocnicze ───────────────────────────────────────────────────────────────

const round = (n: number | null | undefined): number | null => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n) : null)
const pct = (n: number | null | undefined): number | null => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 10) / 10 : null)

/** Usuwa puste pola (null, '', [], {}), żeby odpowiedź nie niosła szumu. */
export function compact<T>(value: T): T {
  if (Array.isArray(value)) return value.map(compact) as T
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
      const v = compact(raw)
      if (v === null || v === undefined || v === '') continue
      if (Array.isArray(v) && v.length === 0) continue
      if (typeof v === 'object' && !Array.isArray(v) && Object.keys(v as object).length === 0) continue
      out[key] = v
    }
    return out as T
  }
  return value
}

export interface PeriodArg {
  kind?: PeriodKind
  year?: number
  index?: number
}

/** Okres z argumentów narzędzia; brak = bieżący rok. Zły indeks = błąd z podpowiedzią. */
export function resolvePeriod(arg: PeriodArg | undefined, today: string): Period {
  const now = new Date(`${today}T12:00:00`)
  const kind = arg?.kind ?? 'year'
  const current = periodContaining(now, kind)
  const year = arg?.year ?? current.year
  if (kind === 'year') return { kind, year }
  const index = arg?.index ?? (year === current.year ? current.index : undefined)
  const max = kind === 'half' ? 2 : kind === 'quarter' ? 4 : 12
  if (!index || index < 1 || index > max) throw new Error(`okres „${kind}" wymaga index 1–${max}`)
  return { kind, year, index }
}

const trim = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text)

function eventRow(event: TimelineEvent, projectName?: (id: string) => string | undefined) {
  const data = eventData(event)
  return compact({
    id: event.id,
    kind: event.kind,
    label: eventKind(event.kind).label,
    start: event.start,
    end: event.end,
    title: event.title,
    projectId: event.projectId,
    project: event.projectId ? projectName?.(event.projectId) : undefined,
    data: Object.fromEntries(Object.entries(data).filter(([key]) => key !== 'ads')),
    notes: trim(event.notes ?? '', 300),
    source: event.source?.type && event.source.type !== 'manual' ? event.source.type : undefined,
  })
}

function projectRow(hub: HubData, project: Project) {
  const money = hub.money.get(project.id)
  const list = listMoney(project, money)
  return compact({
    id: project.id,
    name: project.name,
    client: project.client,
    status: project.status,
    date: project.date,
    revenue: round(list.revenue),
    revenueFrom: list.revenue === null ? list.missing : list.fromInvoices ? 'faktury' : 'plan',
    margin: round(money?.margin),
    profitAfterTax: round(money?.profit),
    leadSource: project.leadSource,
  })
}

// ── Przegląd ─────────────────────────────────────────────────────────────────

export function overview(hub: HubData) {
  const byStatus = Object.fromEntries(
    (Object.keys(PROJECT_STATUS_LABELS) as ProjectStatus[]).map((s) => [s, hub.projects.filter((p) => p.status === s).length])
  )
  const year: Period = { kind: 'year', year: Number(hub.today.slice(0, 4)) }
  const report = report_(hub, year)
  const name = (id: string) => hub.projects.find((p) => p.id === id)?.name
  const until = new Date(`${hub.today}T12:00:00`)
  until.setDate(until.getDate() + 21)
  const untilKey = until.toISOString().slice(0, 10)
  const ledger = [...hub.money.values()]
  return compact({
    today: hub.today,
    company: hub.company?.name,
    statusLabels: PROJECT_STATUS_LABELS,
    projectsByStatus: byStatus,
    counts: {
      events: hub.events.length,
      leads: hub.leads.length,
      campaigns: hub.campaigns.length,
      crew: hub.crew.length,
      equipment: hub.equipment.length,
    },
    years: [...new Set(hub.projects.map((p) => Number(p.date.slice(0, 4))))].sort(),
    thisYear: {
      label: periodLabel(year),
      provisional: report.provisional,
      metrics: Object.fromEntries(report.metrics.map((m) => [m.label, round(m.value)])),
      pipeline: { count: report.pipeline.count, value: round(report.pipeline.value) },
    },
    openQuotes: hub.projects
      .filter((p) => p.status === 'quote')
      .sort((a, b) => b.date.localeCompare(a.date))
      .slice(0, 15)
      .map((p) => projectRow(hub, p)),
    inProgress: hub.projects.filter((p) => p.status === 'won').map((p) => projectRow(hub, p)),
    openInvoices: openInvoices(ledger, hub.today).map((inv) => ({
      project: name(inv.projectId),
      projectId: inv.projectId,
      number: inv.number,
      sent: inv.sent,
      dueDate: inv.dueDate,
      amount: round(inv.amount),
      daysOverdue: inv.daysOverdue,
    })),
    next3Weeks: hub.events
      .filter((e) => e.start >= hub.today && e.start.slice(0, 10) <= untilKey)
      .sort((a, b) => a.start.localeCompare(b.start))
      .slice(0, 40)
      .map((e) => eventRow(e, name)),
  })
}

// ── Projekty ─────────────────────────────────────────────────────────────────

export interface ProjectsArg {
  status?: ProjectStatus
  client?: string
  year?: number
  search?: string
  limit?: number
}

export function projects(hub: HubData, arg: ProjectsArg = {}) {
  const clientQuery = clientKey(arg.client ?? '')
  const scoped = filterProjectList(hub.projects, {
    filter: 'all',
    hideLost: false,
    client: '',
    year: arg.year ?? null,
    search: arg.search,
  })
    .filter((p) => !arg.status || p.status === arg.status)
    .filter((p) => !clientQuery || clientKey(p.client ?? '').includes(clientQuery))
    .sort((a, b) => b.date.localeCompare(a.date))
  const limit = Math.min(Math.max(arg.limit ?? 50, 1), 200)
  return compact({
    total: scoped.length,
    shown: Math.min(scoped.length, limit),
    statusLabels: PROJECT_STATUS_LABELS,
    projects: scoped.slice(0, limit).map((p) => projectRow(hub, p)),
  })
}

export const PROJECT_PARTS = ['money', 'quote', 'pdf', 'thread', 'costs'] as const
export type ProjectPart = (typeof PROJECT_PARTS)[number]

function moneyView(money: ProjectMoney | undefined) {
  if (!money) return null
  return {
    revenue: round(money.revenue),
    revenueBasis: money.revenueBasis,
    revenueNote: money.revenueNote,
    expected: round(money.expected),
    invoiced: round(money.invoiced),
    costs: round(money.costs),
    costsBasis: money.costsBasis,
    ownWork: round(money.ownWork),
    margin: round(money.margin),
    producerMargin: round(money.producerMargin),
    tax: round(money.tax),
    profitAfterTax: round(money.profit),
    // W hubie pole nazywa się `marginPct`, ale to zysk PO podatku / przychód.
    profitAfterTaxPct: pct(money.marginPct),
    paid: money.paid,
    plan: money.plan ? { revenue: round(money.plan.revenue), costs: round(money.plan.costs) } : null,
    extraSales: money.extras.map((x) => ({ day: x.day, what: x.what, amount: round(x.amount), category: x.category })),
    invoices: money.invoices.map((i) => ({
      number: i.number,
      state: i.state,
      sent: i.sent,
      issued: i.issued,
      dueDate: i.dueDate,
      paid: i.paid,
      amountNetto: round(i.amountNetto),
      daysToPaid: i.daysToPaid,
    })),
  }
}

function quoteView(project: Project) {
  const doc = docFromSnapshot(project.quote)
  if (!doc) return null
  const totals = computeQuoteTotals(doc.data, doc.marginMultiplier, doc.pricingConfig)
  const phases = buildQuoteBreakdown(doc.data, doc.marginMultiplier, doc.pricingConfig)
  return {
    variant: project.quoteLabel ?? 'A',
    otherVariants: (project.quoteVariants ?? []).map((v) => (v as { label?: string; id?: string }).label ?? (v as { id?: string }).id),
    marginMultiplier: doc.marginMultiplier,
    currency: (doc.data as { currency?: string }).currency,
    shootDays: doc.data.isDetailedProdukcja ? doc.data.detailedShootingDays.length : doc.data.dniZdjeciowe,
    totalNetto: round(totals.sumaNetto),
    phases: phases.map((phase) => ({
      phase: phase.category,
      netto: round(phase.phaseNetto),
      items: (phase.items ?? [])
        .filter((item) => item.lineNetto !== 0)
        .map((item) => ({ label: item.label, qty: item.value, netto: round(item.lineNetto) })),
    })),
  }
}

function pdfView(project: Project) {
  const draft = docFromSnapshot(project.quote)?.pdfDraft as
    | { rows?: Record<string, { title?: string; opis?: string; cenaNetto?: number }>; currency?: string; materialyKoncowe?: string; opcjeDodatkowe?: string }
    | null
    | undefined
  if (!draft?.rows) return null
  const rows = Object.entries(draft.rows)
    .filter(([, row]) => row && (row.cenaNetto || row.opis))
    .map(([key, row]) => ({ key, title: row.title, description: row.opis, netto: round(row.cenaNetto) }))
  return {
    currency: draft.currency,
    total: rows.reduce((sum, row) => sum + (row.netto ?? 0), 0),
    rows,
    deliverables: draft.materialyKoncowe,
    options: draft.opcjeDodatkowe,
  }
}

function costsView(project: Project) {
  const costs = (project.costs ?? []) as Record<string, unknown>[]
  if (!costs.length) return null
  return costs
    .filter((c) => !c.deletedAt && !c.skipped)
    .map((c) => ({
      category: c.category,
      label: c.label ?? c.name,
      amount: round(c.amount as number),
      quantity: c.quantity,
      ownWork: c.ownWork ? true : undefined,
      counted: c.done === false ? false : undefined,
    }))
}

export function project(hub: HubData, idOrName: string, parts: readonly ProjectPart[] = PROJECT_PARTS) {
  const key = clientKey(idOrName)
  const exact = hub.projects.find((p) => p.id === idOrName)
  const matches = exact ? [exact] : hub.projects.filter((p) => clientKey(p.name ?? '').includes(key) && key)
  if (matches.length === 0) throw new Error(`nie ma projektu „${idOrName}" — użyj hub_projects, żeby znaleźć id`)
  if (matches.length > 1) {
    return { ambiguous: true, matches: matches.slice(0, 20).map((p) => projectRow(hub, p)) }
  }
  const p = matches[0]
  const want = new Set(parts)
  const thread = hub.events.filter((e) => e.projectId === p.id).sort((a, b) => a.start.localeCompare(b.start))
  return compact({
    id: p.id,
    name: p.name,
    client: p.client,
    status: p.status,
    statusLabel: PROJECT_STATUS_LABELS[p.status],
    stage: p.stage,
    date: p.date,
    contact: p.contact,
    leadSource: p.leadSource,
    notes: trim(p.notes ?? '', 1500),
    money: want.has('money') ? moneyView(hub.money.get(p.id)) : undefined,
    quote: want.has('quote') ? quoteView(p) : undefined,
    pdf: want.has('pdf') ? pdfView(p) : undefined,
    costs: want.has('costs') ? costsView(p) : undefined,
    thread: want.has('thread') ? thread.map((e) => eventRow(e)) : undefined,
  })
}

// ── Raport okresu ────────────────────────────────────────────────────────────

function report_(hub: HubData, period: Period) {
  return buildPeriodReport(
    {
      projects: hub.projects,
      events: hub.events,
      fixedCosts: hub.fixedCosts,
      subscriptions: hub.subscriptions,
      equipment: hub.equipment,
      campaigns: hub.campaigns,
      crew: hub.crew,
      groups: hub.groups,
      spread: true,
      settings: hub.gearSpread,
      taxRatePercent: hub.taxRatePercent,
      today: hub.today,
    },
    period
  )
}

const REPORT_JSON_HEADING = '## Dane (JSON)'

/**
 * Raport okresu (Finanse → „Raport") jako Markdown — ten sam, który eksportuje
 * aplikacja. Blok JSON z końca pliku (cały raport drugi raz, ~2/3 objętości)
 * jest domyślnie ucinany; `withJson` go zostawia.
 */
export function report(hub: HubData, arg?: PeriodArg & { withJson?: boolean }): string {
  const markdown = reportToMarkdown(report_(hub, resolvePeriod(arg, hub.today)))
  if (arg?.withJson) return markdown
  const cut = markdown.indexOf(REPORT_JSON_HEADING)
  return cut < 0 ? markdown : `${markdown.slice(0, cut).trimEnd()}\n\n(Szczegóły w JSON: wywołaj ponownie z withJson: true.)\n`
}

// ── Klienci ──────────────────────────────────────────────────────────────────

export interface ClientsArg {
  client?: string
  period?: PeriodArg
  sort?: ClientSort
  limit?: number
}

export function clients(hub: HubData, arg: ClientsArg = {}) {
  const period = arg.period ? resolvePeriod(arg.period, hub.today) : null
  const rows = listClientRows(
    clientListRows(hub.projects, hub.groups, hub.today, hub.money, period),
    arg.sort && CLIENT_SORTS.includes(arg.sort) ? arg.sort : 'przychod',
    arg.client ?? ''
  )
  const limit = Math.min(Math.max(arg.limit ?? 40, 1), 200)
  const list = rows.slice(0, limit).map((row) => ({
    key: row.summary.key,
    name: row.summary.name,
    group: row.kind === 'group' ? row.members.map((m) => m.name) : undefined,
    projects: row.summary.projectCount,
    jobs: row.summary.jobCount,
    revenue: round(row.summary.revenue),
    profit: round(row.summary.profit),
    lastDate: row.summary.lastDate,
    returning: row.summary.repeat || undefined,
    longSilent: row.summary.nudge || undefined,
  }))
  // Jeden klient w wyniku wyszukiwania: od razu jego historia projektów.
  const single = arg.client && rows.length === 1 && rows[0].kind === 'client' ? rows[0].summary : null
  const own = single ? hub.projects.filter((p) => clientKey(p.client ?? '') === single.key) : []
  return compact({
    period: period ? periodLabel(period) : 'cała historia',
    total: rows.length,
    clients: list,
    groups: arg.client ? undefined : liveGroups(hub.groups).length,
    history: single
      ? {
          stats: clientHistory(hub, single.key),
          projects: own.sort((a, b) => b.date.localeCompare(a.date)).map((p) => projectRow(hub, p)),
        }
      : undefined,
  })
}

function clientHistory(hub: HubData, key: string) {
  const stats = clientStats(hub.projects, hub.events, key, hub.today, hub.money)
  if (!stats) return undefined
  const rest = stats as unknown as Record<string, unknown>
  return {
    revenue: round(stats.revenue),
    sharePct: pct(stats.sharePct),
    margin: round(stats.margin),
    marginPct: pct(stats.marginPct),
    years: stats.years.map((y) => ({ ...y, revenue: round(y.revenue), sharePct: pct(y.sharePct) })),
    rhythm: rest.rhythm,
    outcomes: rest.outcomes,
    payments: rest.payments,
  }
}

// ── Marketing ────────────────────────────────────────────────────────────────

function campaignView(summary: CampaignSummary) {
  return {
    spend: round(summary.spend),
    spendFromPanel: round(summary.spendFromPanel),
    estimatedMonths: summary.estimatedMonths,
    clicks: summary.clicks,
    impressions: summary.impressions,
    cpc: pct(summary.cpc),
    leads: summary.leads,
    costPerLead: round(summary.costPerLead),
    costPerRealLead: round(summary.costPerRealLead),
    projects: {
      linked: summary.projects.linked.length,
      quoted: summary.projects.quoted,
      won: summary.projects.won.map((p) => ({ id: p.id, name: p.name })),
      lost: summary.projects.lost,
    },
    revenue: round(summary.revenue),
    profit: round(summary.profit),
    pipeline: round(summary.pipeline),
    roas: pct(summary.roas),
    roi: pct(summary.roi),
    months: summary.months.map((m) => {
      const month = m as unknown as Record<string, unknown>
      return { month: month.month, spend: round(month.spend as number), clicks: month.clicks, impressions: month.impressions, leads: month.leads }
    }),
  }
}

export interface MarketingArg {
  period?: PeriodArg
  /** Ile ostatnich leadów pokazać (0 = bez listy). */
  leads?: number
}

export function marketing(hub: HubData, arg: MarketingArg = {}) {
  const period = arg.period ? resolvePeriod(arg.period, hub.today) : null
  const quoteSentProjectIds = new Set(hub.events.filter((e) => e.kind === 'quote_sent' && e.projectId).map((e) => e.projectId as string))
  const params = { costs: hub.fixedCosts, leads: hub.leads, projects: hub.projects, quoteSentProjectIds, today: hub.today, money: hub.money, period }
  const leads = leadsInPeriod(hub.leads, period)
  const leadLimit = Math.min(Math.max(arg.leads ?? 30, 0), 300)
  const campaignName = (id: string | null) => hub.campaigns.find((c) => c.id === id)?.name
  return compact({
    period: period ? periodLabel(period) : 'cała historia',
    campaigns: hub.campaigns.map((c) => {
      const window = campaignWindow(c, hub.today)
      return {
        id: c.id,
        name: c.name,
        platform: c.platform,
        start: c.startDate,
        end: c.endDate,
        running: window ? !c.endDate || c.endDate >= hub.today : false,
        budgets: c.budgets,
        notes: trim(c.notes ?? '', 400),
        summary: campaignView(summarizeCampaign(c, params)),
      }
    }),
    origins: originBreakdown(hub.projects, period, hub.money).map((row) => {
      const r = row as unknown as Record<string, unknown>
      return Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === 'number' ? Math.round(v * 10) / 10 : Array.isArray(v) ? v.length : v]))
    }),
    leadsTotal: leads.length,
    leads: leads.slice(0, leadLimit).map((l) => ({
      id: l.id,
      date: l.date,
      time: l.time,
      name: l.name,
      quality: l.quality,
      campaign: campaignName(l.campaignId),
      origin: l.origin,
      channel: l.channel,
      summary: trim(l.summary, 200),
      projectId: l.projectId,
      // Identyfikatory kliknięć — do zestawienia z Google Ads / GA4 po stronie agenta.
      ads: l.ads,
    })),
  })
}

// ── Kalendarz ────────────────────────────────────────────────────────────────

export interface CalendarArg {
  from?: string
  to?: string
  kinds?: string[]
  projectId?: string
  limit?: number
}

export function calendar(hub: HubData, arg: CalendarArg = {}) {
  const from = arg.from ?? hub.today
  const toDefault = new Date(`${from}T12:00:00`)
  toDefault.setDate(toDefault.getDate() + 60)
  const to = arg.to ?? toDefault.toISOString().slice(0, 10)
  const kinds = arg.kinds?.length ? new Set(arg.kinds) : null
  const name = (id: string) => hub.projects.find((p) => p.id === id)?.name
  const hits = hub.events
    .filter((e) => e.start && (e.end ?? e.start).slice(0, 10) >= from && e.start.slice(0, 10) <= to)
    .filter((e) => !kinds || kinds.has(e.kind))
    .filter((e) => !arg.projectId || e.projectId === arg.projectId)
    .sort((a, b) => a.start.localeCompare(b.start))
  const limit = Math.min(Math.max(arg.limit ?? 100, 1), 500)
  return compact({
    from,
    to,
    total: hits.length,
    shown: Math.min(hits.length, limit),
    kinds: Object.fromEntries(EVENT_KINDS.map((k) => [k.key, k.label])),
    events: hits.slice(0, limit).map((e) => eventRow(e, name)),
  })
}

// ── Cennik, role, zestawy ────────────────────────────────────────────────────

export function priceList(hub: HubData) {
  const roleName = (id: string) => hub.crewRoles.find((r) => r.id === id)?.name ?? id
  return compact({
    note: 'Stawki netto w zł. Cennik to punkt wyjścia NOWEJ wyceny; każda zapisana wycena ma własną kopię cennika.',
    taxRatePercent: hub.taxRatePercent,
    pricing: hub.pricing,
    crewRoles: hub.crewRoles
      .filter((r) => !r.retiredAt)
      .sort((a, b) => a.group.localeCompare(b.group) || a.order - b.order)
      .map((r) => ({ id: r.id, name: r.name, group: r.group, clientRate: r.clientRate, costRate: r.costRate })),
    crew: hub.crew
      .filter((m) => !m.retiredAt)
      .map((m) => ({
        id: m.id,
        name: m.name,
        self: (m as { self?: boolean }).self || undefined,
        roles: m.roleIds.map(roleName),
        rate: m.rate,
        roleRates: (m.roleRates ?? []).map((r) => ({ role: roleName((r as { roleId: string }).roleId), rate: (r as { rate?: number }).rate })),
        city: m.city,
      })),
    gearKits: hub.gearKits.map((k) => ({ id: k.id, name: k.name, items: k.lines.length })),
    equipment: hub.equipment
      .filter((item) => !item.retiredAt)
      .map((item) => ({ id: item.id, name: item.name, category: item.category, dayRate: item.rentalDayRate, qty: item.quantity })),
  })
}

// ── Wiersze do własnej analizy (CSV) ─────────────────────────────────────────

export const ROW_SETS = ['projects', 'invoices', 'leads', 'fixed_costs', 'events'] as const
export type RowSet = (typeof ROW_SETS)[number]

function csv(header: string[], rows: unknown[][]): string {
  const cell = (value: unknown): string => {
    if (value === null || value === undefined) return ''
    const text = typeof value === 'number' ? String(Math.round(value * 100) / 100) : String(value)
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
  }
  return [header.join(','), ...rows.map((row) => row.map(cell).join(','))].join('\n')
}

export function rows(hub: HubData, set: RowSet, arg?: PeriodArg): string {
  const period = arg ? resolvePeriod(arg, hub.today) : null
  const inPeriod = (day: string) => !period || isInPeriod(day, period)
  const project = (id: string | null) => hub.projects.find((p) => p.id === id)
  switch (set) {
    case 'projects':
      return csv(
        ['id', 'date', 'name', 'client', 'status', 'lead_source', 'revenue', 'revenue_basis', 'costs', 'costs_basis', 'own_work', 'margin', 'profit_after_tax_pct', 'tax', 'profit_after_tax', 'paid'],
        hub.projects
          .filter((p) => inPeriod(p.date))
          .sort((a, b) => a.date.localeCompare(b.date))
          .map((p) => {
            const m = hub.money.get(p.id)
            return [p.id, p.date, p.name, p.client, p.status, p.leadSource, m?.revenue, m?.revenueBasis, m?.costs, m?.costsBasis, m?.ownWork, m?.margin, m?.marginPct, m?.tax, m?.profit, m?.paid]
          })
      )
    case 'invoices':
      return csv(
        ['project_id', 'project', 'client', 'number', 'state', 'sent', 'issued', 'due', 'paid', 'amount_netto', 'days_to_paid'],
        hub.projects.flatMap((p) =>
          (hub.money.get(p.id)?.invoices ?? [])
            .filter((i) => inPeriod(i.issued ?? i.sent))
            .map((i) => [p.id, p.name, p.client, i.number, i.state, i.sent, i.issued, i.dueDate, i.paid, i.amountNetto ?? i.paidAmount, i.daysToPaid])
        )
      )
    case 'leads':
      return csv(
        ['id', 'date', 'time', 'name', 'quality', 'campaign', 'origin', 'channel', 'project_id', 'project_status', 'gclid', 'utm_source', 'utm_campaign'],
        hub.leads
          .filter((l) => inPeriod(l.date))
          .map((l) => {
            const ads = l.ads as Record<string, unknown>
            const utm = (ads.utm ?? {}) as Record<string, unknown>
            return [l.id, l.date, l.time, l.name, l.quality, hub.campaigns.find((c) => c.id === l.campaignId)?.name, l.origin, l.channel, l.projectId, project(l.projectId)?.status, ads.gclid, utm.source ?? ads.utmSource, utm.campaign ?? ads.utmCampaign]
          })
      )
    case 'fixed_costs':
      return csv(
        ['id', 'month', 'type', 'category', 'label', 'amount', 'source', 'campaign', 'subscription_id'],
        hub.fixedCosts
          .filter((c) => inPeriod(c.month))
          .sort((a, b) => a.month.localeCompare(b.month))
          .map((c) => {
            const x = c as Record<string, unknown>
            return [c.id, c.month, c.type, x.category, c.label, c.amount, c.source, hub.campaigns.find((k) => k.id === c.campaignId)?.name, x.subscriptionId]
          })
      )
    case 'events':
      return csv(
        ['id', 'start', 'end', 'kind', 'title', 'project_id', 'project', 'amount', 'number'],
        hub.events
          .filter((e) => e.start && inPeriod(e.start.slice(0, 10)))
          .sort((a, b) => a.start.localeCompare(b.start))
          .map((e) => {
            const d = eventData(e)
            return [e.id, e.start, e.end, e.kind, e.title, e.projectId, project(e.projectId)?.name, d.amountNetto ?? d.amount, d.number]
          })
      )
  }
}

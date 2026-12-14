/**
 * Narzędzia wyceny (docs/PLAN-MCP.md, etap 2): podgląd bez zapisu, podobne
 * zlecenia z historii i złożenie nowego projektu z wyceną (albo z 2–3 wariantami).
 *
 * Wszystkie kwoty liczy kalkulator huba (`buildQuoteBreakdown`, `quotePlnPlan`,
 * `planProjectSave`) — tu nie ma żadnego własnego rachunku ceny.
 */

import { clientKey } from '../lib/clients'
import { groupMemberKeys, groupOfClient } from '../lib/client-groups'
import { liveCosts } from '../lib/project-costs'
import { planProjectSave } from '../lib/project-save'
import { PROJECT_STATUS_LABELS, type Project, type ProjectContact } from '../lib/project-types'
import { docFromSnapshot, docToSnapshot, type QuoteDoc } from '../lib/quote-documents'
import { buildQuoteBreakdown, quotePlnPlan } from '../lib/quote-financials'
import { addVariantPatch, createVariantId, listVariants, variantSnapshotPatch, withMarginLine } from '../lib/quote-variants'
import type { HubData } from './hub-data'
import type { AgentSource, Change } from './hub-write'
import { buildQuoteDoc, type QuoteBrief } from './quote-brief'
import { compact } from './views'

const round = (n: number | null | undefined): number | null => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n) : null)

// ── Podgląd ──────────────────────────────────────────────────────────────────

/** Rozbicie i plan finansowy dokumentu wyceny — to, co pokazałby kalkulator. */
export function docFigures(doc: QuoteDoc) {
  const plan = quotePlnPlan(doc.data, doc.pricingConfig, doc.marginMultiplier, doc.pdfDraft)
  const phases = buildQuoteBreakdown(doc.data, doc.marginMultiplier, doc.pricingConfig)
  const days = doc.data.isDetailedProdukcja ? doc.data.detailedShootingDays : []
  return {
    totalNetto: round(plan.totals.sumaNetto),
    vat: round(plan.totals.vat),
    totalBrutto: round(plan.totals.sumaBrutto),
    marginPercent: Math.round((doc.marginMultiplier - 1) * 1000) / 10,
    plan: {
      revenue: round(plan.summary.sumaNetto),
      externalCosts: round(plan.summary.koszty),
      ownWork: round(plan.ownWork),
      marginBeforeTax: round(plan.summary.sumaNetto - plan.summary.koszty),
      tax: round(plan.summary.podatek),
      profitAfterTax: round(plan.summary.zysk),
      profitAfterTaxPct: Math.round(plan.summary.marzaPct * 10) / 10,
    },
    phases: phases.map((phase) => ({
      phase: phase.category,
      netto: round(phase.phaseNetto),
      items: (phase.items ?? [])
        .filter((item) => item.lineNetto !== 0)
        .map((item) => ({ label: item.label, qty: item.value, unit: round(item.unitPriceNet), netto: round(item.lineNetto) })),
    })),
    shootDays: days.map((day, index) => ({
      day: index + 1,
      crew: (day.crew ?? []).map((line) => ({
        role: line.roleName,
        person: line.personName,
        qty: line.qty,
        clientRate: line.clientRate,
        costRate: line.costRate,
        ownWork: line.ownWork,
      })),
      gear: (day.gear ?? []).map((line) => ({ name: line.name, qty: line.qty, rate: line.rate, gratis: line.gratis })),
      rentals: (day.externalRentals ?? []).map((r) => ({ label: r.label, amount: r.amount })),
      adjustment: day.dayAdjustment || undefined,
    })),
  }
}

export interface QuoteInput {
  client: string
  projectName: string
  brief: QuoteBrief
}

export function preview(hub: HubData, input: QuoteInput) {
  const built = buildQuoteDoc(hub, input.client.trim(), input.projectName.trim(), input.brief)
  return compact({
    saved: false,
    client: input.client,
    projectName: input.projectName,
    ...docFigures(built.doc),
    notes: built.notes,
    reminder: 'Podgląd — nic nie zapisano. Kwoty netto w zł z kalkulatora huba. Cena dla klienta to PDF; domyślnie równa się sumie kalkulatora.',
  })
}

// ── Podobne zlecenia ─────────────────────────────────────────────────────────

export interface SimilarArg {
  client?: string
  /** Słowa opisujące zlecenie (typ, temat): „reportaż targi wywiady". */
  text?: string
  shootDays?: number
  /** Orientacyjna cena netto. */
  price?: number
  limit?: number
}

const STOP = new Set(['dla', 'oraz', 'film', 'filmy', 'wideo', 'video', 'the', 'and', 'for', 'na', 'do', 'ze', 'od', 'po'])
const words = (text: string): string[] => [...new Set(clientKey(text).split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !STOP.has(w)))]

function card(hub: HubData, project: Project) {
  const doc = docFromSnapshot(project.quote)
  const money = hub.money.get(project.id)
  const days = doc?.data.isDetailedProdukcja ? doc.data.detailedShootingDays : []
  const shootDays = doc ? (doc.data.isDetailedProdukcja ? days.length : doc.data.dniZdjeciowe) : null
  const roles = new Map<string, number>()
  days.forEach((day) => (day.crew ?? []).forEach((line) => roles.set(line.roleName, (roles.get(line.roleName) ?? 0) + line.qty)))
  const deliverables = doc?.data.isDetailedPostpro
    ? doc.data.detailedDeliverables.map((d) => `${d.ilosc}× ${d.format.replace(/^Format: /, '')}`)
    : doc && doc.data.crudeEditCount > 0
      ? [`montaż ${doc.data.crudeEditCount} ${doc.data.crudeEditUnit}`]
      : []
  const draft = doc?.pdfDraft as { rows?: Record<string, { cenaNetto?: number }> } | null | undefined
  const pdfTotal = draft?.rows ? Object.values(draft.rows).reduce((sum, row) => sum + (row?.cenaNetto ?? 0), 0) : null
  return {
    id: project.id,
    name: project.name,
    client: project.client,
    date: project.date,
    status: PROJECT_STATUS_LABELS[project.status],
    hasQuote: !!doc,
    shootDays,
    crew: [...roles.entries()].map(([role, qty]) => `${qty}× ${role}`),
    deliverables,
    marginPercent: doc ? Math.round((doc.marginMultiplier - 1) * 1000) / 10 : null,
    pdfTotal: round(pdfTotal),
    revenue: round(money?.revenue),
    revenueFrom: money?.revenueBasis === 'invoices' ? 'faktury' : money?.revenueBasis === 'plan' ? 'plan' : undefined,
    externalCosts: round(money?.costs),
    margin: round(money?.margin),
    searchText: `${project.name} ${project.notes ?? ''} ${deliverables.join(' ')}`,
  }
}

/**
 * Zlecenia z historii najbliższe opisowi: ten sam klient (albo jego grupa),
 * wspólne słowa, liczba dni zdjęciowych, cena w pobliżu. Zwraca karty z powodem
 * dopasowania; szczegóły wyceny i PDF — `hub_project`.
 */
export function similar(hub: HubData, arg: SimilarArg) {
  const wantedClient = clientKey(arg.client ?? '')
  const group = wantedClient ? groupOfClient(hub.groups, wantedClient) : null
  const groupKeys = new Set(group ? groupMemberKeys(group) : [])
  const wantedWords = words(arg.text ?? '')
  const scored = hub.projects.map((project) => {
    const c = card(hub, project)
    const reasons: string[] = []
    let score = 0
    const key = clientKey(project.client ?? '')
    if (wantedClient && key && (key === wantedClient || key.includes(wantedClient) || wantedClient.includes(key))) {
      score += 6
      reasons.push('ten sam klient')
    } else if (groupKeys.has(key)) {
      score += 4
      reasons.push(`grupa klienta „${group?.name ?? ''}”`)
    }
    const text = clientKey(c.searchText)
    const hits = wantedWords.filter((w) => text.includes(w))
    if (hits.length) {
      score += Math.min(hits.length, 4) * 1.5
      reasons.push(`słowa: ${hits.join(', ')}`)
    }
    if (arg.shootDays !== undefined && c.shootDays !== null) {
      const diff = Math.abs(c.shootDays - arg.shootDays)
      if (diff === 0) {
        score += 2
        reasons.push(`${c.shootDays} dni zdjęciowych`)
      } else if (diff === 1) score += 1
    }
    const price = c.pdfTotal ?? c.revenue
    if (arg.price && price) {
      const ratio = price / arg.price
      if (ratio >= 0.7 && ratio <= 1.3) {
        score += 2
        reasons.push('cena w pobliżu')
      }
    }
    // Zlecenie z wyceną mówi więcej niż sam wpis z importu.
    if (score > 0 && c.hasQuote) score += 0.5
    return { c, score, reasons }
  })
  const limit = Math.min(Math.max(arg.limit ?? 8, 1), 30)
  const hits = scored.filter((s) => s.score > 0).sort((a, b) => b.score - a.score || b.c.date.localeCompare(a.c.date))
  return compact({
    matched: hits.length,
    shown: Math.min(hits.length, limit),
    hint: hits.length === 0 ? 'Nic nie pasuje — spróbuj innych słów albo samego klienta; hub_projects pokaże pełną listę.' : 'Szczegóły wyceny i opisy PDF: hub_project(id, parts: ["quote","pdf","money"]).',
    similar: hits.slice(0, limit).map(({ c, reasons }) => {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { searchText, ...rest } = c
      return { ...rest, why: reasons }
    }),
  })
}

// ── Nowy projekt z wyceną ────────────────────────────────────────────────────

export interface SaveInput {
  client: string
  projectName: string
  /** 1–3 wyceny; pierwsza jest wybranym wariantem. */
  quotes: { label?: string; brief: QuoteBrief }[]
  contact?: Partial<ProjectContact>
  leadSource?: string
  notes?: string
  /** Data księgowa `YYYY-MM-DD`; domyślnie dziś. */
  date?: string
  /** Skąd wycena (np. „mail klienta z 10.12 + uwagi M.J."). */
  sourceNote?: string
}

export interface PlannedSave {
  project: Project
  variants: { label: string; figures: ReturnType<typeof docFigures> }[]
  notes: string[]
}

const newProjectId = (now: Date): string => `p-${now.getTime()}-${Math.random().toString(36).slice(2, 9)}`

/** Składa rekord projektu (status „Wycena") — czysto, bez zapisu. */
export function planSave(hub: HubData, input: SaveInput, now: Date = new Date()): PlannedSave {
  const client = input.client.trim()
  const name = input.projectName.trim()
  if (!client) throw new Error('podaj klienta')
  if (!name) throw new Error('podaj nazwę projektu')
  if (input.quotes.length < 1 || input.quotes.length > 3) throw new Error('podaj od 1 do 3 wycen (wariantów)')
  const labels = input.quotes.map((q, i) => q.label?.trim() || 'ABC'[i])
  if (new Set(labels.map((l) => l.toLowerCase())).size !== labels.length) throw new Error('warianty muszą mieć różne nazwy')

  const nowIso = now.toISOString()
  const source: AgentSource = { type: 'mcp', tool: 'quote_save', at: nowIso, ...(input.sourceNote ? { note: input.sourceNote } : {}) }
  const built = input.quotes.map((q) => buildQuoteDoc(hub, client, name, q.brief))
  const notes = built.flatMap((b, i) => b.notes.map((note) => (built.length > 1 ? `wariant ${labels[i]}: ${note}` : note)))

  const base = {
    id: newProjectId(now),
    name,
    client,
    status: 'quote',
    date: input.date ?? hub.today,
    createdAt: nowIso,
    updatedAt: nowIso,
    quote: null,
    financials: null,
    equipment: [],
    notes: input.notes ?? '',
    ...(input.leadSource ? { leadSource: input.leadSource } : {}),
    ...(input.contact ? { contact: { name: input.contact.name ?? '', email: input.contact.email ?? '', phone: input.contact.phone ?? '' } } : {}),
    // Bezpiecznik (plan §1, decyzja 3): rekord zapisany przez agenta jest oznaczony.
    agentSource: source,
  } as unknown as Project

  // Pierwsza wycena = wybrany wariant; finanse liczy ta sama funkcja co zapis w aplikacji.
  let project = planProjectSave({ project: base, snapshot: docToSnapshot(built[0].doc, now), now }).project
  if (built.length > 1 || input.quotes[0].label?.trim()) project = { ...project, quoteLabel: labels[0] }
  built.slice(1).forEach((b, i) => {
    const { patch } = addVariantPatch(project, { id: createVariantId(), snapshot: docToSnapshot(b.doc, now), label: labels[i + 1], now })
    project = { ...project, ...patch }
  })

  return { project, variants: built.map((b, i) => ({ label: labels[i], figures: docFigures(b.doc) })), notes }
}

// ── Zmiana zapisanej wyceny ──────────────────────────────────────────────────

export interface UpdateInput {
  /** Projekt: id albo nazwa. */
  project: string
  /** Który wariant zastąpić (nazwa, np. „B”); domyślnie wybrany. */
  variant?: string
  /** Zamiast zastępować: dopisz tę wycenę jako NOWY wariant o tej nazwie. */
  addVariant?: string
  brief: QuoteBrief
  /**
   * Gdy PDF wyceny był już edytowany: `keep` = teksty i ceny PDF zostają (cena dla
   * klienta się nie zmienia, hub pokaże „Ceny w PDF różnią się”), `reset` = PDF
   * powstaje od nowa z kalkulatora (ręczne opisy przepadają).
   */
  pdf?: 'keep' | 'reset'
}

export interface PlannedUpdate {
  change: Change
  projectId: string
  variant: string
  before: { totalNetto: number | null; clientPrice: number | null } | null
  after: ReturnType<typeof docFigures>
  notes: string[]
}

/** Nowa treść wyceny istniejącego projektu (status „Wycena”) — czysto, bez zapisu. */
export function planQuoteUpdate(hub: HubData, project: Project, input: UpdateInput, now: Date = new Date()): PlannedUpdate {
  if (project.status !== 'quote') {
    throw new Error(`projekt „${project.name}” ma status „${PROJECT_STATUS_LABELS[project.status]}” — przyjęta wycena ma zamrożoną cenę i plan, z którego liczy się Realizacja; zmienia ją użytkownik w hubie`)
  }
  if (input.variant && input.addVariant) throw new Error('podaj variant (zastąp) albo addVariant (dopisz nowy) — nie oba')
  const variants = listVariants(project)
  const built = buildQuoteDoc(hub, project.client, project.name, input.brief)
  const notes = [...built.notes]
  if (liveCosts(project.costs).length > 0) notes.push('Ten projekt ma już wpisaną Realizację: Finanse liczą koszty z niej, nie z planu wyceny. Hub pokaże w Realizacji baner „Wycena zmieniła się”.')

  if (input.addVariant !== undefined) {
    const label = input.addVariant.trim()
    if (!label) throw new Error('addVariant: podaj nazwę nowego wariantu, np. „B” albo „2 dni”')
    if (variants.some((v) => v.label.toLowerCase() === label.toLowerCase())) throw new Error(`wariant „${label}” już jest — zastąp go polem variant albo wybierz inną nazwę`)
    if (variants.length >= 4) throw new Error('projekt ma już 4 warianty — usuń zbędny w hubie')
    const { patch } = addVariantPatch(project, { id: createVariantId(), snapshot: docToSnapshot(built.doc, now), label, now })
    return {
      change: { op: 'update', file: 'projects.json', id: project.id, set: patch as Record<string, unknown>, label: `nowy wariant „${label}” wyceny „${project.name}”` },
      projectId: project.id,
      variant: label,
      before: null,
      after: docFigures(built.doc),
      notes,
    }
  }

  const target = input.variant ? variants.find((v) => v.id === input.variant || v.label.toLowerCase() === input.variant!.trim().toLowerCase()) : variants.find((v) => v.chosen)
  if (!target) throw new Error(`projekt „${project.name}” nie ma wariantu „${input.variant}” — są: ${variants.map((v) => v.label).join(', ')}`)
  const old = docFromSnapshot(target.snapshot)
  const doc: QuoteDoc = { ...built.doc, ...(old?.extra ? { extra: old.extra } : {}) }
  if (old?.pdfDraft != null) {
    if (!input.pdf) {
      throw new Error(
        `PDF tej wyceny był już edytowany (własne opisy i ceny). Zapytaj użytkownika i podaj pdf: "keep" (PDF zostaje — cena dla klienta się nie zmienia, hub pokaże ostrzeżenie o różnicy cen) albo "reset" (PDF od nowa z kalkulatora, ręczne opisy przepadają). Nic nie zapisano.`
      )
    }
    if (input.pdf === 'keep') {
      doc.pdfDraft = old.pdfDraft
      notes.push('PDF zostawiony bez zmian: cena dla klienta to nadal cena z PDF, a nie nowa suma kalkulatora — w hubie zobaczysz ostrzeżenie „Ceny w PDF różnią się”.')
    } else notes.push('PDF zbudowany od nowa z kalkulatora — wcześniejsze ręczne opisy wierszy przepadły (są w dzienniku agenta, do cofnięcia).')
  }
  const snapshot = docToSnapshot(doc, now)
  const beforeFigures = old ? docFigures(old) : null
  const before = beforeFigures ? { totalNetto: beforeFigures.totalNetto, clientPrice: beforeFigures.plan.revenue } : null
  const label = `wycena „${project.name}”${variants.length > 1 ? ` (wariant ${target.label})` : ''}`

  if (target.chosen) {
    const saved = planProjectSave({ project, snapshot, now }).project
    return {
      change: { op: 'update', file: 'projects.json', id: project.id, set: { quote: saved.quote, financials: saved.financials }, label },
      projectId: project.id,
      variant: target.label,
      before,
      after: docFigures(doc),
      notes,
    }
  }
  const patch = variantSnapshotPatch(project, target.id, withMarginLine(snapshot), now)
  if (!patch) throw new Error(`wariantu „${target.label}” nie ma już w projekcie`)
  return {
    change: { op: 'update', file: 'projects.json', id: project.id, set: patch as Record<string, unknown>, label },
    projectId: project.id,
    variant: target.label,
    before,
    after: docFigures(doc),
    notes,
  }
}

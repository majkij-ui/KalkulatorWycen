/**
 * Dziennik agenta — odczyt po stronie huba (docs/PLAN-MCP.md, etap 3).
 *
 * Serwer MCP dopisuje do `agent-journal.json` każdy swój zapis (co, kiedy, jakim
 * narzędziem, wartości przed i po). Hub tylko to pokazuje: „bezpiecznik", którym
 * M.J. sprawdza, co agent dodał albo zmienił. Cofnięcie robi agent (`agent_undo`),
 * bo tylko serwer sprawdza, czy rekordu nikt później nie zmienił.
 *
 * Czysty moduł: bez dostępu do plików.
 */

import { z } from 'zod'

export const AGENT_JOURNAL_FILE = 'agent-journal.json'

const changeSchema = z
  .object({
    file: z.string().catch(''),
    id: z.string().catch(''),
    op: z.enum(['add', 'update', 'remove']).catch('update'),
    label: z.string().catch(''),
    before: z.record(z.unknown()).optional().catch(undefined),
    after: z.record(z.unknown()).optional().catch(undefined),
  })
  .passthrough()

const entrySchema = z
  .object({
    id: z.string().min(1),
    at: z.string().catch(''),
    tool: z.string().catch(''),
    note: z.string().optional().catch(undefined),
    changes: z.array(changeSchema).catch([]),
    undoneAt: z.string().optional().catch(undefined),
    undoes: z.string().optional().catch(undefined),
  })
  .passthrough()

export type AgentJournalChange = z.infer<typeof changeSchema>
export type AgentJournalEntry = z.infer<typeof entrySchema>

/** Wpisy od najnowszego; nieczytelne są pomijane, zły plik = pusta lista. */
export function parseAgentJournal(raw: unknown): AgentJournalEntry[] {
  const items = (raw as { items?: unknown } | null)?.items
  if (!Array.isArray(items)) return []
  const entries: AgentJournalEntry[] = []
  for (const item of items) {
    const parsed = entrySchema.safeParse(item)
    if (parsed.success) entries.push(parsed.data)
  }
  return entries.sort((a, b) => b.at.localeCompare(a.at))
}

/** Obszar huba, którego dotyczy zmiana — do filtra w dzienniku. */
export type JournalArea = 'pieniadze' | 'projekty' | 'kalendarz' | 'koszty' | 'marketing' | 'sprzet' | 'klienci' | 'ekipa' | 'inne'

export const JOURNAL_AREA_LABELS: Record<JournalArea, string> = {
  pieniadze: 'Faktury i wpłaty',
  projekty: 'Projekty i wyceny',
  kalendarz: 'Kalendarz i leady',
  koszty: 'Koszty firmy',
  marketing: 'Marketing',
  sprzet: 'Sprzęt',
  klienci: 'Klienci',
  ekipa: 'Ekipa',
  inne: 'Inne',
}

const FILE_AREA: Record<string, JournalArea> = {
  'projects.json': 'projekty',
  'finances.json': 'koszty',
  'subscriptions.json': 'koszty',
  'campaigns.json': 'marketing',
  'equipment.json': 'sprzet',
  'rental-items.json': 'sprzet',
  'client-details.json': 'klienci',
  'client-groups.json': 'klienci',
  'crew.json': 'ekipa',
  'crew-roles.json': 'ekipa',
  'gear-kits.json': 'sprzet',
  'ksef-decisions.json': 'pieniadze',
}

/** Narzędzia, których wydarzenia to faktury i wpłaty (w `events.json` rodzaju nie widać z samej etykiety). */
const MONEY_TOOLS = new Set(['ksef_apply', 'bank_apply', 'ksef_purchase_decide'])
const MONEY_LABEL = /faktur|wpłat|wplat|zapłac|dosprzeda/i

export function changeArea(entry: Pick<AgentJournalEntry, 'tool'>, change: Pick<AgentJournalChange, 'file' | 'label'>): JournalArea {
  if (change.file === 'events.json') return MONEY_TOOLS.has(entry.tool) || MONEY_LABEL.test(change.label) ? 'pieniadze' : 'kalendarz'
  if (change.file === 'projects.json' && entry.tool === 'realization_save') return 'koszty'
  return FILE_AREA[change.file] ?? 'inne'
}

export function entryAreas(entry: AgentJournalEntry): JournalArea[] {
  return [...new Set(entry.changes.map((change) => changeArea(entry, change)))]
}

const TOOL_LABELS: Record<string, string> = {
  quote_save: 'Nowa wycena',
  quote_update: 'Zmiana wyceny',
  project_add: 'Nowy projekt',
  project_update: 'Zmiana projektu',
  event_add: 'Nowe wydarzenie',
  event_update: 'Zmiana wydarzenia',
  event_delete: 'Usunięcie wydarzenia',
  crew_save: 'Ekipa',
  ksef_apply: 'Faktury z KSeF',
  ksef_purchase_decide: 'Decyzje o fakturach zakupu',
  bank_apply: 'Wpłaty z wyciągu',
  cost_save: 'Koszty stałe',
  subscription_save: 'Subskrypcja',
  campaign_save: 'Kampania',
  client_save: 'Dane klienta',
  client_rename: 'Nazwa klienta / scalenie',
  crew_role_save: 'Rola ekipy',
  gear_kit_save: 'Zestaw sprzętu',
  company_save: 'Ustawienia firmy',
  gear_save: 'Sprzęt',
  realization_save: 'Realizacja (koszty projektu)',
  agent_undo: 'Cofnięcie',
}

export function toolLabel(tool: string): string {
  return TOOL_LABELS[tool] ?? tool
}

export function changeVerb(op: AgentJournalChange['op']): string {
  return op === 'add' ? 'dodano' : op === 'remove' ? 'usunięto' : 'zmieniono'
}

/** Czy rekord (wydarzenie, koszt, projekt…) dopisał agent — do dyskretnego znacznika na ekranach. */
export function addedByAgent(record: unknown): boolean {
  const r = record as { source?: { type?: unknown }; agentSource?: { type?: unknown } } | null | undefined
  return r?.source?.type === 'mcp' || r?.agentSource?.type === 'mcp'
}

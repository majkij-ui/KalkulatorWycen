/**
 * Dane huba czytane POZA aplikacją (serwer MCP, docs/PLAN-MCP.md §2).
 *
 * Jedno miejsce, które wczytuje folder danych przez TE SAME schematy co
 * aplikacja i składa wejścia liczących modułów `lib/` tak, jak robią to ekrany
 * (pętla pieniędzy, koszty stałe, cennik firmy). Tylko odczyt: ten plik nie ma
 * ani jednej funkcji zapisu.
 *
 * Parsowanie jak w `v3-store.ts`: rekord, którego schemat nie przyjmie, jest
 * pomijany — brak pliku to pusta kolekcja, nigdy wyjątek.
 */

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { z } from 'zod'
import { clientDetailsSchema, type ClientDetails } from '../lib/client-details'
import { clientGroupSchema, type ClientGroup } from '../lib/client-groups'
import { companySchema, pickCompany, type CompanySettings } from '../lib/company-settings-core'
import { crewMemberSchema, crewRoleSchema, resolveCrewRoles, type CrewMember, type CrewRole } from '../lib/crew-types'
import { eventSchema, type TimelineEvent } from '../lib/event-types'
import { gearSpreadSettings, type GearSpreadSettings } from '../lib/gear-costs'
import { companyTaxRate } from '../lib/margin-ledger'
import { leadsFromEvents, type Lead } from '../lib/marketing-leads'
import { campaignSchema, type Campaign } from '../lib/marketing-types'
import { moneyLedger, type ProjectMoney } from '../lib/money-loop'
import { DEFAULT_PRICING, migratePricingConfig, type PricingConfigShape } from '../lib/pricing-config'
import {
  equipmentItemSchema,
  fixedCostSchema,
  gearKitSchema,
  isLiveFixedCost,
  projectSchema,
  toDateKey,
  type EquipmentItem,
  type FixedCost,
  type GearKit,
  type Project,
} from '../lib/project-types'
import { rentalItemSchema, type RentalItem } from '../lib/rental-types'
import { subscriptionSchema, type Subscription } from '../lib/subscription-types'

export const HUB_DIR = join(homedir(), 'Library', 'Application Support', 'com.michal.nonoisehub')

export interface HubData {
  dir: string
  /** `YYYY-MM-DD`, czas lokalny. */
  today: string
  /** Projekty nieusunięte. */
  projects: Project[]
  /** Wydarzenia nieusunięte. */
  events: TimelineEvent[]
  /** Wydarzenia razem z usuniętymi — do kontroli powtórek przy zapisie (usunięty import nie wraca). */
  allEvents: TimelineEvent[]
  /** Ręczne koszty stałe (bez rat subskrypcji — te liczą moduły `lib/`). */
  fixedCosts: FixedCost[]
  subscriptions: Subscription[]
  /** Cały katalog sprzętu, także sprzedany. */
  equipment: EquipmentItem[]
  gearKits: GearKit[]
  campaigns: Campaign[]
  /** Wszyscy ludzie nieusunięci, także wycofani. */
  crew: CrewMember[]
  /** Role z bazy razem z wbudowanymi (`resolveCrewRoles`), także wycofane. */
  crewRoles: CrewRole[]
  /** Id ról zapisanych w pliku (wbudowana rola trafia tam dopiero przy pierwszej edycji). */
  storedRoleIds: Set<string>
  groups: ClientGroup[]
  /** Nazwa z faktury i NIP klientów. */
  clientDetails: ClientDetails[]
  /** Słownik wynajmowanego sprzętu, razem z usuniętymi. */
  rentalItems: RentalItem[]
  company: CompanySettings | null
  /** Domyślny cennik nowych wycen („Zapisz stawki jako domyślne" albo fabryczny). */
  pricing: PricingConfigShape
  taxRatePercent: number
  gearSpread: GearSpreadSettings
  leads: Lead[]
  /** Pieniądze projektów z pętli (to samo źródło co ekrany huba). */
  money: Map<string, ProjectMoney>
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Schema<T> = z.ZodType<T, z.ZodTypeDef, any>

/** Rekordy kolekcji `{ version, items }`; nieczytelny plik albo rekord = pominięty. */
export function readCollection<T>(dir: string, file: string, schema: Schema<T>): T[] {
  const path = join(dir, file)
  if (!existsSync(path)) return []
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return []
  }
  const items = (raw as { items?: unknown } | null)?.items
  if (!Array.isArray(items)) return []
  return items.flatMap((item) => {
    const parsed = schema.safeParse(item)
    return parsed.success ? [parsed.data] : []
  })
}

const alive = <T>(items: T[]): T[] => items.filter((item) => !(item as { deletedAt?: unknown }).deletedAt)

function companyPricing(company: CompanySettings | null): PricingConfigShape {
  const saved = company?.defaultPricing
  if (!saved || typeof saved !== 'object') return DEFAULT_PRICING
  try {
    return migratePricingConfig(saved as Record<string, Record<string, unknown>>)
  } catch {
    return DEFAULT_PRICING
  }
}

/** Wczytuje cały folder danych. Kilkanaście milisekund — wołane przy każdym narzędziu, więc zawsze świeże. */
export function loadHub(dir: string = HUB_DIR, now: Date = new Date()): HubData {
  const today = toDateKey(now)
  const projects = alive(readCollection(dir, 'projects.json', projectSchema))
  const allEvents = readCollection(dir, 'events.json', eventSchema)
  const events = alive(allEvents)
  const company = pickCompany(readCollection(dir, 'company.json', companySchema))
  const taxRatePercent = companyTaxRate(company)
  const pricing = companyPricing(company)
  const storedRoles = readCollection(dir, 'crew-roles.json', crewRoleSchema)
  return {
    dir,
    today,
    projects,
    events,
    allEvents,
    fixedCosts: readCollection(dir, 'finances.json', fixedCostSchema).filter(isLiveFixedCost),
    subscriptions: readCollection(dir, 'subscriptions.json', subscriptionSchema),
    equipment: alive(readCollection(dir, 'equipment.json', equipmentItemSchema)),
    gearKits: readCollection(dir, 'gear-kits.json', gearKitSchema),
    campaigns: alive(readCollection(dir, 'campaigns.json', campaignSchema)),
    crew: alive(readCollection(dir, 'crew.json', crewMemberSchema)),
    // Jak w aplikacji: role z pliku + wbudowane (ReżOp, Gafer…) ze stawkami z cennika.
    crewRoles: resolveCrewRoles(storedRoles, pricing),
    storedRoleIds: new Set(storedRoles.map((role) => role.id)),
    groups: readCollection(dir, 'client-groups.json', clientGroupSchema),
    clientDetails: readCollection(dir, 'client-details.json', clientDetailsSchema),
    rentalItems: readCollection(dir, 'rental-items.json', rentalItemSchema),
    company,
    pricing,
    taxRatePercent,
    gearSpread: gearSpreadSettings(company),
    leads: leadsFromEvents(events),
    money: new Map(moneyLedger(projects, events, today, taxRatePercent).map((m) => [m.id, m])),
  }
}

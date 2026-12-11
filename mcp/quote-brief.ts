/**
 * „Brief wyceny" (docs/PLAN-MCP.md, etap 2): zwarte, opisane wejście dla agenta,
 * tłumaczone tutaj na dokument wyceny huba (`QuoteDoc`).
 *
 * Agent nie pisze 70-polowego `QuoteData` ręcznie i nie liczy cen: podaje, CO
 * jest w zleceniu (role, ludzie, sprzęt, materiały), a serwer bierze stawki z
 * bazy tak samo jak kalkulator — tymi samymi funkcjami (`createQuoteCrewLine`,
 * `setQuoteGearLine`, `addKitToQuoteGear`). Stawkę można świadomie nadpisać;
 * nadpisanie jest oznaczone jak ręczna zmiana w aplikacji.
 *
 * Zasada: nic po cichu. Nieznana rola, osoba, sprzęt albo format to błąd z listą
 * możliwości, a nie zgadywanie. Wycena zawsze w trybie szczegółowym produkcji.
 */

import { z } from 'zod'
import { clientKey } from '../lib/clients'
import { blankDoc, type QuoteDoc } from '../lib/quote-documents'
import { addKitCrewToQuote, createQuoteCrewLine, withCrewAmount } from '../lib/quote-crew'
import { addKitToQuoteGear, clampDiscount, setQuoteGearLine } from '../lib/quote-gear'
import {
  createDefaultDeliverable,
  createDefaultShootingDay,
  createExternalRentalId,
  type Deliverable,
  type ShootingDay,
} from '../lib/quote-types'
import type { HubData } from './hub-data'

// ── Schemat ──────────────────────────────────────────────────────────────────

const money = z.number().finite().nonnegative()
const extraMode = z.enum(['w-cenie', 'opcja', 'ukryj'])

const extraShape = z
  .object({
    mode: extraMode.describe('w-cenie = dolicz do sumy; opcja = tylko linijka w PDF; ukryj = nie pokazuj.'),
    percent: z.number().finite().min(0).max(200).optional().describe('Procent od ceny; domyślnie z cennika.'),
    fixedAmount: money.optional().describe('Własna kwota netto zamiast procentu.'),
  })
  .strict()

const crewLine = z
  .object({
    role: z.string().min(1).describe('Rola: id albo nazwa z hub_price_list (crewRoles), np. „Operator".'),
    person: z.string().optional().describe('Osoba: id albo imię i nazwisko z hub_price_list (crew); „ja" = M.J. Bez osoby = miejsce do obsadzenia.'),
    qty: z.number().int().min(1).max(50).optional().describe('Ile osób w tej roli (tylko bez osoby); domyślnie 1.'),
    clientRate: money.optional().describe('Nadpisanie stawki dla klienta za osobę-dzień (netto, przed marżą).'),
    costRate: money.optional().describe('Nadpisanie mojego kosztu za osobę-dzień.'),
  })
  .strict()

const gearLine = z
  .object({
    item: z.string().min(1).describe('Sprzęt: id albo nazwa z hub_price_list (equipment).'),
    qty: z.number().int().min(1).max(50).optional(),
    gratis: z.boolean().optional().describe('Jedzie na plan, klient nie płaci.'),
  })
  .strict()

const shootDay = z
  .object({
    crew: z.array(crewLine).optional(),
    gearKit: z.string().optional().describe('Zestaw sprzętu (id albo nazwa z hub_price_list, gearKits) — dodaje sprzęt i ekipę zestawu.'),
    gear: z.array(gearLine).optional().describe('Pojedyncze pozycje mojego sprzętu z katalogu (stawka dzienna z katalogu).'),
    rentals: z.array(z.object({ label: z.string().min(1), amount: money }).strict()).optional().describe('Sprzęt z wypożyczalni: kwota dla klienta = mój koszt.'),
    adjustment: z.number().finite().optional().describe('Korekta dnia w zł netto (ujemna = rabat), bez marży.'),
    repeat: z.number().int().min(1).max(30).optional().describe('Ile takich samych dni z rzędu; domyślnie 1.'),
  })
  .strict()

const deliverable = z
  .object({
    format: z.string().min(1).describe('Format z cennika (hub_price_list → pricing.postprodukcja, klucze „Format: …”) — wystarczy fragment nazwy. Nowy format wymaga unitPrice.'),
    qty: z.number().int().min(1).max(200).optional(),
    unitPrice: money.optional().describe('Cena jednej sztuki w TEJ wycenie (nadpisuje cennik dla tego formatu albo tworzy nowy format).'),
    colorGrade: z.enum(['brak', 'podstawowa', 'zaawansowana']).optional(),
    animation: z.enum(['brak', '2d', 'ai']).optional(),
    music: z.enum(['brak', 'copyfree', 'kompozytor']).optional(),
    soundDesign: z.enum(['brak', 'prosty', 'zlozony']).optional(),
    audioMaster: z.enum(['brak', 'podstawowy', 'zlozony']).optional(),
    voiceover: z.enum(['brak', 'ai', 'studio']).optional(),
  })
  .strict()

export const quoteBriefShape = {
  marginPercent: z.number().finite().min(-90).max(500).optional().describe('Marża z nagłówka w % (0 = bez). W nowych wycenach to osobna pozycja „Koordynacja i produkcja”; ujemna = „Rabat”.'),
  preproduction: z
    .object({
      documentationDays: z.number().finite().min(0).max(60).optional().describe('Dni dokumentacji / przygotowań (można 0,5).'),
      script: z.enum(['brak', 'podstawowy', 'rozbudowany']).optional(),
      locationScout: z.boolean().optional(),
      productionManager: z.boolean().optional(),
    })
    .strict()
    .optional()
    .describe('Albo same dni dokumentacji, albo pozycje szczegółowe (scenariusz, wizja lokalna, kierownik produkcji) — kalkulator liczy jedno z dwóch.'),
  shootDays: z.array(shootDay).max(60).optional().describe('Dni zdjęciowe, każdy z ekipą i sprzętem.'),
  deliverables: z.array(deliverable).max(60).optional().describe('Materiały końcowe (postprodukcja szczegółowa).'),
  editing: z
    .object({ unit: z.enum(['dni', 'godziny']), count: z.number().finite().min(0).max(1000) })
    .strict()
    .optional()
    .describe('Postprodukcja „na czas” zamiast listy materiałów (nie łącz z deliverables).'),
  travelKm: z.number().finite().min(0).max(20000).optional().describe('Dojazd w km (łącznie).'),
  catering: z.object({ rate: money, personDays: z.number().finite().min(0).optional() }).strict().optional().describe('Catering: stawka za osobodzień; personDays pominięte = liczone z ekipy.'),
  lodging: z.object({ rate: money, personDays: z.number().finite().min(0).optional() }).strict().optional().describe('Noclegi: jak catering.'),
  rights: extraShape.optional().describe('Pełne przekazanie praw autorskich.'),
  rawFootage: extraShape.optional().describe('Przekazanie surowego materiału.'),
  gearDiscountPercent: z.number().finite().min(0).max(100).optional().describe('Rabat na mój sprzęt z katalogu, % dla całej wyceny.'),
  options: z.string().max(4000).optional().describe('Opcje dodatkowe (upsell) — wolny tekst do PDF.'),
}

export const quoteBriefSchema = z.object(quoteBriefShape).strict()
export type QuoteBrief = z.infer<typeof quoteBriefSchema>

// ── Dopasowanie nazw ─────────────────────────────────────────────────────────

/**
 * Rekord po id, po dokładnej nazwie albo po jednoznacznym fragmencie nazwy
 * (bez wielkości liter i polskich znaków). Zero albo kilka trafień = błąd.
 */
export function pick<T extends { id: string; name: string }>(items: T[], query: string, what: string): T {
  const byId = items.find((item) => item.id === query)
  if (byId) return byId
  const key = clientKey(query)
  const exact = items.filter((item) => clientKey(item.name) === key)
  if (exact.length === 1) return exact[0]
  const partial = exact.length ? exact : items.filter((item) => key && clientKey(item.name).includes(key))
  if (partial.length === 1) return partial[0]
  const names = (partial.length ? partial : items).slice(0, 25).map((item) => item.name).join(', ')
  throw new Error(partial.length ? `${what} „${query}” pasuje do kilku: ${names}` : `nie ma ${what} „${query}”. Dostępne: ${names}`)
}

const FORMAT_PREFIX = 'Format: '

function formatKey(post: Record<string, number>, query: string, hasPrice: boolean): string {
  const formats = Object.keys(post).filter((key) => key.startsWith(FORMAT_PREFIX))
  const wanted = clientKey(query.startsWith(FORMAT_PREFIX) ? query.slice(FORMAT_PREFIX.length) : query)
  const exact = formats.filter((key) => clientKey(key.slice(FORMAT_PREFIX.length)) === wanted)
  if (exact.length === 1) return exact[0]
  const partial = formats.filter((key) => wanted && clientKey(key.slice(FORMAT_PREFIX.length)).includes(wanted))
  if (partial.length === 1) return partial[0]
  const list = formats.map((key) => key.slice(FORMAT_PREFIX.length)).join(', ')
  if (partial.length > 1) throw new Error(`format „${query}” pasuje do kilku: ${partial.map((k) => k.slice(FORMAT_PREFIX.length)).join(', ')}`)
  // Nowy format tej wyceny — tylko z ceną, inaczej kalkulator wziąłby cenę pierwszego formatu z cennika.
  if (hasPrice) return `${FORMAT_PREFIX}${query.startsWith(FORMAT_PREFIX) ? query.slice(FORMAT_PREFIX.length) : query}`
  throw new Error(`nie ma formatu „${query}” w cenniku (są: ${list}). Podaj unitPrice, żeby dodać go do tej wyceny.`)
}

// ── Budowa dokumentu ─────────────────────────────────────────────────────────

export interface BuiltQuote {
  doc: QuoteDoc
  /** Rzeczy, o których agent powinien powiedzieć użytkownikowi (nadpisane stawki, pominięte pozycje zestawu). */
  notes: string[]
}

function buildDay(hub: HubData, input: z.infer<typeof shootDay>, index: number, notes: string[]): ShootingDay {
  const day = createDefaultShootingDay()
  const label = `dzień ${index + 1}`
  const roles = hub.crewRoles.filter((role) => !role.retiredAt)
  const people = hub.crew.filter((person) => !person.retiredAt)
  const catalog = hub.equipment

  if (input.gearKit) {
    const kit = pick(hub.gearKits, input.gearKit, 'zestawu')
    const before = kit.lines.length
    day.gear = addKitToQuoteGear(day.gear, kit.lines, catalog, hub.today)
    if (day.gear.length < before) notes.push(`${label}: zestaw „${kit.name}” — ${before - day.gear.length} pozycji pominięto (wycofane albo sprzedane).`)
    if (kit.crew?.length) day.crew = addKitCrewToQuote(day.crew, kit.crew, hub.crewRoles, hub.crew)
  }

  for (const line of input.gear ?? []) {
    const item = pick(catalog.filter((entry) => !entry.retiredAt), line.item, 'sprzętu')
    day.gear = setQuoteGearLine(day.gear, item, line.qty ?? 1)
    if (line.gratis) day.gear = day.gear.map((entry) => (entry.itemId === item.id ? { ...entry, gratis: true } : entry))
    if (!item.rentalDayRate && !line.gratis) notes.push(`${label}: „${item.name}” nie ma stawki dziennej w katalogu — liczy się jako 0 zł.`)
  }

  for (const line of input.crew ?? []) {
    const role = pick(roles, line.role, 'roli')
    const self = people.find((person) => person.self === true)
    const person = line.person ? (clientKey(line.person) === 'ja' && self ? self : pick(people, line.person, 'osoby')) : null
    let built = createQuoteCrewLine(role, person, line.qty ?? 1)
    if (person && (line.qty ?? 1) > 1) notes.push(`${label}: ${person.name} to jedna osoba — liczba ${line.qty} pominięta.`)
    if (line.clientRate !== undefined && line.clientRate !== built.clientRate) {
      notes.push(`${label}: ${role.name}${person ? ` (${person.name})` : ''} — stawka dla klienta ${line.clientRate} zł zamiast ${built.clientRate} zł z bazy.`)
      built = withCrewAmount(built, 'client', line.clientRate)
    }
    if (line.costRate !== undefined && line.costRate !== built.costRate) {
      notes.push(`${label}: ${role.name}${person ? ` (${person.name})` : ''} — koszt ${line.costRate} zł zamiast ${built.costRate} zł z bazy.`)
      built = withCrewAmount(built, 'cost', line.costRate)
    }
    day.crew = [...(day.crew ?? []), built]
  }

  if (input.rentals?.length) {
    day.externalRentals = input.rentals.map((rental) => ({ id: createExternalRentalId(), label: rental.label, amount: rental.amount }))
  }
  if (input.adjustment) day.dayAdjustment = input.adjustment
  if (!day.crew?.length && !day.gear?.length && !day.externalRentals?.length) {
    notes.push(`${label}: bez ekipy i sprzętu — dzień kosztuje 0 zł.`)
  }
  return day
}

/** Kopia dnia z własnymi id pozycji (te same stawki). */
function repeatDay(day: ShootingDay, salt: number): ShootingDay {
  return {
    ...day,
    id: `${day.id}-${salt}`,
    ...(day.gear ? { gear: day.gear.map((line) => ({ ...line })) } : {}),
    ...(day.crew ? { crew: day.crew.map((line, i) => ({ ...line, id: `${line.id}-${salt}-${i}` })) } : {}),
    ...(day.externalRentals ? { externalRentals: day.externalRentals.map((r, i) => ({ ...r, id: `${r.id}-${salt}-${i}` })) } : {}),
  }
}

export function buildQuoteDoc(hub: HubData, client: string, projectName: string, raw: QuoteBrief): BuiltQuote {
  const brief = quoteBriefSchema.parse(raw)
  if (brief.deliverables?.length && brief.editing) throw new Error('podaj deliverables albo editing, nie oba — kalkulator liczy postprodukcję jednym z dwóch sposobów')
  const pre = brief.preproduction
  const detailedPre = !!pre && (pre.script !== undefined || pre.locationScout !== undefined || pre.productionManager !== undefined)
  if (detailedPre && pre?.documentationDays) {
    throw new Error('preproduction: podaj dni dokumentacji ALBO pozycje szczegółowe (scenariusz, wizja lokalna, kierownik produkcji) — kalkulator liczy jedno z dwóch')
  }

  const notes: string[] = []
  const base = blankDoc(client, hub.pricing)
  // Własna kopia cennika: nadpisania formatów i procentów dotyczą tylko tej wyceny.
  const pricing = JSON.parse(JSON.stringify(base.pricingConfig)) as QuoteDoc['pricingConfig']
  const data = { ...base.data, clientName: client, projectName }

  if (pre) {
    data.isDetailedPrepro = detailedPre
    data.dniDokumentacji = pre.documentationDays ?? 0
    data.scenariusz = pre.script ?? 'brak'
    data.wizjaLokalna = pre.locationScout ?? false
    data.kierownikProdukcji = pre.productionManager ?? false
  }

  data.isDetailedProdukcja = true
  data.detailedShootingDays = (brief.shootDays ?? []).flatMap((input, index) => {
    const day = buildDay(hub, input, index, notes)
    return [day, ...Array.from({ length: (input.repeat ?? 1) - 1 }, (_, i) => repeatDay(day, i + 2))]
  })
  data.dniZdjeciowe = data.detailedShootingDays.length

  if (brief.deliverables?.length) {
    data.isDetailedPostpro = true
    const priced = new Map<string, number>()
    data.detailedDeliverables = brief.deliverables.map((input): Deliverable => {
      const key = formatKey(pricing.postprodukcja, input.format, input.unitPrice !== undefined)
      if (input.unitPrice !== undefined) {
        const earlier = priced.get(key)
        if (earlier !== undefined && earlier !== input.unitPrice) throw new Error(`format „${key.slice(FORMAT_PREFIX.length)}” ma w briefie dwie różne ceny (${earlier} i ${input.unitPrice}) — jedna wycena ma jedną cenę formatu; użyj dwóch nazw formatu`)
        const listed = pricing.postprodukcja[key]
        if (listed !== undefined && listed !== input.unitPrice) notes.push(`format „${key.slice(FORMAT_PREFIX.length)}”: ${input.unitPrice} zł zamiast ${listed} zł z cennika (tylko w tej wycenie).`)
        pricing.postprodukcja[key] = input.unitPrice
        priced.set(key, input.unitPrice)
      }
      return {
        ...createDefaultDeliverable(),
        format: key,
        ilosc: input.qty ?? 1,
        korekcjaBarwna: input.colorGrade ?? 'brak',
        animacje: input.animation ?? 'brak',
        muzyka: input.music ?? 'brak',
        soundDesign: input.soundDesign ?? 'brak',
        masterDzwieku: input.audioMaster ?? 'brak',
        lektor: input.voiceover ?? 'brak',
      }
    })
  } else if (brief.editing) {
    data.isDetailedPostpro = false
    data.crudeEditUnit = brief.editing.unit
    data.crudeEditCount = brief.editing.count
  }

  if (brief.travelKm !== undefined) data.kosztDojazduKm = brief.travelKm
  if (brief.catering) {
    data.includeCatering = true
    data.cateringRate = brief.catering.rate
    if (brief.catering.personDays !== undefined) {
      data.cateringOverride = true
      data.cateringCustomDays = brief.catering.personDays
    }
  }
  if (brief.lodging) {
    data.includeLodging = true
    data.lodgingRate = brief.lodging.rate
    if (brief.lodging.personDays !== undefined) {
      data.lodgingOverride = true
      data.lodgingCustomDays = brief.lodging.personDays
    }
  }

  const extra = (input: z.infer<typeof extraShape> | undefined, key: 'rights' | 'raw') => {
    if (!input) return
    if (input.percent !== undefined && input.fixedAmount !== undefined) throw new Error(`${key}: podaj percent albo fixedAmount, nie oba`)
    const fixed = input.fixedAmount !== undefined
    if (key === 'rights') {
      data.rightsMode = input.mode
      data.rightsAmountKind = fixed ? 'fixed' : 'percent'
      if (fixed) data.rightsFixedAmount = input.fixedAmount
      if (input.percent !== undefined) pricing.dodatkowe.pelnePrzekazaniePrawProcent = input.percent
      // Stare czytniki patrzą na `copyrightType`; aplikacja trzyma je w zgodzie z trybem.
      data.copyrightType = input.mode === 'w-cenie' ? 'przekazanie' : 'licencja'
    } else {
      data.rawMode = input.mode
      data.rawAmountKind = fixed ? 'fixed' : 'percent'
      if (fixed) data.rawFixedAmount = input.fixedAmount
      if (input.percent !== undefined) pricing.dodatkowe.surowyMaterialProcent = input.percent
    }
  }
  extra(brief.rights, 'rights')
  extra(brief.rawFootage, 'raw')

  if (brief.gearDiscountPercent !== undefined) data.gearDiscountPercent = clampDiscount(brief.gearDiscountPercent)
  if (brief.options !== undefined) data.opcjeDodatkowe = brief.options

  return {
    doc: { ...base, data, pricingConfig: pricing, marginMultiplier: 1 + (brief.marginPercent ?? 0) / 100 },
    notes,
  }
}

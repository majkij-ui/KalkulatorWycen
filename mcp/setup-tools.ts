/**
 * Słowniki i ustawienia przez MCP (docs/PLAN-MCP.md, etap 3c): role ekipy,
 * zestawy sprzętu, „Scal nazwy" klientów i ustawienia firmy (domyślny cennik,
 * rozkładanie zakupów sprzętu, dane kontaktowe).
 *
 * Jak w `tab-tools.ts`: zmiany składają te same funkcje co ekrany huba
 * (`createCrewRole`, `createGearKit`, `planClientMerge`, `groupsAfterClientMerge`,
 * `renameDetails`). Odmowy są tam, gdzie zapis byłby po cichu bez skutku albo
 * połączyłby dwie firmy bez pytania.
 */

import { clientKey } from '../lib/clients'
import { renameDetails } from '../lib/client-details'
import { groupsAfterClientMerge } from '../lib/client-groups'
import { planClientMerge } from '../lib/client-merge'
import { BUILT_IN_CREW_ROLES, CREW_ROLE_GROUPS, createCrewRole, crewRoleByName } from '../lib/crew-types'
import { createGearKit, normalizeKitCrew, normalizeKitLines } from '../lib/gear-kits'
import type { HubData } from './hub-data'
import type { Change, Item } from './hub-write'
import { pick } from './quote-brief'
import { agentMark } from './tab-tools'
import type { Planned, PlanMeta } from './write-tools'

const ROLES = 'crew-roles.json'
const KITS = 'gear-kits.json'
const COMPANY = 'company.json'
const asItem = (record: unknown): Item => JSON.parse(JSON.stringify(record)) as Item

// ── Role ekipy ───────────────────────────────────────────────────────────────

export interface CrewRoleInput {
  /** Istniejąca rola: id albo nazwa. Pominięte = nowa rola. */
  role?: string
  name?: string
  clientRate?: number
  /** `null` = usuń własny koszt (koszt = stawka klienta). */
  costRate?: number | null
  group?: string
  /** true = wycofaj (znika z list wyboru, zostaje w historii), false = przywróć. */
  retired?: boolean
}

export function planCrewRole(hub: HubData, input: CrewRoleInput, meta: PlanMeta): Planned {
  const hints: string[] = []
  if (input.group !== undefined && !(CREW_ROLE_GROUPS as readonly string[]).includes(input.group)) {
    hints.push(`Grupa „${input.group}” jest spoza listy huba (${CREW_ROLE_GROUPS.join(', ')}) — pokaże się jako osobna grupa.`)
  }
  if (!input.role) {
    const name = input.name?.trim()
    if (!name) throw new Error('nowa rola wymaga nazwy (name)')
    const twin = crewRoleByName(hub.crewRoles, name)
    if (twin) throw new Error(`rola „${twin.name}” już jest (${twin.id}${twin.retiredAt ? ', wycofana — przywróć ją: retired: false' : ''}) — podaj ją w polu role, żeby zmienić`)
    if (input.clientRate === undefined) throw new Error('nowa rola wymaga stawki dla klienta za dzień (clientRate, zł netto)')
    const role = createCrewRole({ name, group: input.group, clientRate: input.clientRate, costRate: input.costRate ?? undefined }, hub.crewRoles, meta.now)
    return {
      changes: [{ op: 'add', file: ROLES, item: asItem({ ...role, agentSource: agentMark(meta) }), label: `rola „${name}”` }],
      summary: [{ id: role.id, name, group: role.group, clientRate: role.clientRate, costRate: role.costRate, added: true }],
      hints,
    }
  }

  const role = pick(hub.crewRoles, input.role, 'roli')
  const set: Record<string, unknown> = {}
  const unset: string[] = []
  if (input.name !== undefined && input.name.trim() !== role.name) {
    const name = input.name.trim()
    if (!name) throw new Error('nazwa roli nie może być pusta')
    const twin = crewRoleByName(hub.crewRoles.filter((r) => r.id !== role.id), name)
    if (twin) throw new Error(`rola „${twin.name}” już jest (${twin.id})`)
    set.name = name
    hints.push('Zapisane wyceny i wiersze Realizacji mają rolę wpisaną tekstem — zostają przy starej nazwie.')
  }
  if (input.clientRate !== undefined && input.clientRate !== role.clientRate) set.clientRate = input.clientRate
  if (input.costRate === null) {
    if (role.costRate !== undefined) unset.push('costRate')
  } else if (input.costRate !== undefined && input.costRate !== role.costRate) set.costRate = input.costRate
  if (input.group !== undefined && input.group !== role.group) set.group = input.group
  if (input.retired === true && !role.retiredAt) set.retiredAt = meta.now.toISOString().slice(0, 10)
  if (input.retired === false && role.retiredAt) unset.push('retiredAt')
  if (Object.keys(set).length === 0 && unset.length === 0) throw new Error(`rola „${role.name}” ma już takie wartości — nic do zapisania`)
  if ('clientRate' in set || 'costRate' in set || unset.includes('costRate')) hints.push('Nowa stawka roli działa w NOWYCH wycenach; zapisane wyceny mają własne stawki.')

  // Wbudowana rola, której nikt jeszcze nie edytował, nie ma rekordu w pliku — pierwsza zmiana go tworzy (jak w hubie).
  if (!hub.storedRoleIds.has(role.id)) {
    const record: Record<string, unknown> = { ...role, ...set, updatedAt: meta.now.toISOString(), agentSource: agentMark(meta) }
    for (const key of unset) delete record[key]
    return {
      changes: [{ op: 'add', file: ROLES, item: asItem(record), label: `rola „${role.name}”` }],
      summary: [{ id: role.id, name: record.name, changed: [...Object.keys(set), ...unset], clientRate: record.clientRate, costRate: record.costRate }],
      hints,
    }
  }
  return {
    changes: [{ op: 'update', file: ROLES, id: role.id, set, unset, label: `rola „${role.name}”` }],
    summary: [{ id: role.id, name: set.name ?? role.name, changed: [...Object.keys(set), ...unset] }],
    hints,
  }
}

// ── Zestawy sprzętu ──────────────────────────────────────────────────────────

export interface GearKitInput {
  /** Istniejący zestaw: id albo nazwa. Pominięte = nowy. */
  kit?: string
  name?: string
  /** Cała lista sprzętu zestawu (zastępuje poprzednią). */
  items?: { item: string; qty?: number }[]
  /** Cała ekipa zestawu (zastępuje poprzednią); pusta lista = bez ekipy. */
  crew?: { role: string; person?: string; qty?: number }[]
  delete?: boolean
}

export function planGearKit(hub: HubData, input: GearKitInput, meta: PlanMeta): Planned {
  const catalog = hub.equipment.filter((item) => !item.retiredAt && !item.soldDate && item.onSet !== false)
  const roles = hub.crewRoles.filter((role) => !role.retiredAt)
  const people = hub.crew.filter((person) => !person.retiredAt)
  const lines = input.items && normalizeKitLines(input.items.map((line) => ({ itemId: pick(catalog, line.item, 'sprzętu').id, qty: line.qty ?? 1 })))
  const crew =
    input.crew &&
    normalizeKitCrew(
      input.crew.map((line) => ({ roleId: pick(roles, line.role, 'roli').id, ...(line.person ? { personId: pick(people, line.person, 'osoby').id } : {}), qty: line.qty ?? 1 }))
    )
  const itemName = (id: string) => hub.equipment.find((item) => item.id === id)?.name ?? id
  const describe = (kit: { lines: { itemId: string; qty: number }[]; crew?: { roleId: string; personId?: string; qty: number }[] }) => ({
    items: kit.lines.map((line) => `${line.qty}× ${itemName(line.itemId)}`),
    crew: kit.crew?.map((line) => `${line.qty}× ${roles.find((r) => r.id === line.roleId)?.name ?? line.roleId}${line.personId ? ` (${people.find((p) => p.id === line.personId)?.name ?? line.personId})` : ''}`),
  })
  const hint = 'Zestaw to skrót przy układaniu NOWEJ wyceny — zapisane wyceny mają własną kopię sprzętu i ekipy.'

  if (!input.kit) {
    const name = input.name?.trim()
    if (!name) throw new Error('nowy zestaw wymaga nazwy (name)')
    const twin = hub.gearKits.find((kit) => clientKey(kit.name) === clientKey(name))
    if (twin) throw new Error(`zestaw „${twin.name}” już jest (${twin.id}) — podaj go w polu kit, żeby zmienić`)
    const kit = createGearKit(name, lines ?? [], crew ?? [])
    if (kit.lines.length === 0 && !kit.crew?.length) throw new Error('zestaw wymaga sprzętu (items) albo ekipy (crew)')
    return {
      changes: [{ op: 'add', file: KITS, item: asItem({ ...kit, createdAt: meta.now.toISOString(), agentSource: agentMark(meta) }), label: `zestaw „${name}”` }],
      summary: [{ id: kit.id, name, ...describe(kit), added: true }],
      hints: [hint],
    }
  }

  const kit = pick(hub.gearKits, input.kit, 'zestawu')
  if (input.delete) {
    return { changes: [{ op: 'remove', file: KITS, id: kit.id, label: `usunięcie: zestaw „${kit.name}”` }], summary: [{ id: kit.id, name: kit.name, deleted: true }], hints: [hint] }
  }
  const set: Record<string, unknown> = {}
  const unset: string[] = []
  if (input.name !== undefined && input.name.trim() !== kit.name) {
    const name = input.name.trim()
    if (!name) throw new Error('nazwa zestawu nie może być pusta')
    const twin = hub.gearKits.find((other) => other.id !== kit.id && clientKey(other.name) === clientKey(name))
    if (twin) throw new Error(`zestaw „${twin.name}” już jest (${twin.id})`)
    set.name = name
  }
  if (lines && JSON.stringify(lines) !== JSON.stringify(kit.lines)) set.lines = lines
  if (crew && JSON.stringify(crew) !== JSON.stringify(kit.crew ?? [])) {
    if (crew.length) set.crew = crew
    else unset.push('crew')
  }
  if (Object.keys(set).length === 0 && unset.length === 0) throw new Error(`zestaw „${kit.name}” ma już taką zawartość — nic do zapisania`)
  const next = { lines: (set.lines as typeof kit.lines) ?? kit.lines, crew: unset.includes('crew') ? undefined : ((set.crew as typeof kit.crew) ?? kit.crew) }
  if (next.lines.length === 0 && !next.crew?.length) throw new Error('zestaw zostałby pusty — usuń go (delete: true) albo zostaw w nim sprzęt lub ekipę')
  return {
    changes: [{ op: 'update', file: KITS, id: kit.id, set, unset, label: `zestaw „${kit.name}”` }],
    summary: [{ id: kit.id, name: set.name ?? kit.name, changed: [...Object.keys(set), ...unset], ...describe(next) }],
    hints: [hint],
  }
}

// ── „Scal nazwy" klientów ────────────────────────────────────────────────────

export interface ClientMergeInput {
  /** Klienci do scalenia albo jeden do przemianowania (nazwy jak w hub_clients). */
  clients: string[]
  /** Nazwa po zmianie. */
  newName: string
}

export function planClientRename(hub: HubData, input: ClientMergeInput, meta: PlanMeta): Planned {
  const live = hub.projects.filter((project) => !(project as { deletedAt?: string }).deletedAt)
  const nameOf = new Map<string, string>()
  for (const project of live) {
    const key = clientKey(project.client ?? '')
    if (key && !nameOf.has(key)) nameOf.set(key, project.client)
  }
  const keys = [...new Set(input.clients.map((name) => {
    const key = clientKey(name)
    if (!key || !nameOf.has(key)) throw new Error(`nie ma klienta „${name}” — nazwy jak w hub_clients`)
    return key
  }))]
  const plan = planClientMerge(hub.projects, keys, input.newName)
  if (!plan) throw new Error('podaj klientów (clients) i nową nazwę (newName)')
  // Nowa nazwa trafia w innego, niewymienionego klienta = ciche połączenie dwóch firm.
  if (!keys.includes(plan.targetKey) && nameOf.has(plan.targetKey)) {
    throw new Error(`klient „${nameOf.get(plan.targetKey)}” już istnieje — po zmianie nazwy oba byłyby jednym klientem. Jeśli to ta sama firma, dopisz go do clients; jeśli nie, wybierz inną nazwę. Nic nie zapisano.`)
  }
  const nowIso = meta.now.toISOString()
  const changes: Change[] = plan.changes.map((change) => ({ op: 'update', file: 'projects.json', id: change.id, set: { client: plan.target }, label: `klient projektu „${change.name}”: „${change.from}” → „${plan.target}”` }))

  const merged = groupsAfterClientMerge(hub.groups, plan, nowIso)
  for (const change of merged.changes) {
    const group = hub.groups.find((g) => g.id === change.id)
    changes.push({ op: 'update', file: 'client-groups.json', id: change.id, set: { members: change.after }, label: `grupa „${group?.name ?? change.id}” (klient „${plan.target}”)` })
  }
  const renamed = renameDetails(hub.clientDetails, plan.keys, plan.target, nowIso)
  renamed.forEach((detail, index) => {
    if (detail !== hub.clientDetails[index]) changes.push({ op: 'update', file: 'client-details.json', id: detail.id, set: { client: plan.target }, label: `dane z faktury ${detail.legalName || detail.id} → klient „${plan.target}”` })
  })
  if (changes.length === 0) throw new Error(`klient nazywa się już „${plan.target}” we wszystkich projektach — nic do zapisania`)

  const hints = ['Nazwa klienta w zapisanych wycenach i w PDF zostaje taka, jak była — zmienia się klient w nagłówku projektu.']
  if (keys.length > 1) hints.push(`Scalono ${keys.length} klientów w jednego: historia, przychód i statystyki liczą się od teraz razem.`)
  if (merged.changes.length) hints.push('Grupa klientów idzie za nową nazwą.')
  return {
    changes,
    summary: [{ client: plan.target, from: keys.map((key) => nameOf.get(key)), projectsChanged: plan.changes.length, groupsChanged: merged.changes.length || undefined, detailsChanged: changes.filter((c) => c.file === 'client-details.json').length || undefined }],
    hints,
  }
}

// ── Ustawienia firmy ─────────────────────────────────────────────────────────

export interface CompanyInput {
  /** Ceny domyślnego cennika: klucz jak w hub_price_list → pricing (np. „dzienDokumentacji”, „Format: Reportaż 1-3min”). */
  prices?: { key: string; value: number }[]
  gearSpreadThresholdPln?: number
  gearSpreadMonths?: number
  name?: string
  contact?: { person?: string; email?: string; phone?: string; website?: string; address?: string; taxId?: string }
}

const SECTIONS = ['preprodukcja', 'produkcja', 'postprodukcja', 'dodatkowe'] as const
const FORMAT_PREFIX = 'Format: '

export function planCompany(hub: HubData, input: CompanyInput, meta: PlanMeta): Planned {
  const company = hub.company
  if (!company) throw new Error('w folderze danych nie ma jeszcze company.json — uruchom hub raz, wtedy plik powstanie')
  const set: Record<string, unknown> = {}
  const summary: Record<string, unknown>[] = []
  const hints: string[] = []

  if (input.prices?.length) {
    const pricing = JSON.parse(JSON.stringify(hub.pricing)) as Record<string, Record<string, number>>
    for (const { key, value } of input.prices) {
      if (!Number.isFinite(value) || value < 0) throw new Error(`cena „${key}”: oczekiwano liczby ≥ 0`)
      const [maybeSection, ...rest] = key.split('.')
      const scoped = (SECTIONS as readonly string[]).includes(maybeSection) && rest.length > 0
      const bare = scoped ? rest.join('.') : key
      const homes = SECTIONS.filter((section) => (!scoped || section === maybeSection) && Object.prototype.hasOwnProperty.call(pricing[section] ?? {}, bare))
      let section: string
      if (homes.length === 1) section = homes[0]
      else if (homes.length > 1) throw new Error(`klucz „${key}” jest w kilku działach cennika (${homes.join(', ')}) — podaj go jako dział.klucz`)
      else if (bare.startsWith(FORMAT_PREFIX) && bare.length > FORMAT_PREFIX.length && (!scoped || maybeSection === 'postprodukcja')) section = 'postprodukcja'
      else throw new Error(`cennik nie ma klucza „${key}”. Klucze: hub_price_list → pricing. Nowy format materiału dodaje klucz „Format: nazwa”.`)
      const builtIn = section === 'produkcja' ? BUILT_IN_CREW_ROLES.find((role) => role.priceKey === bare) : undefined
      if (builtIn && hub.storedRoleIds.has(builtIn.id)) {
        throw new Error(`stawkę roli „${hub.crewRoles.find((r) => r.id === builtIn.id)?.name ?? builtIn.name}” trzyma Ekipa — zmiana w cenniku nic by nie dała. Użyj crew_role_save.`)
      }
      const was = pricing[section][bare]
      if (was === value) continue
      pricing[section][bare] = value
      summary.push({ price: `${section}.${bare}`, was: was ?? null, now: value, ...(was === undefined ? { newFormat: true } : {}) })
    }
    if (summary.length) {
      set.defaultPricing = pricing
      hints.push('Domyślny cennik to punkt wyjścia NOWYCH wycen (w hubie i przez quote_preview); zapisane wyceny mają własną kopię cen.')
    }
  }

  if (input.gearSpreadThresholdPln !== undefined || input.gearSpreadMonths !== undefined) {
    const threshold = input.gearSpreadThresholdPln
    const months = input.gearSpreadMonths
    if (threshold !== undefined && (!Number.isFinite(threshold) || threshold < 0)) throw new Error('gearSpreadThresholdPln: oczekiwano kwoty ≥ 0')
    if (months !== undefined && (!Number.isInteger(months) || months < 1 || months > 120)) throw new Error('gearSpreadMonths: oczekiwano pełnych miesięcy 1–120')
    if (threshold !== undefined && threshold !== hub.gearSpread.thresholdPln) set.gearSpreadThresholdPln = threshold
    if (months !== undefined && months !== hub.gearSpread.months) set.gearSpreadMonths = months
    if ('gearSpreadThresholdPln' in set || 'gearSpreadMonths' in set) {
      summary.push({ gearSpread: { thresholdPln: threshold ?? hub.gearSpread.thresholdPln, months: months ?? hub.gearSpread.months }, was: hub.gearSpread })
      hints.push('To zmienia koszt sprzętu w Finansach we WSZYSTKICH latach (inaczej rozłożone zakupy) — pokaż użytkownikowi raport przed i po (hub_report).')
    }
  }

  if (input.name !== undefined && input.name.trim() !== (company.name ?? '')) {
    set.name = input.name.trim()
    summary.push({ name: set.name })
  }
  if (input.contact) {
    const before = (company.contact ?? {}) as Record<string, unknown>
    const next: Record<string, unknown> = { ...before }
    for (const [key, value] of Object.entries(input.contact)) if (value !== undefined) next[key] = value.trim()
    if (JSON.stringify(next) !== JSON.stringify(before)) {
      set.contact = next
      summary.push({ contact: next })
    }
  }

  if (Object.keys(set).length === 0) throw new Error('ustawienia mają już takie wartości — nic do zapisania')
  hints.push('Otwarty hub wczyta zmianę po powrocie do jego okna.')
  return { changes: [{ op: 'update', file: COMPANY, id: company.id, set, label: `ustawienia firmy (${Object.keys(set).join(', ')})` }], summary, hints }
}

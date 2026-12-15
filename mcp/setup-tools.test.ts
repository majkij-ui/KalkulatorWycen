/**
 * Serwer MCP, etap 3c (docs/PLAN-MCP.md): role ekipy, zestawy sprzętu, „Scal nazwy"
 * klientów, ustawienia firmy oraz podział przewodnika na rdzeń i tematy.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { splitGuide } from './guide'
import { loadHub } from './hub-data'
import { applyChanges, undoEntry } from './hub-write'
import { planClientRename, planCompany, planCrewRole, planGearKit } from './setup-tools'

const NOW = new Date('2026-12-14T10:00:00')
let tick = 0
const meta = (tool: string) => ({ tool, now: new Date(NOW.getTime() + (tick += 1) * 60000), note: 'test' })

function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hub-mcp-s-'))
  const write = (file: string, items: unknown[]) => writeFileSync(join(dir, file), JSON.stringify({ version: 1, items }))
  write('projects.json', [
    { id: 'p-1', name: 'Film o firmie', client: 'Łódź Film', status: 'done', date: '2026-11-03', quote: null, financials: null },
    { id: 'p-2', name: 'Rolki', client: 'Lodz Film sp. z o.o.', status: 'done', date: '2026-11-10', quote: null, financials: null },
    { id: 'p-3', name: 'Wywiad', client: 'Piotrek', status: 'done', date: '2026-11-12', quote: null, financials: null },
  ])
  write('events.json', [])
  write('client-groups.json', [{ id: 'cg-1', name: 'Grupa Łódź', members: ['lodz film sp. z o.o.'], createdAt: '', updatedAt: '' }])
  write('client-details.json', [{ id: 'Nip:1111111111', client: 'Lodz Film sp. z o.o.', legalName: 'ŁÓDŹ FILM SP. Z O.O.', nip: '1111111111', updatedAt: '' }])
  write('crew.json', [{ id: 'cm-ola', name: 'Ola Nowak', rate: 900, createdAt: '2026-01-02T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z' }])
  write('crew-roles.json', [{ id: 'role-dron', name: 'Operator drona', clientRate: 1500, group: 'ekipa', order: 90 }])
  write('equipment.json', [
    { id: 'eq-a7', name: 'Sony A7S III', category: 'kamery', purchasePrice: 15000, rentalDayRate: 200, purchaseDate: '2025-03-01', notes: '' },
    { id: 'eq-led', name: 'Lampa LED 300W', category: 'swiatlo', purchasePrice: 2000, rentalDayRate: 80, purchaseDate: '2025-03-01', notes: '' },
  ])
  write('gear-kits.json', [])
  write('company.json', [{ id: 'company', name: 'NonoiseMedia', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' }])
  return dir
}

const items = (dir: string, file: string) => (JSON.parse(readFileSync(join(dir, file), 'utf8')) as { items: Record<string, unknown>[] }).items
function run(dir: string, tool: string, plan: (hub: ReturnType<typeof loadHub>, m: ReturnType<typeof meta>) => { changes: Parameters<typeof applyChanges>[1] }) {
  const m = meta(tool)
  return applyChanges(dir, plan(loadHub(dir), m).changes, { tool, now: m.now })
}

test('rola ekipy: nowa, zmiana zapisanej, pierwsza zmiana wbudowanej, odmowy', () => {
  const dir = fixture()
  run(dir, 'crew_role_save', (hub, m) => planCrewRole(hub, { name: 'Fotograf', clientRate: 1800, costRate: 1200 }, m))
  const added = items(dir, 'crew-roles.json').find((r) => r.name === 'Fotograf')!
  assert.equal(added.clientRate, 1800)
  assert.equal(added.costRate, 1200)
  assert.equal((added.agentSource as { type: string }).type, 'mcp')

  run(dir, 'crew_role_save', (hub, m) => planCrewRole(hub, { role: 'Operator drona', clientRate: 1700, retired: true }, m))
  const drone = items(dir, 'crew-roles.json').find((r) => r.id === 'role-dron')!
  assert.equal(drone.clientRate, 1700)
  assert.equal(drone.retiredAt, '2026-12-14')

  // Wbudowany gafer nie ma rekordu w pliku — pierwsza zmiana go tworzy, z id wbudowanej roli.
  assert.equal(items(dir, 'crew-roles.json').some((r) => r.id === 'gafer'), false)
  const before = loadHub(dir).crewRoles.find((r) => r.id === 'gafer')!
  const entry = run(dir, 'crew_role_save', (hub, m) => planCrewRole(hub, { role: 'Gafer', clientRate: before.clientRate + 100 }, m))
  assert.equal(loadHub(dir).crewRoles.find((r) => r.id === 'gafer')!.clientRate, before.clientRate + 100)
  assert.equal(loadHub(dir).crewRoles.filter((r) => r.id === 'gafer').length, 1)
  // Kolejna zmiana to już zwykła aktualizacja rekordu.
  run(dir, 'crew_role_save', (hub, m) => planCrewRole(hub, { role: 'gafer', costRate: 700 }, m))
  assert.equal(items(dir, 'crew-roles.json').find((r) => r.id === 'gafer')!.costRate, 700)
  assert.throws(() => undoEntry(dir, entry.journalId, { now: NOW }), /zmieni/)

  const hub = loadHub(dir)
  assert.throws(() => planCrewRole(hub, { name: 'fotograf', clientRate: 1 }, meta('t')), /już jest/)
  assert.throws(() => planCrewRole(hub, { name: 'Scenograf' }, meta('t')), /clientRate/)
  assert.throws(() => planCrewRole(hub, { role: 'Fotograf', clientRate: 1800 }, meta('t')), /nic do zapisania/)
  assert.throws(() => planCrewRole(hub, { role: 'Nie ma takiej' }, meta('t')), /nie ma roli/)
})

test('zestaw sprzętu: nowy, zmiana, usunięcie naprawdę i cofnięcie', () => {
  const dir = fixture()
  run(dir, 'gear_kit_save', (hub, m) => planGearKit(hub, { name: 'Wywiad 1 kamera', items: [{ item: 'Sony A7S III' }, { item: 'lampa led', qty: 2 }], crew: [{ role: 'Gafer', person: 'Ola Nowak' }] }, m))
  const kit = items(dir, 'gear-kits.json')[0] as { id: string; lines: unknown[]; crew: unknown[] }
  assert.deepEqual(kit.lines, [{ itemId: 'eq-a7', qty: 1 }, { itemId: 'eq-led', qty: 2 }])
  assert.deepEqual(kit.crew, [{ roleId: 'gafer', personId: 'cm-ola', qty: 1 }])

  run(dir, 'gear_kit_save', (hub, m) => planGearKit(hub, { kit: 'Wywiad 1 kamera', items: [{ item: 'eq-a7' }], crew: [] }, m))
  const changed = items(dir, 'gear-kits.json')[0]
  assert.deepEqual(changed.lines, [{ itemId: 'eq-a7', qty: 1 }])
  assert.equal('crew' in changed, false)

  const hub = loadHub(dir)
  assert.throws(() => planGearKit(hub, { name: 'wywiad 1 kamera', items: [{ item: 'eq-a7' }] }, meta('t')), /już jest/)
  assert.throws(() => planGearKit(hub, { name: 'Pusty' }, meta('t')), /wymaga sprzętu/)
  assert.throws(() => planGearKit(hub, { kit: kit.id, items: [] }, meta('t')), /pusty/)
  assert.throws(() => planGearKit(hub, { name: 'X', items: [{ item: 'Ronin' }] }, meta('t')), /nie ma sprzętu/)

  const removed = run(dir, 'gear_kit_save', (h, m) => planGearKit(h, { kit: kit.id, delete: true }, m))
  assert.equal(items(dir, 'gear-kits.json').length, 0)
  undoEntry(dir, removed.journalId, { now: new Date(NOW.getTime() + 3600000) })
  assert.deepEqual(items(dir, 'gear-kits.json')[0].lines, [{ itemId: 'eq-a7', qty: 1 }])
})

test('klient: zmiana nazwy i scalenie przenoszą projekty, grupę i dane z faktury; cofnięcie wraca', () => {
  const dir = fixture()
  const start = ['projects.json', 'client-groups.json', 'client-details.json'].map((f) => JSON.stringify(items(dir, f).map(({ updatedAt: _u, agentRev: _r, ...rest }) => rest)))
  const hub = loadHub(dir)
  // Nowa nazwa trafia w innego klienta, którego nie wymieniono = odmowa cichego scalenia.
  assert.throws(() => planClientRename(hub, { clients: ['Piotrek'], newName: 'Łódź Film' }, meta('t')), /już istnieje/)
  assert.throws(() => planClientRename(hub, { clients: ['Nieznany'], newName: 'X' }, meta('t')), /nie ma klienta/)
  assert.throws(() => planClientRename(hub, { clients: ['Piotrek'], newName: 'Piotrek' }, meta('t')), /nic do zapisania/)

  const entry = run(dir, 'client_rename', (h, m) => planClientRename(h, { clients: ['Łódź Film', 'Lodz Film sp. z o.o.'], newName: 'Łódź Film' }, m))
  assert.deepEqual(items(dir, 'projects.json').map((p) => p.client), ['Łódź Film', 'Łódź Film', 'Piotrek'])
  assert.deepEqual(items(dir, 'client-groups.json')[0].members, ['lodz film'])
  assert.equal(items(dir, 'client-details.json')[0].client, 'Łódź Film')

  undoEntry(dir, entry.journalId, { now: new Date(NOW.getTime() + 3600000) })
  const end = ['projects.json', 'client-groups.json', 'client-details.json'].map((f) => JSON.stringify(items(dir, f).map(({ updatedAt: _u, agentRev: _r, ...rest }) => rest)))
  assert.deepEqual(end, start)

  run(dir, 'client_rename', (h, m) => planClientRename(h, { clients: ['Piotrek'], newName: 'Piotr Kowalski' }, m))
  assert.equal(items(dir, 'projects.json')[2].client, 'Piotr Kowalski')
})

test('ustawienia firmy: cennik, nowy format, rozkładanie sprzętu, odmowy', () => {
  const dir = fixture()
  const base = loadHub(dir)
  const doc = base.pricing.preprodukcja.dzienDokumentacji
  run(dir, 'company_save', (hub, m) => planCompany(hub, { prices: [{ key: 'dzienDokumentacji', value: doc + 150 }, { key: 'Format: Podcast wideo', value: 2400 }], gearSpreadMonths: 24 }, m))
  const after = loadHub(dir)
  assert.equal(after.pricing.preprodukcja.dzienDokumentacji, doc + 150)
  assert.equal((after.pricing.postprodukcja as Record<string, number>)['Format: Podcast wideo'], 2400)
  assert.equal(after.gearSpread.months, 24)
  assert.equal(after.gearSpread.thresholdPln, base.gearSpread.thresholdPln)
  // Reszta cennika bez zmian.
  assert.deepEqual({ ...after.pricing.produkcja }, { ...base.pricing.produkcja })

  assert.throws(() => planCompany(after, { prices: [{ key: 'nieMaTakiego', value: 1 }] }, meta('t')), /nie ma klucza/)
  assert.throws(() => planCompany(after, { prices: [{ key: 'dzienDokumentacji', value: doc + 150 }] }, meta('t')), /nic do zapisania/)
  assert.throws(() => planCompany(after, { gearSpreadMonths: 0 }, meta('t')), /1–120/)

  // Rola zapisana w Ekipie ma własną stawkę — zmiana cennika byłaby bez skutku.
  run(dir, 'crew_role_save', (hub, m) => planCrewRole(hub, { role: 'Gafer', clientRate: 999 }, m))
  assert.throws(() => planCompany(loadHub(dir), { prices: [{ key: 'gafer', value: 1200 }] }, meta('t')), /crew_role_save/)

  run(dir, 'company_save', (hub, m) => planCompany(hub, { contact: { phone: '600 100 200' }, name: 'Nonoise Media' }, m))
  const company = items(dir, 'company.json')[0] as { name: string; contact: { phone: string } }
  assert.equal(company.name, 'Nonoise Media')
  assert.equal(company.contact.phone, '600 100 200')
})

test('przewodnik: rdzeń jako instrukcje, tematy na żądanie, każde narzędzie zapisu opisane', () => {
  const guide = splitGuide(readFileSync(new URL('./GUIDE.md', import.meta.url), 'utf8'))
  assert.ok(guide.core.length < 4500, `rdzeń ma ${guide.core.length} znaków`)
  assert.ok(guide.topics.length >= 8)
  for (const topic of guide.topics) assert.ok(guide.core.includes(`\`${topic.key}\``), topic.key)
  assert.ok(!guide.core.includes('<!--'))
  assert.match(guide.read('bank'), /^## Wyciąg z banku/)
  assert.ok(!guide.read('bank').includes('ksef_review'))
  assert.throws(() => guide.read('nie-ma'), /Tematy: /)
  const all = guide.read('all')
  const server = readFileSync(new URL('./server.mts', import.meta.url), 'utf8')
  const tools = [...server.matchAll(/registerTool\(\s*'([a-z_]+)'/g)].map((m) => m[1])
  assert.ok(tools.length >= 40)
  for (const tool of tools) if (tool !== 'hub_guide') assert.ok(all.includes(`\`${tool}\``), `przewodnik nie wspomina ${tool}`)
})

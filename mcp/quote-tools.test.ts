/**
 * Serwer MCP, etap 2 (docs/PLAN-MCP.md): brief wyceny → dokument huba, podgląd,
 * podobne zlecenia i dopisanie nowego projektu. Folder testowy jest tymczasowy.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DEFAULT_PRICING } from '../lib/pricing-config'
import { projectSchema } from '../lib/project-types'
import { loadHub } from './hub-data'
import { addProject, hasProject, strictProject } from './hub-write'
import { buildQuoteDoc } from './quote-brief'
import * as quotes from './quote-tools'

const NOW = new Date('2026-12-11T10:00:00')

function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hub-mcp-q-'))
  const write = (file: string, items: unknown[]) => writeFileSync(join(dir, file), JSON.stringify({ version: 1, items }))
  write('projects.json', [
    { id: 'p-1', name: 'Targi Poznań — wywiady', client: 'Łódź Film', status: 'done', date: '2026-03-10', quote: null, financials: null },
    { id: 'p-2', name: 'Film wizerunkowy', client: 'Inny Klient', status: 'done', date: '2026-05-10', quote: null, financials: null },
    { id: 'p-9', name: 'Usunięty', client: 'Łódź Film', status: 'done', date: '2026-01-01', deletedAt: '2026-02-01T00:00:00Z' },
  ])
  write('crew.json', [
    { id: 'cm-ja', name: 'Michał', self: true, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' },
    { id: 'cm-ola', name: 'Ola Nowak', createdAt: '2026-01-02T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z' },
  ])
  write('equipment.json', [
    { id: 'eq-a7', name: 'Sony A7S III', category: 'Kamery', rentalDayRate: 200 },
    { id: 'eq-a73', name: 'Sony A7 III', category: 'Kamery', rentalDayRate: 150 },
    { id: 'eq-statyw', name: 'Statyw', category: 'Grip' },
  ])
  write('gear-kits.json', [{ id: 'kit-1', name: 'Zestaw wywiad', lines: [{ itemId: 'eq-a7', qty: 1 }, { itemId: 'eq-a73', qty: 1 }] }])
  return dir
}

const BRIEF = {
  preproduction: { documentationDays: 0.5 },
  shootDays: [{ crew: [{ role: 'ReżOp', person: 'ja' }, { role: 'gafer' }], gear: [{ item: 'Sony A7S III' }, { item: 'Statyw', gratis: true }] }],
  deliverables: [{ format: 'shorts', qty: 4 }, { format: 'Reportaż 1-3min' }],
}

test('brief: stawki z bazy, wbudowane role, „ja" = własna praca', () => {
  const hub = loadHub(fixture(), NOW)
  const { doc } = buildQuoteDoc(hub, 'Łódź Film', 'Test', BRIEF)
  const day = doc.data.detailedShootingDays[0]
  assert.equal(doc.data.isDetailedProdukcja, true)
  assert.equal(doc.data.marginAsLine, true)
  assert.equal(day.crew?.[0].roleName, 'ReżOp')
  assert.equal(day.crew?.[0].personName, 'Michał')
  assert.equal(day.crew?.[0].ownWork, true)
  assert.equal(day.crew?.[1].clientRate, DEFAULT_PRICING.produkcja.gafer)
  assert.deepEqual(day.gear?.map((g) => [g.name, g.rate, g.gratis]), [['Sony A7S III', 200, undefined], ['Statyw', 0, true]])
  assert.equal(doc.data.detailedDeliverables[0].format, 'Format: do 30sek shorts/reel')
  assert.equal(doc.data.detailedDeliverables[0].ilosc, 4)
})

test('podgląd: suma = kalkulator huba, marża zmienia sumę, nic nie zapisuje', () => {
  const dir = fixture()
  const before = readFileSync(join(dir, 'projects.json'), 'utf8')
  const hub = loadHub(dir, NOW)
  const base = quotes.preview(hub, { client: 'Łódź Film', projectName: 'Test', brief: BRIEF }) as { totalNetto: number; plan: { ownWork: number }; saved: boolean }
  const pre = 0.5 * DEFAULT_PRICING.preprodukcja.dzienDokumentacji
  const crew = DEFAULT_PRICING.produkcja.rezOp + DEFAULT_PRICING.produkcja.gafer
  const post = 4 * DEFAULT_PRICING.postprodukcja['Format: do 30sek shorts/reel'] + DEFAULT_PRICING.postprodukcja['Format: Reportaż 1-3min']
  assert.equal(base.totalNetto, pre + crew + 200 + post)
  assert.equal(base.saved, false)
  assert.ok(base.plan.ownWork > 0)
  const withMargin = quotes.preview(hub, { client: 'Łódź Film', projectName: 'Test', brief: { ...BRIEF, marginPercent: 20 } }) as { totalNetto: number }
  // Reguła huba: marża nie obejmuje własnego sprzętu z katalogu (tu 200 zł).
  assert.equal(withMargin.totalNetto, Math.round((base.totalNetto - 200) * 1.2 + 200))
  assert.equal(readFileSync(join(dir, 'projects.json'), 'utf8'), before)
  assert.deepEqual(readdirSync(dir).filter((f) => f === 'backups'), [])
})

test('brief: nadpisana stawka jest oznaczona i zgłoszona w uwagach', () => {
  const hub = loadHub(fixture(), NOW)
  const { doc, notes } = buildQuoteDoc(hub, 'K', 'P', { shootDays: [{ crew: [{ role: 'gafer', clientRate: 1000, costRate: 900 }] }] })
  const line = doc.data.detailedShootingDays[0].crew?.[0]
  assert.equal(line?.clientRate, 1000)
  assert.equal(line?.clientEdited, true)
  assert.equal(line?.costRate, 900)
  assert.equal(notes.length, 2)
})

test('brief: zestaw sprzętu, powtórzone dni mają własne id', () => {
  const hub = loadHub(fixture(), NOW)
  const { doc } = buildQuoteDoc(hub, 'K', 'P', { shootDays: [{ gearKit: 'wywiad', crew: [{ role: 'Operator', qty: 2 }], repeat: 3 }] })
  const days = doc.data.detailedShootingDays
  assert.equal(days.length, 3)
  assert.equal(doc.data.dniZdjeciowe, 3)
  assert.equal(new Set(days.map((d) => d.id)).size, 3)
  assert.equal(new Set(days.flatMap((d) => (d.crew ?? []).map((c) => c.id))).size, 3)
  assert.deepEqual(days[2].gear?.map((g) => g.itemId), ['eq-a7', 'eq-a73'])
})

test('brief: nowy format wymaga ceny; cena formatu dotyczy tylko tej wyceny', () => {
  const hub = loadHub(fixture(), NOW)
  assert.throws(() => buildQuoteDoc(hub, 'K', 'P', { deliverables: [{ format: 'Wywiad 6-10min' }] }), /nie ma formatu/)
  const { doc, notes } = buildQuoteDoc(hub, 'K', 'P', { deliverables: [{ format: 'Wywiad 6-10min', qty: 2, unitPrice: 800 }, { format: 'shorts', unitPrice: 450 }] })
  assert.equal(doc.pricingConfig.postprodukcja['Format: Wywiad 6-10min'], 800)
  assert.equal(doc.pricingConfig.postprodukcja['Format: do 30sek shorts/reel'], 450)
  assert.equal(hub.pricing.postprodukcja['Format: do 30sek shorts/reel'], DEFAULT_PRICING.postprodukcja['Format: do 30sek shorts/reel'])
  assert.equal(notes.length, 1)
  assert.equal(quotes.docFigures(doc).totalNetto, 2 * 800 + 450)
})

test('brief: nic po cichu — nieznane nazwy, niejednoznaczność i sprzeczności to błędy', () => {
  const hub = loadHub(fixture(), NOW)
  const bad = (brief: unknown, re: RegExp) => assert.throws(() => buildQuoteDoc(hub, 'K', 'P', brief as never), re)
  bad({ shootDays: [{ crew: [{ role: 'Hydraulik' }] }] }, /nie ma roli/)
  bad({ shootDays: [{ crew: [{ role: 'gafer', person: 'Zenon' }] }] }, /nie ma osoby/)
  bad({ shootDays: [{ gear: [{ item: 'Sony' }] }] }, /pasuje do kilku/)
  bad({ shootDays: [{ gear: [{ item: 'RED' }] }] }, /nie ma sprzętu/)
  bad({ deliverables: [{ format: 'shorts' }], editing: { unit: 'dni', count: 2 } }, /nie oba/)
  bad({ preproduction: { documentationDays: 1, script: 'podstawowy' } }, /jedno z dwóch/)
  bad({ rights: { mode: 'w-cenie', percent: 10, fixedAmount: 500 } }, /nie oba/)
  bad({ deliverables: [{ format: 'shorts', unitPrice: 400 }, { format: 'shorts', unitPrice: 500 }] }, /dwie różne ceny/)
  bad({ nieznanePole: 1 }, /nieznanePole|Unrecognized/i)
})

test('brief: prawa „w cenie" doliczają procent, „opcja" nie zmienia sumy', () => {
  const hub = loadHub(fixture(), NOW)
  const total = (rights?: object) => quotes.docFigures(buildQuoteDoc(hub, 'K', 'P', { shootDays: [{ crew: [{ role: 'gafer' }] }], ...(rights ? { rights } : {}) } as never).doc).totalNetto
  const base = total()
  assert.equal(total({ mode: 'w-cenie', percent: 10 }), Math.round((base ?? 0) * 1.1))
  assert.equal(total({ mode: 'opcja', percent: 10 }), base)
  assert.equal(total({ mode: 'w-cenie', fixedAmount: 500 }), (base ?? 0) + 500)
})

test('podobne: ten sam klient najwyżej, słowa bez polskich znaków, usunięte pominięte', () => {
  const hub = loadHub(fixture(), NOW)
  const out = quotes.similar(hub, { client: 'lodz film', text: 'targi wywiady' }) as { similar: { id: string; why: string[] }[] }
  assert.deepEqual(out.similar.map((s) => s.id), ['p-1'])
  assert.ok(out.similar[0].why.includes('ten sam klient'))
  const byWord = quotes.similar(hub, { text: 'wizerunkowy' }) as { similar: { id: string }[] }
  assert.deepEqual(byWord.similar.map((s) => s.id), ['p-2'])
  assert.equal((quotes.similar(hub, { text: 'nicniepasuje' }) as { matched: number }).matched, 0)
})

test('zapis: nowy projekt „Wycena" z finansami, znacznikiem agenta i kopią; reszta pliku nietknięta', () => {
  const dir = fixture()
  const before = JSON.parse(readFileSync(join(dir, 'projects.json'), 'utf8')).items
  const hub = loadHub(dir, NOW)
  const planned = quotes.planSave(hub, { client: 'Łódź Film', projectName: 'Nowa wycena', quotes: [{ brief: BRIEF }], sourceNote: 'mail z 10.12', contact: { email: 'a@b.pl' } }, NOW)
  const written = addProject(dir, planned.project)
  const after = JSON.parse(readFileSync(join(dir, 'projects.json'), 'utf8')).items
  assert.deepEqual(after.slice(0, before.length), before)
  assert.equal(after.length, before.length + 1)
  const saved = after.at(-1)
  assert.equal(saved.status, 'quote')
  assert.equal(saved.date, '2026-12-11')
  assert.equal(saved.agentSource.type, 'mcp')
  assert.equal(saved.agentSource.note, 'mail z 10.12')
  assert.equal(saved.contact.email, 'a@b.pl')
  assert.equal(Math.round(saved.financials.sumaNetto), planned.variants[0].figures.totalNetto)
  assert.equal(saved.financials.revenueSource, 'calculator')
  assert.ok(readFileSync(written.backup, 'utf8').length > 0)
  assert.ok(hasProject(dir, planned.project.id))
  // Hub czyta nowy rekord swoim schematem i widzi tę samą wycenę.
  const reloaded = loadHub(dir, NOW)
  assert.equal(reloaded.projects.length, hub.projects.length + 1)
  assert.equal(reloaded.money.get(planned.project.id)?.revenue, saved.financials.sumaNetto)
})

test('zapis: dwa warianty — pierwszy wybrany, drugi w quoteVariants', () => {
  const hub = loadHub(fixture(), NOW)
  const planned = quotes.planSave(hub, { client: 'K', projectName: 'P', quotes: [{ label: 'Tańsza', brief: BRIEF }, { label: 'Droższa', brief: { ...BRIEF, marginPercent: 25 } }] }, NOW)
  assert.equal(planned.project.quoteLabel, 'Tańsza')
  assert.equal(planned.project.quoteVariants?.length, 1)
  assert.equal(planned.project.quoteVariants?.[0].label, 'Droższa')
  assert.ok((planned.variants[1].figures.totalNetto ?? 0) > (planned.variants[0].figures.totalNetto ?? 0))
  assert.equal(Math.round(planned.project.financials?.sumaNetto ?? 0), planned.variants[0].figures.totalNetto)
  strictProject(planned.project)
  assert.throws(() => quotes.planSave(hub, { client: 'K', projectName: 'P', quotes: [{ label: 'A', brief: BRIEF }, { label: 'a', brief: BRIEF }] }, NOW), /różne nazwy/)
})

test('zapis: odmawia powtórki, zepsutego pliku i rekordu, który schemat by poprawił', () => {
  const dir = fixture()
  const hub = loadHub(dir, NOW)
  const planned = quotes.planSave(hub, { client: 'Łódź Film', projectName: 'Nowa', quotes: [{ brief: BRIEF }] }, NOW)
  addProject(dir, planned.project)
  assert.throws(() => addProject(dir, planned.project), /już istnieje/)
  const twin = quotes.planSave(loadHub(dir, NOW), { client: 'lodz film', projectName: 'NOWA', quotes: [{ brief: BRIEF }] }, NOW)
  assert.throws(() => addProject(dir, twin.project), /już istnieje/)
  addProject(dir, twin.project, { allowSameName: true })
  assert.throws(() => strictProject({ ...planned.project, status: 'wymyślony' } as never), /schemat/)
  assert.equal(projectSchema.safeParse(planned.project).success, true)

  const broken = fixture()
  const plannedBroken = quotes.planSave(loadHub(broken, NOW), { client: 'K', projectName: 'P', quotes: [{ brief: BRIEF }] }, NOW)
  writeFileSync(join(broken, 'projects.json'), '{"version":1,"items":[{"id":"p-1"')
  assert.throws(() => addProject(broken, plannedBroken.project), /nic nie zapisano/)
  assert.equal(readFileSync(join(broken, 'projects.json'), 'utf8'), '{"version":1,"items":[{"id":"p-1"')
})

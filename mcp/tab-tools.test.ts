/**
 * Serwer MCP, etap 3b (docs/PLAN-MCP.md): zapis w pozostałych zakładkach —
 * koszty stałe i subskrypcje, kampanie, klienci, sprzęt, Realizacja i zmiana
 * zapisanej wyceny. Liczby liczy hub; tu sprawdzamy, że planery składają te same
 * rekordy co formularze, odmawiają tam, gdzie formularz pyta, i że wszystko się cofa.
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ksefCacheFile } from '../lib/ksef-cache'
import { effectiveFixedCosts } from '../lib/subscriptions'
import { loadHub } from './hub-data'
import { addProject, applyChanges, undoEntry } from './hub-write'
import * as quotes from './quote-tools'
import { planRealization, realizationView } from './realization-tools'
import { gearView, planCampaign, planClient, planFixedCosts, planGear, planSubscription } from './tab-tools'
import { findProject, planProjectUpdate } from './write-tools'

const NOW = new Date('2026-12-11T10:00:00')
let tick = 0
const meta = (tool: string) => ({ tool, now: new Date(NOW.getTime() + (tick += 1) * 60000), note: 'test' })

function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hub-mcp-t-'))
  const write = (file: string, items: unknown[]) => writeFileSync(join(dir, file), JSON.stringify({ version: 1, items }))
  write('projects.json', [
    { id: 'p-1', name: 'Film o firmie', client: 'Łódź Film', status: 'done', date: '2026-11-03', quote: null, financials: { sumaNetto: 5000, koszty: 1000, podatek: 425, zysk: 3575, marzaPct: 71.5 } },
    { id: 'p-2', name: 'Wywiad', client: 'Piotrek', status: 'done', date: '2026-11-10', quote: null, financials: null },
  ])
  write('events.json', [
    { id: 'e-lead', kind: 'lead_in', start: '2026-11-02T10:00', title: 'Lead', notes: '', data: { campaignId: 'cmp-1' }, createdAt: '', updatedAt: '' },
    { id: 'e-shoot', kind: 'shoot_day', projectId: 'p-1', start: '2026-11-05', title: 'Zdjęcia', notes: '', data: {}, createdAt: '', updatedAt: '' },
  ])
  write('finances.json', [
    { id: 'fc-zus-10', month: '2026-10', type: 'zus', label: 'ZUS', amount: 1400, source: 'manual', subscriptionId: 'sub-zus' },
    { id: 'fc-ads-11', month: '2026-11', type: 'marketing', label: 'Jesień', amount: 900, source: 'manual', campaignId: 'cmp-1', clicks: 100 },
  ])
  write('subscriptions.json', [
    { id: 'sub-zus', name: 'ZUS', category: 'zus', amount: 1417.14, currency: 'PLN', cadence: 'monthly', startDate: '2026-09-20' },
    { id: 'sub-frame', name: 'Frame.io', category: 'software', amount: 15, currency: 'USD', rate: 4, cadence: 'monthly', startDate: '2026-10-13' },
  ])
  write('campaigns.json', [{ id: 'cmp-1', name: 'Jesień 2026', platform: 'google_ads', startDate: '2026-10-01', budgets: [{ from: '2026-10-01', daily: 50 }], notes: '', createdAt: '', updatedAt: '' }])
  write('client-groups.json', [{ id: 'cg-1', name: 'Grupa Łódź', members: ['lodz film'], createdAt: '', updatedAt: '' }])
  write('client-details.json', [{ id: 'Nip:1111111111', client: 'Łódź Film', legalName: 'ŁÓDŹ FILM SP. Z O.O.', nip: '1111111111', updatedAt: '' }])
  write('crew.json', [
    { id: 'cm-ja', name: 'Michał', self: true, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' },
    { id: 'cm-ola', name: 'Ola Nowak', rate: 900, createdAt: '2026-01-02T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z' },
  ])
  write('equipment.json', [{ id: 'eq-a7', name: 'Sony A7S III', category: 'kamery', purchasePrice: 15000, rentalDayRate: 200, purchaseDate: '2025-03-01', notes: '' }])
  mkdirSync(join(dir, 'ksef'))
  const purchase = {
    ksefNumber: 'KZ-1', invoiceNumber: 'FV/77', direction: 'purchase', issueDate: '2026-11-20', ksefDate: '2026-11-20', counterpartyName: 'Foto Sklep', counterpartyNip: '2222222222', counterpartyId: 'Nip:2222222222',
    netAmount: 4400, grossAmount: 5412, vatAmount: 1012, currency: 'PLN', invoiceType: 'Vat', isCorrection: false,
    details: {
      dueDate: '2026-11-30', correctedKsefNumber: '', correctedNumber: '',
      lines: [
        { name: 'Lampa LED 300W', unit: 'szt', quantity: 2, unitPriceNet: 2000, unitPriceGross: null, amountNet: 4000, amountGross: null, vatRate: '23' },
        { name: 'Statyw oświetleniowy', unit: 'szt', quantity: 1, unitPriceNet: 400, unitPriceGross: null, amountNet: 400, amountGross: null, vatRate: '23' },
      ],
    },
  }
  writeFileSync(join(dir, 'ksef', 'zakupy.json'), JSON.stringify(ksefCacheFile({ fetchedAt: '2026-12-10T08:00:00.000Z', environment: 'prod', nip: '9999999999', from: '2026-02-01', invoices: [purchase] as never })))
  return dir
}

const items = (dir: string, file: string) => JSON.parse(readFileSync(join(dir, file), 'utf8')).items as Record<string, unknown>[]
/** Koszty stałe roku tak, jak liczą je Finanse (ręczne + raty subskrypcji). */
const yearCosts = (dir: string): number => {
  const hub = loadHub(dir, NOW)
  return Math.round(effectiveFixedCosts(hub.fixedCosts, hub.subscriptions, '2026-01', '2026-12').reduce((sum, cost) => sum + cost.amount, 0) * 100) / 100
}

test('koszty stałe: ZUS obok subskrypcji ZUS to odmowa; poprawka raty zastępuje ratę, nie dodaje drugiej', () => {
  const dir = fixture()
  const start = yearCosts(dir)
  assert.throws(() => planFixedCosts(loadHub(dir, NOW), [{ month: '2026-12', category: 'zus', amount: 1417.14, label: 'ZUS grudzień' }], meta('cost_save')), /drugi raz ten sam koszt/)
  // Nazwa subskrypcji w opisie też wystarcza.
  assert.throws(() => planFixedCosts(loadHub(dir, NOW), [{ month: '2026-12', category: 'other', amount: 60, label: 'frame.io grudzień' }], meta('cost_save')), /Frame\.io/)
  const planned = planFixedCosts(loadHub(dir, NOW), [{ month: '2026-12', subscription: 'ZUS', amount: 1500 }], meta('cost_save'))
  const written = applyChanges(dir, planned.changes, meta('cost_save'))
  assert.equal(yearCosts(dir), Math.round((start + 1500 - 1417.14) * 100) / 100)
  const saved = items(dir, 'finances.json').at(-1)!
  assert.equal(saved.subscriptionId, 'sub-zus')
  assert.equal(saved.type, 'zus')
  assert.equal((saved.agentSource as { type: string }).type, 'mcp')
  // Poprawka za miesiąc, który już ją ma, zmienia kwotę istniejącej.
  const again = planFixedCosts(loadHub(dir, NOW), [{ month: '2026-10', subscription: 'sub-zus', amount: 1300 }], meta('cost_save'))
  assert.equal(again.changes[0].op, 'update')
  undoEntry(dir, written.journalId, { now: meta('u').now })
  assert.equal(yearCosts(dir), start)
})

test('koszty stałe: zakres miesięcy, kategoria, wydatek kampanii jeden na miesiąc, zmiana i usunięcie', () => {
  const dir = fixture()
  const start = yearCosts(dir)
  const planned = planFixedCosts(
    loadHub(dir, NOW),
    [
      { month: '2026-10', monthTo: '2026-12', category: 'insurance', amount: 50, label: 'OC firmy', paidFrom: 'ERSTE' },
      { month: '2026-11', campaign: 'Jesień 2026', amount: 1200, clicks: 300, impressions: 9000 },
      { month: '2026-12', campaign: 'cmp-1', amount: 700 },
    ],
    meta('cost_save')
  )
  assert.deepEqual(planned.changes.map((c) => c.op), ['add', 'add', 'add', 'update', 'add'])
  applyChanges(dir, planned.changes, meta('cost_save'))
  assert.equal(yearCosts(dir), start + 150 + 300 + 700)
  const all = items(dir, 'finances.json')
  const oc = all.filter((c) => c.label === 'OC firmy')
  assert.deepEqual(oc.map((c) => [c.month, c.category, c.type, c.paidFrom]), [['2026-10', 'insurance', 'other', 'ERSTE'], ['2026-11', 'insurance', 'other', 'ERSTE'], ['2026-12', 'insurance', 'other', 'ERSTE']])
  assert.deepEqual([all.find((c) => c.id === 'fc-ads-11')!.amount, all.find((c) => c.id === 'fc-ads-11')!.clicks], [1200, 300])
  // Identyczna pozycja drugi raz = odmowa; zmiana i miękkie usunięcie po id.
  assert.throws(() => planFixedCosts(loadHub(dir, NOW), [{ month: '2026-11', category: 'insurance', amount: 50, label: 'OC firmy' }], meta('cost_save')), /już jest/)
  const edit = planFixedCosts(loadHub(dir, NOW), [{ id: String(oc[0].id), amount: 80, category: 'office' }, { id: String(oc[1].id), delete: true }], meta('cost_save'))
  applyChanges(dir, edit.changes, meta('cost_save'))
  assert.equal(yearCosts(dir), start + 150 + 300 + 700 + 30 - 50)
  assert.throws(() => planFixedCosts(loadHub(dir, NOW), [{ month: '2026-11', category: 'xyz', amount: 1, label: 'a' }], meta('cost_save')), /nieznana kategoria/)
})

test('subskrypcje: nowa cena pyta „od teraz czy wszystkie”; „od teraz” zapisuje minione raty po starej cenie', () => {
  const dir = fixture()
  const start = yearCosts(dir)
  assert.throws(() => planSubscription(loadHub(dir, NOW), { subscription: 'Frame.io', amount: 20 }, meta('subscription_save')), /priceFrom/)
  const planned = planSubscription(loadHub(dir, NOW), { subscription: 'Frame.io', amount: 20, priceFrom: 'now' }, meta('subscription_save'))
  // Raty: 10, 11, 12.2026 po 60 zł; od grudnia 80 zł — minione dwie zostają po 60.
  assert.equal(planned.changes.filter((c) => c.file === 'finances.json').length, 2)
  const written = applyChanges(dir, planned.changes, meta('subscription_save'))
  assert.equal(yearCosts(dir), start + 20)
  undoEntry(dir, written.journalId, { now: meta('u').now })
  assert.equal(yearCosts(dir), start)
  const all = planSubscription(loadHub(dir, NOW), { subscription: 'Frame.io', amount: 20, priceFrom: 'all' }, meta('subscription_save'))
  applyChanges(dir, all.changes, meta('subscription_save'))
  assert.equal(yearCosts(dir), start + 60)
  // Nowa: waluta wymaga kursu, bliźniak po nazwie to odmowa, możliwy dubel z ręcznym kosztem jest zgłoszony.
  assert.throws(() => planSubscription(loadHub(dir, NOW), { name: 'Dropbox', amount: 10, currency: 'EUR', startDate: '2026-12-01' }, meta('s')), /kursu/)
  assert.throws(() => planSubscription(loadHub(dir, NOW), { name: 'zus', amount: 10, startDate: '2026-12-01' }, meta('s')), /już jest/)
  const added = planSubscription(loadHub(dir, NOW), { name: 'Dropbox', category: 'software', amount: 10, currency: 'EUR', rate: 4.3, startDate: '2026-12-01' }, meta('s'))
  assert.equal(added.summary[0].chargePln, 43)
  const ended = planSubscription(loadHub(dir, NOW), { subscription: 'ZUS', endDate: '2026-11-30' }, meta('s'))
  applyChanges(dir, ended.changes, meta('s'))
  assert.equal(items(dir, 'subscriptions.json').find((s) => s.id === 'sub-zus')!.endDate, '2026-11-30')
})

test('kampanie: nowa, nowy budżet od dnia, koniec datą; usunięcie tylko bez leadów i wydatków', () => {
  const dir = fixture()
  const added = planCampaign(loadHub(dir, NOW), { name: 'Zima 2027', startDate: '2027-01-10', dailyBudget: 40 }, meta('campaign_save'))
  const written = applyChanges(dir, added.changes, meta('campaign_save'))
  const changed = planCampaign(loadHub(dir, NOW), { campaign: 'Zima 2027', dailyBudget: 60, budgetFrom: '2027-02-01', endDate: '2027-03-31' }, meta('campaign_save'))
  applyChanges(dir, changed.changes, meta('campaign_save'))
  const saved = items(dir, 'campaigns.json').find((c) => c.name === 'Zima 2027')!
  assert.deepEqual(saved.budgets, [{ from: '2027-01-10', daily: 40 }, { from: '2027-02-01', daily: 60 }])
  assert.equal(saved.endDate, '2027-03-31')
  // Budżet „od startu" zastępuje pierwszą pozycję zamiast dokładać drugą.
  const first = planCampaign(loadHub(dir, NOW), { campaign: 'Jesień 2026', dailyBudget: 70, budgetFrom: '2026-10-01' }, meta('campaign_save'))
  assert.deepEqual((first.changes[0] as unknown as { set: { budgets: unknown } }).set.budgets, [{ from: '2026-10-01', daily: 70 }])
  assert.throws(() => planCampaign(loadHub(dir, NOW), { campaign: 'Jesień 2026', delete: true }, meta('c')), /1 leadów i 1 pozycji wydatków/)
  assert.throws(() => planCampaign(loadHub(dir, NOW), { name: 'jesień 2026', startDate: '2027-01-01', dailyBudget: 1 }, meta('c')), /już jest/)
  assert.throws(() => undoEntry(dir, written.journalId), /rekord zmieniony później \(.*budgets/)
  const removal = planCampaign(loadHub(dir, NOW), { campaign: 'Zima 2027', delete: true }, meta('c'))
  const removed = applyChanges(dir, removal.changes, meta('c'))
  assert.equal(items(dir, 'campaigns.json').length, 1)
  undoEntry(dir, removed.journalId, { now: meta('u').now })
  assert.equal(items(dir, 'campaigns.json').length, 2)
})

test('klienci: NIP należy do jednego klienta; grupa — dołączenie przenosi, nieznana nazwa zakłada nową', () => {
  const dir = fixture()
  assert.throws(() => planClient(loadHub(dir, NOW), { client: 'Nowy Klient', nip: '3333333333' }, meta('client_save')), /powstaje razem z pierwszym projektem/)
  assert.throws(() => planClient(loadHub(dir, NOW), { client: 'Piotrek', nip: '1111111111' }, meta('client_save')), /już przypisany klientowi „Łódź Film”/)
  assert.throws(() => planClient(loadHub(dir, NOW), { client: 'Piotrek', nip: '123' }, meta('client_save')), /10 cyfr/)
  const planned = planClient(loadHub(dir, NOW), { client: 'piotrek', nip: '333-333-33-33', legalName: 'PIOTR KOWALSKI FILM', group: 'Grupa Łódź' }, meta('client_save'))
  const written = applyChanges(dir, planned.changes, meta('client_save'))
  assert.deepEqual(items(dir, 'client-details.json').at(-1), { ...items(dir, 'client-details.json').at(-1), id: 'Nip:3333333333', client: 'Piotrek', nip: '3333333333', legalName: 'PIOTR KOWALSKI FILM' })
  assert.deepEqual(items(dir, 'client-groups.json')[0].members, ['lodz film', 'piotrek'])
  const moved = planClient(loadHub(dir, NOW), { client: 'Piotrek', group: 'Freelancerzy' }, meta('client_save'))
  applyChanges(dir, moved.changes, meta('client_save'))
  const groups = items(dir, 'client-groups.json')
  assert.deepEqual(groups.map((g) => [g.name, g.members]), [['Grupa Łódź', ['lodz film']], ['Freelancerzy', ['piotrek']]])
  assert.throws(() => undoEntry(dir, written.journalId), /zmienione później/)
  const left = planClient(loadHub(dir, NOW), { client: 'Piotrek', leaveGroup: true }, meta('client_save'))
  applyChanges(dir, left.changes, meta('client_save'))
  assert.deepEqual(items(dir, 'client-groups.json')[1].members, [])
})

test('sprzęt: pozycja z wiersza faktury, przypięcie do istniejącej, cena z faktur tylko gdy pokrywają sztuki, sprzedaż', () => {
  const dir = fixture()
  const fromLine = planGear(loadHub(dir, NOW), { fromInvoice: { invoice: 'FV/77', line: 0 }, category: 'swiatlo', rentalDayRate: 120 }, meta('gear_save'))
  const written = applyChanges(dir, fromLine.changes, meta('gear_save'))
  const lamp = items(dir, 'equipment.json').at(-1)!
  assert.deepEqual([lamp.name, lamp.purchasePrice, lamp.quantity, lamp.purchaseDate, lamp.category], ['Lampa LED 300W', 2000, 2, '2026-11-20', 'swiatlo'])
  assert.deepEqual((lamp.purchaseInvoices as { ksefNumber: string; line: number; net: number }[]).map((r) => [r.ksefNumber, r.line, r.net]), [['KZ-1', 0, 4000]])
  // Ten sam wiersz drugi raz i druga pozycja o tej samej nazwie to odmowy.
  assert.throws(() => planGear(loadHub(dir, NOW), { fromInvoice: { invoice: 'KZ-1', line: 0 } }, meta('gear_save')), /już przypięty/)
  assert.throws(() => planGear(loadHub(dir, NOW), { name: 'sony a7s iii' }, meta('gear_save')), /już jest w katalogu/)
  // Statyw: zaplecze, bez ceny rentalowej.
  const backstage = planGear(loadHub(dir, NOW), { fromInvoice: { invoice: 'KZ-1', line: 1 }, onSet: false }, meta('gear_save'))
  applyChanges(dir, backstage.changes, meta('gear_save'))
  assert.equal(items(dir, 'equipment.json').at(-1)!.onSet, false)
  // Odpięcie i przypięcie do istniejącej pozycji z przejęciem ceny.
  const unlink = planGear(loadHub(dir, NOW), { item: 'Statyw oświetleniowy', unlinkInvoice: { invoice: 'KZ-1', line: 1 }, quantity: 2 }, meta('gear_save'))
  applyChanges(dir, unlink.changes, meta('gear_save'))
  assert.throws(() => planGear(loadHub(dir, NOW), { item: 'Statyw oświetleniowy', fromInvoice: { invoice: 'KZ-1', line: 1 }, adoptPrice: true }, meta('gear_save')), /pokryją mniej/)
  const link = planGear(loadHub(dir, NOW), { item: 'Statyw oświetleniowy', fromInvoice: { invoice: 'KZ-1', line: 1 }, quantity: 1, adoptPrice: true }, meta('gear_save'))
  applyChanges(dir, link.changes, meta('gear_save'))
  const stand = items(dir, 'equipment.json').at(-1)!
  assert.deepEqual([stand.purchasePrice, stand.quantity, (stand.purchaseInvoices as unknown[]).length], [400, undefined, 1])
  // Sprzedaż wymaga dnia i ceny; cofnięcie sprzedaży zdejmuje oba pola.
  assert.throws(() => planGear(loadHub(dir, NOW), { item: 'eq-a7', soldDate: '2026-12-01' }, meta('gear_save')), /soldDate \+ soldPrice/)
  applyChanges(dir, planGear(loadHub(dir, NOW), { item: 'eq-a7', soldDate: '2026-12-01', soldPrice: 9000 }, meta('gear_save')).changes, meta('gear_save'))
  assert.equal(gearView(loadHub(dir, NOW)).items.some((item) => item.id === 'eq-a7'), false)
  applyChanges(dir, planGear(loadHub(dir, NOW), { item: 'eq-a7', soldDate: '' }, meta('gear_save')).changes, meta('gear_save'))
  const camera = items(dir, 'equipment.json').find((item) => item.id === 'eq-a7')!
  assert.deepEqual([camera.soldDate, camera.soldPrice], [undefined, undefined])
  // Cofnięcie dodania pozycji usuwa ją z pliku (hub usuwa sprzęt naprawdę), a wiersz faktury wraca „do decyzji".
  undoEntry(dir, written.journalId, { now: meta('u').now })
  assert.equal(items(dir, 'equipment.json').some((item) => item.name === 'Lampa LED 300W'), false)
})

const BRIEF = {
  preproduction: { documentationDays: 1 },
  shootDays: [{ crew: [{ role: 'ReżOp', person: 'ja' }, { role: 'Asystent', person: 'Ola Nowak' }] }],
  deliverables: [{ format: 'shorts', qty: 4 }],
}

/** Projekt z wyceną od agenta; `accept` = przyjęcie zlecenia (status won). */
function quoted(dir: string, accept: boolean, projectName = 'Nowa wycena'): string {
  const planned = quotes.planSave(loadHub(dir, NOW), { client: 'Łódź Film', projectName, quotes: [{ brief: BRIEF }] }, NOW)
  addProject(dir, planned.project, { now: NOW })
  if (accept) {
    const hub = loadHub(dir, NOW)
    applyChanges(dir, planProjectUpdate(hub, planned.project.id, { status: 'won' }, meta('project_update')).changes, meta('project_update'))
  }
  return planned.project.id
}

test('Realizacja: pierwsza zmiana zapisuje cały szkic z wyceny, potem zmianę; wiersze z planu dostają „edited”', () => {
  const dir = fixture()
  const id = quoted(dir, true)
  const view = realizationView(loadHub(dir, NOW), id)
  assert.equal(view.mode, 'draft')
  assert.ok(view.rows.every((row) => row.row.startsWith('draft:')))
  const planTotal = view.totals.externalCosts + view.totals.ownWork
  const crewRow = view.rows.find((row) => row.person === 'Ola Nowak')!
  const planned = planRealization(
    loadHub(dir, NOW),
    id,
    [
      { row: crewRow.row, unitCost: 1000 },
      { category: 'dojazd', label: 'Paliwo', amount: 120.5 },
      { person: 'Ola Nowak', role: 'Gafer' },
      { category: 'wynajem', rentalItem: 'Prompter', vendor: 'CamCam', amount: 200 },
    ],
    meta('realization_save')
  )
  assert.deepEqual(planned.changes.map((c) => [c.op, c.file]), [['update', 'projects.json'], ['add', 'rental-items.json']])
  const written = applyChanges(dir, planned.changes, meta('realization_save'))
  const after = realizationView(loadHub(dir, NOW), id)
  assert.equal(after.mode, 'quote')
  assert.equal(after.rows.length, view.rows.length + 3)
  const edited = after.rows.find((row) => row.person === 'Ola Nowak' && row.fromPlan)!
  assert.deepEqual([edited.unitCost, edited.edited], [1000, true])
  // Nowy wiersz ekipy bierze stawkę osoby z bazy.
  assert.equal(after.rows.find((row) => row.person === 'Ola Nowak' && !row.fromPlan)!.unitCost, 900)
  assert.equal(Math.round((after.totals.externalCosts + after.totals.ownWork) * 100) / 100, Math.round((planTotal - crewRow.amount + 1000 + 120.5 + 900 + 200) * 100) / 100)
  const project = findProject(loadHub(dir, NOW), id)
  assert.ok(project.costsFromQuoteAt)
  assert.equal(items(dir, 'rental-items.json')[0].name, 'Prompter')
  // Szkicu już nie ma; „tego nie było" zostawia wiersz, usunięcie jest miękkie.
  assert.throws(() => planRealization(loadHub(dir, NOW), id, [{ row: crewRow.row, unitCost: 1 }], meta('r')), /szkic, którego już nie ma/)
  const fuel = after.rows.find((row) => row.label === 'Paliwo')!
  const second = planRealization(loadHub(dir, NOW), id, [{ row: edited.row, counted: false }, { row: fuel.row, delete: true }], meta('realization_save'))
  applyChanges(dir, second.changes, meta('realization_save'))
  const last = realizationView(loadHub(dir, NOW), id)
  assert.equal(last.rows.some((row) => row.label === 'Paliwo'), false)
  assert.equal(last.rows.find((row) => row.row === edited.row)!.notCounted, true)
  assert.throws(() => undoEntry(dir, written.journalId), /zmienione później/)
})

test('Realizacja: projekt „Wycena” ze szkicem i projekt nieprzyjęty to odmowy; cofnięcie startu przywraca szkic', () => {
  const dir = fixture()
  const id = quoted(dir, false)
  assert.throws(() => planRealization(loadHub(dir, NOW), id, [{ category: 'inne', label: 'x', amount: 1 }], meta('r')), /status „Wycena”/)
  const hub = loadHub(dir, NOW)
  applyChanges(dir, planProjectUpdate(hub, id, { status: 'won' }, meta('project_update')).changes, meta('project_update'))
  assert.throws(() => planRealization(loadHub(dir, NOW), id, [{ category: 'inne', amount: 1 }], meta('r')), /wymaga opisu/)
  assert.throws(() => planRealization(loadHub(dir, NOW), id, [{ category: 'inne', label: 'x', amount: 1, day: '2030-01-01' }], meta('r')), /nie istnieje w Realizacji/)
  const planned = planRealization(loadHub(dir, NOW), id, [{ category: 'inne', label: 'x', amount: 1 }], meta('realization_save'))
  const written = applyChanges(dir, planned.changes, meta('realization_save'))
  assert.equal(realizationView(loadHub(dir, NOW), id).mode, 'quote')
  undoEntry(dir, written.journalId, { now: meta('u').now })
  assert.equal(realizationView(loadHub(dir, NOW), id).mode, 'draft')
  assert.equal(findProject(loadHub(dir, NOW), id).costsFromQuoteAt, undefined)
  // Projekt bez wyceny: wiersz przypięty do dnia z kalendarza zapisuje dni.
  const legacy = planRealization(loadHub(dir, NOW), 'p-1', [{ category: 'catering', label: 'Obiad', amount: 80, day: '2026-11-05' }], meta('realization_save'))
  applyChanges(dir, legacy.changes, meta('realization_save'))
  const saved = findProject(loadHub(dir, NOW), 'p-1')
  assert.equal(saved.gearDays?.length, 1)
  assert.equal(saved.costs?.[0].dayId, saved.gearDays?.[0].id)
  assert.equal(loadHub(dir, NOW).money.get('p-1')?.costs, 80)
})

test('zmiana wyceny: nowa treść i finanse; edytowany PDF wymaga decyzji; nowy wariant; przyjęta wycena to odmowa', () => {
  const dir = fixture()
  const id = quoted(dir, false)
  const cheaper = { ...BRIEF, deliverables: [{ format: 'shorts', qty: 2 }] }
  const first = quotes.planQuoteUpdate(loadHub(dir, NOW), findProject(loadHub(dir, NOW), id), { project: id, brief: cheaper }, NOW)
  assert.ok((first.after.totalNetto ?? 0) < (first.before?.totalNetto ?? 0))
  const written = applyChanges(dir, [first.change], meta('quote_update'))
  const saved = findProject(loadHub(dir, NOW), id)
  assert.equal(Math.round(saved.financials?.sumaNetto ?? 0), first.after.totalNetto)
  assert.equal(loadHub(dir, NOW).money.get(id)?.revenue, saved.financials?.sumaNetto)
  // Szkic PDF z własnymi tekstami: bez decyzji odmowa, „keep" go zostawia, „reset" zeruje.
  const raw = JSON.parse(readFileSync(join(dir, 'projects.json'), 'utf8'))
  const record = raw.items.find((p: { id: string }) => p.id === id)
  record.quote.pdfDraft = { rows: {}, uwagiManualText: 'ręczne uwagi' }
  writeFileSync(join(dir, 'projects.json'), JSON.stringify(raw))
  const project = () => findProject(loadHub(dir, NOW), id)
  assert.throws(() => quotes.planQuoteUpdate(loadHub(dir, NOW), project(), { project: id, brief: BRIEF }, NOW), /PDF tej wyceny był już edytowany/)
  const keep = quotes.planQuoteUpdate(loadHub(dir, NOW), project(), { project: id, brief: BRIEF, pdf: 'keep' }, NOW)
  assert.deepEqual(((keep.change as unknown as { set: { quote: { pdfDraft: unknown } } }).set.quote.pdfDraft as { uwagiManualText: string }).uwagiManualText, 'ręczne uwagi')
  const reset = quotes.planQuoteUpdate(loadHub(dir, NOW), project(), { project: id, brief: BRIEF, pdf: 'reset' }, NOW)
  assert.equal((reset.change as unknown as { set: { quote: { pdfDraft: unknown } } }).set.quote.pdfDraft, null)
  // Nowy wariant nie rusza wybranego ani finansów.
  const variant = quotes.planQuoteUpdate(loadHub(dir, NOW), project(), { project: id, brief: cheaper, addVariant: 'B' }, NOW)
  applyChanges(dir, [variant.change], meta('quote_update'))
  assert.deepEqual([project().quoteVariants?.length, project().quoteLabel, Math.round(project().financials?.sumaNetto ?? 0)], [1, 'A', first.after.totalNetto])
  assert.throws(() => quotes.planQuoteUpdate(loadHub(dir, NOW), project(), { project: id, brief: cheaper, addVariant: 'b' }, NOW), /już jest/)
  const replaceB = quotes.planQuoteUpdate(loadHub(dir, NOW), project(), { project: id, brief: BRIEF, variant: 'B' }, NOW)
  assert.equal(Object.keys((replaceB.change as unknown as { set: object }).set).join(), 'quoteVariants')
  assert.throws(() => undoEntry(dir, written.journalId), /zmienione później/)
  // Kilka wariantów: przyjęcie zlecenia przez agenta to odmowa (wariant wybiera M.J. w hubie).
  assert.throws(() => planProjectUpdate(loadHub(dir, NOW), id, { status: 'won' }, meta('project_update')), /kilka wariantów/)
  const accepted = quoted(dir, true, 'Przyjęta')
  assert.throws(() => quotes.planQuoteUpdate(loadHub(dir, NOW), findProject(loadHub(dir, NOW), accepted), { project: accepted, brief: BRIEF }, NOW), /zamrożoną cenę/)
})

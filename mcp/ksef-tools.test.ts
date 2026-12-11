/**
 * Serwer MCP: faktury sprzedaży z KSeF (docs/PLAN-MCP.md, etap 3). Przegląd i zapis
 * korzystają z `reconcileKsef` — tu sprawdzamy tylko, że zatwierdzone wiersze trafiają
 * do plików tak jak z przycisku „Zastosuj" i że da się je cofnąć.
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ksefCacheFile } from '../lib/ksef-cache'
import { loadHub } from './hub-data'
import { applyChanges, undoEntry } from './hub-write'
import { ksefReview, planKsefApply } from './ksef-tools'

const NOW = new Date('2026-12-11T10:00:00')

const sale = (number: string, ksefNumber: string, buyer: string, nip: string, net: number, issueDate: string) => ({
  ksefNumber,
  invoiceNumber: number,
  direction: 'sale',
  issueDate,
  ksefDate: issueDate,
  counterpartyName: buyer,
  counterpartyNip: nip,
  counterpartyId: `Nip:${nip}`,
  netAmount: net,
  grossAmount: net * 1.23,
  vatAmount: net * 0.23,
  currency: 'PLN',
  invoiceType: 'Vat',
  isCorrection: false,
  details: { dueDate: '2026-12-01', lines: [], correctedKsefNumber: '', correctedNumber: '' },
})

function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hub-mcp-k-'))
  const write = (file: string, items: unknown[]) => writeFileSync(join(dir, file), JSON.stringify({ version: 1, items }))
  const financials = (net: number) => ({ sumaNetto: net, koszty: 0, podatek: 0, zysk: net, marzaPct: 100 })
  write('projects.json', [
    // Zakończony, jeden projekt klienta, bez faktury w hubie → faktura z KSeF pasuje po kliencie i kwocie.
    { id: 'p-1', name: 'Film o firmie', client: 'Łódź Film', status: 'done', date: '2026-11-03', quote: null, financials: financials(5000) },
    // Faktura już w hubie z inną kwotą → poprawka.
    { id: 'p-2', name: 'Targi', client: 'Expo', status: 'done', date: '2026-11-05', quote: null, financials: financials(3000) },
    // Inna nazwa klienta niż na fakturze i inna kwota → faktura zostaje bez projektu.
    { id: 'p-3', name: 'Wywiad', client: 'Piotrek', status: 'won', date: '2026-11-10', quote: null, financials: financials(900) },
  ])
  write('events.json', [
    { id: 'e-1', kind: 'invoice_sent', projectId: 'p-2', start: '2026-11-12', title: 'Faktura 2/11/2026', notes: '', data: { number: '2/11/2026', amountNetto: 2900 }, source: { type: 'manual' }, createdAt: '', updatedAt: '' },
  ])
  mkdirSync(join(dir, 'ksef'))
  writeFileSync(
    join(dir, 'ksef', 'sprzedaz.json'),
    JSON.stringify(
      ksefCacheFile({
        fetchedAt: '2026-12-10T08:00:00.000Z',
        environment: 'prod',
        nip: '9999999999',
        from: '2026-02-01',
        invoices: [
          sale('1/11/2026', 'K-1', 'Łódź Film sp. z o.o.', '1111111111', 5000, '2026-11-10'),
          sale('2/11/2026', 'K-2', 'Expo S.A.', '2222222222', 3000, '2026-11-12'),
          sale('3/11/2026', 'K-3', 'Piotr Nowak Studio', '3333333333', 1200, '2026-11-20'),
        ] as never,
      })
    )
  )
  return dir
}

const items = (dir: string, file: string) => JSON.parse(readFileSync(join(dir, file), 'utf8')).items as Record<string, unknown>[]
const meta = { tool: 'ksef_apply', now: NOW, note: 'przegląd z 11.12' }

test('przegląd: nowa faktura, poprawka kwoty i faktura bez projektu', () => {
  const review = ksefReview(loadHub(fixture(), NOW))
  assert.equal(review.copy.salesInvoices, 3)
  const row = (id: string) => review.projects.find((p) => p.projectId === id)
  assert.match(row('p-1')!.wouldSave.join('|'), /dopisze fakturę 1\/11\/2026 z 2026-11-10 na 5000 zł netto/)
  assert.match(row('p-2')!.wouldSave.join('|'), /amountNetto 2900 → 3000/)
  assert.deepEqual(review.invoicesWithoutProject.map((i) => i.number), ['3/11/2026'])
  assert.equal(review.summary.invoicesWithoutProject, 1)
})

test('zapis zatwierdzonych: faktura z KSeF, poprawka z historią, dane klienta; reszta nietknięta', () => {
  const dir = fixture()
  const planned = planKsefApply(loadHub(dir, NOW), { projects: ['p-1', 'Targi'] }, meta)
  const written = applyChanges(dir, planned.changes, meta)
  const events = items(dir, 'events.json')
  const added = events.find((e) => e.projectId === 'p-1')!
  assert.equal(added.kind, 'invoice_sent')
  assert.equal(added.start, '2026-11-10')
  assert.deepEqual(added.source, { type: 'ksef', ref: 'ksef:K-1', via: 'mcp', tool: 'ksef_apply', note: 'przegląd z 11.12' })
  assert.equal((added.data as Record<string, unknown>).amountNetto, 5000)
  const fixed = events.find((e) => e.id === 'e-1')!
  assert.equal((fixed.data as Record<string, unknown>).amountNetto, 3000)
  assert.equal(((fixed.updatedFrom as Record<string, unknown>[])[0].before as Record<string, unknown>)['data.amountNetto'], 2900)
  assert.ok(fixed.agentRev)
  assert.deepEqual(items(dir, 'client-details.json').map((d) => d.nip).sort(), ['1111111111', '2222222222'])

  // Po zapisie hub jest zgodny z KSeF: drugi raz nie ma czego zapisywać, przychód liczy się z faktur.
  const hub = loadHub(dir, NOW)
  assert.throws(() => planKsefApply(hub, { projects: ['p-1'] }, meta), /już zgodny z KSeF/)
  assert.equal(hub.money.get('p-1')!.invoiced, 5000)
  assert.equal(ksefReview(hub).summary.toSave, 0)

  // Cofnięcie przywraca kwotę i usuwa dopisaną fakturę (miękko).
  undoEntry(dir, written.journalId)
  const back = items(dir, 'events.json')
  assert.equal((back.find((e) => e.id === 'e-1')!.data as Record<string, unknown>).amountNetto, 2900)
  assert.ok(back.find((e) => e.projectId === 'p-1')!.deletedAt)
})

test('faktura bez projektu: przypisanie zapisuje decyzję i fakturę; nieznane numery i projekty odmawiają', () => {
  const dir = fixture()
  const hub = loadHub(dir, NOW)
  assert.throws(() => planKsefApply(hub, { assign: [{ ksefNumber: 'K-404', project: 'p-3' }] }, meta), /nie ma faktury o numerze KSeF K-404/)
  assert.throws(() => planKsefApply(hub, { projects: ['p-3'] }, meta), /nie ma w KSeF faktury do zapisania/)
  assert.throws(() => planKsefApply(hub, {}, meta), /podaj projekty/)

  const planned = planKsefApply(hub, { assign: [{ ksefNumber: 'K-3', project: 'Wywiad' }] }, meta)
  applyChanges(dir, planned.changes, meta)
  assert.deepEqual(
    items(dir, 'ksef-decisions.json').map((d) => [d.id, d.kind, d.projectId]),
    [['assign:K-3', 'assign', 'p-3']]
  )
  const invoice = items(dir, 'events.json').find((e) => e.projectId === 'p-3')!
  assert.equal((invoice.data as Record<string, unknown>).number, '3/11/2026')
  // Kwota faktury (1200) różni się od ceny w hubie (900): zapis nie rozstrzyga, tylko mówi.
  assert.match(planned.hints.join('|'), /różnica 300 zł/)
  assert.equal(ksefReview(loadHub(dir, NOW)).summary.invoicesWithoutProject, 0)
})

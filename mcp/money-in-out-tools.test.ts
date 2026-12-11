/**
 * Serwer MCP: faktury zakupowe z KSeF i wyciąg z banku (docs/PLAN-MCP.md, etap 3).
 * Reguły liczy hub (`purchaseBook`, `matchPayments`, `paymentChanges`); tu sprawdzamy,
 * że decyzje i wpłaty trafiają do plików tak jak z ekranów huba i że da się je cofnąć.
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ksefCacheFile } from '../lib/ksef-cache'
import { loadHub } from './hub-data'
import { applyChanges, undoEntry } from './hub-write'
import { bankReview, importBank, planBankApply, planPurchaseDecisions, purchasesReview } from './money-in-out-tools'

const NOW = new Date('2026-12-11T10:00:00')
const meta = (tool: string, minutes = 0) => ({ tool, now: new Date(NOW.getTime() + minutes * 60000), note: 'test' })

const invoice = (direction: 'sale' | 'purchase', number: string, ksefNumber: string, name: string, nip: string, net: number, issueDate: string, lines: [string, number][] = []) => ({
  ksefNumber,
  invoiceNumber: number,
  direction,
  issueDate,
  ksefDate: issueDate,
  counterpartyName: name,
  counterpartyNip: nip,
  counterpartyId: `Nip:${nip}`,
  netAmount: net,
  grossAmount: Math.round(net * 123) / 100,
  vatAmount: Math.round(net * 23) / 100,
  currency: 'PLN',
  invoiceType: 'Vat',
  isCorrection: false,
  details: {
    dueDate: '2026-11-30',
    lines: lines.map(([lineName, amount]) => ({ name: lineName, unit: 'szt', quantity: 1, unitPriceNet: amount, unitPriceGross: null, amountNet: amount, amountGross: null, vatRate: '23' })),
    correctedKsefNumber: '',
    correctedNumber: '',
  },
})

const CSV = [
  'mBank S.A. Bankowość Detaliczna;',
  '',
  '#Za okres:;',
  '01.11.2026;30.11.2026;',
  '',
  '#Data operacji;#Opis operacji;#Rachunek;#Kategoria;#Kwota;',
  '2026-11-20;"PP/PRZELEW ZEWNĘTRZNY PRZYCHODZĄCY  ŁÓDŹ FILM SP. Z O.O. UL. PRZYKŁADOWA 4 ŁÓDŹ, FV 1/11/2026   10000000000000000000000003  ";"mBiznes konto 0001";"Wpływy - inne";6 150,00 PLN;;',
  '2026-11-25;"PP/PRZELEW ZEWNĘTRZNY PRZYCHODZĄCY  JAN KOWALSKI WARSZAWA, ZA FILM   10000000000000000000000009  ";"mBiznes konto 0001";"Wpływy - inne";1 476,00 PLN;;',
  '2026-11-12;"URZĄD SKARBOWY, PPE         CENTRUM ROZLICZENIOWE     PRZELEW PODATKOWY     10000000000000000000000001  ";"mBiznes konto 0001";"Podatki - inne";-3 000,00 PLN;;',
  '2026-11-10;"ZAKŁAD UBEZPIECZEŃ SPOŁECZNYCH           PRZELEW ZEWNĘTRZNY DO ZUS       10000000000000000000000006  ";"mBiznes konto 0001";"Ubezpieczenia";-1 400,10 PLN;;',
  '',
].join('\r\n')

function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hub-mcp-m-'))
  const write = (file: string, items: unknown[]) => writeFileSync(join(dir, file), JSON.stringify({ version: 1, items }))
  const financials = (net: number) => ({ sumaNetto: net, koszty: 0, podatek: 0, zysk: net, marzaPct: 100 })
  write('projects.json', [
    { id: 'p-1', name: 'Film o firmie', client: 'Łódź Film', status: 'done', date: '2026-11-03', quote: null, financials: financials(5000) },
    { id: 'p-2', name: 'Wywiad', client: 'Piotrek', status: 'won', date: '2026-11-10', quote: null, financials: financials(1200) },
  ])
  const sent = (id: string, projectId: string, number: string, ksefNumber: string, net: number) => ({
    id, kind: 'invoice_sent', projectId, start: '2026-11-10', title: `Faktura ${number}`, notes: '', data: { number, amountNetto: net, ksefNumber }, source: { type: 'ksef', ref: `ksef:${ksefNumber}` }, createdAt: '', updatedAt: '',
  })
  write('events.json', [sent('e-1', 'p-1', '1/11/2026', 'K-1', 5000), sent('e-2', 'p-2', '2/11/2026', 'K-2', 1200)])
  mkdirSync(join(dir, 'ksef'))
  const cache = (invoices: unknown[]) => JSON.stringify(ksefCacheFile({ fetchedAt: '2026-12-10T08:00:00.000Z', environment: 'prod', nip: '9999999999', from: '2026-02-01', invoices: invoices as never }))
  writeFileSync(join(dir, 'ksef', 'sprzedaz.json'), cache([
    invoice('sale', '1/11/2026', 'K-1', 'Łódź Film sp. z o.o.', '1111111111', 5000, '2026-11-10'),
    invoice('sale', '2/11/2026', 'K-2', 'Piotr Nowak Studio', '3333333333', 1200, '2026-11-10'),
  ]))
  writeFileSync(join(dir, 'ksef', 'zakupy.json'), cache([
    invoice('purchase', 'F/100', 'Z-1', 'Stacja Paliw sp. z o.o.', '4444444444', 300, '2026-11-05', [['Benzyna Pb95', 300]]),
    invoice('purchase', 'A/7', 'Z-2', 'Sklep z zabawkami', '5555555555', 80, '2026-11-06', [['Samolot zabawka', 80]]),
    invoice('purchase', 'G/12', 'Z-3', 'Chmura sp. z o.o.', '6666666666', 163, '2026-11-07', [['Poczta firmowa', 63], ['Dysk w chmurze', 100]]),
  ]))
  return dir
}

const items = (dir: string, file: string) => JSON.parse(readFileSync(join(dir, file), 'utf8')).items as Record<string, unknown>[]

test('zakupy: przegląd, kategorie, „nie dotyczy firmy”, VAT i cofnięcie', () => {
  const dir = fixture()
  const before = purchasesReview(loadHub(dir, NOW))
  // Paliwo hub rozpoznaje sam (50% VAT); dwie pozostałe faktury czekają na decyzję.
  assert.equal(before.totals.linesToDecide, 3)
  assert.deepEqual(before.invoices.map((i) => i.number).sort(), ['A/7', 'G/12'])
  const fuel = purchasesReview(loadHub(dir, NOW), { all: true }).invoices.find((i) => i.number === 'F/100')!
  assert.equal(fuel.vatDeductiblePercent, 50)

  const planned = planPurchaseDecisions(
    loadHub(dir, NOW),
    [
      { invoice: 'Z-2', notCompany: true },
      { invoice: 'G/12', line: 0, category: 'subscription' },
      { invoice: 'Z-3', line: 1, category: 'office' },
      { invoice: 'Z-1', vatPercent: 100 },
    ],
    meta('ksef_purchase_decide'),
  )
  const written = applyChanges(dir, planned.changes, meta('ksef_purchase_decide'))
  assert.deepEqual(
    items(dir, 'ksef-decisions.json').map((d) => [d.id, d.kind, d.category ?? d.amount]),
    [['vat:Z-2', 'purchase_vat', 0], ['cat:Z-3:0', 'purchase_category', 'subscription'], ['cat:Z-3:1', 'purchase_category', 'office'], ['vat:Z-1', 'purchase_vat', 100]],
  )
  const after = purchasesReview(loadHub(dir, NOW), { all: true })
  assert.equal(after.totals.linesToDecide, 0)
  assert.equal(after.totals.byBucket['Nie dotyczy firmy'], 80)
  assert.equal(after.totals.byBucket['Biuro'], 100)
  // Koszt firmy: połowa paliwa (150) + 63 + 100; zabawka poza kosztami.
  assert.equal(after.totals.companyCost, 313)
  assert.equal(after.invoices.find((i) => i.number === 'F/100')!.vatDeductiblePercent, 100)

  // Zmiana decyzji = ten sam rekord; „znów dotyczy firmy” usuwa decyzję naprawdę (hub nie zna tu deletedAt).
  const again = planPurchaseDecisions(loadHub(dir, NOW), [{ invoice: 'Z-3', line: 1, category: 'other' }, { invoice: 'Z-2', notCompany: false }], meta('ksef_purchase_decide', 1))
  const second = applyChanges(dir, again.changes, meta('ksef_purchase_decide', 1))
  assert.deepEqual(items(dir, 'ksef-decisions.json').map((d) => d.id), ['cat:Z-3:0', 'cat:Z-3:1', 'vat:Z-1'])
  assert.equal(items(dir, 'ksef-decisions.json')[1].category, 'other')

  // Cofnięcia w odwrotnej kolejności wracają do stanu sprzed decyzji: plik bez rekordów, nie rekordy z deletedAt.
  undoEntry(dir, second.journalId, { now: meta('x', 2).now })
  assert.equal(items(dir, 'ksef-decisions.json').find((d) => d.id === 'vat:Z-2')!.amount, 0)
  undoEntry(dir, written.journalId, { now: meta('x', 3).now })
  assert.deepEqual(items(dir, 'ksef-decisions.json'), [])
  assert.equal(purchasesReview(loadHub(dir, NOW)).totals.linesToDecide, 3)
})

test('zakupy: błędne numery, wiersze i sprzeczne decyzje są odrzucane', () => {
  const hub = loadHub(fixture(), NOW)
  const plan = (input: Parameters<typeof planPurchaseDecisions>[1]) => () => planPurchaseDecisions(hub, input, meta('ksef_purchase_decide'))
  assert.throws(plan([{ invoice: 'Z-404', category: 'office' }]), /nie ma faktury zakupu/)
  assert.throws(plan([{ invoice: 'Z-3', line: 7, category: 'office' }]), /nie ma wiersza 7/)
  assert.throws(plan([{ invoice: 'Z-3', line: 0, notCompany: true }]), /dotyczą całej faktury/)
  assert.throws(plan([{ invoice: 'Z-2', notCompany: true, vatPercent: 50 }]), /0% VAT/)
  assert.throws(plan([{ invoice: 'Z-2' }]), /podaj category/)
  assert.throws(plan([{ invoice: 'Z-2', clear: true }]), /nie ma własnych decyzji/)
  assert.throws(plan([{ invoice: 'Z-2', category: 'office' }, { invoice: 'Z-2', category: 'other' }]), /tego samego/)
})

test('bank: wczytanie pliku, zapłacone faktury, zapis wpłaty i potwierdzenie niepewnej', () => {
  const dir = fixture()
  assert.throws(() => bankReview(loadHub(dir, NOW)), /bank_import/)
  const imported = importBank(dir, { text: CSV, name: 'listopad.csv' }, NOW)
  assert.deepEqual([imported.added, imported.operationsInFile, imported.coveredTo], [4, 4, '2026-11-30'])
  assert.equal(importBank(dir, { text: CSV }, NOW).added, 0)
  assert.throws(() => importBank(dir, { text: 'to nie jest wyciąg' }, NOW), /mBanku/)

  const review = bankReview(loadHub(dir, NOW))
  // Łódź Film: numer faktury w tytule → pewne. Piotrek zapłacił jako „Jan Kowalski”: zgadza się sama kwota → do potwierdzenia.
  assert.deepEqual(review.toSave.map((t) => t.projectId), ['p-1'])
  const uncertain = review.invoices.find((i) => i.number === '2/11/2026')!
  assert.match(uncertain.needsConfirm ?? '', /potwierdź/)
  assert.deepEqual(review.taxTransfers.map((t) => [t.what, t.amount]), [['ryczałt', 3000], ['ZUS', 1400.1]])

  const hub = loadHub(dir, NOW)
  assert.throws(() => planBankApply(hub, { projects: ['p-2'] }, meta('bank_apply')), /nie ma wpłat do zapisania/)
  const written = applyChanges(dir, planBankApply(hub, { allConfident: true }, meta('bank_apply')).changes, meta('bank_apply'))
  const paid = items(dir, 'events.json').find((e) => e.kind === 'invoice_paid')!
  assert.equal(paid.projectId, 'p-1')
  assert.equal(paid.start, '2026-11-20')
  assert.equal((paid.data as Record<string, unknown>).amount, 5000)
  assert.equal((paid.data as Record<string, unknown>).amountGross, 6150)
  assert.equal((paid.source as Record<string, unknown>).type, 'bank')
  assert.equal(loadHub(dir, NOW).money.get('p-1')!.invoices[0].paid, '2026-11-20')
  assert.throws(() => planBankApply(loadHub(dir, NOW), { allConfident: true }, meta('bank_apply', 1)), /podaj projekty/)

  // Potwierdzenie: decyzja + wpłata w projekcie w jednym zapisie.
  const operationId = uncertain.transfers[0].operationId
  const confirm = planBankApply(loadHub(dir, NOW), { confirm: [{ operationId, ksefNumber: 'K-2' }] }, meta('bank_apply', 2))
  const confirmed = applyChanges(dir, confirm.changes, meta('bank_apply', 2))
  assert.deepEqual(items(dir, 'ksef-decisions.json').map((d) => [d.id, d.kind, d.ksefNumber]), [[`bank:${operationId}`, 'bank_assign', 'K-2']])
  assert.equal(items(dir, 'events.json').filter((e) => e.kind === 'invoice_paid' && !e.deletedAt).length, 2)
  assert.match(confirm.hints.join('|'), /W realizacji/)
  assert.equal(bankReview(loadHub(dir, NOW)).summary.projectsWithPaymentsToSave, 0)

  // Cofnięcie potwierdzenia: decyzja znika z pliku, wpłata jest usunięta miękko.
  undoEntry(dir, confirmed.journalId, { now: meta('x', 3).now })
  assert.deepEqual(items(dir, 'ksef-decisions.json'), [])
  assert.equal(items(dir, 'events.json').filter((e) => e.kind === 'invoice_paid' && !e.deletedAt).length, 1)
  undoEntry(dir, written.journalId, { now: meta('x', 4).now })
  assert.equal(loadHub(dir, NOW).money.get('p-1')!.invoices[0].paid, null)
})

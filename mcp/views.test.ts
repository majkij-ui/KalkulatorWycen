/**
 * Serwer MCP, etap 1 (docs/PLAN-MCP.md): odczyt folderu danych i zwarte widoki.
 * Folder testowy powstaje w katalogu tymczasowym — prawdziwych danych nie dotykamy.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadHub } from './hub-data'
import * as views from './views'

const NOW = new Date('2026-12-11T10:00:00')

function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hub-mcp-'))
  const write = (file: string, items: unknown[]) => writeFileSync(join(dir, file), JSON.stringify({ version: 1, items }))
  write('projects.json', [
    { id: 'p-1', name: 'Film o firmie', client: 'Łódź Film', status: 'done', date: '2026-03-10', quote: null, financials: null },
    { id: 'p-2', name: 'Film z targów', client: 'Łódź Film', status: 'quote', date: '2026-11-02', quote: null, financials: null },
    { id: 'p-3', name: 'Reportaż', client: 'Inny Klient', status: 'won', date: '2025-06-01', quote: null, financials: null },
    { id: 'p-4', name: 'Usunięty', client: 'Inny Klient', status: 'done', date: '2026-01-01', deletedAt: '2026-02-01T00:00:00Z' },
    { name: 'bez id — rekord nieczytelny' },
  ])
  write('events.json', [
    { id: 'e-1', kind: 'invoice_sent', projectId: 'p-1', start: '2026-03-20', title: 'Faktura 1/03/2026', data: { number: '1/03/2026', amountNetto: 5000 } },
    { id: 'e-2', kind: 'invoice_paid', projectId: 'p-1', start: '2026-03-25', title: 'Wpłata', data: { number: '1/03/2026', amount: 5000 } },
    { id: 'e-3', kind: 'shoot_day', projectId: 'p-3', start: '2026-12-20', title: 'Zdjęcia' },
    { id: 'e-4', kind: 'lead_in', projectId: 'p-2', start: '2026-11-01', title: 'Zapytanie', data: { name: 'Łódź Film', channel: 'mail' } },
    { id: 'e-5', kind: 'note', projectId: null, start: '2026-12-12', title: 'Usunięta', deletedAt: '2026-12-01T00:00:00Z' },
  ])
  write('finances.json', [{ id: 'fc-1', month: '2026-03', type: 'zus', label: 'ZUS', amount: 1800 }])
  return dir
}

test('loadHub: pomija usunięte i nieczytelne rekordy, brak pliku to pusta kolekcja', () => {
  const hub = loadHub(fixture(), NOW)
  assert.equal(hub.today, '2026-12-11')
  assert.deepEqual(hub.projects.map((p) => p.id), ['p-1', 'p-2', 'p-3'])
  assert.equal(hub.events.length, 4)
  assert.deepEqual(hub.campaigns, [])
  assert.equal(hub.company, null)
  assert.equal(hub.leads.length, 1)
})

test('loadHub: pieniądze projektu z pętli — faktura wygrywa', () => {
  const hub = loadHub(fixture(), NOW)
  const money = hub.money.get('p-1')
  assert.equal(money?.revenue, 5000)
  assert.equal(money?.revenueBasis, 'invoices')
  assert.equal(money?.paid, true)
})

test('niczego nie zapisuje: folder po wszystkich widokach jest identyczny', () => {
  const dir = fixture()
  const snapshot = () => readdirSync(dir).sort().map((f) => `${f}:${statSync(join(dir, f)).mtimeMs}:${readFileSync(join(dir, f), 'utf8').length}`)
  const before = snapshot()
  const hub = loadHub(dir, NOW)
  views.overview(hub)
  views.projects(hub)
  views.project(hub, 'p-1')
  views.report(hub, { kind: 'year', year: 2026 })
  views.clients(hub)
  views.marketing(hub)
  views.calendar(hub)
  views.priceList(hub)
  views.ROW_SETS.forEach((set) => views.rows(hub, set))
  assert.deepEqual(snapshot(), before)
})

test('projects: filtry statusu, klienta (bez polskich znaków) i roku', () => {
  const hub = loadHub(fixture(), NOW)
  assert.equal(views.projects(hub).total, 3)
  assert.deepEqual(views.projects(hub, { client: 'lodz' }).projects.map((p) => p.id), ['p-2', 'p-1'])
  assert.deepEqual(views.projects(hub, { status: 'won' }).projects.map((p) => p.id), ['p-3'])
  assert.deepEqual(views.projects(hub, { year: 2025 }).projects.map((p) => p.id), ['p-3'])
  assert.equal(views.projects(hub, { limit: 1 }).shown, 1)
})

test('project: po id, po fragmencie nazwy, niejednoznaczny i nieistniejący', () => {
  const hub = loadHub(fixture(), NOW)
  const byId = views.project(hub, 'p-1') as { money: { revenue: number }; thread: unknown[] }
  assert.equal(byId.money.revenue, 5000)
  assert.equal(byId.thread.length, 2)
  assert.equal((views.project(hub, 'reportaz') as { id: string }).id, 'p-3')
  assert.equal((views.project(hub, 'film') as { ambiguous: boolean }).ambiguous, true)
  assert.throws(() => views.project(hub, 'nie-ma-takiego'), /hub_projects/)
})

test('project: tylko wybrane części', () => {
  const hub = loadHub(fixture(), NOW)
  const only = views.project(hub, 'p-1', ['money']) as Record<string, unknown>
  assert.ok(only.money)
  assert.equal(only.thread, undefined)
})

test('resolvePeriod: domyślnie bieżący rok, bieżący kwartał, zły indeks to błąd', () => {
  assert.deepEqual(views.resolvePeriod(undefined, '2026-12-11'), { kind: 'year', year: 2026 })
  assert.deepEqual(views.resolvePeriod({ kind: 'quarter' }, '2026-12-11'), { kind: 'quarter', year: 2026, index: 4 })
  assert.deepEqual(views.resolvePeriod({ kind: 'month', year: 2025, index: 2 }, '2026-12-11'), { kind: 'month', year: 2025, index: 2 })
  assert.throws(() => views.resolvePeriod({ kind: 'quarter', index: 9 }, '2026-12-11'), /1–4/)
  assert.throws(() => views.resolvePeriod({ kind: 'quarter', year: 2025 }, '2026-12-11'), /index/)
})

test('report: domyślnie bez bloku JSON, z withJson cały', () => {
  const hub = loadHub(fixture(), NOW)
  const short = views.report(hub, { kind: 'year', year: 2026 })
  const full = views.report(hub, { kind: 'year', year: 2026, withJson: true })
  assert.match(short, /^# Raport okresowy — 2026/)
  assert.ok(!short.includes('## Dane (JSON)'))
  assert.ok(full.includes('## Dane (JSON)'))
  assert.ok(short.length < full.length / 2)
})

test('clients: jeden klient w wyniku zwraca historię projektów', () => {
  const hub = loadHub(fixture(), NOW)
  const all = views.clients(hub)
  assert.equal(all.total, 2)
  const one = views.clients(hub, { client: 'łódź' }) as { history: { projects: { id: string }[] } }
  assert.deepEqual(one.history.projects.map((p) => p.id), ['p-2', 'p-1'])
})

test('calendar: zakres dat i filtr rodzaju; usunięte wydarzenie nie wraca', () => {
  const hub = loadHub(fixture(), NOW)
  const next = views.calendar(hub)
  assert.deepEqual(next.events.map((e) => e.id), ['e-3'])
  assert.equal(views.calendar(hub, { from: '2026-03-01', to: '2026-03-31', kinds: ['invoice_paid'] }).total, 1)
})

test('rows: CSV z nagłówkiem, okres zawęża, przecinek w tekście w cudzysłowie', () => {
  const hub = loadHub(fixture(), NOW)
  const projects = views.rows(hub, 'projects', { kind: 'year', year: 2026 }).split('\n')
  assert.match(projects[0], /^id,date,name,client,status/)
  assert.equal(projects.length, 3)
  const invoices = views.rows(hub, 'invoices').split('\n')
  assert.equal(invoices.length, 2)
  assert.match(invoices[1], /1\/03\/2026,paid/)
  hub.projects[0].name = 'Film, wersja 2'
  assert.match(views.rows(hub, 'projects'), /"Film, wersja 2"/)
})

test('compact: usuwa puste pola, zostawia zero i false', () => {
  assert.deepEqual(views.compact({ a: null, b: '', c: [], d: {}, e: 0, f: false, g: { h: undefined, i: 1 } }), { e: 0, f: false, g: { i: 1 } })
})

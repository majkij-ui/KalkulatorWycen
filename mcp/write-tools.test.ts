/**
 * Serwer MCP, etap 3 (docs/PLAN-MCP.md): zapis wydarzeń, projektów i ekipy,
 * dziennik agenta i cofanie. Folder testowy jest tymczasowy.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadHub } from './hub-data'
import { addProject, applyChanges, readJournal, undoEntry } from './hub-write'
import * as writes from './write-tools'

const NOW = new Date('2026-12-11T10:00:00')
const meta = (tool: string, minutes = 0, note?: string) => ({ tool, now: new Date(NOW.getTime() + minutes * 60000), note })

const QUOTE = {
  version: 2,
  savedAt: '2026-11-01T10:00:00.000Z',
  data: { clientName: 'Łódź Film', projectName: 'Wycena', isDetailedProdukcja: false, dniZdjeciowe: 1 },
  pricingConfig: null,
  marginMultiplier: 1,
  pdfDraft: null,
}

function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hub-mcp-w-'))
  const write = (file: string, items: unknown[]) => writeFileSync(join(dir, file), JSON.stringify({ version: 1, items }))
  write('projects.json', [
    { id: 'p-1', name: 'Film o firmie', client: 'Łódź Film', status: 'won', date: '2026-03-10', quote: null, financials: null, notes: 'stare', dziwnePole: { zostaje: true } },
    { id: 'p-2', name: 'Targi', client: 'Łódź Film', status: 'quote', date: '2026-11-02', quote: null, financials: null },
    { id: 'p-3', name: 'Dwa warianty', client: 'Inny', status: 'quote', date: '2026-11-02', quote: null, financials: null, quoteVariants: [{ id: 'qv-1', label: 'B', snapshot: null, createdAt: '', updatedAt: '' }] },
  ])
  write('events.json', [
    { id: 'e-1', kind: 'invoice_sent', projectId: 'p-1', start: '2026-03-20', title: 'Faktura 1/03/2026', notes: '', data: { number: '1/03/2026', amountNetto: 5000 }, source: { type: 'manual' }, createdAt: '', updatedAt: '' },
    { id: 'e-2', kind: 'lead_in', projectId: null, start: '2026-11-01T09:30', title: 'Zapytanie', notes: '', data: {}, source: { type: 'gmail', ref: 'gmail:abc' }, createdAt: '', updatedAt: '', deletedAt: '2026-11-02T00:00:00Z' },
  ])
  return dir
}

const items = (dir: string, file: string) => JSON.parse(readFileSync(join(dir, file), 'utf8')).items as Record<string, unknown>[]
const save = (dir: string, tool: string, planned: writes.Planned, minutes = 0, note?: string) => applyChanges(dir, planned.changes, { tool, note, now: new Date(NOW.getTime() + minutes * 60000) })

test('wydarzenia: trzy dni zdjęciowe i faktura trafiają do pliku ze znacznikiem agenta', () => {
  const dir = fixture()
  const hub = loadHub(dir, NOW)
  const planned = writes.planEvents(
    hub,
    [
      { kind: 'shoot_day', date: '2026-12-15', endDate: '2026-12-17', project: 'Targi', data: { location: 'Poznań' } },
      { kind: 'invoice_sent', date: '2026-12-11', project: 'p-1', title: 'Faktura 2/12/2026', data: { number: '2/12/2026', amountNetto: 3200, dueDate: '2026-12-25' } },
    ],
    meta('event_add', 0, 'mail z 10.12')
  )
  const before = items(dir, 'events.json')
  const written = save(dir, 'event_add', planned, 0, 'mail z 10.12')
  const after = items(dir, 'events.json')
  assert.deepEqual(after.slice(0, before.length), before)
  assert.equal(after.length, before.length + 2)
  const shoot = after.at(-2) as { start: string; end: string; projectId: string; source: { type: string; note: string } }
  assert.deepEqual([shoot.start, shoot.end, shoot.projectId], ['2026-12-15', '2026-12-17', 'p-2'])
  assert.equal(shoot.source.type, 'mcp')
  assert.equal(shoot.source.note, 'mail z 10.12')
  assert.equal(written.changes.length, 2)
  // Hub liczy pieniądze z nowej faktury swoją pętlą.
  assert.equal(loadHub(dir, NOW).money.get('p-1')?.revenue, 8200)
  assert.equal(readdirSync(join(dir, 'backups')).filter((f) => f.startsWith('mcp-events.')).length, 1)
})

test('wydarzenia: nic po cichu — złe pola, zakres, powtórki', () => {
  const hub = loadHub(fixture(), NOW)
  const bad = (input: writes.EventInput, re: RegExp) => assert.throws(() => writes.planEvents(hub, [input], meta('event_add')), re)
  bad({ kind: 'spotkanie', date: '2026-12-15' }, /nieznany rodzaj/)
  bad({ kind: 'shoot_day', date: '2026-12-15' }, /musi należeć do projektu/)
  bad({ kind: 'marketing', date: '2026-12-15', project: 'p-1' }, /firmowe/)
  bad({ kind: 'shoot_day', date: '15.12.2026', project: 'p-1' }, /YYYY-MM-DD/)
  bad({ kind: 'deadline', date: '2026-12-15', endDate: '2026-12-16', project: 'p-1' }, /jednodniowe/)
  bad({ kind: 'shoot_day', date: '2026-12-15', time: '09:00', project: 'p-1' }, /nie ma godziny/)
  bad({ kind: 'invoice_sent', date: '2026-12-11', project: 'p-1', data: { number: '9/12/2026', amount: 100 } }, /nie ma pola data\.amount\b/)
  bad({ kind: 'invoice_sent', date: '2026-12-11', project: 'p-1', data: { number: '9/12/2026', amountNetto: '100' } }, /nie pasuje/)
  bad({ kind: 'invoice_sent', date: '2026-12-11', project: 'p-1', data: { number: '9/12/2026' } }, /wymaga/)
  bad({ kind: 'invoice_sent', date: '2026-12-11', project: 'p-1', data: { number: '1/03/2026', amountNetto: 5000 } }, /już jest w hubie/)
  bad({ kind: 'lead_in', date: '2026-12-11', ref: 'gmail:abc' }, /usunięte przez użytkownika/)
  bad({ kind: 'gear_purchase', date: '2026-12-11' }, /katalogu sprzętu/)
  bad({ kind: 'shoot_day', date: '2026-12-15', project: 'Łódź' }, /nie ma projektu/)
  assert.throws(
    () => writes.planEvents(hub, [{ kind: 'note', date: '2026-12-15', title: 'x' }, { kind: 'note', date: '2026-12-15', title: 'x' }], meta('event_add')),
    /wydarzenie 2: takie samo/
  )
})

test('wydarzenia: wpłata podpowiada status i ostrzega o braku faktury; statusu nie zmienia', () => {
  const dir = fixture()
  const hub = loadHub(dir, NOW)
  const paid = writes.planEvents(hub, [{ kind: 'invoice_paid', date: '2026-12-11', project: 'p-1', data: { number: '1/03/2026', amount: 6150 } }], meta('event_add'))
  assert.ok(paid.hints.some((h) => h.includes('Zakończony')))
  assert.equal(paid.changes.length, 1)
  const orphan = writes.planEvents(hub, [{ kind: 'invoice_paid', date: '2026-12-11', project: 'p-1', data: { number: '7/07/2026' } }], meta('event_add'))
  assert.ok(orphan.hints.some((h) => h.includes('nie ma faktury 7/07/2026')))
})

test('zmiana i usunięcie wydarzenia: reszta rekordu nietknięta, cofnięcie przywraca', () => {
  const dir = fixture()
  const upd = save(dir, 'event_update', writes.planEventUpdate(loadHub(dir, NOW), { id: 'e-1', date: '2026-03-22', data: { dueDate: '2026-04-05', amountNetto: 5200 } }), 1)
  let e1 = items(dir, 'events.json')[0] as { start: string; data: Record<string, unknown>; title: string; agentRev: string }
  assert.equal(e1.start, '2026-03-22')
  assert.deepEqual(e1.data, { number: '1/03/2026', amountNetto: 5200, dueDate: '2026-04-05' })
  assert.equal(e1.title, 'Faktura 1/03/2026')
  assert.ok(e1.agentRev)

  const del = save(dir, 'event_delete', writes.planEventDelete(loadHub(dir, NOW), ['e-1'], new Date(NOW.getTime() + 120000)), 2)
  assert.equal(loadHub(dir, NOW).events.length, 0)
  assert.throws(() => undoEntry(dir, upd.journalId, { now: new Date(NOW.getTime() + 180000) }), /później usunięty/)
  undoEntry(dir, del.journalId, { now: new Date(NOW.getTime() + 180000) })
  assert.equal(loadHub(dir, NOW).events.length, 1)
  assert.throws(() => undoEntry(dir, del.journalId), /już cofnięty/)
  undoEntry(dir, upd.journalId, { now: new Date(NOW.getTime() + 240000) })
  e1 = items(dir, 'events.json')[0] as typeof e1
  assert.equal(e1.start, '2026-03-20')
  assert.deepEqual(e1.data, { number: '1/03/2026', amountNetto: 5000 })
  assert.equal('deletedAt' in e1, false)
  const journal = writes.journalView(readJournal(dir))
  assert.equal(journal.total, 4)
  assert.equal(journal.entries[0].tool, 'agent_undo')
  assert.equal(writes.journalView(readJournal(dir), { includeUndone: false }).total, 0)
})

test('projekt: zmiana pól nie rusza reszty rekordu; nowy klient jest zgłaszany', () => {
  const dir = fixture()
  const planned = writes.planProjectUpdate(loadHub(dir, NOW), 'Film o firmie', { notes: 'nowe notatki', client: 'Nowa Firma', contact: { email: 'a@b.pl' } }, meta('project_update'))
  assert.ok(planned.hints.some((h) => h.includes('nowy klient')))
  const written = save(dir, 'project_update', planned)
  const p1 = items(dir, 'projects.json')[0] as Record<string, unknown>
  assert.equal(p1.notes, 'nowe notatki')
  assert.equal(p1.client, 'Nowa Firma')
  assert.deepEqual(p1.contact, { name: '', email: 'a@b.pl', phone: '' })
  assert.deepEqual(p1.dziwnePole, { zostaje: true })
  assert.deepEqual(written.changes[0].before, { notes: 'stare', client: 'Łódź Film' })
  assert.deepEqual(written.changes[0].absentBefore, ['contact'])
  undoEntry(dir, written.journalId, { now: new Date(NOW.getTime() + 60000) })
  const back = items(dir, 'projects.json')[0] as Record<string, unknown>
  assert.equal(back.notes, 'stare')
  assert.equal('contact' in back, false)
})

test('projekt: przyjęcie zlecenia dopisuje „Zlecenie potwierdzone"; kilka wariantów zostawia wybór M.J.', () => {
  const dir = fixture()
  const hub = loadHub(dir, NOW)
  const planned = writes.planProjectUpdate(hub, 'p-2', { status: 'won' }, meta('project_update'))
  assert.deepEqual(planned.changes.map((c) => c.file), ['projects.json', 'events.json'])
  save(dir, 'project_update', planned)
  const after = loadHub(dir, NOW)
  assert.equal(after.projects.find((p) => p.id === 'p-2')?.status, 'won')
  assert.equal(after.events.filter((e) => e.kind === 'won' && e.projectId === 'p-2').length, 1)
  // Drugi raz: status już jest, więc nie ma czego zmieniać.
  assert.throws(() => writes.planProjectUpdate(after, 'p-2', { status: 'won' }, meta('project_update')), /żadnej zmiany/)
  assert.throws(() => writes.planProjectUpdate(hub, 'p-3', { status: 'won' }, meta('project_update')), /kilka wariantów/)
  assert.equal(writes.planProjectUpdate(hub, 'p-3', { status: 'lost' }, meta('project_update')).changes.length, 1)
})

test('projekt: przyjęcie zlecenia z wyceną zamraża cenę jak hub', () => {
  const dir = fixture()
  const raw = JSON.parse(readFileSync(join(dir, 'projects.json'), 'utf8'))
  raw.items[1].quote = QUOTE
  writeFileSync(join(dir, 'projects.json'), JSON.stringify(raw))
  const planned = writes.planProjectUpdate(loadHub(dir, NOW), 'p-2', { status: 'won' }, meta('project_update'))
  save(dir, 'project_update', planned)
  const p2 = items(dir, 'projects.json')[1] as { quote: { data: { approvedPrice?: { frozenAt?: string } } }; status: string }
  assert.equal(p2.status, 'won')
  assert.ok(p2.quote.data.approvedPrice, 'zatwierdzona cena zapisana w wycenie')
})

test('nowy projekt bez wyceny i nowa osoba w ekipie', () => {
  const dir = fixture()
  const hub = loadHub(dir, NOW)
  const project = writes.newProject(hub, { name: 'Zapytanie — film produktowy', client: 'Nowy Klient', leadSource: 'polecenie' }, meta('project_add'))
  addProject(dir, project, { tool: 'project_add', now: NOW })
  assert.throws(() => addProject(dir, writes.newProject(hub, { name: 'zapytanie — film produktowy', client: 'nowy klient' }, meta('project_add', 1)), { tool: 'project_add' }), /już istnieje/)
  const saved = loadHub(dir, NOW).projects.find((p) => p.id === project.id) as unknown as { status: string; quote: null; agentSource: { tool: string } }
  assert.deepEqual([saved.status, saved.quote, saved.agentSource.tool], ['quote', null, 'project_add'])

  const person = writes.planCrew(hub, { name: 'Jan Kowalski', roles: ['Gafer'], rate: 1200, phone: '600 100 200' }, meta('crew_save'))
  save(dir, 'crew_save', person)
  const withJan = loadHub(dir, NOW)
  const jan = withJan.crew.find((m) => m.name === 'Jan Kowalski')
  assert.deepEqual([jan?.roleIds, jan?.rate, jan?.contact.phone], [['gafer'], 1200, '600 100 200'])
  assert.throws(() => writes.planCrew(withJan, { name: 'jan kowalski' }, meta('crew_save')), /już jest w ekipie/)
  assert.throws(() => writes.planCrew(withJan, { name: 'Ola', roles: ['Hydraulik'] }, meta('crew_save')), /nie ma roli/)
  save(dir, 'crew_save', writes.planCrew(withJan, { person: 'Jan Kowalski', rate: 1400, email: 'jan@x.pl' }, meta('crew_save', 1)), 1)
  const jan2 = loadHub(dir, NOW).crew.find((m) => m.name === 'Jan Kowalski')
  assert.deepEqual([jan2?.rate, jan2?.contact], [1400, { phone: '600 100 200', email: 'jan@x.pl' }])
})

test('zapis: błąd w jednej zmianie nie zapisuje żadnej; zepsuty plik zatrzymuje', () => {
  const dir = fixture()
  const before = [readFileSync(join(dir, 'projects.json'), 'utf8'), readFileSync(join(dir, 'events.json'), 'utf8')]
  const good = writes.planProjectUpdate(loadHub(dir, NOW), 'p-1', { notes: 'x' }, meta('project_update')).changes
  assert.throws(() => applyChanges(dir, [...good, { op: 'update', file: 'events.json', id: 'nie-ma', set: { title: 'y' }, label: 'brak' }], { tool: 't', now: NOW }), /nie ma rekordu/)
  assert.throws(() => applyChanges(dir, [{ op: 'update', file: 'projects.json', id: 'p-1', set: { status: 'wymyślony' }, label: 'zły status' }], { tool: 't', now: NOW }), /schemat/)
  assert.throws(() => applyChanges(dir, [{ op: 'add', file: 'call-sheets.json', item: { id: 'x' }, label: 'obcy plik' }], { tool: 't', now: NOW }), /nie zapisuje/)
  assert.deepEqual([readFileSync(join(dir, 'projects.json'), 'utf8'), readFileSync(join(dir, 'events.json'), 'utf8')], before)
  assert.deepEqual(readJournal(dir), [])
  writeFileSync(join(dir, 'events.json'), '{"version":1,"items":[')
  assert.throws(() => applyChanges(dir, [{ op: 'update', file: 'events.json', id: 'e-1', set: { title: 'y' }, label: 'e' }], { tool: 't', now: NOW }), /nic nie zapisano/)
  utimesSync(join(dir, 'projects.json'), NOW, NOW)
})

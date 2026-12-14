import assert from 'node:assert/strict'
import { test } from 'node:test'
import { addedByAgent, changeArea, entryAreas, parseAgentJournal, toolLabel } from './agent-journal'

test('dziennik agenta: od najnowszego, zepsute wpisy pominięte, zły plik = pusto', () => {
  const entries = parseAgentJournal({
    version: 1,
    items: [
      { id: 'a', at: '2026-12-10T10:00:00.000Z', tool: 'event_add', changes: [{ file: 'events.json', id: 'e', op: 'add', label: 'Faktura 1/12/2026' }] },
      { at: 'bez id' },
      { id: 'b', at: '2026-12-11T10:00:00.000Z', tool: 'cost_save', changes: 'zepsute' },
    ],
  })
  assert.deepEqual(entries.map((e) => e.id), ['b', 'a'])
  assert.deepEqual(entries[0].changes, [])
  assert.deepEqual(parseAgentJournal(null), [])
  assert.deepEqual(parseAgentJournal({ items: 'x' }), [])
})

test('dziennik agenta: obszary — faktury i wpłaty osobno od kalendarza, Realizacja to koszty', () => {
  assert.equal(changeArea({ tool: 'event_add' }, { file: 'events.json', label: 'Faktura 1/12/2026' }), 'pieniadze')
  assert.equal(changeArea({ tool: 'bank_apply' }, { file: 'events.json', label: 'FV 2/10/2026' }), 'pieniadze')
  assert.equal(changeArea({ tool: 'event_add' }, { file: 'events.json', label: 'Dzień zdjęciowy 2026-12-20' }), 'kalendarz')
  assert.equal(changeArea({ tool: 'realization_save' }, { file: 'projects.json', label: 'Realizacja „X”' }), 'koszty')
  assert.equal(changeArea({ tool: 'quote_update' }, { file: 'projects.json', label: 'wycena' }), 'projekty')
  assert.equal(changeArea({ tool: 'x' }, { file: 'nowy-plik.json', label: '' }), 'inne')
  const [entry] = parseAgentJournal({ items: [{ id: 'a', at: '', tool: 'client_save', changes: [{ file: 'client-details.json', id: '1', op: 'add', label: '' }, { file: 'client-groups.json', id: '2', op: 'update', label: '' }] }] })
  assert.deepEqual(entryAreas(entry), ['klienci'])
  assert.equal(toolLabel('cost_save'), 'Koszty stałe')
  assert.equal(toolLabel('nowe_narzedzie'), 'nowe_narzedzie')
})

test('znacznik agenta: wydarzenia przez source, pozostałe rekordy przez agentSource', () => {
  assert.equal(addedByAgent({ source: { type: 'mcp' } }), true)
  assert.equal(addedByAgent({ agentSource: { type: 'mcp', tool: 'cost_save' } }), true)
  assert.equal(addedByAgent({ source: { type: 'ksef' } }), false)
  assert.equal(addedByAgent({}), false)
  assert.equal(addedByAgent(undefined), false)
})

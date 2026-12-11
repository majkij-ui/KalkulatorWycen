import { test } from 'node:test'
import assert from 'node:assert/strict'
import { adoptExternalProjects } from './project-adopt'
import type { Project } from './project-types'

const p = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: id, ...extra }) as unknown as Project
const DELETED = '2026-12-01T00:00:00.000Z'

test('dobiera nieznane, żywe projekty z pliku; reszta ekranu bez zmian', () => {
  const current = [p('a', { name: 'na ekranie' }), p('b')]
  const out = adoptExternalProjects(current, [p('a', { name: 'stara wersja z pliku' }), p('b'), p('c'), p('d', { deletedAt: DELETED })])
  assert.deepEqual(out.projects.map((x) => x.id), ['a', 'b', 'c'])
  assert.equal(out.projects[0].name, 'na ekranie')
  assert.deepEqual(out.replacedIds, [])
})

test('bez nowości zwraca tę samą tablicę', () => {
  const current = [p('a', { agentRev: 'r1' })]
  assert.equal(adoptExternalProjects(current, [p('a', { agentRev: 'r1', name: 'inna' }), p('x', { deletedAt: DELETED })]).projects, current)
})

test('projekt usunięty w tej sesji (w pliku z deletedAt) nie wraca', () => {
  assert.deepEqual(adoptExternalProjects([], [p('gone', { deletedAt: DELETED })]).projects, [])
})

test('zmiana agenta (inny agentRev) podmienia rekord; zmiana bez znacznika nie', () => {
  const current = [p('a', { name: 'stara' }), p('b', { name: 'moja', agentRev: 'r1' }), p('c', { name: 'moja' })]
  const out = adoptExternalProjects(current, [p('a', { name: 'od agenta', agentRev: 'r1' }), p('b', { name: 'od agenta 2', agentRev: 'r2' }), p('c', { name: 'obca bez znacznika' })])
  assert.deepEqual(out.projects.map((x) => x.name), ['od agenta', 'od agenta 2', 'moja'])
  assert.deepEqual(out.replacedIds, ['a', 'b'])
})

test('projekt z niezapisanymi zmianami czeka; cofnięty przez agenta znika', () => {
  const current = [p('a', { name: 'w edycji' }), p('b')]
  const out = adoptExternalProjects(current, [p('a', { name: 'od agenta', agentRev: 'r1' }), p('b', { agentRev: 'r1', deletedAt: DELETED })], new Set(['a']))
  assert.deepEqual(out.projects.map((x) => x.name), ['w edycji'])
  assert.deepEqual(out.replacedIds, ['b'])
})

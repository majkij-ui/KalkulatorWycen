import { test } from 'node:test'
import assert from 'node:assert/strict'
import { adoptNewProjects } from './project-adopt'
import type { Project } from './project-types'

const p = (id: string, extra: Partial<Project> = {}) => ({ id, name: id, ...extra }) as Project

test('adoptNewProjects: dobiera tylko nieznane, żywe projekty z pliku', () => {
  const current = [p('a', { name: 'na ekranie' }), p('b')]
  const merged = adoptNewProjects(current, [p('a', { name: 'stara wersja z pliku' }), p('b'), p('c'), p('d', { deletedAt: '2026-12-01T00:00:00.000Z' })])
  assert.deepEqual(merged.map((x) => x.id), ['a', 'b', 'c'])
  assert.equal(merged[0].name, 'na ekranie')
})

test('adoptNewProjects: bez nowości zwraca tę samą tablicę', () => {
  const current = [p('a')]
  assert.equal(adoptNewProjects(current, [p('a'), p('x', { deletedAt: '2026-12-01T00:00:00.000Z' })]), current)
})

test('adoptNewProjects: projekt usunięty w tej sesji (w pliku z deletedAt) nie wraca', () => {
  assert.deepEqual(adoptNewProjects([], [p('gone', { deletedAt: '2026-12-11T10:00:00.000Z' })]), [])
})

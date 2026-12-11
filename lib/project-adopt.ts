/**
 * Projekty zapisane w pliku spoza aplikacji (serwer MCP, docs/PLAN-MCP.md).
 *
 * Hub trzyma projekty w pamięci i sam z siebie nie czyta pliku ponownie. Po
 * powrocie do okna dobieramy tylko to, co zrobił agent:
 *  - rekordy, których pamięć nie zna (nowy projekt, nowa wycena),
 *  - rekordy, w których zmienił się znacznik `agentRev` — serwer ustawia go przy
 *    KAŻDEJ swojej zmianie, aplikacja go nie dotyka, więc różnica znaczy „agent
 *    zmienił ten projekt po tym, jak go wczytałem".
 * Reszta ekranu zostaje nietknięta, więc zmiana w drodze do pliku nie może się
 * cofnąć. Projekt z niezapisanymi zmianami wyceny (`busy`) czeka do następnego razu.
 */

import type { Project } from './project-types'

const rev = (project: Project): unknown => (project as { agentRev?: unknown }).agentRev

export interface AdoptResult {
  /** Ta sama tablica, gdy nic się nie zmieniło. */
  projects: Project[]
  /** Projekty podmienione albo zdjęte z ekranu — ich dokumenty wyceny trzeba zbudować od nowa. */
  replacedIds: string[]
}

export function adoptExternalProjects(current: Project[], fromFile: Project[], busy: ReadonlySet<string> = new Set()): AdoptResult {
  const fileById = new Map(fromFile.map((p) => [p.id, p]))
  const known = new Set(current.map((p) => p.id))
  const replacedIds: string[] = []
  const kept: Project[] = []
  for (const project of current) {
    const file = fileById.get(project.id)
    if (!file || busy.has(project.id) || rev(file) === undefined || rev(file) === rev(project)) {
      kept.push(project)
      continue
    }
    replacedIds.push(project.id)
    // Agent cofnął swój zapis (miękkie usunięcie) — projekt znika z ekranu.
    if (!file.deletedAt) kept.push(file)
  }
  const fresh = fromFile.filter((p) => !p.deletedAt && !known.has(p.id))
  if (fresh.length === 0 && replacedIds.length === 0) return { projects: current, replacedIds }
  return { projects: [...kept, ...fresh], replacedIds }
}

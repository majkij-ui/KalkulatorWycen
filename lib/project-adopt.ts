/**
 * Projekty dopisane do pliku spoza aplikacji (serwer MCP: `quote_save`).
 *
 * Hub trzyma projekty w pamięci i sam z siebie nie czyta pliku ponownie. Po
 * powrocie do okna dobieramy WYŁĄCZNIE rekordy, których pamięć nie zna — nic,
 * co jest na ekranie, nie jest podmieniane, więc zmiana w drodze do pliku nie
 * może się cofnąć (docs/PLAN-MCP.md, etap 2). Zmiany istniejących rekordów
 * spoza aplikacji to etap 3.
 */

import type { Project } from './project-types'

/**
 * Lista z pamięci plus nieznane, nieusunięte projekty z pliku (na końcu, w
 * kolejności pliku). Gdy nie ma nic nowego, zwraca TĘ SAMĄ tablicę.
 */
export function adoptNewProjects(current: Project[], fromFile: Project[]): Project[] {
  const known = new Set(current.map((p) => p.id))
  const fresh = fromFile.filter((p) => !p.deletedAt && !known.has(p.id))
  return fresh.length === 0 ? current : [...current, ...fresh]
}

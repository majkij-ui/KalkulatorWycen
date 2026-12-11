/**
 * Zapis do danych huba z serwera MCP (docs/PLAN-MCP.md, etap 2).
 *
 * Na razie JEDNA operacja: dopisanie NOWEGO projektu do `projects.json`. Tylko
 * dopisanie jest bezpieczne przy otwartym hubie już dziś: każdy zapis aplikacji
 * to „odczytaj plik → zmień → zapisz" (`v3-store.ts`), więc rekord, którego hub
 * nie zna, przeżywa jego zapisy. Zmiana ISTNIEJĄCEGO rekordu czeka na etap 3
 * (hub trzyma projekty w pamięci i nadpisałby ją swoją kopią).
 *
 * Bezpieczniki:
 *  - plik, którego nie da się odczytać, zatrzymuje zapis (nigdy „pusta kolekcja"
 *    — to skasowałoby wszystkie projekty),
 *  - rekord musi przejść schemat aplikacji BEZ cichych poprawek (jak `npm run data -- apply`),
 *  - kopia do `backups/` przed zapisem; bez kopii nie ma zapisu,
 *  - zapis przez plik tymczasowy i zmianę nazwy (hub nie zobaczy połowy pliku),
 *  - jeśli plik zmienił się między odczytem a zapisem (hub właśnie zapisał),
 *    cała operacja zaczyna się od nowa na świeżej zawartości.
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { clientKey } from '../lib/clients'
import { projectSchema, type Project } from '../lib/project-types'

const PROJECTS_FILE = 'projects.json'

/** Znacznik rekordu zapisanego przez agenta — po nim hub pokaże „dodane przez agenta". */
export interface AgentSource {
  type: 'mcp'
  tool: string
  at: string
  note?: string
}

/** Rekord musi przejść schemat i wrócić z niego identyczny (żadne `.catch` nic nie podmieniło). */
export function strictProject(project: Project): Project {
  const parsed = projectSchema.safeParse(project)
  if (!parsed.success) {
    throw new Error(`projekt nie przechodzi schematu: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`)
  }
  const input = JSON.parse(JSON.stringify(project)) as Record<string, unknown>
  const output = JSON.parse(JSON.stringify(parsed.data)) as Record<string, unknown>
  for (const key of Object.keys(input)) {
    if (!isDeepStrictEqual(input[key], output[key])) throw new Error(`schemat poprawiłby pole „${key}" projektu — nic nie zapisano`)
  }
  return parsed.data
}

function readFile(dir: string): { version: number; items: Record<string, unknown>[]; mtimeMs: number } {
  const path = join(dir, PROJECTS_FILE)
  if (!existsSync(path)) throw new Error(`brak ${PROJECTS_FILE} w ${dir} — otwórz hub przynajmniej raz`)
  const mtimeMs = statSync(path).mtimeMs
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    throw new Error(`${PROJECTS_FILE} jest w trakcie zapisu albo uszkodzony — nic nie zapisano, spróbuj ponownie za chwilę`)
  }
  const file = raw as { version?: unknown; items?: unknown }
  if (!Array.isArray(file.items)) throw new Error(`${PROJECTS_FILE}: nieznany format (brak „items") — nic nie zapisano`)
  return { version: typeof file.version === 'number' ? file.version : 1, items: file.items as Record<string, unknown>[], mtimeMs }
}

export interface AddProjectResult {
  backup: string
  total: number
}

/**
 * Dopisuje nowy projekt. Odmawia, gdy id już istnieje albo gdy żywy projekt o
 * tej samej nazwie i kliencie już jest (ochrona przed powtórzonym wywołaniem).
 */
export function addProject(dir: string, project: Project, options: { allowSameName?: boolean; attempts?: number } = {}): AddProjectResult {
  const record = strictProject(project)
  const path = join(dir, PROJECTS_FILE)
  const attempts = options.attempts ?? 4
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const file = readFile(dir)
    if (file.items.some((item) => item?.id === record.id)) throw new Error(`projekt ${record.id} już istnieje`)
    const twin = file.items.find(
      (item) => !item?.deletedAt && clientKey(String(item?.name ?? '')) === clientKey(record.name) && clientKey(String(item?.client ?? '')) === clientKey(record.client)
    )
    if (twin && !options.allowSameName) {
      throw new Error(`projekt „${record.name}" dla klienta „${record.client}" już istnieje (id ${String(twin.id)}) — zmień nazwę albo podaj allowSameName`)
    }

    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const backupDir = join(dir, 'backups')
    mkdirSync(backupDir, { recursive: true })
    const backup = join(backupDir, `projects.${stamp}.json`)
    copyFileSync(path, backup)
    if (!existsSync(backup)) throw new Error('nie udało się zrobić kopii projects.json — nic nie zapisano')

    const tmp = join(dir, `.${PROJECTS_FILE}.mcp.tmp`)
    writeFileSync(tmp, JSON.stringify({ version: file.version, items: [...file.items, record] }, null, 2))
    // Hub zapisał plik w międzyczasie — nasza kopia jest nieaktualna, zaczynamy od nowa.
    if (statSync(path).mtimeMs !== file.mtimeMs) {
      rmSync(tmp, { force: true })
      continue
    }
    renameSync(tmp, path)
    return { backup, total: file.items.length + 1 }
  }
  throw new Error('hub zapisuje projects.json bez przerwy — nic nie zapisano, spróbuj ponownie za chwilę')
}

/** Czy projekt jest w pliku (kontrola po zapisie). */
export function hasProject(dir: string, id: string): boolean {
  try {
    return readFile(dir).items.some((item) => item?.id === id)
  } catch {
    return false
  }
}

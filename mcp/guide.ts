/**
 * Przewodnik agenta w dwóch warstwach. `GUIDE.md` dzieli się na sekcje `## …`:
 * sekcja poprzedzona `<!-- topic: klucz -->` jest tematem czytanym na żądanie
 * (`hub_guide` z `topic`), pozostałe tworzą rdzeń wysyłany każdemu klientowi jako
 * instrukcje serwera. Dzięki temu procedury (KSeF, bank, Realizacja…) nie zajmują
 * kontekstu w rozmowach, które ich nie potrzebują.
 */

export interface GuideTopic {
  key: string
  title: string
  text: string
}

export interface Guide {
  /** Rdzeń + spis tematów — instrukcje serwera. */
  core: string
  topics: GuideTopic[]
  /** Bez klucza: rdzeń; `all`: wszystko; klucz: jeden temat. Nieznany klucz = błąd z listą. */
  read: (topic?: string) => string
}

const MARK = /^<!--\s*topic:\s*([a-z0-9-]+)\s*-->\s*$/

export function splitGuide(markdown: string): Guide {
  const core: string[] = []
  const topics: GuideTopic[] = []
  let pending: string | null = null
  let current: { key: string | null; lines: string[] } = { key: null, lines: [] }
  const flush = () => {
    const text = current.lines.join('\n').trim()
    if (!text) return
    if (current.key) topics.push({ key: current.key, title: (current.lines[0] ?? '').replace(/^##\s*/, '').trim(), text })
    else core.push(text)
  }
  for (const line of markdown.split('\n')) {
    const mark = MARK.exec(line)
    if (mark) {
      pending = mark[1]
      continue
    }
    if (line.startsWith('## ')) {
      flush()
      current = { key: pending, lines: [line] }
      pending = null
      continue
    }
    current.lines.push(line)
  }
  flush()

  const index = topics.length
    ? `## Procedury na żądanie\n\nPrzed pierwszym użyciem narzędzi z danego obszaru wywołaj \`hub_guide\` z \`topic\`:\n\n${topics.map((t) => `- \`${t.key}\` — ${t.title}`).join('\n')}`
    : ''
  const coreText = [...core, index].filter(Boolean).join('\n\n')
  return {
    core: coreText,
    topics,
    read(topic) {
      if (!topic) return coreText
      if (topic === 'all') return [...core, ...topics.map((t) => t.text)].join('\n\n')
      const found = topics.find((t) => t.key === topic.trim().toLowerCase())
      if (!found) throw new Error(`nie ma tematu „${topic}”. Tematy: ${topics.map((t) => t.key).join(', ')}`)
      return found.text
    },
  }
}

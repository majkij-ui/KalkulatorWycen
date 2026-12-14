'use client'

/**
 * „Zapisy agenta" — dziennik tego, co agent AI (serwer MCP) dopisał albo zmienił
 * w hubie. Tylko odczyt: to bezpiecznik do sprawdzenia, skąd wziął się wpis.
 * Cofnięcie robi agent w rozmowie (podaje się mu numer wpisu), bo to serwer
 * pilnuje, żeby nie nadpisać późniejszych zmian.
 */

import { useCallback, useMemo, useState } from 'react'
import { ChevronRight, Sparkles, Undo2 } from 'lucide-react'
import {
  AGENT_JOURNAL_FILE,
  JOURNAL_AREA_LABELS,
  changeVerb,
  entryAreas,
  parseAgentJournal,
  toolLabel,
  type AgentJournalEntry,
  type JournalArea,
} from '@/lib/agent-journal'
import { readJsonFile } from '@/lib/storage'
import { useReloadOnReturn } from '@/lib/use-reload-on-return'
import { mono } from '@/components/calendar/calendar-bits'

const PAGE = 30

function stamp(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const two = (n: number) => String(n).padStart(2, '0')
  return `${two(date.getDate())}.${two(date.getMonth() + 1)}.${date.getFullYear()} ${two(date.getHours())}:${two(date.getMinutes())}`
}

function EntryRow({ entry }: { entry: AgentJournalEntry }) {
  const [open, setOpen] = useState(false)
  const undone = !!entry.undoneAt
  const first = entry.changes[0]?.label ?? ''
  const more = entry.changes.length - 1
  return (
    <li className="py-2 text-xs">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-start gap-2 rounded text-left outline-none focus-visible:ring-2 focus-visible:ring-white/50"
      >
        <ChevronRight className={`mt-0.5 size-3.5 shrink-0 text-zinc-600 transition-transform ${open ? 'rotate-90' : ''}`} aria-hidden />
        <span className="w-28 shrink-0 text-zinc-600" style={mono}>
          {stamp(entry.at)}
        </span>
        <span className={`min-w-0 flex-1 ${undone ? 'text-zinc-500 line-through decoration-zinc-600' : 'text-zinc-300'}`}>
          <span className="font-medium">{toolLabel(entry.tool)}</span>
          {first && <span className="text-zinc-500"> · {first}</span>}
          {more > 0 && <span className="text-zinc-600"> +{more}</span>}
        </span>
        {undone && (
          <span className="flex shrink-0 items-center gap-1 text-[11px] text-zinc-500">
            <Undo2 className="size-3" aria-hidden />
            cofnięte
          </span>
        )}
      </button>
      {open && (
        <div className="ml-[22px] mt-1.5 space-y-1 border-l border-white/5 pl-3 text-zinc-400">
          {entry.note && <p className="text-zinc-500">Notatka agenta: {entry.note}</p>}
          <ul className="space-y-0.5">
            {entry.changes.map((change, index) => (
              <li key={`${change.file}-${change.id}-${index}`}>
                <span className="text-zinc-600">{changeVerb(change.op)}:</span> {change.label || change.id}
                {change.op === 'update' && change.after && (
                  <span className="text-zinc-600"> ({Object.keys(change.after).join(', ')})</span>
                )}
              </li>
            ))}
          </ul>
          <p className="text-zinc-600">
            Numer wpisu: <span style={mono}>{entry.id}</span>
            {undone ? ` · cofnięty ${stamp(entry.undoneAt!)}` : ' — żeby cofnąć, podaj go agentowi („cofnij wpis …”).'}
          </p>
        </div>
      )}
    </li>
  )
}

export function AgentJournalPanel() {
  const [entries, setEntries] = useState<AgentJournalEntry[]>([])
  const [show, setShow] = useState(false)
  const [area, setArea] = useState<JournalArea | 'all'>('all')
  const [limit, setLimit] = useState(PAGE)

  const reload = useCallback(async () => {
    setEntries(parseAgentJournal(await readJsonFile<unknown>(AGENT_JOURNAL_FILE)))
  }, [])
  useReloadOnReturn(reload)

  // Samo cofnięcie nie jest osobną pozycją: widać je jako „cofnięte" przy wpisie, którego dotyczy.
  const own = useMemo(() => entries.filter((entry) => !entry.undoes), [entries])
  const areas = useMemo(() => {
    const present = new Set<JournalArea>()
    for (const entry of own) for (const a of entryAreas(entry)) present.add(a)
    return (Object.keys(JOURNAL_AREA_LABELS) as JournalArea[]).filter((a) => present.has(a))
  }, [own])
  const shown = useMemo(() => (area === 'all' ? own : own.filter((entry) => entryAreas(entry).includes(area))), [own, area])

  if (own.length === 0) return null

  return (
    <section className="mt-8" aria-label="Zapisy agenta">
      <button
        type="button"
        onClick={() => setShow((v) => !v)}
        aria-expanded={show}
        className="flex items-center gap-1 text-xs font-bold uppercase tracking-widest text-zinc-500 outline-none hover:text-zinc-300 focus-visible:underline"
      >
        <ChevronRight className={`size-3.5 transition-transform ${show ? 'rotate-90' : ''}`} />
        <Sparkles className="size-3.5" aria-hidden />
        Zapisy agenta <span className="text-zinc-600">({own.length})</span>
      </button>
      {show && (
        <div className="mt-2">
          <p className="mb-2 max-w-xl text-xs text-zinc-500">
            Wszystko, co agent AI dopisał albo zmienił w hubie przez rozmowę. Wpisy dodane przez agenta mają na ekranach
            znaczek <Sparkles className="inline size-3 align-[-1px]" aria-label="iskierka" />.
          </p>
          {areas.length > 1 && (
            <div className="mb-2 flex flex-wrap gap-1.5">
              {(['all', ...areas] as const).map((key) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => {
                    setArea(key)
                    setLimit(PAGE)
                  }}
                  aria-pressed={area === key}
                  className={`rounded-md border px-2 py-1 text-[11px] outline-none focus-visible:ring-2 focus-visible:ring-white/50 ${
                    area === key ? 'border-white/20 bg-white/10 text-zinc-100' : 'border-white/5 text-zinc-500 hover:text-zinc-300'
                  }`}
                >
                  {key === 'all' ? 'Wszystko' : JOURNAL_AREA_LABELS[key]}
                </button>
              ))}
            </div>
          )}
          <ul className="divide-y divide-white/[0.04] rounded-xl border border-white/5 bg-zinc-900/30 px-3">
            {shown.slice(0, limit).map((entry) => (
              <EntryRow key={entry.id} entry={entry} />
            ))}
          </ul>
          {shown.length > limit && (
            <button
              type="button"
              onClick={() => setLimit((n) => n + PAGE)}
              className="mt-2 text-xs text-zinc-500 outline-none hover:text-zinc-300 focus-visible:underline"
            >
              Pokaż starsze ({shown.length - limit})
            </button>
          )}
        </div>
      )}
    </section>
  )
}

/**
 * Serwer MCP huba (docs/PLAN-MCP.md) — etap 1: odczyt (`hub_*`); etap 2: wyceny
 * (`quote_*`); etap 3: zapis wydarzeń, projektów i ekipy z dziennikiem i cofaniem.
 *
 *   npm run mcp                      # stdio, dane „NonoiseMedia Hub"
 *   HUB_DIR=/inny/folder npm run mcp # inny folder danych (testy, kopia)
 *
 * Ten plik to sam transport i lista narzędzi. Dane czyta `hub-data.ts`, odpowiedzi
 * składa `views.ts` — oba nie wiedzą nic o MCP, więc ten sam zestaw narzędzi da
 * się kiedyś wystawić przez HTTP (telefon, inny agent).
 *
 * Folder danych jest wczytywany przy każdym wywołaniu: agent zawsze widzi to, co
 * hub zapisał przed chwilą. Każdy zapis idzie przez `hub-write.ts` (ścisły schemat, kopia,
 * dziennik agenta) i zmienia pojedyncze rekordy, więc działa przy otwartej aplikacji.
 * Na stdout idzie wyłącznie protokół — komunikaty diagnostyczne tylko na stderr.
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { CLIENT_SORTS } from '../lib/client-stats'
import { PROJECT_STATUSES } from '../lib/project-types'
import { HUB_DIR, loadHub, type HubData } from './hub-data'
import { addProject, applyChanges, hasProject, readJournal, undoEntry, WRITABLE } from './hub-write'
import { quoteBriefSchema, quoteBriefShape, type QuoteBrief } from './quote-brief'
import * as ksef from './ksef-tools'
import * as money from './money-in-out-tools'
import * as quotes from './quote-tools'
import * as realization from './realization-tools'
import * as tabs from './tab-tools'
import * as views from './views'
import { splitGuide } from './guide'
import * as setup from './setup-tools'
import * as writes from './write-tools'

const dir = process.env.HUB_DIR || HUB_DIR
const guide = splitGuide(readFileSync(new URL('./GUIDE.md', import.meta.url), 'utf8'))

const server = new McpServer({ name: 'nonoise-hub', version: '0.7.0' }, { instructions: guide.core })

const periodShape = {
  kind: z.enum(['year', 'half', 'quarter', 'month']).optional().describe('Rodzaj okresu; domyślnie rok.'),
  year: z.number().int().optional().describe('Rok, np. 2026; domyślnie bieżący.'),
  index: z.number().int().optional().describe('Półrocze 1–2, kwartał 1–4 albo miesiąc 1–12 (dla roku pomiń).'),
}
const period = z.object(periodShape).optional().describe('Okres; pominięty = cała historia.')

type Result = { content: { type: 'text'; text: string }[]; isError?: boolean }

/** Wspólna obsługa: świeże dane, tekst albo zwarty JSON, błąd jako czytelna wiadomość dla agenta. */
function answer(build: (hub: HubData) => unknown): Result {
  try {
    const out = build(loadHub(dir))
    return { content: [{ type: 'text', text: typeof out === 'string' ? out : JSON.stringify(out) }] }
  } catch (error) {
    return { content: [{ type: 'text', text: `Błąd: ${error instanceof Error ? error.message : String(error)}` }], isError: true }
  }
}

const readOnly = { readOnlyHint: true, openWorldHint: false }

server.registerTool(
  'hub_guide',
  {
    description: `Przewodnik po hubie. Bez topic: zasady, słownik i lista tematów. Z topic: procedura krok po kroku — przeczytaj ją PRZED pierwszym użyciem narzędzi z danego obszaru. Tematy: ${guide.topics.map((t) => `${t.key} (${t.title})`).join('; ')}.`,
    inputSchema: { topic: z.string().optional().describe('Klucz tematu albo „all” = cały przewodnik.') },
    annotations: readOnly,
  },
  async ({ topic }) => {
    try {
      return { content: [{ type: 'text', text: guide.read(topic) }] }
    } catch (error) {
      return { content: [{ type: 'text', text: `Błąd: ${error instanceof Error ? error.message : String(error)}` }], isError: true }
    }
  }
)

server.registerTool(
  'hub_overview',
  { description: 'Stan firmy na dziś: liczba projektów wg statusu, wynik bieżącego roku, otwarte wyceny, projekty w realizacji, nieopłacone faktury i wydarzenia na najbliższe 3 tygodnie. Dobry pierwszy krok.', annotations: readOnly },
  async () => answer((hub) => views.overview(hub))
)

server.registerTool(
  'hub_projects',
  {
    description: 'Lista projektów (najnowsze pierwsze) z przychodem i marżą. Filtry: status, klient, rok daty księgowej, tekst w nazwie albo kliencie. Zwraca id do hub_project.',
    inputSchema: {
      status: z.enum(PROJECT_STATUSES).optional().describe('quote = Wycena, won = W realizacji, done = Zakończony, lost = Nieprzyjęta.'),
      client: z.string().optional().describe('Fragment nazwy klienta (bez znaczenia wielkość liter i polskie znaki).'),
      year: z.number().int().optional(),
      search: z.string().optional().describe('Tekst w nazwie projektu albo klienta.'),
      limit: z.number().int().optional().describe('Domyślnie 50, najwyżej 200.'),
    },
    annotations: readOnly,
  },
  async (arg) => answer((hub) => views.projects(hub, arg))
)

server.registerTool(
  'hub_project',
  {
    description: 'Jeden projekt: nagłówek i wybrane części — money (pętla pieniędzy, faktury), quote (wycena z kalkulatora: fazy i pozycje), pdf (wiersze PDF: tytuły, opisy, ceny dla klienta), thread (wydarzenia wątku), costs (koszty z Realizacji). Podaj id albo fragment nazwy.',
    inputSchema: {
      project: z.string().describe('Id projektu (z hub_projects) albo fragment nazwy.'),
      parts: z.array(z.enum(views.PROJECT_PARTS)).optional().describe('Które części zwrócić; domyślnie wszystkie. Proś tylko o potrzebne.'),
    },
    annotations: readOnly,
  },
  async ({ project, parts }) => answer((hub) => views.project(hub, project, parts))
)

server.registerTool(
  'hub_report',
  {
    description: 'Raport okresu jako Markdown (ten sam, co Finanse → Raport): projekty, obie warstwy marży, koszty firmy, płatności, klienci, marketing, sprzęt, ekipa, porównanie z poprzednim okresem i „Do wyjaśnienia". Tabele bez bloku JSON; dla roku ok. 30 kB.',
    inputSchema: { ...periodShape, withJson: z.boolean().optional().describe('Dołącz pełny blok JSON raportu (dużo większa odpowiedź); domyślnie nie.') },
    annotations: readOnly,
  },
  async (arg) => answer((hub) => views.report(hub, arg))
)

server.registerTool(
  'hub_clients',
  {
    description: 'Klienci (i grupy klientów) z liczbą zleceń, przychodem i zyskiem. Z „client" pasującym do jednego klienta zwraca też jego historię: statystyki i wszystkie projekty.',
    inputSchema: {
      client: z.string().optional().describe('Fragment nazwy klienta.'),
      period,
      sort: z.enum(CLIENT_SORTS).optional().describe('przychod (domyślnie), zysk, ostatnio, liczba.'),
      limit: z.number().int().optional().describe('Domyślnie 40.'),
    },
    annotations: readOnly,
  },
  async (arg) => answer((hub) => views.clients(hub, arg))
)

server.registerTool(
  'hub_marketing',
  {
    description: 'Marketing: kampanie (budżety, wydatek, kliknięcia, leady, koszt leada, zlecenia, ROAS), pochodzenie zleceń i ostatnie leady z identyfikatorami kliknięć (do zestawienia z Google Ads / GA4).',
    inputSchema: { period, leads: z.number().int().optional().describe('Ile leadów pokazać (domyślnie 30, 0 = bez listy, najwyżej 300).') },
    annotations: readOnly,
  },
  async (arg) => answer((hub) => views.marketing(hub, arg))
)

server.registerTool(
  'hub_calendar',
  {
    description: 'Wydarzenia kalendarza między datami (domyślnie od dziś na 60 dni): dni zdjęciowe, terminy, faktury, leady, notatki. Filtr po rodzaju i projekcie.',
    inputSchema: {
      from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('YYYY-MM-DD'),
      to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('YYYY-MM-DD, włącznie'),
      kinds: z.array(z.string()).optional().describe('Np. ["shoot_day","deadline"]; lista rodzajów jest w odpowiedzi.'),
      projectId: z.string().optional(),
      limit: z.number().int().optional().describe('Domyślnie 100.'),
    },
    annotations: readOnly,
  },
  async (arg) => answer((hub) => views.calendar(hub, arg))
)

server.registerTool(
  'hub_price_list',
  { description: 'Domyślny cennik nowych wycen, role ekipy (stawka dla klienta i koszt), ludzie ze stawkami, zestawy sprzętu i katalog sprzętu ze stawkami dziennymi.', annotations: readOnly },
  async () => answer((hub) => views.priceList(hub))
)

server.registerTool(
  'hub_rows',
  {
    description: 'Surowsze wiersze jako CSV do własnej analizy: projects (pieniądze każdego projektu), invoices, leads, fixed_costs, events. Używaj, gdy gotowe wskaźniki nie wystarczą; zawęź okresem.',
    inputSchema: { set: z.enum(views.ROW_SETS), period },
    annotations: readOnly,
  },
  async ({ set, period: p }) => answer((hub) => views.rows(hub, set, p))
)

// ── Wyceny (etap 2) ──────────────────────────────────────────────────────────

const brief = z.object(quoteBriefShape).strict().describe('Brief wyceny: co jest w zleceniu. Stawki bierze serwer z bazy huba (role, ludzie, katalog sprzętu, cennik).')
/**
 * Zapis przyjmuje brief w tym samym formacie co podgląd, ale bez powtarzania jego
 * schematu (≈6,5 kB na narzędzie): agent i tak najpierw woła `quote_preview`.
 * Treść sprawdza ten sam `quoteBriefSchema`, błąd wraca z nazwą pola.
 */
const savedBrief = z.record(z.unknown()).describe('Brief w formacie pola brief z quote_preview — najlepiej ten sam, który dał zaakceptowany podgląd.')
function parseBrief(raw: unknown, where: string): QuoteBrief {
  const parsed = quoteBriefSchema.safeParse(raw)
  if (parsed.success) return parsed.data
  const issues = parsed.error.issues.slice(0, 6).map((issue) => `${issue.path.join('.') || '(brief)'}: ${issue.message}`)
  throw new Error(`${where}: brief nie pasuje do formatu z quote_preview — ${issues.join('; ')}`)
}
const quoteHead = {
  client: z.string().min(1).describe('Klient — dla stałego klienta DOKŁADNIE ta pisownia, co w hubie (hub_clients).'),
  projectName: z.string().min(1).describe('Nazwa projektu, np. „Meshnex — targi (wywiady + shorty)”.'),
}

server.registerTool(
  'quote_similar',
  {
    description: 'Podobne zlecenia z historii jako punkt wyjścia wyceny: ten sam klient (albo jego grupa), wspólne słowa, liczba dni zdjęciowych, cena w pobliżu. Karty: ekipa, materiały, marża, suma PDF, przychód, koszty. Wywołaj PRZED quote_preview.',
    inputSchema: {
      client: z.string().optional(),
      text: z.string().optional().describe('Słowa opisujące zlecenie: typ, temat, np. „targi wywiady shorty”.'),
      shootDays: z.number().int().optional(),
      price: z.number().optional().describe('Orientacyjna cena netto w zł.'),
      limit: z.number().int().optional().describe('Domyślnie 8.'),
    },
    annotations: readOnly,
  },
  async (arg) => answer((hub) => quotes.similar(hub, arg))
)

server.registerTool(
  'quote_preview',
  {
    description: 'Podgląd wyceny BEZ ZAPISU: z briefu liczy to, co policzyłby kalkulator huba — pozycje i fazy, sumę netto, plan kosztów, własną pracę, marżę i zysk. Iteruj tutaj, aż wycena będzie dobra; dopiero potem quote_save. Nazwy ról, osób, sprzętu i formatów: hub_price_list.',
    inputSchema: { ...quoteHead, brief },
    annotations: readOnly,
  },
  async (arg) => answer((hub) => quotes.preview(hub, arg))
)

server.registerTool(
  'quote_save',
  {
    description: 'ZAPISUJE nowy projekt w hubie ze statusem „Wycena”: jedna wycena albo 2–3 warianty (np. tańszy i droższy; pierwszy jest wybrany). Tylko dopisuje nowy rekord — niczego istniejącego nie zmienia; robi kopię zapasową i oznacza projekt jako dodany przez agenta. Wywołuj dopiero, gdy użytkownik zobaczył podgląd i chce zapisu.',
    inputSchema: {
      ...quoteHead,
      quotes: z.array(z.object({ label: z.string().max(30).optional().describe('Nazwa wariantu, np. „A”, „2 dni”.'), brief: savedBrief }).strict()).min(1).max(3),
      contact: z.object({ name: z.string().optional(), email: z.string().optional(), phone: z.string().optional() }).strict().optional(),
      leadSource: z.string().optional().describe('Pochodzenie: np. google_ads, powracajacy, polecenie, networking.'),
      notes: z.string().max(6000).optional().describe('Notatki projektu: streszczenie briefu i ustaleń.'),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Data księgowa; domyślnie dziś.'),
      sourceNote: z.string().max(300).optional().describe('Skąd wycena, np. „mail klienta z 10.12 + uwagi M.J.”.'),
      allowSameName: z.boolean().optional().describe('Pozwól zapisać mimo istniejącego projektu o tej samej nazwie i kliencie.'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  async ({ allowSameName, ...input }) =>
    answer((hub) => {
      const planned = quotes.planSave(hub, { ...input, quotes: input.quotes.map((q, i) => ({ label: q.label, brief: parseBrief(q.brief, `wariant ${i + 1}`) })) })
      const written = addProject(dir, planned.project, { allowSameName })
      return views.compact({
        saved: hasProject(dir, planned.project.id),
        projectId: planned.project.id,
        name: planned.project.name,
        client: planned.project.client,
        status: 'Wycena',
        variants: planned.variants.map((v) => ({ label: v.label, totalNetto: v.figures.totalNetto, plan: v.figures.plan })),
        notes: planned.notes,
        journalId: written.journalId,
        whereToLook: 'Hub → Projekty. Projekt pojawi się po powrocie do okna huba (starsza wersja aplikacji: po jej ponownym uruchomieniu).',
      })
    })
)

// ── Zapis (etap 3) ───────────────────────────────────────────────────────────

const writing = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
const noteField = z.string().max(300).optional().describe('Skąd te dane, np. „mail klienta z 10.12”, „wyciąg mBank 11/2026” — trafia do dziennika agenta.')
const dateField = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
const SEE = 'Zmiana pojawi się w hubie po powrocie do jego okna.'

/** Wspólny koniec narzędzi zapisu: zapis, wpis dziennika, zwarta odpowiedź. */
function commit(tool: string, note: string | undefined, plan: (hub: HubData, meta: writes.PlanMeta) => writes.Planned): Result {
  return answer((hub) => {
    const now = new Date()
    const planned = plan(hub, { tool, now, note })
    const written = applyChanges(dir, planned.changes, { tool, note, now })
    return views.compact({ saved: true, journalId: written.journalId, records: planned.summary, hints: planned.hints, whereToLook: SEE })
  })
}

const eventShape = {
  kind: z.string().describe('Rodzaj: lead_in, reply_sent, quote_sent, follow_up, won, lost, prep_day, shoot_day, post_day, deadline, invoice_sent, invoice_paid, extra_sale, marketing, note.'),
  date: dateField.describe('Dzień wydarzenia (dla faktury: data wystawienia, dla wpłaty: dzień przelewu).'),
  endDate: dateField.optional().describe('Ostatni dzień włącznie — tylko prep_day, shoot_day, post_day, marketing, note.'),
  time: z.string().regex(/^\d{2}:\d{2}$/).optional().describe('Godzina HH:mm — tylko lead_in, reply_sent, follow_up.'),
  project: z.string().optional().describe('Projekt: id albo nazwa. Wymagany poza lead_in, note (opcjonalny) i marketing (bez projektu).'),
  title: z.string().max(200).optional(),
  notes: z.string().max(4000).optional(),
  data: z
    .record(z.unknown())
    .optional()
    .describe(
      'Pola rodzaju. lead_in: channel, summary, quality (fake|good|very_good), campaignId, origin, contactName, email, phone. quote_sent: amountNetto, quoteVersion. lost: reason. prep_day/shoot_day: location. post_day: hours. deadline: what. invoice_sent: number, amountNetto (zł netto), dueDate, opcjonalnie issueDate, ksefNumber, currency, amountEur, fxRate, fxDate. invoice_paid: number (paruje z fakturą), amount. extra_sale: what, amountNetto, number, category, phase (before|on_set|after). marketing: campaign, spend.'
    ),
  ref: z.string().max(200).optional().describe('Stały identyfikator źródła (np. id wiadomości Gmail, id operacji bankowej) — chroni przed drugim zapisem tego samego.'),
  allowDuplicate: z.boolean().optional(),
}

server.registerTool(
  'event_add',
  {
    description: 'ZAPISUJE wydarzenia na osi czasu (do 30 naraz): dni zdjęciowe i terminy w kalendarzu, leady, wysłane wyceny, faktury, wpłaty, dosprzedaż, notatki. Kwoty tylko z twardych danych (faktura, wyciąg, mail) — nigdy z domysłu. Odmawia powtórki tej samej faktury lub wydarzenia. Statusu projektu nie zmienia (podpowie w hints).',
    inputSchema: { events: z.array(z.object(eventShape).strict()).min(1).max(30), note: noteField },
    annotations: writing,
  },
  async ({ events, note }) => commit('event_add', note, (hub, meta) => writes.planEvents(hub, events, meta))
)

server.registerTool(
  'event_update',
  {
    description: 'ZMIENIA istniejące wydarzenie (id z hub_project → thread albo hub_calendar): datę, godzinę, projekt, tytuł, notatki, pola data (scalane; null usuwa pole). Wartości sprzed zmiany zostają w dzienniku.',
    inputSchema: {
      id: z.string().min(1),
      date: dateField.optional(),
      endDate: dateField.nullable().optional(),
      time: z.string().regex(/^\d{2}:\d{2}$/).nullable().optional(),
      project: z.string().nullable().optional(),
      title: z.string().max(200).optional(),
      notes: z.string().max(4000).optional(),
      data: z.record(z.unknown()).optional(),
      note: noteField,
    },
    annotations: writing,
  },
  async ({ note, ...patch }) => commit('event_update', note, (hub) => writes.planEventUpdate(hub, patch))
)

server.registerTool(
  'event_delete',
  {
    description: 'USUWA wydarzenia (miękko: znikają z widoków, da się je przywrócić przez agent_undo albo w hubie). Tylko na wyraźną prośbę użytkownika.',
    inputSchema: { ids: z.array(z.string().min(1)).min(1).max(30), note: noteField },
    annotations: { ...writing, destructiveHint: true },
  },
  async ({ ids, note }) => commit('event_delete', note, (hub, meta) => writes.planEventDelete(hub, ids, meta.now))
)

const projectFields = {
  name: z.string().max(200).optional(),
  client: z.string().max(200).optional().describe('Dla stałego klienta DOKŁADNIE ta pisownia, co w hubie (hub_clients).'),
  status: z.enum(PROJECT_STATUSES).optional().describe('quote = Wycena, won = W realizacji, done = Zakończony, lost = Nieprzyjęta.'),
  date: dateField.optional().describe('Data księgowa — po niej projekt trafia do kwartału i roku.'),
  notes: z.string().max(6000).optional(),
  leadSource: z.string().optional().describe('Pochodzenie: google_ads, powracajacy, polecenie, networking, inne.'),
  contact: z.object({ name: z.string().optional(), email: z.string().optional(), phone: z.string().optional() }).strict().optional(),
}

server.registerTool(
  'project_add',
  {
    description: 'ZAPISUJE nowy projekt bez wyceny (np. nowy klient albo zapytanie, do którego wycena powstanie później). Z wyceną od razu — użyj quote_save. Nowy klient powstaje przez samo wpisanie jego nazwy.',
    inputSchema: { ...projectFields, name: z.string().min(1).max(200), client: z.string().min(1).max(200), allowSameName: z.boolean().optional(), note: noteField },
    annotations: writing,
  },
  async ({ allowSameName, note, ...fields }) =>
    answer((hub) => {
      const now = new Date()
      const project = writes.newProject(hub, fields, { tool: 'project_add', now, note })
      const written = addProject(dir, project, { allowSameName, tool: 'project_add', note, now })
      return views.compact({ saved: hasProject(dir, project.id), projectId: project.id, name: project.name, client: project.client, journalId: written.journalId, whereToLook: SEE })
    })
)

server.registerTool(
  'project_update',
  {
    description: 'ZMIENIA pola projektu: nazwę, klienta, status, datę księgową, notatki, pochodzenie, kontakt. Zmiana statusu działa jak w hubie: przyjęcie zlecenia (W realizacji / Zakończony) zamraża zatwierdzoną cenę i dopisuje „Zlecenie potwierdzone”. Wyceny i kosztów nie zmienia.',
    inputSchema: { project: z.string().min(1).describe('Id albo nazwa projektu.'), set: z.object(projectFields).strict(), note: noteField },
    annotations: writing,
  },
  async ({ project, set, note }) => commit('project_update', note, (hub, meta) => writes.planProjectUpdate(hub, project, set, meta))
)

server.registerTool(
  'crew_save',
  {
    description: 'ZAPISUJE osobę w Ekipie: nową (podaj name) albo zmianę istniejącej (podaj person). Role i stawki: nazwy ról z hub_price_list. Stawka = ile ta osoba bierze za dzień ode mnie (zł netto).',
    inputSchema: {
      person: z.string().optional().describe('Istniejąca osoba: id albo imię i nazwisko. Pominięte = nowa osoba.'),
      name: z.string().max(120).optional(),
      roles: z.array(z.string()).max(12).optional(),
      rate: z.number().finite().nonnegative().optional(),
      roleRates: z.array(z.object({ role: z.string(), rate: z.number().finite().nonnegative(), note: z.string().optional() }).strict()).max(12).optional(),
      phone: z.string().max(60).optional(),
      email: z.string().max(120).optional(),
      city: z.string().max(80).optional(),
      notes: z.string().max(2000).optional(),
      note: noteField,
    },
    annotations: writing,
  },
  async ({ note, ...input }) => commit('crew_save', note, (hub, meta) => writes.planCrew(hub, input, meta))
)

server.registerTool(
  'agent_journal',
  {
    description: 'Dziennik zapisów agenta: co, kiedy i skąd zostało dodane lub zmienione przez MCP (najnowsze pierwsze). Użyj, gdy użytkownik pyta „co dodał agent” albo coś się nie zgadza.',
    inputSchema: {
      limit: z.number().int().optional().describe('Domyślnie 20.'),
      since: dateField.optional().describe('Tylko wpisy od tego dnia.'),
      file: z.string().optional().describe(`Tylko zapisy w tym pliku: ${Object.keys(WRITABLE).join(', ')}.`),
      includeUndone: z.boolean().optional().describe('false = bez cofniętych wpisów i samych cofnięć.'),
    },
    annotations: readOnly,
  },
  async (arg) => answer(() => writes.journalView(readJournal(dir), arg))
)

server.registerTool(
  'agent_undo',
  {
    description: 'COFA jeden wpis dziennika (id z agent_journal): dodane rekordy są miękko usuwane, zmienione pola wracają do poprzednich wartości. Odmawia, jeśli te pola zmieniono później — niczyjej pracy nie nadpisuje.',
    inputSchema: { journalId: z.string().min(1), note: noteField },
    annotations: { ...writing, destructiveHint: true },
  },
  async ({ journalId, note }) =>
    answer(() => {
      const written = undoEntry(dir, journalId, { note })
      return views.compact({ undone: journalId, journalId: written.journalId, records: written.changes.map((c) => c.label), whereToLook: SEE })
    })
)

// ── Pozostałe zakładki (etap 3b) ─────────────────────────────────────────────

const monthField = z.string().regex(/^\d{4}-\d{2}$/)
const dayOrEmpty = z.string().regex(/^(\d{4}-\d{2}-\d{2})?$/)
const money0 = z.number().finite().nonnegative()

server.registerTool(
  'quote_update',
  {
    description: 'ZMIENIA zapisaną wycenę projektu o statusie „Wycena”: zastępuje wybrany (albo wskazany) wariant nową wyceną z pełnego briefu, albo dopisuje ją jako nowy wariant (addVariant). Brief podaj w całości — to nowa treść, nie łatka. Gdy PDF był już edytowany, wymaga decyzji użytkownika (pdf: keep | reset). Najpierw pokaż użytkownikowi różnicę (quote_preview).',
    inputSchema: {
      project: z.string().describe('Projekt: id albo nazwa.'),
      variant: z.string().max(30).optional().describe('Wariant do zastąpienia (nazwa); domyślnie wybrany.'),
      addVariant: z.string().max(30).optional().describe('Zamiast zastępować: nazwa NOWEGO wariantu.'),
      brief: savedBrief,
      pdf: z.enum(['keep', 'reset']).optional().describe('Tylko gdy PDF był edytowany: keep = PDF i cena dla klienta zostają, reset = PDF od nowa z kalkulatora.'),
      note: noteField,
    },
    annotations: writing,
  },
  async ({ note, ...input }) =>
    answer((hub) => {
      const now = new Date()
      const planned = quotes.planQuoteUpdate(hub, writes.findProject(hub, input.project), { ...input, brief: parseBrief(input.brief, 'quote_update') }, now)
      const written = applyChanges(dir, [planned.change], { tool: 'quote_update', note, now })
      return views.compact({
        saved: true,
        journalId: written.journalId,
        projectId: planned.projectId,
        variant: planned.variant,
        before: planned.before,
        after: { totalNetto: planned.after.totalNetto, plan: planned.after.plan },
        notes: planned.notes,
        whereToLook: SEE,
      })
    })
)

server.registerTool(
  'hub_realization',
  {
    description: 'Realizacja projektu: dni i wiersze kosztów rzeczywistych w układzie zakładki (ekipa, wynajem, dojazd…), z id wierszy do zmiany. Mówi też, czy Realizacja jest jeszcze szkicem z wyceny, czy zapisana.',
    inputSchema: { project: z.string().describe('Projekt: id albo nazwa.') },
    annotations: readOnly,
  },
  async ({ project }) => answer((hub) => views.compact(realization.realizationView(hub, project)))
)

server.registerTool(
  'realization_save',
  {
    description: 'ZAPISUJE zmiany kosztów Realizacji projektu (status W realizacji / Zakończony): zmiana wiersza (row), nowy wiersz (bez row), usunięcie (delete). Pierwsza zmiana w szkicu zapisuje cały plan z wyceny jako wiersze — od tej chwili Finanse liczą koszty z Realizacji. Kwoty netto w zł.',
    inputSchema: {
      project: z.string(),
      changes: z
        .array(
          z
            .object({
              row: z.string().optional().describe('Wiersz z hub_realization (także draft:…). Pominięty = nowy wiersz.'),
              delete: z.boolean().optional(),
              category: z.string().optional().describe('ekipa, wynajem, dojazd, catering, nocleg, sprzet, preprodukcja, postprodukcja, inne.'),
              label: z.string().max(200).optional(),
              amount: money0.optional().describe('Kwota wiersza jedną liczbą.'),
              unitCost: money0.optional(),
              quantity: money0.optional(),
              person: z.string().max(120).optional().describe('Osoba z Ekipy (stawka i rola z bazy) albo dowolny tekst.'),
              role: z.string().max(120).optional(),
              day: z.string().optional().describe('Dzień: id albo data YYYY-MM-DD; pusty tekst = koszt całego projektu.'),
              counted: z.boolean().optional().describe('false = „tego nie było”.'),
              ownWork: z.boolean().optional().describe('true = moja praca (nie koszt).'),
              vendor: z.string().max(120).optional(),
              rentalDays: z.number().finite().positive().optional(),
              rentalItem: z.string().max(120).optional().describe('Wynajmowana pozycja (słownik; nieznana zostanie dopisana).'),
            })
            .strict()
        )
        .min(1)
        .max(40),
      note: noteField,
    },
    annotations: writing,
  },
  async ({ note, project, changes }) => commit('realization_save', note, (hub, meta) => realization.planRealization(hub, project, changes, meta))
)

server.registerTool(
  'hub_subscriptions',
  {
    description: 'Subskrypcje i stałe opłaty (Finanse): rata w zł, cykl, daty i ręczne poprawki miesięcy. Ręczne koszty stałe są w hub_rows (zestaw fixed_costs).',
    inputSchema: {},
    annotations: readOnly,
  },
  async () => answer((hub) => views.compact(tabs.subscriptionsView(hub)))
)

server.registerTool(
  'cost_save',
  {
    description: 'ZAPISUJE koszty stałe firmy (Finanse): nową pozycję za miesiąc albo zakres miesięcy, zmianę lub usunięcie istniejącej (id z hub_rows). Z polem subscription pozycja jest poprawką raty subskrypcji za ten miesiąc; z polem campaign — wydatkiem kampanii z panelu (z kliknięciami i wyświetleniami). Odmawia, gdy miesiąc policzyłby ten sam koszt drugi raz.',
    inputSchema: {
      costs: z
        .array(
          z
            .object({
              id: z.string().optional().describe('Istniejąca pozycja — zmiana albo usunięcie.'),
              delete: z.boolean().optional(),
              month: monthField.optional(),
              monthTo: monthField.optional().describe('Ostatni miesiąc zakresu (ta sama pozycja co miesiąc).'),
              category: z.string().optional().describe('zus, marketing, software, bank, office, telecom, insurance, gear, other.'),
              amount: z.number().finite().optional().describe('Kwota za miesiąc, zł netto.'),
              label: z.string().max(200).optional(),
              paidFrom: z.string().max(60).optional().describe('Rachunek spoza wczytanych wyciągów, np. „ERSTE”.'),
              subscription: z.string().optional().describe('Subskrypcja (id albo nazwa): poprawka jej raty; 0 = miesiąc pominięty.'),
              campaign: z.string().optional().describe('Kampania (id albo nazwa): wydatek z panelu za miesiąc.'),
              clicks: money0.optional(),
              impressions: money0.optional(),
              allowDouble: z.boolean().optional(),
            })
            .strict()
        )
        .min(1)
        .max(40),
      note: noteField,
    },
    annotations: writing,
  },
  async ({ note, costs }) => commit('cost_save', note, (hub, meta) => tabs.planFixedCosts(hub, costs, meta))
)

server.registerTool(
  'subscription_save',
  {
    description: 'ZAPISUJE subskrypcję / stałą opłatę: nową (name, amount, startDate) albo zmianę istniejącej (subscription). Nowa cena wymaga decyzji użytkownika (priceFrom: now | all). Koniec opłaty to endDate, nie usunięcie.',
    inputSchema: {
      subscription: z.string().optional().describe('Istniejąca: id albo nazwa. Pominięte = nowa.'),
      delete: z.boolean().optional(),
      name: z.string().max(120).optional(),
      category: z.string().optional().describe('software, bank, office, telecom, insurance, zus, marketing, gear, other.'),
      amount: money0.optional().describe('Kwota jednej raty w walucie.'),
      currency: z.enum(['PLN', 'EUR', 'USD']).optional(),
      rate: z.number().finite().positive().optional().describe('Kurs: zł za 1 EUR / USD.'),
      cadence: z.enum(['monthly', 'yearly', 'custom']).optional(),
      everyMonths: z.number().int().min(1).max(120).optional(),
      startDate: dateField.optional().describe('Dzień pierwszej raty.'),
      endDate: dayOrEmpty.optional().describe('Ostatni dzień, w którym rata może wpaść; pusty tekst = znów trwa.'),
      notes: z.string().max(2000).optional(),
      priceFrom: z.enum(['now', 'all']).optional(),
      note: noteField,
    },
    annotations: writing,
  },
  async ({ note, ...input }) => commit('subscription_save', note, (hub, meta) => tabs.planSubscription(hub, input, meta))
)

server.registerTool(
  'campaign_save',
  {
    description: 'ZAPISUJE kampanię reklamową (Marketing): nową (name, startDate, dailyBudget) albo zmianę istniejącej — daty, nazwa, notatki, nowy budżet dzienny od dnia. Wydatki z panelu zapisuje cost_save (pole campaign), leady przypina event_add / event_update (data.campaignId).',
    inputSchema: {
      campaign: z.string().optional().describe('Istniejąca: id albo nazwa. Pominięte = nowa.'),
      delete: z.boolean().optional().describe('Tylko kampania bez leadów i wydatków.'),
      name: z.string().max(160).optional(),
      platform: z.string().max(40).optional().describe('google_ads, meta_ads, inne.'),
      startDate: dateField.optional(),
      endDate: dayOrEmpty.optional().describe('Ostatni dzień emisji włącznie; pusty tekst = trwa.'),
      dailyBudget: money0.optional(),
      budgetFrom: dateField.optional().describe('Od kiedy nowy budżet; domyślnie dziś.'),
      notes: z.string().max(4000).optional(),
      note: noteField,
    },
    annotations: writing,
  },
  async ({ note, ...input }) => commit('campaign_save', note, (hub, meta) => tabs.planCampaign(hub, input, meta))
)

server.registerTool(
  'client_save',
  {
    description: 'ZAPISUJE dane klienta: NIP i nazwę z faktury (żeby faktury z KSeF trafiały do właściwego klienta) oraz przynależność do grupy klientów. Klient musi już istnieć (ma projekt); nowy klient powstaje z pierwszym projektem.',
    inputSchema: {
      client: z.string().describe('Nazwa wyświetlana klienta (jak w hub_clients).'),
      nip: z.string().max(20).optional(),
      legalName: z.string().max(240).optional(),
      group: z.string().max(120).optional().describe('Grupa: id albo nazwa; nieznana nazwa = nowa grupa.'),
      leaveGroup: z.boolean().optional(),
      note: noteField,
    },
    annotations: writing,
  },
  async ({ note, ...input }) => commit('client_save', note, (hub, meta) => tabs.planClient(hub, input, meta))
)

server.registerTool(
  'client_rename',
  {
    description: 'ZMIENIA nazwę klienta albo SCALA kilku klientów w jednego („Scal nazwy”): przepisuje pole klient w ich projektach; grupa klientów i dane z faktur idą za nową nazwą. Scalanie różnych nazw tylko po potwierdzeniu użytkownika, że to ta sama firma.',
    inputSchema: {
      clients: z.array(z.string()).min(1).max(10).describe('Nazwy z hub_clients: jedna = zmiana nazwy, kilka = scalenie.'),
      newName: z.string().min(1).max(160),
      note: noteField,
    },
    annotations: writing,
  },
  async ({ note, ...input }) => commit('client_rename', note, (hub, meta) => setup.planClientRename(hub, input, meta))
)

server.registerTool(
  'crew_role_save',
  {
    description: 'ZAPISUJE rolę ekipy (Ekipa → Role): nową (name + clientRate) albo zmianę istniejącej (role). Stawki za dzień w zł netto; działają w nowych wycenach.',
    inputSchema: {
      role: z.string().optional().describe('Istniejąca rola: id albo nazwa z hub_price_list. Pominięte = nowa.'),
      name: z.string().max(80).optional(),
      clientRate: z.number().finite().nonnegative().optional().describe('Stawka dla klienta.'),
      costRate: z.number().finite().nonnegative().nullable().optional().describe('Mój koszt, gdy nie wiadomo, kto pojedzie; null = jak stawka klienta.'),
      group: z.string().max(40).optional().describe('ekipa, obsada albo post.'),
      retired: z.boolean().optional().describe('true = wycofaj z list wyboru, false = przywróć.'),
      note: noteField,
    },
    annotations: writing,
  },
  async ({ note, ...input }) => commit('crew_role_save', note, (hub, meta) => setup.planCrewRole(hub, input, meta))
)

server.registerTool(
  'gear_kit_save',
  {
    description: 'ZAPISUJE zestaw sprzętu (skrót do wyceny: sprzęt + ekipa jednym wyborem): nowy (name), zmiana (kit) albo usunięcie (delete). items i crew podaj w całości — zastępują poprzednie listy.',
    inputSchema: {
      kit: z.string().optional().describe('Istniejący zestaw: id albo nazwa. Pominięte = nowy.'),
      name: z.string().max(120).optional(),
      items: z.array(z.object({ item: z.string(), qty: z.number().int().min(1).max(50).optional() }).strict()).max(60).optional().describe('Sprzęt z katalogu (id albo nazwa).'),
      crew: z.array(z.object({ role: z.string(), person: z.string().optional(), qty: z.number().int().min(1).max(20).optional() }).strict()).max(20).optional(),
      delete: z.boolean().optional(),
      note: noteField,
    },
    annotations: writing,
  },
  async ({ note, ...input }) => commit('gear_kit_save', note, (hub, meta) => setup.planGearKit(hub, input, meta))
)

server.registerTool(
  'company_save',
  {
    description: 'ZAPISUJE ustawienia firmy: ceny domyślnego cennika (prices), próg i okres rozkładania zakupów sprzętu w Finansach, nazwę i dane kontaktowe. Zmiana rozkładania sprzętu przelicza Finanse wszystkich lat — tylko na wyraźną prośbę.',
    inputSchema: {
      prices: z.array(z.object({ key: z.string().describe('Klucz z hub_price_list → pricing; nowy format: „Format: nazwa”.'), value: z.number().finite().nonnegative() }).strict()).max(40).optional(),
      gearSpreadThresholdPln: z.number().finite().nonnegative().optional().describe('Zakup od tej kwoty (zł netto) jest rozkładany.'),
      gearSpreadMonths: z.number().int().min(1).max(120).optional(),
      name: z.string().max(160).optional(),
      contact: z.object({ person: z.string().optional(), email: z.string().optional(), phone: z.string().optional(), website: z.string().optional(), address: z.string().optional(), taxId: z.string().optional() }).strict().optional(),
      note: noteField,
    },
    annotations: writing,
  },
  async ({ note, ...input }) => commit('company_save', note, (hub, meta) => setup.planCompany(hub, input, meta))
)

const invoiceLine = z.object({ invoice: z.string().describe('Numer KSeF albo numer faktury zakupu.'), line: z.number().int().min(0) }).strict()

server.registerTool(
  'hub_gear',
  {
    description: 'Katalog sprzętu z cenami zakupu, datami, sztukami, przypiętymi fakturami i stanem (wycofany, sprzedany, zaplecze). Do wyceny wystarcza hub_price_list.',
    inputSchema: { search: z.string().optional().describe('Fragment nazwy albo kategoria.'), includeRetired: z.boolean().optional() },
    annotations: readOnly,
  },
  async (arg) => answer((hub) => views.compact(tabs.gearView(hub, arg)))
)

server.registerTool(
  'gear_save',
  {
    description: 'ZAPISUJE pozycję katalogu sprzętu: nową (name albo fromInvoice — wiersz faktury zakupu z ksef_purchases) lub zmianę istniejącej (item): cena, sztuki, cena rentalowa, wycofanie, sprzedaż, przypięcie / odpięcie faktury. Ceny netto w zł za sztukę.',
    inputSchema: {
      item: z.string().optional().describe('Istniejąca pozycja: id albo nazwa. Pominięte = nowa.'),
      name: z.string().max(200).optional(),
      category: z.string().max(40).optional().describe('kamery, obiektywy, stabilizacja, podglad, swiatlo, dzwiek, zasilanie, drony, inne.'),
      purchasePrice: money0.optional(),
      rentalDayRate: money0.optional().describe('Średnia cena rentalowa za dzień — podstawa zarobku sprzętu.'),
      quantity: z.number().int().min(1).optional(),
      purchaseDate: dayOrEmpty.optional(),
      notes: z.string().max(2000).optional(),
      onSet: z.boolean().optional().describe('false = zaplecze i drobiazgi (nie jeździ na plan).'),
      retiredAt: dayOrEmpty.optional().describe('Wycofany od dnia; pusty tekst = wraca.'),
      soldDate: dayOrEmpty.optional().describe('Sprzedany (razem z soldPrice); pusty tekst = cofa sprzedaż.'),
      soldPrice: money0.optional(),
      fromInvoice: invoiceLine.optional(),
      adoptPrice: z.boolean().optional().describe('Istniejąca pozycja: cena i data zakupu z przypiętych faktur.'),
      unlinkInvoice: invoiceLine.optional(),
      allowSameName: z.boolean().optional(),
      note: noteField,
    },
    annotations: writing,
  },
  async ({ note, ...input }) => commit('gear_save', note, (hub, meta) => tabs.planGear(hub, input, meta))
)

// ── KSeF (faktury sprzedaży) ─────────────────────────────────────────────────

/**
 * Odświeżenie kopii to istniejące `npm run data -- ksef-sync` w osobnym procesie:
 * token czyta z Pęku kluczy sam skrypt (nigdy nie trafia do rozmowy), a klient KSeF
 * ma listę wyłącznie odczytowych adresów. Pobieranie treści wielu faktur trwa
 * minuty (limit KSeF), więc po 45 s oddajemy głos i proces kończy w tle.
 */
let syncProcess: ChildProcess | null = null
let syncOutput = ''

function startSync(): ChildProcess {
  syncOutput = ''
  const root = fileURLToPath(new URL('..', import.meta.url))
  // Jak w aplikacji: NIP z ustawień firmy, a gdy tam go nie ma — z dotychczasowej kopii KSeF.
  const known = ksef.readSalesCache(dir)
  const nipArgs = known && known.environment === 'prod' && /^\d{10}$/.test(known.nip) ? ['--nip', known.nip] : []
  const child = spawn(
    process.execPath,
    ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', '--import', './scripts/register-ts.mjs', 'scripts/data.mts', 'ksef-sync', '--dir', dir, ...nipArgs],
    { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }
  )
  const collect = (chunk: Buffer) => {
    syncOutput = (syncOutput + chunk.toString('utf8')).slice(-4000)
  }
  child.stdout?.on('data', collect)
  child.stderr?.on('data', collect)
  child.on('close', () => {
    if (syncProcess === child) syncProcess = null
  })
  return child
}

server.registerTool(
  'ksef_sync',
  {
    description: 'Odświeża kopię faktur z KSeF w hubie (sprzedaż i zakupy). Tylko ODCZYT z KSeF — niczego tam nie wystawia ani nie zmienia; w projektach huba też nic nie zmienia. Trwa od kilku sekund do kilku minut (limit KSeF); gdy nie skończy w 45 s, pracuje dalej w tle — wywołaj ponownie, żeby sprawdzić.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  async () => {
    const alreadyRunning = syncProcess !== null
    const child = syncProcess ?? (syncProcess = startSync())
    const code = await new Promise<number | null | 'timeout'>((resolve) => {
      const timer = setTimeout(() => resolve('timeout'), 45_000)
      child.once('close', (exit) => {
        clearTimeout(timer)
        resolve(exit)
      })
    })
    const copy = ksef.readSalesCache(dir)
    const state = code === 'timeout' ? 'trwa w tle — sprawdź ponownie za minutę' : code === 0 ? 'zakończone' : 'nieudane'
    const text = JSON.stringify({ state, continuedEarlierRun: alreadyRunning || undefined, copyFetchedAt: copy?.fetchedAt, salesInvoices: copy?.invoices.length, log: syncOutput.trim().split('\n').slice(-12) })
    return { content: [{ type: 'text', text }], ...(code !== 0 && code !== 'timeout' ? { isError: true } : {}) }
  }
)

server.registerTool(
  'ksef_review',
  {
    description: 'Faktury sprzedaży z KSeF zestawione z projektami huba (to samo co Finanse → Zgodność z KSeF): co jest zgodne, co hub by zapisał (nowa faktura, poprawka kwoty/daty/terminu, dane klienta), gdzie różnią się kwoty, które faktury nie mają projektu (z kandydatami). Niczego nie zapisuje. Pokaż wynik użytkownikowi przed ksef_apply.',
    inputSchema: {
      from: dateField.optional().describe('Od daty wystawienia; domyślnie od startu KSeF (2026-02-01).'),
      to: dateField.optional(),
      includeOk: z.boolean().optional().describe('Także projekty zgodne z KSeF.'),
    },
    annotations: readOnly,
  },
  async (arg) => answer((hub) => views.compact(ksef.ksefReview(hub, arg)))
)

server.registerTool(
  'ksef_apply',
  {
    description: 'ZAPISUJE w hubie faktury z KSeF dla projektów zatwierdzonych przez użytkownika — dokładnie te zmiany, które pokazał ksef_review (jak przycisk „Zastosuj” w hubie). Fakturę bez projektu przypisz przez assign. Różnic kwot i nazw klientów nie rozstrzyga. Wpis w dzienniku, cofnięcie przez agent_undo.',
    inputSchema: {
      projects: z.array(z.string().min(1)).max(40).optional().describe('Projekty z ksef_review (projectId albo nazwa).'),
      assign: z.array(z.object({ ksefNumber: z.string().min(1), project: z.string().min(1) }).strict()).max(20).optional().describe('Faktury bez projektu: numer KSeF → projekt.'),
      note: noteField,
    },
    annotations: writing,
  },
  async ({ note, ...arg }) => commit('ksef_apply', note, (hub, meta) => ksef.planKsefApply(hub, arg, meta))
)

// ── KSeF: faktury zakupowe ───────────────────────────────────────────────────

server.registerTool(
  'ksef_purchases',
  {
    description: 'Faktury zakupowe z KSeF rozpisane na wiersze (to samo co Sprzęt → Zakupy KSeF): co jest sprzętem, jaka kategoria wydatku, co nie dotyczy firmy, ile VAT do odliczenia i co czeka na decyzję; sumy kosztów wg kategorii. Domyślnie tylko faktury z wierszami do decyzji. Niczego nie zapisuje.',
    inputSchema: {
      from: dateField.optional().describe('Od daty wystawienia; domyślnie 2026-02-01.'),
      to: dateField.optional(),
      all: z.boolean().optional().describe('Także faktury już rozstrzygnięte.'),
      seller: z.string().optional().describe('Fragment nazwy albo NIP sprzedawcy.'),
      limit: z.number().int().min(1).max(100).optional(),
    },
    annotations: readOnly,
  },
  async (arg) => answer((hub) => views.compact(money.purchasesReview(hub, arg)))
)

server.registerTool(
  'ksef_purchase_decide',
  {
    description: 'ZAPISUJE decyzje o fakturach zakupowych, po zgodzie użytkownika: kategoria wydatku (wiersz, cała faktura albo wszystkie faktury sprzedawcy), „nie dotyczy firmy” (odrzucenie: poza kosztami firmy, VAT 0%), udział VAT do odliczenia (np. paliwo 50%). Te same decyzje co w hubie; cofnięcie przez agent_undo.',
    inputSchema: {
      decisions: z
        .array(
          z
            .object({
              invoice: z.string().min(1).describe('Numer KSeF faktury z ksef_purchases (albo jej numer, gdy jednoznaczny).'),
              line: z.number().int().optional().describe('Numer wiersza; bez niego — cała faktura.'),
              category: z.enum(['fuel', 'car', 'subscription', 'project', 'office', 'other']).optional().describe('Paliwo, samochód, subskrypcje i usługi stałe, koszt projektu, biuro, inne.'),
              allFromSeller: z.boolean().optional().describe('Kategoria dla wszystkich faktur tego sprzedawcy, także przyszłych.'),
              notCompany: z.boolean().optional().describe('true = faktura nie dotyczy firmy; false = cofa to.'),
              vatPercent: z.union([z.literal(0), z.literal(50), z.literal(100)]).optional().describe('Ile VAT z faktury idzie do odliczenia.'),
              clear: z.boolean().optional().describe('Usuwa decyzje tej faktury albo wiersza — wraca „do decyzji”.'),
            })
            .strict()
        )
        .min(1)
        .max(60),
      note: noteField,
    },
    annotations: writing,
  },
  async ({ decisions, note }) => commit('ksef_purchase_decide', note, (hub, meta) => money.planPurchaseDecisions(hub, decisions, meta))
)

// ── Wyciąg z banku ───────────────────────────────────────────────────────────

server.registerTool(
  'bank_import',
  {
    description: 'Wczytuje do huba plik z banku („Lista operacji” mBanku, CSV) — to samo co „Wczytaj wyciąg” w Finansach. Podaj path (pełna ścieżka do pliku na tym komputerze) albo text (treść pliku). Operacje już znane się nie dublują. W projektach nic nie zmienia; podatki i ZUS hub policzy z wyciągu sam.',
    inputSchema: {
      path: z.string().optional().describe('Pełna ścieżka do pliku CSV.'),
      text: z.string().optional().describe('Treść pliku CSV, gdy nie ma ścieżki.'),
      name: z.string().max(120).optional().describe('Nazwa pliku do listy wczytanych wyciągów.'),
    },
    annotations: { ...writing, idempotentHint: true },
  },
  async (arg) => answer(() => views.compact(money.importBank(dir, arg, new Date())))
)

server.registerTool(
  'bank_review',
  {
    description: 'Wyciąg z banku zestawiony z fakturami sprzedaży z KSeF (jak Finanse → Zgodność z KSeF): które faktury są zapłacone i kiedy, które po terminie, jakie wpłaty hub by zapisał w projektach, wpłaty bez faktury, przelewy podatków i ZUS z datami. Niczego nie zapisuje.',
    inputSchema: { from: dateField.optional().describe('Domyślnie 2026-02-01.'), to: dateField.optional() },
    annotations: readOnly,
  },
  async (arg) => answer((hub) => views.compact(money.bankReview(hub, arg)))
)

server.registerTool(
  'bank_apply',
  {
    description: 'ZAPISUJE w projektach wpłaty za faktury według wyciągu (dzień i kwota z banku), po zgodzie użytkownika — dokładnie to, co pokazał bank_review w toSave. Także decyzje o przelewach: confirm (ten przelew to zapłata tej faktury), notInvoice, ignore. Wpis w dzienniku, cofnięcie przez agent_undo.',
    inputSchema: {
      projects: z.array(z.string().min(1)).max(40).optional().describe('Projekty z toSave (projectId albo nazwa).'),
      allConfident: z.boolean().optional().describe('Wszystkie projekty z toSave (same pewne dopasowania).'),
      confirm: z.array(z.object({ operationId: z.string().min(1), ksefNumber: z.string().min(1) }).strict()).max(20).optional(),
      notInvoice: z.array(z.string().min(1)).max(20).optional().describe('operationId przelewów, które nie są zapłatą faktury.'),
      ignore: z.array(z.string().min(1)).max(40).optional().describe('operationId wpłat do pominięcia.'),
      note: noteField,
    },
    annotations: writing,
  },
  async ({ note, ...arg }) => commit('bank_apply', note, (hub, meta) => money.planBankApply(hub, arg, meta))
)

await server.connect(new StdioServerTransport())
console.error(`nonoise-hub MCP: folder ${dir}`)

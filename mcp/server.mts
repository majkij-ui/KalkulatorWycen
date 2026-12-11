/**
 * Serwer MCP huba (docs/PLAN-MCP.md) — etap 1: odczyt; etap 2: wyceny (jedyny zapis:
 * `quote_save` dopisuje NOWY projekt ze statusem „Wycena").
 *
 *   npm run mcp                      # stdio, dane „NonoiseMedia Hub"
 *   HUB_DIR=/inny/folder npm run mcp # inny folder danych (testy, kopia)
 *
 * Ten plik to sam transport i lista narzędzi. Dane czyta `hub-data.ts`, odpowiedzi
 * składa `views.ts` — oba nie wiedzą nic o MCP, więc ten sam zestaw narzędzi da
 * się kiedyś wystawić przez HTTP (telefon, inny agent).
 *
 * Folder danych jest wczytywany przy każdym wywołaniu: agent zawsze widzi to, co
 * hub zapisał przed chwilą. Narzędzia `hub_*` niczego nie zapisują; `quote_save` tylko
 * dopisuje nowy rekord (`hub-write.ts`), więc wszystko działa przy otwartej aplikacji.
 * Na stdout idzie wyłącznie protokół — komunikaty diagnostyczne tylko na stderr.
 */

import { readFileSync } from 'node:fs'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { CLIENT_SORTS } from '../lib/client-stats'
import { PROJECT_STATUSES } from '../lib/project-types'
import { HUB_DIR, loadHub, type HubData } from './hub-data'
import { addProject, hasProject } from './hub-write'
import { quoteBriefShape } from './quote-brief'
import * as quotes from './quote-tools'
import * as views from './views'

const dir = process.env.HUB_DIR || HUB_DIR
const guide = readFileSync(new URL('./GUIDE.md', import.meta.url), 'utf8')

const server = new McpServer({ name: 'nonoise-hub', version: '0.2.0' }, { instructions: guide })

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
  { description: 'Przewodnik po hubie: jak korzystać z narzędzi, zasady i słownik pojęć (statusy, warstwy pieniędzy, marże). Przeczytaj raz na początku pracy.', annotations: readOnly },
  async () => ({ content: [{ type: 'text', text: guide }] })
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
      quotes: z.array(z.object({ label: z.string().max(30).optional().describe('Nazwa wariantu, np. „A”, „2 dni”.'), brief }).strict()).min(1).max(3),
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
      const planned = quotes.planSave(hub, input)
      const written = addProject(dir, planned.project, { allowSameName })
      return views.compact({
        saved: hasProject(dir, planned.project.id),
        projectId: planned.project.id,
        name: planned.project.name,
        client: planned.project.client,
        status: 'Wycena',
        variants: planned.variants.map((v) => ({ label: v.label, totalNetto: v.figures.totalNetto, plan: v.figures.plan })),
        notes: planned.notes,
        backup: written.backup,
        whereToLook: 'Hub → Projekty. Projekt pojawi się po powrocie do okna huba (starsza wersja aplikacji: po jej ponownym uruchomieniu).',
      })
    })
)

await server.connect(new StdioServerTransport())
console.error(`nonoise-hub MCP: folder ${dir}`)

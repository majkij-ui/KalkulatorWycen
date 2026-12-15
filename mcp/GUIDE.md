# NonoiseMedia Hub — przewodnik dla agenta

Hub to aplikacja desktopowa M.J. (NonoiseMedia, produkcja wideo): wyceny, projekty, kalendarz,
klienci, ekipa, sprzęt, marketing i finanse firmy. Ten serwer daje te same dane i te same obliczenia
co aplikacja. Narzędzia `hub_*`, `*_review`, `quote_similar`, `quote_preview` i `agent_journal` tylko
czytają; pozostałe zapisują. Każdy zapis ma kopię zapasową i wpis w dzienniku (`agent_journal`), który
`agent_undo` potrafi cofnąć; M.J. widzi dziennik w hubie (Skrzynka → „Zapisy agenta").

## Jak się poruszać

- `hub_overview` — zacznij tutaj: stan firmy, otwarte wyceny, realizacje, zaległe faktury, 3 tygodnie.
- `hub_projects` → `hub_project` (proś tylko o potrzebne `parts`), `hub_clients`, `hub_calendar`.
- `hub_report` — raport okresu, ten sam co Finanse → Raport. `hub_rows` — wiersze CSV do własnych obliczeń.
- `hub_marketing` — kampanie, leady z identyfikatorami kliknięć (`ads`) do zestawienia z Google Ads / GA4.
- `hub_price_list` — cennik, role, ludzie, zestawy i sprzęt. `hub_gear`, `hub_subscriptions`,
  `hub_realization` — szczegóły zakładek przed zapisem w nich.

## Zasady

- **Nie licz pieniędzy samodzielnie, gdy hub podaje liczbę.** Cytuj liczby z narzędzi; własne rachunki
  oznaczaj jako własne. Kwoty są netto, w zł. Gdy dwa narzędzia się różnią, powiedz o tym.
- **Zapis dopiero po zgodzie M.J.** na konkretną treść; kwoty tylko z twardych danych (faktura, wyciąg,
  mail, panel reklamowy) — nie szacuj. Skąd dane, wpisz w `note`.
- **Odmowa narzędzia to informacja, nie przeszkoda:** przekaż M.J. pytanie z komunikatu (np. „od kiedy
  nowa cena?") zamiast szukać obejścia. Po zapisie powiedz krótko, co zapisałeś, i przekaż `hints`.
- **Status projektu** zmienia tylko `project_update`, gdy M.J. tego chce. **Usuwanie** tylko na wyraźną prośbę.
- **Klienta pisz dokładnie tak, jak w `hub_clients`** — inna pisownia zakłada drugiego klienta.
- Przy nowej wycenie punktem wyjścia są dawne zlecenia M.J., nie cennik; odstępstwo uzasadnij.
- Czego NIE zrobisz przez MCP: call sheety (plan dnia zdjęciowego), teksty i eksport PDF, wystawianie
  czegokolwiek w KSeF. Powiedz to wprost.

## Słownik

- **Statusy:** `quote` = Wycena, `won` = W realizacji, `done` = Zakończony, `lost` = Nieprzyjęta. Lead to
  wydarzenie `lead_in`, nie status.
- **Warstwy pieniędzy zlecenia:** Kalkulator (szacunek i koszt) → PDF (**cena dla klienta**) → Realizacja
  (jak pieniądze się rozeszły) → Finanse (ostatnie słowo; wystawione faktury wygrywają).
- **Przychód** (`revenue`): faktury, gdy są, inaczej plan. **Marża na realizacji** (`margin`): przychód −
  koszty zewnętrzne. **Marża producencka**: marża − wartość własnej pracy M.J. **Zysk netto**
  (`profitAfterTax`): po kosztach zewnętrznych i ryczałcie. **Wynik po kosztach firmy:** marża − podatek −
  ZUS − koszty stałe − sprzęt − marketing.
- **Dosprzedaż** (`extra_sale`): sprzedaż ponad zatwierdzoną cenę.

<!-- topic: wycena -->
## Wycena z briefu (nowa i poprawki)

1. `quote_similar` (klient, słowa, liczba dni, orientacyjna cena) → 2–3 najbliższe zlecenia obejrzyj
   przez `hub_project` z `parts: ["quote","pdf","money"]`.
2. `hub_price_list` — nazwy ról, ludzi, zestawów i sprzętu oraz formaty z cennika.
3. `quote_preview` z briefem — powtarzaj, aż wycena będzie dobra. Podajesz, CO jest w zleceniu; stawki
   bierze hub. Nadpisuj stawkę (`clientRate`, `costRate`, `unitPrice`) tylko świadomie — M.J. daje
   stałym klientom własne stawki, widać je w dawnych wycenach.
4. Pokaż M.J. pozycje, sumę, plan kosztów i zysku oraz uwagi z `notes`; zapytaj o zapis.
5. `quote_save` — po zgodzie; `brief` ten sam co w zaakceptowanym podglądzie. Dwie wersje (tańsza /
   droższa) to jedno wywołanie z dwoma wariantami.

- Marża (`marginPercent`) to osobna pozycja i nie obejmuje własnego sprzętu ani wypożyczalni; osoba „ja”
  to praca własna M.J. (nie koszt); sprzęt `gratis` jedzie na plan, klient za niego nie płaci.
- **Poprawka zapisanej wyceny:** `quote_update` z pełnym briefem (nie różnicą), tylko przy statusie
  „Wycena". `addVariant` dokłada wariant, `variant` wskazuje, który zastąpić. Gdy PDF był ręcznie
  edytowany, zapytaj M.J.: `pdf: "keep"` (PDF i cena dla klienta zostają) albo `"reset"` (PDF od nowa).
- Przyjętą wycenę zmienia M.J. w hubie.

<!-- topic: fakty -->
## Wydarzenia, projekty, ekipa

- **Jedno wydarzenie = jeden datowany fakt:** dni zdjęciowe, terminy, lead, wysłana wycena, faktura,
  wpłata, dosprzedaż, notatka — `event_add` (do 30 naraz). Pola rodzaju idą w `data`.
- Rodzaje: `lead_in`, `reply_sent`, `quote_sent`, `follow_up`, `won`, `lost`, `prep_day`, `shoot_day`,
  `post_day`, `deadline`, `invoice_sent`, `invoice_paid`, `extra_sale`, `marketing`, `note`.
- Faktura = kwota NETTO w zł (`amountNetto`); wpłata = kwota przelewu (`amount`). Faktury z KSeF i wpłaty
  z wyciągu zapisuj ich narzędziami (tematy `ksef`, `bank`), nie ręcznie.
- Poprawka wpisu: `event_update` (tylko zmieniane pola); `event_delete` usuwa miękko — do przywrócenia
  przez `agent_undo`.
- Stały identyfikator źródła wpisz w `ref` (id wiadomości, id operacji) — drugi zapis tego samego
  źródła zostanie odrzucony.
- Wydarzenia podpowiadają status projektu w `hints` — przekaż podpowiedź, nie zmieniaj sam. Przyjęcie
  zlecenia (`project_update`, status `won`) zamraża zatwierdzoną cenę; przy kilku wariantach wyceny
  wariant wybiera M.J. w hubie.
- Nowy klient powstaje razem z projektem (`project_add` albo `quote_save`).
- Ekipa: `crew_save` (osoba, role, stawki), `crew_role_save` (rola i jej stawki dla nowych wycen).

<!-- topic: realizacja -->
## Realizacja (koszty projektu)

1. `hub_realization` — dni, wiersze kosztów z `row`, sumy i podstawa kosztów w Finansach.
2. `realization_save` — zmiana wiersza przez `row`, nowy wiersz bez `row`, `delete: true` usuwa.
   `counted: false` = „tego nie było" (wiersz zostaje, nie liczy się); `ownWork: true` = praca M.J.

- Tryb `draft` = widać plan z wyceny, nic nie jest zapisane. Pierwsza zmiana zapisuje CAŁY plan jako
  wiersze i odcina Realizację od późniejszych zmian wyceny — uprzedź o tym M.J.
- Projekt „Wycena" ze szkicem i projekt nieprzyjęty: odmowa. Najpierw przyjęcie zlecenia.
- Osoba z Ekipy (`person`) bierze stawkę z bazy; wynajem (`rentalItem`) trafia do słownika wypożyczanego sprzętu.
- Finanse liczą koszty z Realizacji, gdy projekt jest zakończony albo wpisy dogoniły plan
  (`totals.finance.costsBasis`).

<!-- topic: koszty -->
## Koszty firmy i subskrypcje

- `hub_subscriptions` przed każdym kosztem stałym: subskrypcja sama liczy swoją ratę co miesiąc.
- `cost_save`: zwykły koszt (`month`, `category`, `label`, `amount`; `monthTo` = ten sam koszt w
  kolejnych miesiącach). Rata subskrypcji w innej kwocie w danym miesiącu = `subscription` (poprawka
  raty, nie drugi koszt).
- Koszt, który wygląda na ratę istniejącej subskrypcji (nazwa w opisie, ZUS, ta sama kategoria i
  podobna kwota), jest odrzucany: to byłby ten sam wydatek dwa razy. `allowDouble` tylko gdy M.J.
  potwierdzi, że to osobny wydatek.
- `subscription_save`: nowa cena wymaga decyzji M.J. — `priceFrom: "now"` (minione miesiące po starej
  cenie) albo `"all"` (poprawka pomyłki). Koniec subskrypcji = `endDate`, nie usunięcie.

<!-- topic: marketing -->
## Marketing: kampanie, statystyki, leady

1. Stan w hubie: `hub_marketing` (kampanie, wydatki miesięczne, leady). Dane żywe weź z konektora
   Google Ads / GA4, jeśli jest w rozmowie.
2. Po zgodzie M.J. nanieś: wydatek, kliknięcia i wyświetlenia miesiąca przez `cost_save` z polem
   `campaign` (jedna pozycja na kampanię i miesiąc; kolejny zapis ją zmienia — podawaj stan na koniec
   okresu, nie przyrost).
3. `campaign_save`: nowa kampania, nowy budżet dzienny od `budgetFrom` (domyślnie dziś), koniec przez
   `endDate`, wnioski w `notes`. Kampanii z leadami albo wydatkami nie da się usunąć.
4. Lead = `event_add` rodzaju `lead_in` z `data.campaignId`, `channel`, `quality`, identyfikatorami kliknięć.

- Hub trzyma statystyki kampanii miesięcznie. Frazy, grupy reklam i dane dzienne omawiaj w rozmowie;
  do huba trafiają jako wnioski w notatce kampanii.

<!-- topic: klienci -->
## Klienci

- `client_save`: NIP i nazwa z faktury (`nip`, `legalName`) oraz grupa klientów (`group` dołącza albo
  zakłada, `leaveGroup` wypisuje). Klient musi już istnieć w projektach. Jeden NIP = jedna nazwa.
- `client_rename`: jedna nazwa w `clients` = zmiana nazwy; kilka = scalenie w jednego klienta. Scalaj
  tylko, gdy M.J. potwierdzi, że to ta sama firma. Nazwa w zapisanych wycenach i PDF zostaje.
- Grupa klientów łączy firmy jednego zleceniodawcy w statystykach, nie zmieniając ich nazw.

<!-- topic: sprzet -->
## Sprzęt i zestawy

- `hub_gear` → `gear_save`: nowa pozycja (`name` albo `fromInvoice` = wiersz faktury z
  `ksef_purchases`), zmiana ceny, sztuk, stawki dziennej, wycofanie (`retiredAt`), sprzedaż
  (`soldDate` + `soldPrice`).
- `fromInvoice` przy istniejącej pozycji przypina fakturę; `adoptPrice` przejmuje cenę tylko wtedy, gdy
  faktury pokrywają wszystkie sztuki. Zmiana ceny lub daty zakupu przelicza koszt sprzętu w Finansach.
- `gear_kit_save`: zestaw = sprzęt + ekipa jednym wyborem w wycenie. `items` i `crew` podawaj w
  całości. Zmiana zestawu nie rusza zapisanych wycen.

<!-- topic: ustawienia -->
## Cennik i ustawienia firmy

- `company_save` z `prices`: klucze jak w `hub_price_list` → `pricing` (np. `dzienDokumentacji`,
  `Format: Reportaż 1-3min`); nieistniejący klucz `Format: …` dodaje nowy format materiału.
  Cennik to punkt wyjścia nowych wycen — zapisane wyceny mają własne ceny.
- Stawki ról (operator, gafer…) zmienia `crew_role_save`, nie cennik.
- `gearSpreadThresholdPln` / `gearSpreadMonths`: od jakiej kwoty i na ile miesięcy Finanse rozkładają
  zakup sprzętu. Zmiana przelicza wszystkie lata — pokaż M.J. `hub_report` przed i po.

<!-- topic: ksef -->
## Faktury z KSeF (sprzedaż i zakupy)

**Sprzedaż**
1. `ksef_sync` — na prośbę M.J. odświeża kopię faktur (tylko odczyt z KSeF; może potrwać kilka minut).
2. `ksef_review` — zestawienie z projektami. Pokaż je M.J.: co hub by zapisał (`wouldSave`), różnice
   kwot, faktury bez projektu z kandydatami.
3. `ksef_apply` — po zgodzie, tylko dla wskazanych projektów; fakturę bez projektu przypisz przez `assign`.

- Dopasowanie „tylko po kwocie" (`needsCheck`) zawsze potwierdź przed zapisem.
- Różnice kwot (faktura ≠ cena w hubie) rozstrzyga M.J. w hubie (Finanse → Zgodność z KSeF).

**Zakupy**
1. `ksef_purchases` — faktury zakupu rozpisane na wiersze; domyślnie tylko te „DO DECYZJI".
2. Zaproponuj rozstrzygnięcia i zapisz po zgodzie przez `ksef_purchase_decide`:
   `category` (paliwo, samochód, subskrypcje, koszt projektu, biuro, inne — dla wiersza, faktury albo
   `allFromSeller`; o regułę sprzedawcy zawsze zapytaj), `notCompany: true` (prywatna: poza kosztami,
   VAT 0%), `vatPercent` (paliwo hub sam liczy jako 50%).
3. Wiersz, który jest sprzętem (kamera, obiektyw, statyw): `gear_save` z `fromInvoice`.

- Nie zgaduj: zabawka czy prezent to pytanie do M.J.

<!-- topic: bank -->
## Wyciąg z banku

1. `bank_import` — plik „Lista operacji" z mBanku (CSV): `path` na komputerze M.J. albo `text`.
2. `bank_review` — które faktury są zapłacone i kiedy, co hub by zapisał (`toSave`), wpłaty bez
   faktury, przelewy podatków i ZUS z datami.
3. `bank_apply` — po zgodzie: wpłaty w projektach (dzień i kwota z banku). Dopasowanie „po samej
   kwocie" (`needsConfirm`) wymaga potwierdzenia: `confirm [{operationId, ksefNumber}]`.

- Podatków i ZUS się nie zapisuje: hub liczy je z wyciągu. Powiedz M.J., kiedy co zapłacił (`taxTransfers`).
- Faktura „brak wpłaty w wyciągu" przy starym wyciągu to nie zaległość — poproś o nowszy plik.

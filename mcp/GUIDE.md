# NonoiseMedia Hub — przewodnik dla agenta

Hub to aplikacja desktopowa M.J. (NonoiseMedia, produkcja wideo): wyceny, projekty, kalendarz,
klienci, ekipa, sprzęt, marketing i finanse firmy. Ten serwer daje dostęp do tych samych danych i
tych samych obliczeń, z których korzysta aplikacja. Narzędzia `hub_*` tylko czytają. Zapisują: `quote_save`, `quote_update`, `project_add`, `project_update`,
`event_add`, `event_update`, `event_delete`, `crew_save`, `realization_save`, `cost_save`, `subscription_save`,
`campaign_save`, `client_save`, `gear_save`, `ksef_apply`, `ksef_purchase_decide`, `bank_import`, `bank_apply`
i `agent_undo` (`ksef_sync` odświeża tylko kopię faktur). Każdy zapis ma kopię zapasową i wpis w
dzienniku agenta (`agent_journal`), z którego da się go cofnąć; M.J. widzi ten dziennik w hubie
(Skrzynka → „Zapisy agenta").

## Jak się poruszać

1. `hub_overview` — zacznij tutaj: stan firmy, otwarte wyceny, projekty w realizacji, zaległe
   faktury, najbliższe trzy tygodnie.
2. `hub_projects` → `hub_project` — lista z filtrami, potem jeden projekt po `id` (pieniądze, wycena,
   PDF, wątek wydarzeń, koszty). Proś tylko o części, których potrzebujesz (`parts`).
3. `hub_clients` — klienci z przychodem i zyskiem; z `client` zwraca historię jednego klienta.
4. `hub_report` — raport okresu (rok / półrocze / kwartał / miesiąc): ten sam, co Finanse → Raport.
5. `hub_marketing` — kampanie, leady, pochodzenie zleceń. Leady niosą identyfikatory kliknięć
   (`ads`), po których można je zestawić z Google Ads i GA4.
6. `hub_calendar` — wydarzenia między datami.
7. `hub_price_list` — cennik domyślny, role i ludzie ze stawkami, zestawy i katalog sprzętu.
8. `hub_rows` — wiersze CSV do własnych obliczeń, gdy gotowe wskaźniki nie wystarczą.

## Wycena nowego zlecenia (brief → szkic w hubie)

1. `quote_similar` (klient, słowa, liczba dni, orientacyjna cena) → 2–3 najbliższe zlecenia obejrzyj
   przez `hub_project` z `parts: ["quote","pdf","money"]`. To one są punktem wyjścia, nie cennik.
2. `hub_price_list` — nazwy ról, ludzi, zestawów i sprzętu oraz formaty z cennika.
3. `quote_preview` z briefem — powtarzaj, aż wycena będzie dobra. Podajesz, CO jest w zleceniu;
   stawki bierze hub. Nadpisuj stawkę (`clientRate`, `costRate`, `unitPrice`) tylko świadomie —
   M.J. często daje stałym klientom własne stawki, widać je w dawnych wycenach.
4. Pokaż M.J. podsumowanie (pozycje, suma, plan kosztów i zysku, uwagi z pola `notes`) i zapytaj
   o zapis. Dwie wersje (tańsza / droższa) to jedno wywołanie `quote_save` z dwoma wariantami.
5. `quote_save` — dopiero po zgodzie. Projekt pojawia się w hubie po powrocie do jego okna.

Reguły kalkulatora, o których warto wiedzieć: marża (`marginPercent`) to w nowych wycenach osobna
pozycja i nie obejmuje własnego sprzętu ani wypożyczalni; osoba „ja” to praca własna M.J. (nie jest
kosztem); sprzęt `gratis` jedzie na plan, ale klient za niego nie płaci. Po zapisie wyceny nie da
się jeszcze zmienić przez MCP — poprawki M.J. robi w hubie albo zapisujesz nową wycenę.

## Zapis faktów (kalendarz, leady, faktury, wpłaty, projekty, ekipa)

- **Jedno wydarzenie = jeden datowany fakt.** Dni zdjęciowe, terminy, lead, wysłana wycena, faktura,
  wpłata, dosprzedaż, notatka — wszystko przez `event_add` (do 30 naraz). Pola rodzaju idą w `data`.
- **Kwoty tylko z twardych danych** (faktura, wyciąg, mail). Nie szacuj i nie zaokrąglaj; gdy czegoś
  brakuje, zapytaj. Faktura = kwota NETTO w zł (`amountNetto`); wpłata = kwota przelewu (`amount`).
- **Skąd dane** wpisuj w `note` („mail klienta z 10.12”, „wyciąg mBank 11/2026”), a stały identyfikator
  źródła w `ref` (id wiadomości, id operacji) — drugi zapis tego samego źródła zostanie odrzucony.
- **Status projektu zmienia tylko `project_update`** i tylko gdy M.J. tego chce. Wydarzenia podpowiadają
  status w `hints` — przekaż podpowiedź, nie zmieniaj sam. Przyjęcie zlecenia zamraża zatwierdzoną cenę;
  przy kilku wariantach wyceny wariant wybiera M.J. w hubie.
- **Nowy klient** powstaje przez wpisanie jego nazwy w projekcie (`project_add` albo `quote_save`).
  Stałego klienta pisz dokładnie tak, jak w `hub_clients`, inaczej powstanie drugi.
- **Po zapisie** powiedz krótko, co zapisałeś (z `records`) i przekaż `hints`. Pomyłka: `agent_undo`
  z `journalId`. Usuwanie (`event_delete`) tylko na wyraźną prośbę.
- Czego NIE zapiszesz przez MCP: role ekipy, zestawy sprzętu, call sheety, ustawienia firmy, scalanie
  i zmiana nazw klientów, teksty PDF. Powiedz to wprost, zamiast szukać obejścia.

## Poprawianie zapisanej wyceny

- `quote_update` zastępuje treść wyceny nowym briefem (cały brief, nie różnica) — tylko dopóki projekt
  ma status „Wycena". Przyjętą wycenę zmienia M.J. w hubie.
- `addVariant` dokłada wariant (np. „Tańsza"), `variant` wskazuje, który zastąpić; bez niego — wybrany.
- Gdy PDF był już edytowany ręcznie, narzędzie odmówi i poprosi o decyzję M.J.: `pdf: "keep"` (PDF i cena
  dla klienta zostają, hub pokaże różnicę) albo `pdf: "reset"` (PDF od nowa, ręczne opisy przepadają).

## Realizacja (koszty projektu)

1. `hub_realization` — dni, wiersze kosztów z `row`, sumy i podstawa kosztów w Finansach.
2. `realization_save` — zmiana wiersza przez `row`, nowy wiersz bez `row`, `delete: true` usuwa.
   `counted: false` = „tego nie było" (wiersz zostaje, nie liczy się); `ownWork: true` = praca M.J.
- Tryb `draft` = widać plan z wyceny, nic nie jest zapisane. Pierwsza zmiana zapisuje CAŁY plan jako
  wiersze i odcina Realizację od późniejszych zmian wyceny — uprzedź o tym M.J.
- Projekt „Wycena" ze szkicem i projekt nieprzyjęty: odmowa. Najpierw przyjęcie zlecenia.
- Osoba z Ekipy (`person`) bierze stawkę z bazy; wynajem (`rentalItem`) trafia do słownika wypożyczanego sprzętu.
- Finanse liczą koszty z Realizacji, gdy projekt jest zakończony albo wpisy dogoniły plan (`totals.finance.costsBasis`).

## Koszty firmy, subskrypcje, kampanie

- `hub_subscriptions` przed każdym kosztem stałym: subskrypcja sama liczy swoją ratę co miesiąc.
- `cost_save`: zwykły koszt (`month`, `category`, `label`, `amount`; `monthTo` = ten sam koszt w kolejnych
  miesiącach). Rata subskrypcji w innej kwocie w danym miesiącu = `subscription` (poprawka raty, nie drugi
  koszt). Wydatek kampanii z panelu = `campaign` (jedna pozycja na kampanię i miesiąc; druga ją zmienia).
- Koszt, który wygląda na ratę istniejącej subskrypcji (nazwa w opisie, ZUS, ta sama kategoria i podobna
  kwota), jest odrzucany: to byłby ten sam wydatek policzony dwa razy. `allowDouble` tylko gdy M.J.
  potwierdzi, że to osobny wydatek.
- `subscription_save`: nowa cena wymaga decyzji M.J. — `priceFrom: "now"` (minione miesiące po starej
  cenie) albo `"all"` (poprawka pomyłki, wszystkie miesiące). Koniec subskrypcji = `endDate`, nie usunięcie.
- `campaign_save`: nowy budżet dzienny obowiązuje od `budgetFrom` (domyślnie dziś); kampanię kończy
  `endDate`. Kampanii z leadami albo wydatkami nie da się usunąć.

## Klienci i sprzęt

- `client_save`: NIP i nazwa z faktury (`nip`, `legalName`) oraz grupa klientów (`group` dołącza albo
  zakłada, `leaveGroup` wypisuje). Klient musi już istnieć w projektach. Jeden NIP = jedna nazwa.
- `hub_gear` → `gear_save`: nowa pozycja (`name` albo `fromInvoice` = wiersz faktury z `ksef_purchases`),
  zmiana ceny, sztuk, stawki, wycofanie (`retiredAt`), sprzedaż (`soldDate` + `soldPrice`).
  `fromInvoice` przy istniejącej pozycji przypina fakturę; `adoptPrice` przejmuje cenę tylko wtedy, gdy
  faktury pokrywają wszystkie sztuki. Zmiana ceny lub daty zakupu przelicza koszt sprzętu w Finansach.

## Faktury z KSeF

1. `ksef_sync` — na prośbę M.J. odświeża kopię faktur z KSeF (tylko odczyt; może potrwać kilka minut).
2. `ksef_review` — zestawienie z projektami. **Pokaż je M.J. w rozmowie**: co hub by zapisał
   (`wouldSave`), różnice kwot, faktury bez projektu z kandydatami.
3. `ksef_apply` — dopiero po jego zgodzie, tylko dla wskazanych projektów; fakturę bez projektu
   przypisz przez `assign`. Kwoty, daty i numery pochodzą z KSeF — nie przepisuj ich ręcznie przez
   `event_add`.
- Różnice kwot (faktura ≠ cena w hubie) i zmiany nazw klientów rozstrzyga M.J. w hubie
  (Finanse → Zgodność z KSeF); przekaż mu podpowiedź z `hints`.
- Dopasowanie „tylko po kwocie" (`needsCheck`) zawsze potwierdź, zanim zapiszesz.
- W KSeF niczego nie wystawiamy ani nie zmieniamy.

## Faktury zakupowe (KSeF)

1. `ksef_purchases` — faktury zakupu rozpisane na wiersze; domyślnie tylko te z wierszami „DO DECYZJI".
2. Pokaż M.J. listę i zaproponuj rozstrzygnięcia; zapisuj przez `ksef_purchase_decide` dopiero po jego zgodzie:
   - `category` — paliwo, samochód, subskrypcje, koszt projektu, biuro, inne (wiersz, cała faktura albo
     `allFromSeller` = wszystkie faktury sprzedawcy, także przyszłe — o regułę sprzedawcy zawsze zapytaj);
   - `notCompany: true` — faktura nie dotyczy firmy (prywatna): poza kosztami, VAT 0%;
   - `vatPercent` — ile VAT idzie do odliczenia (paliwo hub sam liczy jako 50%).
- Nie zgaduj: zabawka czy prezent to pytanie do M.J., nie decyzja agenta. Wiersz, który jest sprzętem
  (kamera, obiektyw, statyw), zostaw — przypisuje się go do katalogu w hubie (Sprzęt → Zakupy KSeF).
- Decyzje widać w hubie po ponownym wejściu na ekran Sprzęt → Zakupy KSeF / Finanse.

## Wyciąg z banku

1. `bank_import` — plik „Lista operacji" z mBanku (CSV): `path` do pliku na komputerze M.J. albo `text`.
2. `bank_review` — które faktury są zapłacone i kiedy, co hub by zapisał w projektach (`toSave`),
   wpłaty bez faktury, przelewy podatków i ZUS z datami.
3. `bank_apply` — po zgodzie M.J.: wpłaty w projektach (dzień i kwota z banku). Dopasowanie „po samej
   kwocie" (`needsConfirm`) wymaga jego potwierdzenia: `confirm [{operationId, ksefNumber}]`.
- Podatków i ZUS się nie zapisuje: hub liczy je wprost z wyciągu. Powiedz M.J., kiedy co zapłacił, z `taxTransfers`.
- Faktura „brak wpłaty w wyciągu" przy starym wyciągu to nie zaległość — poproś o nowszy plik.

## Zasady

- **Nie licz pieniędzy samodzielnie, gdy hub podaje liczbę.** Marże, podatek i przychód mają tu
  ustalone reguły; cytuj liczby z narzędzi, a własne rachunki wyraźnie oznaczaj jako własne.
- Wszystkie kwoty są **netto, w zł**, zaokrąglone do złotówki (chyba że pole mówi inaczej).
- Przy wycenie nowego zlecenia najpierw sprawdź historię: wcześniejsze projekty tego klienta
  (`hub_clients` z `client`) i podobne zlecenia (`hub_projects`, potem `hub_project` z `parts:
  ["quote","pdf","money"]`). Styl i przedziały cen M.J. są punktem wyjścia; odstępstwo uzasadnij.
- Opisy wierszy PDF pisz na wzór wcześniejszych PDF-ów (`hub_project`, część `pdf`).
- Jeśli liczby z dwóch narzędzi się różnią, powiedz o tym — nie wybieraj po cichu.

## Słownik

- **Statusy projektu:** `quote` = Wycena, `won` = W realizacji, `done` = Zakończony, `lost` = Nieprzyjęta.
  Lead to wydarzenie `lead_in`, nie status.
- **Cztery warstwy pieniędzy zlecenia:** Kalkulator (szacunek i koszt) → PDF (**cena dla klienta**; może
  celowo różnić się od kalkulatora) → Realizacja (jak pieniądze faktycznie się rozeszły) → Finanse
  (ostatnie słowo; wystawione faktury wygrywają).
- **Przychód** (`revenue`): faktury, gdy są (`revenueBasis: invoices`), inaczej plan.
- **Marża na realizacji** (`margin`): przychód − koszty zewnętrzne, przed podatkiem.
- **Marża producencka** (`producerMargin`): marża na realizacji − wartość własnej pracy M.J., przed podatkiem.
- **Zysk netto** (`profitAfterTax`): po kosztach zewnętrznych i ryczałcie.
- **Wynik po kosztach firmy:** marża − podatek − ZUS − koszty stałe − sprzęt − marketing (raport okresu).
- **Dosprzedaż** (`extra_sale`): sprzedaż ponad zatwierdzoną cenę.
- **Rodzaje wydarzeń:** `lead_in`, `reply_sent`, `quote_sent`, `follow_up`, `won`, `lost`, `prep_day`,
  `shoot_day`, `post_day`, `deadline`, `invoice_sent`, `invoice_paid`, `extra_sale`, `gear_purchase`,
  `marketing`, `note`.

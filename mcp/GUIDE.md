# NonoiseMedia Hub — przewodnik dla agenta

Hub to aplikacja desktopowa M.J. (NonoiseMedia, produkcja wideo): wyceny, projekty, kalendarz,
klienci, ekipa, sprzęt, marketing i finanse firmy. Ten serwer daje dostęp do tych samych danych i
tych samych obliczeń, z których korzysta aplikacja. Narzędzia `hub_*` tylko czytają. Jedyny zapis to `quote_save`: dopisuje NOWY projekt ze statusem
„Wycena” (niczego istniejącego nie zmienia).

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

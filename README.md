# RSS Kreator

Prywatne narzędzie do tworzenia własnych kanałów RSS ze stron, które ich nie mają (w stylu PolitePaul).
Wszystko działa na GitHubie: strona na GitHub Pages, pobieranie stron w GitHub Actions.

## Jak to działa
- **Tryb prosty** (`#/prosty`, menu „Nowy kanał”) – wklejasz adres strony i 2–3 tytuły, które na niej
  widzisz. `docs/auto.js` szuka tych tytułów w pobranej stronie i sam ustala wpis, link, datę, opis
  i obrazek (zapisuje selektory XPath). Gdy tytułów nie ma w HTML, sam próbuje jeszcze raz z JavaScriptem.
  Przycisk „+ dodaj podstronę” łączy kilka stron w jeden kanał (`"pages": [{url, item, fields, …}]` w feeds.json).
- **Strona** (`docs/`) – kreator w przeglądarce. Zapisuje konfigurację w `feeds.json` przez API GitHuba
  (token trzymany tylko w Twojej przeglądarce).
- **Podgląd** (`.github/workflows/preview.yml`) – serwer GitHuba pobiera stronę, czyści ją ze skryptów
  i zapisuje na gałęzi `podglad`. Kreator pokazuje ją do klikania i proponuje selektory.
- **Odświeżanie** (`.github/workflows/feeds.yml`) – co godzinę pobiera strony, wyciąga wpisy
  i zapisuje `docs/feeds/<id>.xml` (RSS 2.0) oraz `<id>.json` (JSON Feed), a także `docs/feeds.opml`
  i `docs/status.json` (monitoring). Gdy kanał przestanie działać, uruchomienie kończy się błędem
  i GitHub wysyła e-mail.
- Silnik: `kreator/rss_kreator.py` (CSS lub XPath, filtry słów, daty po polsku, strony z JavaScriptem
  przez Playwright, filtrowanie i łączenie istniejących kanałów RSS).

## Uruchomienie (jednorazowo)
1. **Pages**: Settings → Pages → *Deploy from a branch* → `main` / `/docs`.
   Na darmowym koncie GitHub Pages działa tylko dla repozytoriów publicznych
   (Settings → General → Change visibility). W repozytorium nie ma żadnych haseł.
2. **Token**: https://github.com/settings/personal-access-tokens/new → *Only select repositories* →
   `rss-kreator`; uprawnienia *Contents: Read and write*, *Actions: Read and write*.
3. Otwórz https://michalkiso-cloud.github.io/rss-kreator/ → Ustawienia → wklej token.

## Ręcznie (bez strony)
Dopisz kanał do `feeds.json`:
```json
{"id": "moj-blog", "name": "Mój blog", "url": "https://przyklad.pl/blog/",
 "type": "css", "item": "article.post",
 "fields": {"title": {"sel": "h2"}, "link": {"sel": "h2 a", "attr": "href"},
            "date": {"sel": "time", "attr": "datetime"}, "description": {"sel": "p"}},
 "include": [], "exclude": [], "max_items": 30, "interval_min": 60, "enabled": true}
```
Kanał-filtr istniejących RSS: `{"id": "...", "name": "...", "source": "rss", "urls": ["https://.../feed/"], "include": ["zamówie"]}`.

Test lokalny: `pip install -r kreator/requirements.txt && python kreator/rss_kreator.py build --force`.

## Kanały pobierane z telefonu (Termux)
Dla stron, które blokują serwery w chmurze (np. wprzetargach.pl zwraca GitHubowi 403), kanał można
oznaczyć „pobieraj z telefonu” (`"runner": "telefon"`). GitHub go wtedy pomija, a telefon co godzinę
pobiera stronę z domowego łącza, buduje kanał (tylko tytuł, link, data – bez treści) i wypycha go do repozytorium.
Stan tych kanałów: `docs/status-telefon.json`.

Instalacja w Termuxie (potrzebne aplikacje Termux i Termux:API z F-Droid):
```
curl -fsSLo instaluj.sh https://raw.githubusercontent.com/michalkiso-cloud/rss-kreator/main/telefon/instaluj.sh && bash instaluj.sh
```
Skrypt pyta o token (fine-grained, tylko to repozytorium, *Contents: Read and write* i *Actions: Read and write* – to drugie pozwala telefonowi co godzinę uruchamiać odświeżanie na GitHubie).
Potem w Androidzie wyłącz optymalizację baterii dla Termux i Termux:API.

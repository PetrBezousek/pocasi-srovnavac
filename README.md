# Srovnávač předpovědí počasí

Automaticky sbírá předpovědi od více poskytovatelů počasí a porovnává je se
skutečně naměřenými hodnotami ze stanice ČHMÚ. Po pár týdnech ukáže, které API
předpovídá pro dané místo nejpřesněji.

Výchozí nastavení: **Ústí nad Orlicí**, profesionální stanice ČHMÚ 11679.

## Co se testuje

Bez registrace (fungují hned):

| Poskytovatel | Co to je |
|---|---|
| Open-Meteo | 11 modelů zvlášť: ICON-D2, ICON-EU, ECMWF IFS, ECMWF AIFS, GFS, Météo-France, UK Met Office, KNMI, DMI, GEM a automatický výběr |
| MET Norway (Yr) | Norský meteorologický ústav |
| Bright Sky | Model MOSMIX německé DWD, přímo pro stanici Ústí nad Orlicí |

S API klíčem (volitelné, zdarma po registraci):

| Poskytovatel | Registrace | Název tajemství v GitHubu |
|---|---|---|
| OpenWeatherMap | openweathermap.org/api | `OPENWEATHERMAP_API_KEY` |
| WeatherAPI.com | weatherapi.com | `WEATHERAPI_API_KEY` |
| Visual Crossing | visualcrossing.com | `VISUALCROSSING_API_KEY` |

Hodnotí se teplota, relativní vlhkost, rychlost větru a srážky, zvlášť pro
předpovědi na 1–24 h, 25–48 h a 49–72 h dopředu.

## Zprovoznění

Sběr běží sám každé 3 hodiny přes GitHub Actions (práva k zápisu si workflow
vyžádá sám). Ručně je potřeba jen:

1. **Dashboard:** Settings → Pages → Source: *Deploy from a branch*,
   větev `main`, složka `/docs` → Save. Za minutu bude na adrese
   https://petrbezousek.github.io/pocasi-srovnavac/
2. Volitelně API klíče: **Settings → Secrets and variables → Actions →
   New repository secret** s názvy z tabulky výše.
3. Sběr lze spustit i ručně: **Actions → Sběr předpovědí → Run workflow**.

## Stránka s předpovědí

Hlavní stránka (`docs/index.html`) ukazuje předpověď na 7 dní. Data stahuje
živě v prohlížeči z Open-Meteo, Bright Sky a MET Norway. Pro každou veličinu
(teplota, srážky, vítr) a předstih (1–24, 25–48, 49–72 h) použije model, který
podle `results.json` vyšel nejlépe; když pro danou hodinu data nemá, vezme
další v pořadí. U větru odečte jeho naměřenou soustavnou chybu; u teploty
ne – vyhodnocení k 12. 12. 2026 ukázalo, že oprava předpověď zhoršuje.
„Šance na srážky“ je podíl ze všech 13 modelů, které v danou dobu srážky
hlásí; množství je z nejpřesnějšího srážkového modelu. Stránku lze přidat na
plochu telefonu jako aplikaci a při otevření hned ukáže poslední stažená data.
Teplota a vítr se řadí podle průměrné chyby, srážky podle CSI (trefené srážky
/ trefené + nezachycené + plané poplachy). Za 72 h se použije pořadí pro
49–72 h a dny jsou označené jako neověřené.

## Kdy budou výsledky

- **Hned:** graf „Co hlásí teď“ a dostupnost API.
- **Po 1–2 dnech:** první čísla pro předpověď na 24 h.
- **Po 2–4 týdnech:** spolehlivý žebříček. Ideálně nechat běžet aspoň měsíc,
  aby se vystřídalo víc typů počasí.

## Jiné místo

V `config.py` změňte souřadnice a stanici ČHMÚ. Identifikátor stanice (WSI)
najdete v souboru `meta1-*.json` na
https://opendata.chmi.cz/meteorology/climate/now/metadata/ (sloupce WSI, název,
délka, šířka). Vybírejte stanici s 10minutovými daty a souřadnice předpovědí
nastavte na polohu stanice.

## Soubory

| Soubor | Účel |
|---|---|
| `collect.py` | stáhne předpovědi a měření, uloží do `data/` |
| `evaluate.py` | spočítá chyby, zapíše `docs/results.json` |
| `docs/index.html` | předpověď počasí složená z nejlepších modelů |
| `docs/predpoved.js` | logika předpovědi (výběr modelů, oprava biasu, souhrny) |
| `docs/srovnani.html` | dashboard se srovnáním modelů |
| `data/forecasts/*.csv` | všechny stažené předpovědi |
| `data/observations.csv` | hodinová měření ČHMÚ |
| `data/runs.csv` | log volání API (úspěšnost, odezva) |
| `data/backfill.json` | stav doplňování z měsíčních dat ČHMÚ |
| `tests/` | testy: `python -m unittest discover tests` a `node tests/test_predpoved.mjs` |

Jen standardní Python 3.10+, nic se neinstaluje. Lokálně:
`python collect.py && python evaluate.py`, pak `python -m http.server -d docs`.

## Poznámky k metodice

- Srážky se ukládají jako úhrn končící v daném čase. U WeatherAPI a Visual
  Crossing se předpokládá úhrn za hodinu začínající časem položky,
  u OpenWeatherMap úhrn za předchozí 3 hodiny (dle dokumentace). Proto se
  srážky hodnotí v 6hodinových oknech, kde posun o hodinu téměř nevadí.
- OpenWeatherMap má zdarma jen 3hodinový krok, hodnotí se tedy na menším vzorku.
- Visual Crossing: 8 stažení denně × 96 hodin = 768 záznamů, pod limitem 1000.
- Soubory ČHMÚ v adresáři `now` se mažou po 24 h. Výpadky (i výpadky samotné
  stanice) se doplňují z měsíčních zkontrolovaných dat ČHMÚ (`recent`), která
  vycházejí kolem 3. dne dalšího měsíce. Stav je v `data/backfill.json`.
- Ze srážek se vyřazují 6h okna s výpadkem stanice a okna, kdy srážkoměr
  něco naměřil, ale čidlo počasí (kód ww) srážky nehlásilo – typicky mlha.
- Data ČHMÚ: zdroj Český hydrometeorologický ústav. Open-Meteo: CC BY 4.0,
  zdarma pro nekomerční použití.

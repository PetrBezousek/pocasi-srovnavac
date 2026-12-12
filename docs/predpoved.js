/* Předpověď složená z nejlepších modelů podle vyhodnocení (results.json).
 *
 * Pro každou hodinu a veličinu se vezme poskytovatel, který pro daný
 * předstih vyšel v analýze nejlépe; když pro tu hodinu data nemá,
 * použije se další v pořadí. Za 72 h se použije pořadí pro 49–72 h
 * a hodiny se označí jako neověřené.
 *
 * Oprava soustavné chyby (bias): u teploty vypnutá – vyhodnocení
 * k 12. 12. 2026 ukázalo, že předpověď zhoršuje (bias nejlepších modelů je
 * malý a mění se podle počasí). U větru zapnutá (neutrální).
 *
 * „Šance na déšť“ = podíl všech dostupných modelů, které v dané hodině /
 * dni hlásí srážky. Množství srážek je z nejlepšího srážkového modelu.
 *
 * Soubor funguje v prohlížeči (window.Predpoved) i v Node (testy).
 */
(function (root) {
  "use strict";
  const H = 3600e3;
  const BUCKETS = [["1-24", 1, 24], ["25-48", 25, 48], ["49-72", 49, 72]];
  const DEFAULT_ORDER = ["brightsky", "openmeteo_best_match", "metno"];
  const CORRECT_BIAS = {temp: false, wind: true};
  const MIN_BIAS = 0.1;          // menší soustavnou chybu neopravovat
  const WET_H = 0.1;             // mm/h, od kdy hodina „prší“
  const WET_DAY = 0.5;           // mm/den, od kdy den „prší“
  const SNOW_T = 0.5;            // °C, pod tím srážky jako sníh
  const ALL_OPEN_METEO = ["best_match", "icon_d2", "icon_eu", "ecmwf_ifs025", "ecmwf_aifs025_single",
    "gfs_seamless", "meteofrance_seamless", "ukmo_seamless", "knmi_seamless", "dmi_seamless", "gem_seamless"];

  function bucketOf(lead) {
    for (const [name, , hi] of BUCKETS) if (lead <= hi) return name;
    return null;                 // za 72 h
  }

  function series() { return {temp: new Map(), wind: new Map(), precip: new Map(), cloud: new Map(), code: new Map(), isDay: new Map()}; }
  const utc = s => Date.parse(/Z$|[+-]\d\d:\d\d$/.test(s) ? s : s + "Z");

  // ---------------------------------------------------------- parsery
  function parseOpenMeteo(json, models) {
    const h = json.hourly || {}, out = {};
    const times = (h.time || []).map(utc);
    for (const m of models) {
      const get = v => h[`${v}_${m}`] || (models.length === 1 ? h[v] : null) || [];
      const s = series();
      const cols = {temp: get("temperature_2m"), wind: get("wind_speed_10m"), precip: get("precipitation"),
                    cloud: get("cloud_cover"), code: get("weather_code"), isDay: get("is_day")};
      times.forEach((t, i) => { for (const k in cols) { const v = cols[k][i]; if (v != null) s[k].set(t, v); } });
      if (s.temp.size || s.precip.size) out[`openmeteo_${m}`] = s;
    }
    return out;
  }

  function parseMetno(json) {
    const s = series();
    for (const step of (json.properties || {}).timeseries || []) {
      const t = utc(step.time), d = step.data || {}, inst = (d.instant || {}).details || {};
      if (inst.air_temperature != null) s.temp.set(t, inst.air_temperature);
      if (inst.wind_speed != null) s.wind.set(t, inst.wind_speed);
      if (inst.cloud_area_fraction != null) s.cloud.set(t, inst.cloud_area_fraction);
      const n1 = ((d.next_1_hours || {}).details || {}).precipitation_amount;
      const n6 = ((d.next_6_hours || {}).details || {}).precipitation_amount;
      if (n1 != null) s.precip.set(t + H, n1);                       // úhrn končí o hodinu později
      else if (n6 != null) for (let k = 1; k <= 6; k++)              // 6h úhrn rozložit do hodin
        if (!s.precip.has(t + k * H)) s.precip.set(t + k * H, n6 / 6);
    }
    return {metno: s};
  }

  function parseBrightsky(json) {
    const s = series();
    const fc = new Set((json.sources || []).filter(x => x.observation_type === "forecast").map(x => x.id));
    for (const w of json.weather || []) {
      if (fc.size && !fc.has(w.source_id)) continue;
      const t = utc(w.timestamp);
      if (w.temperature != null) s.temp.set(t, w.temperature);
      if (w.wind_speed != null) s.wind.set(t, w.wind_speed / 3.6);  // km/h -> m/s
      if (w.precipitation != null) s.precip.set(t, w.precipitation); // úhrn za předchozí hodinu
      if (w.cloud_cover != null) s.cloud.set(t, w.cloud_cover);
    }
    return {brightsky: s};
  }

  // ---------------------------------------------------------- výběr
  function orderFor(choice, bucket, v) {
    const list = ((choice || {})[bucket] || {})[v] || [];
    const ids = list.map(c => c.provider);
    return ids.length ? [...ids, ...DEFAULT_ORDER.filter(p => !ids.includes(p))] : DEFAULT_ORDER;
  }

  function biasOf(choice, bucket, v, provider) {
    if (!CORRECT_BIAS[v]) return 0;
    const c = (((choice || {})[bucket] || {})[v] || []).find(x => x.provider === provider);
    return c && Math.abs(c.bias) >= MIN_BIAS ? c.bias : 0;
  }

  /** Které poskytovatele stáhnout: nejlepší pro každou veličinu + všechny
   *  modely Open-Meteo (jeden požadavek) pro šanci na déšť. */
  function neededProviders(choice) {
    const need = new Set(ALL_OPEN_METEO.map(m => "openmeteo_" + m));
    for (const [b] of BUCKETS) for (const v of ["temp", "wind", "precip"])
      orderFor(choice, b, v).slice(0, 3).forEach(p => need.add(p));
    return [...need].filter(p => p.startsWith("openmeteo_") || p === "metno" || p === "brightsky");
  }

  /** Složí hodinovou předpověď. data = {provider: series}, now = ms. */
  function blend(data, choice, now, hours = 168) {
    const start = Math.ceil(now / H) * H, out = [];
    const icon = data.openmeteo_best_match || series();
    const provs = Object.keys(data);
    for (let t = start; t < start + hours * H; t += H) {
      const lead = Math.round((t - now) / H) || 1;
      const b = bucketOf(lead) || "49-72";
      const row = {t, lead, verified: lead <= 72, src: {}, pp: {}};
      for (const v of ["temp", "wind", "precip"]) {
        for (const p of orderFor(choice, b, v)) {
          const s = data[p]; if (!s || !s[v].has(t)) continue;
          let val = s[v].get(t);
          if (v !== "precip") val -= biasOf(choice, b, v, p);
          if (v !== "temp") val = Math.max(0, val);
          row[v] = val; row.src[v] = p; break;
        }
      }
      // srážky všech modelů -> šance
      for (const p of provs) if (data[p].precip.has(t)) row.pp[p] = data[p].precip.get(t);
      const vals = Object.values(row.pp);
      row.chance = vals.length ? vals.filter(v => v >= WET_H).length / vals.length : null;
      row.nModels = vals.length;
      row.cloud = icon.cloud.get(t); row.code = icon.code.get(t);
      row.isDay = icon.isDay.has(t) ? icon.isDay.get(t) === 1 : localHour(t) >= 7 && localHour(t) < 17;
      row.snow = row.temp != null && row.temp <= SNOW_T;
      row.feels = feelsLike(row.temp, row.wind);
      if (row.temp == null && row.precip == null) continue;
      out.push(row);
    }
    return out;
  }

  /** Pocitová teplota (wind chill, Environment Canada), jen v chladu a větru. */
  function feelsLike(t, wind) {
    if (t == null || wind == null) return t;
    const v = wind * 3.6;
    if (t > 10 || v < 4.8) return t;
    const k = Math.pow(v, 0.16);
    return 13.12 + 0.6215 * t - 11.37 * k + 0.3965 * t * k;
  }

  const TZ = "Europe/Prague";
  const fmt = o => new Intl.DateTimeFormat("cs-CZ", {timeZone: TZ, ...o});
  function localHour(t) { return +new Intl.DateTimeFormat("en-GB", {timeZone: TZ, hour: "2-digit", hourCycle: "h23"}).format(t); }
  function localDay(t) { return new Intl.DateTimeFormat("sv-SE", {timeZone: TZ}).format(t); }
  const hhmm = t => fmt({hour: "numeric", minute: "2-digit"}).format(t);

  function daily(rows) {
    const days = new Map();
    for (const r of rows) {
      const k = localDay(r.t);
      if (!days.has(k)) days.set(k, []);
      days.get(k).push(r);
    }
    return [...days].map(([day, rs]) => {
      const temps = rs.map(r => r.temp).filter(v => v != null);
      const winds = rs.map(r => r.wind).filter(v => v != null);
      // šance za den: podíl modelů, jejichž denní úhrn >= 0,5 mm (ze stejných hodin)
      const sums = {};
      for (const r of rs) for (const [p, v] of Object.entries(r.pp || {})) sums[p] = (sums[p] || 0) + v;
      const covered = Object.keys(sums).filter(p => rs.filter(r => p in (r.pp || {})).length >= rs.length * 0.8);
      const chance = covered.length ? covered.filter(p => sums[p] >= WET_DAY).length / covered.length : null;
      const precip = rs.reduce((a, r) => a + (r.precip || 0), 0);
      const snowMm = rs.filter(r => r.snow).reduce((a, r) => a + (r.precip || 0), 0);
      const d = {
        day, rows: rs, hours: rs.length, verified: rs.every(r => r.verified),
        tmin: temps.length ? Math.min(...temps) : null, tmax: temps.length ? Math.max(...temps) : null,
        precip, snowMm, chance, windMax: winds.length ? Math.max(...winds) : null,
      };
      d.icon = dayIcon(d);
      d.text = daySentence(d);
      return d;
    });
  }

  // ---------------------------------------------------------- slova
  function intensity(mmH, snow) {
    const w = mmH < 0.5 ? "slabý" : mmH < 2 ? "mírný" : mmH < 8 ? "silný" : "přívalový";
    if (!snow) return w + " déšť";
    return {slabý: "slabé sněžení", mírný: "sněžení", silný: "husté sněžení", přívalový: "husté sněžení"}[w];
  }

  function partOfDay(t) {
    const h = localHour(t);
    return h < 5 ? "v noci" : h < 9 ? "ráno" : h < 12 ? "dopoledne" : h < 17 ? "odpoledne" : h < 22 ? "večer" : "v noci";
  }

  function amount(mm, snow) {
    if (snow) { const cm = Math.max(1, Math.round(mm)); return `asi ${cm} cm sněhu`; }   // ~1 cm na 1 mm
    return mm < 1 ? "do 1 mm" : `asi ${Math.round(mm)} mm`;
  }

  /** Souvislé epizody srážek v řádcích (mezery do 2 h se slévají). */
  function episodes(rows) {
    const eps = []; let cur = null, gap = 0;
    for (const r of rows) {
      if ((r.precip || 0) >= WET_H) {
        if (!cur) cur = {start: r.t, rows: []};
        cur.rows.push(r); cur.end = r.t + H; gap = 0;
      } else if (cur && ++gap > 2) { eps.push(cur); cur = null; gap = 0; }
    }
    if (cur) eps.push(cur);
    for (const e of eps) {
      e.total = e.rows.reduce((a, r) => a + r.precip, 0);
      e.peak = Math.max(...e.rows.map(r => r.precip));
      e.snow = e.rows.filter(r => r.snow).length > e.rows.length / 2;
    }
    return eps;
  }

  function dayWord(t, now) {
    const d = localDay(t);
    if (d === localDay(now)) return "dnes";
    if (d === localDay(now + 24 * H)) return "zítra";
    const n = fmt({weekday: "long"}).format(t);
    return ({středa: "ve středu", sobota: "v sobotu", neděle: "v neděli", čtvrtek: "ve čtvrtek"})[n] || "v " + n;
  }

  function when(t, now) {
    // brzy ráno po půlnoci je pro člověka ještě „dnes v noci“
    if (t - now < 12 * H && localHour(t) < 6 && localHour(now) >= 18) return `v noci kolem ${hhmm(t)}`;
    const d = dayWord(t, now);
    return `${d === "dnes" ? "" : d + " "}kolem ${hhmm(t)}`.trim();
  }

  /** Odpověď na otázku „bude pršet?“ pro dalších 24 h. */
  function rainOutlook(rows, now) {
    const next = rows.filter(r => r.t - now <= 24 * H);
    const eps = episodes(next);
    const what = e => (e.snow ? "sněžit" : "pršet");
    if (eps.length) {
      const e = eps[0], running = e.start - now <= H;
      const rest = eps.slice(1).reduce((a, x) => a + x.total, 0);
      let head, detail;
      if (running) {
        head = e.snow ? "Sněží" : "Prší";
        detail = e.end - now >= 24 * H ? `Celý den, ${amount(e.total, e.snow)}.`
          : `Přestane ${when(e.end, now)}, ${e.snow ? "napadne " : "spadne "}${amount(e.total, e.snow)}.`;
      } else {
        head = `${when(e.start, now).replace(/^./, c => c.toUpperCase())} začne ${what(e)}`;
        detail = `${intensity(e.peak, e.snow).replace(/^./, c => c.toUpperCase())} do ${hhmm(e.end)}, ${amount(e.total, e.snow)}.`;
      }
      if (rest >= 0.5) detail += ` Další srážky později, celkem za 24 h ${amount(e.total + rest, e.snow)}.`;
      const agree = Math.max(...e.rows.map(r => r.chance || 0));
      return {kind: e.snow ? "snow" : "rain", head, detail, chance: agree};
    }
    const maybe = next.filter(r => (r.chance || 0) >= 0.4);
    if (maybe.length) {
      const top = maybe.reduce((a, b) => b.chance > a.chance ? b : a);
      return {kind: "maybe", head: "Spíš nezaprší",
        detail: `Část modelů ale hlásí ${top.snow ? "sněžení" : "přeháňky"} ${when(top.t, now)} (${Math.round(top.chance * 100)} %).`, chance: top.chance};
    }
    const later = episodes(rows.filter(r => r.t - now > 24 * H))[0];
    return {kind: "dry", head: "Dalších 24 hodin nezaprší",
      detail: later ? `Další ${later.snow ? "sněžení" : "déšť"} ${dayWord(later.start, now)} ${partOfDay(later.start)}${later.rows[0].verified ? "" : " (vzdálená předpověď)"}.` : "Ani v příštích dnech nemá pršet.",
      chance: Math.max(0, ...next.map(r => r.chance || 0))};
  }

  /** Upozornění na náledí: srážky a teplota kolem nuly, nebo mráz hned po dešti. */
  function iceRisk(rows, now) {
    const next = rows.filter(r => r.t - now <= 24 * H);
    for (let i = 0; i < next.length; i++) {
      const r = next[i];
      if ((r.precip || 0) >= WET_H && !r.snow && r.temp <= 1.5) return {t: r.t, why: "déšť při teplotě kolem nuly"};
      if ((r.precip || 0) >= WET_H && !r.snow && next.slice(i + 1, i + 7).some(x => x.temp != null && x.temp < 0))
        return {t: r.t, why: "po dešti přijde mráz"};
    }
    return null;
  }

  function skyWord(rows) {
    const day = rows.filter(r => r.isDay), base = day.length ? day : rows;
    const c = base.map(r => r.cloud).filter(v => v != null);
    if (base.filter(r => r.code === 45 || r.code === 48).length >= 4) return "Mlhavo";
    if (!c.length) return "Oblačno";
    const avg = c.reduce((a, b) => a + b, 0) / c.length;
    return avg < 30 ? "Slunečno" : avg < 70 ? "Polojasno" : "Zataženo";
  }

  function daySentence(d) {
    const eps = episodes(d.rows);
    const sky = skyWord(d.rows);
    if (!eps.length) return d.chance >= 0.4 ? `${sky}, možná přeháňky (${Math.round(d.chance * 100)} % modelů).` : `${sky}, bez srážek.`;
    const parts = [...new Set(eps.map(e => partOfDay(e.start)))];
    const e = eps.reduce((a, b) => b.total > a.total ? b : a);
    return `${sky}, ${parts.join(" a ")} ${intensity(e.peak, e.snow)}, ${amount(d.precip, d.snowMm > d.precip / 2)}.`;
  }

  // ---------------------------------------------------------- ikony
  // Srážky z vybraného modelu mají přednost před ikonou Open-Meteo, aby
  // ikona neukazovala déšť, když nejlepší srážkový model říká sucho.
  function iconFor(r) {
    const p = r.precip || 0, code = r.code;
    if (p >= 0.2) {
      if (r.snow) return {e: "🌨️", t: "sněžení"};
      if (code >= 95) return {e: "⛈️", t: "bouřka"};
      return p >= 2 ? {e: "🌧️", t: "silný déšť"} : {e: "🌦️", t: "déšť"};
    }
    if (code === 45 || code === 48) return {e: "🌫️", t: "mlha"};
    const c = r.cloud;
    if (c == null) return {e: "☁️", t: "oblačno"};
    if (c < 25) return r.isDay ? {e: "☀️", t: "jasno"} : {e: "🌙", t: "jasno"};
    if (c < 70) return r.isDay ? {e: "⛅", t: "polojasno"} : {e: "☁️", t: "polojasno"};
    return {e: "☁️", t: "zataženo"};
  }

  function dayIcon(d) {
    const rs = d.rows, dayRows = rs.filter(r => r.isDay);
    if (d.precip >= 1) {
      if (d.snowMm > d.precip / 2) return {e: "🌨️", t: "sněžení"};
      return d.precip >= 8 ? {e: "🌧️", t: "deštivo"} : {e: "🌦️", t: "přeháňky"};
    }
    const base = dayRows.length ? dayRows : rs;
    const clouds = base.map(r => r.cloud).filter(v => v != null);
    if (base.filter(r => r.code === 45 || r.code === 48).length >= 4) return {e: "🌫️", t: "mlhavo"};
    const avg = clouds.length ? clouds.reduce((a, b) => a + b, 0) / clouds.length : null;
    if (avg == null) return iconFor(base[Math.floor(base.length / 2)]);
    return avg < 30 ? {e: "☀️", t: "slunečno"} : avg < 70 ? {e: "⛅", t: "polojasno"} : {e: "☁️", t: "zataženo"};
  }

  // ---------------------------------------------------------- stahování
  async function fetchAll(choice, lat, lon, now, fetchFn) {
    const f = fetchFn || fetch.bind(root);
    const need = neededProviders(choice);
    const om = need.filter(p => p.startsWith("openmeteo_")).map(p => p.slice(10));
    const errors = {}, data = {};
    const jobs = [];
    if (om.length) {
      const q = new URLSearchParams({latitude: lat, longitude: lon, timezone: "GMT", forecast_days: 8,
        wind_speed_unit: "ms", models: om.join(","),
        hourly: "temperature_2m,precipitation,wind_speed_10m,cloud_cover,weather_code,is_day"});
      jobs.push(f("https://api.open-meteo.com/v1/forecast?" + q).then(okJson)
        .then(j => Object.assign(data, parseOpenMeteo(j, om))).catch(e => { errors.openmeteo = String(e); }));
    }
    if (need.includes("metno"))
      jobs.push(f(`https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=${(+lat).toFixed(4)}&lon=${(+lon).toFixed(4)}`)
        .then(okJson).then(j => Object.assign(data, parseMetno(j))).catch(e => { errors.metno = String(e); }));
    if (need.includes("brightsky")) {
      const from = new Date(Math.floor(now / H) * H).toISOString().slice(0, 16);
      const to = new Date(now + 8 * 24 * H).toISOString().slice(0, 16);
      const q = new URLSearchParams({lat, lon, date: from, last_date: to, tz: "Etc/UTC", max_dist: 60000});
      jobs.push(f("https://api.brightsky.dev/weather?" + q).then(okJson)
        .then(j => Object.assign(data, parseBrightsky(j))).catch(e => { errors.brightsky = String(e); }));
    }
    await Promise.all(jobs);
    return {data, errors};
  }

  function okJson(r) { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); }

  const api = {BUCKETS, CORRECT_BIAS, bucketOf, parseOpenMeteo, parseMetno, parseBrightsky, neededProviders,
               blend, daily, iconFor, fetchAll, localDay, localHour, orderFor, biasOf, feelsLike,
               rainOutlook, iceRisk, episodes, intensity, dayWord};
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.Predpoved = api;
})(typeof window !== "undefined" ? window : globalThis);

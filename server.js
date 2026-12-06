const express = require("express");
const cors = require("cors");
const path = require("path");

const app = express();
const PORT = Number(process.env.PORT) || 3000;

app.use(cors());

// Sunucu kodu ve bağımlılıklar statik olarak dışarıya açılmasın.
const BLOCKED_PATHS =
  /^\/(?:server\.js|package(?:-lock)?\.json|node_modules|\.git|\.env)(?:\/|$)/i;

app.use((req, res, next) => {
  if (BLOCKED_PATHS.test(req.path)) {
    return res.status(404).send("Not found");
  }
  next();
});

// Statik dosyalar (HTML, görsel vb.). "/" için otomatik index araması kapalı.
app.use(express.static(__dirname, { index: false, dotfiles: "ignore" }));

// Ana sayfa: combo.html (kombinasyon.html) doğrudan sunulur.
app.get(/^\/(?:index\.html|combo\.html|kombinasyon\.html)?$/, (req, res) => {
  res.sendFile(path.join(__dirname, "combo.html"));
});

const cache = new Map();
const CACHE_TTL = 10 * 60 * 1000;
const ERROR_CACHE_TTL = 2 * 60 * 1000;

const STEAM_APP_ID = 730;
const STEAM_CURRENCY = 1; // USD

const WEARS = [
  "Factory New",
  "Minimal Wear",
  "Field-Tested",
  "Well-Worn",
  "Battle-Scarred",
];

// Steam Market'te bu kaplamalar yalnızca aşağıdaki aşınmalarda listelenir.
// (CS2 item şeması / ByMykel CSGO-API "wears" verisiyle aynıdır.)
const FINISH_WEARS = new Map([
  ["fade", ["Factory New", "Minimal Wear"]],
  ["doppler", ["Factory New", "Minimal Wear"]],
  ["gamma doppler", ["Factory New", "Minimal Wear"]],
  ["marble fade", ["Factory New", "Minimal Wear"]],
  ["tiger tooth", ["Factory New", "Minimal Wear"]],
  ["slaughter", ["Factory New", "Minimal Wear", "Field-Tested"]],
  ["rust coat", ["Well-Worn", "Battle-Scarred"]],
]);

const KNIFE_OR_GLOVE_WORDS = /(knife|karambit|bayonet|daggers|gloves|wraps)/i;

class SteamMarketError extends Error {
  constructor(message, status = 502, code = "STEAM_ERROR") {
    super(message);
    this.name = "SteamMarketError";
    this.status = status;
    this.code = code;
  }
}

function parsePriceNumber(priceStr) {
  if (!priceStr) return null;
  const cleaned = String(priceStr).replace(/[^0-9.]/g, "");
  const num = parseFloat(cleaned);
  return Number.isFinite(num) ? num : null;
}

function normalizeName(rawName) {
  let name = String(rawName || "").trim().replace(/\s+/g, " ");
  if (!name) return { baseName: "", wear: null, isVanilla: false };

  // "★" yerine "*" yazıldıysa düzelt.
  name = name.replace(/^\*+\s*/, "★ ");

  // Katalog isimleri "★" ile başlar; kullanıcı unutmuş olabilir.
  if (!name.startsWith("★") && KNIFE_OR_GLOVE_WORDS.test(name)) {
    name = `★ ${name}`;
  }

  // Doppler/Gamma Doppler fazları Steam'de ayrı market_hash_name değildir.
  // "★ Karambit | Doppler (Ruby) (Factory New)" -> "★ Karambit | Doppler (Factory New)"
  name = name.replace(
    /(\|\s*(?:Gamma\s+)?Doppler)\s*\((Ruby|Sapphire|Black Pearl|Emerald|Phase\s*[1-4])\)/gi,
    "$1"
  );

  // İsimde aşınma varsa ayır.
  let wear = null;
  const wearMatch = name.match(
    /\s*\((Factory New|Minimal Wear|Field-Tested|Well-Worn|Battle-Scarred)\)\s*$/i
  );

  if (wearMatch) {
    wear =
      WEARS.find((w) => w.toLowerCase() === wearMatch[1].toLowerCase()) ||
      wearMatch[1];
    name = name.slice(0, wearMatch.index).trim();
  }

  const isVanilla = name.startsWith("★") && !name.includes("|");
  return { baseName: name, wear, isVanilla };
}

function getValidWears(baseName, isVanilla) {
  if (isVanilla) return [];

  // Eldivenlerde ve bıçak dışı skinlerde kaplama adı ne olursa olsun
  // 5 aşınma da vardır. (Örn. "★ Specialist Gloves | Fade" bir bıçak
  // Fade'i gibi kısıtlı değildir.)
  if (!baseName.startsWith("★") || /(gloves|wraps)/i.test(baseName)) {
    return WEARS;
  }

  const finish = baseName.split("|")[1]?.trim().toLowerCase() || "";
  return FINISH_WEARS.get(finish) || WEARS;
}

function buildMarketHashName(baseName, wear, isVanilla, stattrak = false) {
  let name = baseName;

  if (stattrak) {
    name = name.startsWith("★")
      ? name.replace(/^★\s*/, "★ StatTrak™ ")
      : `StatTrak™ ${name}`;
  }

  if (isVanilla) return name;
  return `${name} (${wear})`;
}

async function getUsdTryRate() {
  const key = "usd_try";
  const cached = cache.get(key);
  if (cached && Date.now() - cached.time < CACHE_TTL) {
    return cached.value;
  }

  let res;
  try {
    res = await fetch("https://open.er-api.com/v6/latest/USD", {
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    const err = new Error(
      "USD/TRY kuru alınamadı. İnternet bağlantısını kontrol et."
    );
    err.status = 502;
    err.code = "RATE_UNAVAILABLE";
    throw err;
  }

  if (!res.ok) {
    const err = new Error(`USD/TRY kuru alınamadı (HTTP ${res.status}).`);
    err.status = 502;
    err.code = "RATE_UNAVAILABLE";
    throw err;
  }

  const data = await res.json();
  const rate = Number(data?.rates?.TRY);

  if (!rate) {
    const err = new Error("Geçersiz USD/TRY kur verisi alındı.");
    err.status = 502;
    err.code = "RATE_INVALID";
    throw err;
  }

  cache.set(key, { value: rate, time: Date.now() });
  return rate;
}

async function getSteamUsdPrice(marketHashName) {
  const key = `steam_${marketHashName.toLowerCase()}`;
  const cached = cache.get(key);
  const ttl = cached?.error ? ERROR_CACHE_TTL : CACHE_TTL;

  if (cached && Date.now() - cached.time < ttl) {
    if (cached.error) throw cached.error;
    return cached.value;
  }

  const url =
    `https://steamcommunity.com/market/priceoverview/?appid=${STEAM_APP_ID}` +
    `&currency=${STEAM_CURRENCY}&market_hash_name=${encodeURIComponent(marketHashName)}`;

  let res;
  try {
    res = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) CS2Combo/1.0",
        Accept: "application/json, text/plain, */*",
        "Accept-Language": "en-US,en;q=0.9",
      },
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    const error = new SteamMarketError(
      "Steam Market'e bağlanılamadı. İnternet bağlantısını kontrol et.",
      502,
      "STEAM_UNREACHABLE"
    );
    cache.set(key, { error, time: Date.now() });
    throw error;
  }

  if (res.status === 429) {
    const error = new SteamMarketError(
      "Steam Market istek limiti aşıldı. Lütfen birkaç dakika sonra tekrar dene.",
      429,
      "RATE_LIMITED"
    );
    cache.set(key, { error, time: Date.now() });
    throw error;
  }

  if (!res.ok) {
    const error = new SteamMarketError(
      `Steam yanıt vermedi (HTTP ${res.status}).`,
      502,
      "STEAM_HTTP"
    );
    cache.set(key, { error, time: Date.now() });
    throw error;
  }

  let data;
  try {
    data = await res.json();
  } catch {
    const error = new SteamMarketError(
      "Steam Market geçersiz bir yanıt döndü.",
      502,
      "STEAM_INVALID_RESPONSE"
    );
    cache.set(key, { error, time: Date.now() });
    throw error;
  }

  if (data?.success === false) {
    const error = new SteamMarketError(
      `Steam Market'te "${marketHashName}" bulunamadı. İsim ve aşınma bilgisini kontrol et.`,
      404,
      "NOT_FOUND"
    );
    cache.set(key, { error, time: Date.now() });
    throw error;
  }

  const price =
    parsePriceNumber(data.lowest_price) ??
    parsePriceNumber(data.median_price);

  if (price === null) {
    const error = new SteamMarketError(
      `Steam Market'te "${marketHashName}" için aktif ilan/fiyat yok. ` +
        "Bu aşınma listelenmiyor olabilir; farklı bir aşınma dene.",
      404,
      "NO_LISTINGS"
    );
    cache.set(key, { error, time: Date.now() });
    throw error;
  }

  cache.set(key, { value: price, time: Date.now() });
  return price;
}

app.get("/api/price", async (req, res) => {
  const rawName = (req.query.name || "").trim();
  const requestedWear = (req.query.wear || "").trim();

  if (!rawName) {
    return res.status(400).json({
      error: "Skin adı gerekli.",
      code: "NAME_REQUIRED",
    });
  }

  const { baseName, wear: nameWear, isVanilla } = normalizeName(rawName);
  const validWears = getValidWears(baseName, isVanilla);

  // İsimde aşınma varsa o kullanılır; yoksa query'deki aşınma.
  let wear = nameWear || requestedWear || "";

  if (wear && !WEARS.includes(wear)) {
    return res.status(400).json({
      error: `Geçersiz aşınma değeri: "${wear}".`,
      code: "INVALID_WEAR",
      marketHashName: baseName,
      validWears,
    });
  }

  if (!isVanilla) {
    if (!wear) wear = validWears[0] || "Factory New";

    if (!validWears.includes(wear)) {
      return res.status(400).json({
        error:
          `"${baseName}" için "${wear}" aşınması Steam Market'te yok. ` +
          `Geçerli aşınmalar: ${validWears.join(", ")}.`,
        code: "INVALID_WEAR",
        marketHashName: baseName,
        validWears,
        suggestedWear: validWears[0],
      });
    }
  }

  const stattrak = req.query.stattrak === "1";
  const marketHashName = buildMarketHashName(
    baseName,
    wear,
    isVanilla,
    stattrak
  );

  try {
    const [usd, exchangeRate] = await Promise.all([
      getSteamUsdPrice(marketHashName),
      getUsdTryRate(),
    ]);

    res.json({
      name: baseName,
      wear: isVanilla ? null : wear,
      marketHashName,
      usd: Number(usd.toFixed(2)),
      try: Number((usd * exchangeRate).toFixed(2)),
      exchangeRate,
      validWears,
    });
  } catch (err) {
    const status = err.status || 500;
    const body = {
      error: err.message || "Fiyat sorgulanırken hata oluştu.",
      code: err.code || "PRICE_ERROR",
      marketHashName,
      validWears,
    };

    if (status >= 500) {
      console.error("Fiyat hatası:", err);
    }

    res.status(status).json(body);
  }
});
// Skin kataloğu: tarayıcı doğrudan GitHub'a gitmesin, sunucu çekip önbellekte tutsun.
const SKINS_URL =
  "https://raw.githubusercontent.com/ByMykel/CSGO-API/main/public/api/en/skins.json";
const SKINS_TTL = 6 * 60 * 60 * 1000;
let skinsCache = null;

app.get("/api/skins", async (req, res) => {
  try {
    if (!skinsCache || Date.now() - skinsCache.time > SKINS_TTL) {
      const r = await fetch(SKINS_URL, { signal: AbortSignal.timeout(60000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const data = await r.json();

      const slim = data
        .filter((x) => x && x.name && x.image)
        .map((x) => ({
          name: x.name,
          image: x.image,
          category: x.category ? { name: x.category.name } : null,
          weapon: x.weapon ? { name: x.weapon.name } : null,
          pattern: x.pattern ? { id: x.pattern.id } : null,
                    stattrak: x.stattrak === true,
                    description: x.description ? String(x.description).slice(0, 500) : "",
          rarity: x.rarity ? { name: x.rarity.name, color: x.rarity.color } : null,
          min_float: typeof x.min_float === "number" ? x.min_float : null,
          max_float: typeof x.max_float === "number" ? x.max_float : null,
          souvenir: x.souvenir === true,
          team: x.team ? x.team.name : "",
          collection:
            Array.isArray(x.collections) && x.collections[0]
              ? x.collections[0].name
              : "",
          crates: Array.isArray(x.crates)
            ? x.crates.slice(0, 6).map((c) => c.name)
            : [],
          wears: Array.isArray(x.wears)
            ? x.wears.map((w) => ({ name: w.name }))
            : [],
        }));

      skinsCache = { time: Date.now(), body: JSON.stringify(slim) };
    }

    res.type("application/json").send(skinsCache.body);
  } catch (err) {
    if (skinsCache) {
      return res.type("application/json").send(skinsCache.body);
    }
    console.error("Skin kataloğu hatası:", err);
    res.status(502).json({
      error: "Skin kataloğu alınamadı.",
      code: "SKINS_UNAVAILABLE",
    });
  }
});

// Aşınmaya göre skin görselleri (her aşınmanın kendi resmi).
const WEAR_URL =
  "https://raw.githubusercontent.com/ByMykel/CSGO-API/main/public/api/en/skins_not_grouped.json";
let wearCache = null;
let wearLoading = null;

async function buildWearImages() {
  const r = await fetch(WEAR_URL, { signal: AbortSignal.timeout(120000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);

  let data = await r.json();
  const map = {};

  for (const x of data) {
    const hash = x && x.market_hash_name;
    if (!hash || !x.image) continue;
    if (/^(StatTrak|Souvenir)/.test(hash)) continue;
    map[hash] = x.image;
  }

  data = null;
  return JSON.stringify(map);
}

app.get("/api/wear-images", async (req, res) => {
  try {
    if (!wearCache || Date.now() - wearCache.time > SKINS_TTL) {
      if (!wearLoading) {
        wearLoading = buildWearImages().finally(() => {
          wearLoading = null;
        });
      }
      wearCache = { time: Date.now(), body: await wearLoading };
    }

    res.type("application/json").send(wearCache.body);
  } catch (err) {
    if (wearCache) {
      return res.type("application/json").send(wearCache.body);
    }
    console.error("Aşınma görselleri hatası:", err);
    res.status(502).json({ error: "Aşınma görselleri alınamadı." });
  }
});
// Sticker listesi (renk analizi için) ve sticker fiyatı.
const STICKERS_URL =
  "https://raw.githubusercontent.com/ByMykel/CSGO-API/main/public/api/en/stickers.json";
let stickersCache = null;

app.get("/api/stickers", async (req, res) => {
  try {
    if (!stickersCache || Date.now() - stickersCache.time > SKINS_TTL) {
      const r = await fetch(STICKERS_URL, { signal: AbortSignal.timeout(60000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const data = await r.json();

      const slim = data
        .filter((x) => x && x.name && x.image)
        .map((x) => ({
          name: x.name,
          market_hash_name: x.market_hash_name || x.name,
          image: x.image,
          effect: x.effect || "",
          type: x.type || "",
          team: x.tournament_team || (x.team && x.team.name) || "",
          event:
            x.tournament_event || (x.tournament && x.tournament.name) || "",
        }));

      stickersCache = { time: Date.now(), body: JSON.stringify(slim) };
    }

    res.type("application/json").send(stickersCache.body);
  } catch (err) {
    if (stickersCache) {
      return res.type("application/json").send(stickersCache.body);
    }
    console.error("Sticker listesi hatası:", err);
    res.status(502).json({
      error: "Sticker listesi alınamadı.",
      code: "STICKERS_UNAVAILABLE",
    });
  }
});

app.get("/api/sticker-price", async (req, res) => {
  const name = String(req.query.name || "").trim();

  if (!name.startsWith("Sticker | ")) {
    return res.status(400).json({
      error: "Geçersiz sticker adı.",
      code: "INVALID_STICKER",
    });
  }

  try {
    const [usd, exchangeRate] = await Promise.all([
      getSteamUsdPrice(name),
      getUsdTryRate(),
    ]);

    res.json({
      marketHashName: name,
      usd: Number(usd.toFixed(2)),
      try: Number((usd * exchangeRate).toFixed(2)),
      exchangeRate,
    });
  } catch (err) {
    res.status(err.status || 500).json({
      error: err.message || "Sticker fiyatı alınamadı.",
      code: err.code || "PRICE_ERROR",
      marketHashName: name,
    });
  }
});
  }
// Skinport fiyatları (ücretsiz, anahtar gerektirmez, 5 dakikada bir yenilenir).
const SKINPORT_URL =
  "https://api.skinport.com/v1/items?app_id=730&currency=EUR&tradable=0";
const SKINPORT_TTL = 5 * 60 * 1000;
let skinportCache = null;
let skinportLoading = null;
let ratesCache = null;

async function getRates() {
  if (ratesCache && Date.now() - ratesCache.time < 10 * 60 * 1000) {
    return ratesCache.value;
  }

  const r = await fetch("https://open.er-api.com/v6/latest/USD", {
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw new Error(`Kur alınamadı (HTTP ${r.status}).`);

  const data = await r.json();
  const eur = Number(data?.rates?.EUR);
  const tl = Number(data?.rates?.TRY);
  if (!eur || !tl) throw new Error("Geçersiz kur verisi.");

  ratesCache = { time: Date.now(), value: { eur, tl } };
  return ratesCache.value;
}

async function loadSkinport() {
  const r = await fetch(SKINPORT_URL, {
    headers: { "Accept-Encoding": "br" },
    signal: AbortSignal.timeout(60000),
  });
  if (!r.ok) throw new Error(`Skinport yanıt vermedi (HTTP ${r.status}).`);

  const data = await r.json();
  const map = new Map();

  for (const x of data) {
    if (!x || !x.market_hash_name) continue;
    map.set(x.market_hash_name, {
      min: x.min_price,
      suggested: x.suggested_price,
      quantity: x.quantity || 0,
      url: x.item_page || "",
    });
  }

  return map;
}

app.get("/api/skinport-price", async (req, res) => {
  const name = String(req.query.name || "").trim();

  if (!name) {
    return res.status(400).json({
      error: "Skin adı gerekli.",
      code: "NAME_REQUIRED",
    });
  }

  try {
    if (!skinportCache || Date.now() - skinportCache.time > SKINPORT_TTL) {
      if (!skinportLoading) {
        skinportLoading = loadSkinport().finally(() => {
          skinportLoading = null;
        });
      }

      try {
        skinportCache = { time: Date.now(), map: await skinportLoading };
      } catch (err) {
        if (!skinportCache) throw err;
      }
    }

    const item = skinportCache.map.get(name);

    if (!item) {
      return res.status(404).json({
        error: "Bu ürün Skinport'ta listelenmiyor.",
        code: "NOT_FOUND",
      });
    }

    if (item.min == null || !item.quantity) {
      return res.status(404).json({
        error: "Skinport'ta şu an satışta yok.",
        code: "NO_LISTINGS",
      });
    }

    const { eur, tl } = await getRates();
    const toUsd = (v) => (v == null ? null : Number((v / eur).toFixed(2)));
    const toTry = (v) =>
      v == null ? null : Number(((v / eur) * tl).toFixed(2));

    res.json({
      marketHashName: name,
      minUsd: toUsd(item.min),
      minTry: toTry(item.min),
      suggestedUsd: toUsd(item.suggested),
      suggestedTry: toTry(item.suggested),
      quantity: item.quantity,
      url: item.url,
    });
  } catch (err) {
    console.error("Skinport hatası:", err);
    res.status(502).json({
      error: "Skinport fiyatı alınamadı.",
      code: "SKINPORT_UNAVAILABLE",
    });
  }
});

app.listen(PORT, () => {


  console.log(`Sunucu çalışıyor -> http://localhost:${PORT}/`);
});

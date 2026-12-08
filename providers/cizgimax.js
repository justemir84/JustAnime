/**
 * cizgimax - CizgiMax (cizgimax.online) provider for Nuvio
 *
 * Akis:
 *   TMDB id -> TMDB basligi (tr) + orijinal + alternatif basliklar + yil
 *   -> https://cizgimax.online/ara/?q=... arama sonuclari
 *   -> /diziler/{slug}-izle/ (baslik + yil dogrulamasi + bolum listesi)
 *   -> /{slug}-{sezon}-sezon-{bolum}-bolum-izle/
 *   -> sayfadaki base64 "servers" / "serversByLang" JSON'unu coz
 *   -> her sunucuyu coz:
 *        dzen (native)  : /api/np-resolve/?t=... -> tau-video.xyz/api/video/{id}
 *                         -> dogrudan MP4 URL'leri (480p/720p/1080p)
 *        iframe (dzen)  : /oynat/?t=... -> dzen.ru/embed/... -> HLS (okcdn)
 *        iframe (drive) : /oynat/?t=... -> drive.google.com/file/d/ID -> direkt indirme
 *        sibnet         : telif nedeniyle 403 -> atlanir
 *        media          : upstream 502 -> atlanir
 *
 * Notlar:
 * - Site film degil dizi/cizgi film agirlikli; supportedTypes "tv".
 * - Bazi dizilerde site sezonlari TMDB sezonlariyla birebir ortusmez
 *   (or. Naruto Shippuden TMDB'de 20 sezon / sitede 1 sezon). Bu yuzden once
 *   dogrudan S/E eslesmesi denenir, olmazsa TMDB sezon bolum sayilarindan
 *   hesaplanan "mutlak bolum" sirasina dusulur.
 * - Hermes/QuickJS uyumlu ES5 sozdizimi: yalnizca var/function/Promise.
 * - Site /ara ucnoktasi hizli istekte 429 (rate limit) dondurur; bu yuzden
 *   site istekleri siraya alinir, aralarinda kisa bekleme vardir ve sonuclar
 *   (TMDB, arama, dizi sayfasi, bolum sunuculari) oturum boyunca onbelleklenir.
 */
(function () {
  "use strict";

  var BASE = "https://cizgimax.online";
  var UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
  var TMDB_KEY_FALLBACK = "439c478a771f35c05022f9feabcca01c";
  var TIMEOUT = 11000;
  var DEADLINE = 22000;
  // Nuvio plugin calistirma suresi 60 sn; guvenli tavan.
  var MAX_TOTAL = 45000;
  var SEARCH_CAP = 26000;
  var CHOOSE_CAP = 36000;
  var TAG = "[cizgimax]";
  var SITE_INTERVAL = 300;
  var seriesCache = {};
  var searchCache = {};
  var targetCache = {};
  var episodeCache = {};
  var infoCache = {};
  var lastSiteAt = 0;
  var siteQueue = Promise.resolve();
  var blockedUntil = 0;
  var blockedLogged = false;
  var START = 0;

  // ---------------------------------------------------------------- helpers

  function log(msg) {
    try { console.log(TAG + " " + msg); } catch (e) { /* yok */ }
  }

  function getSettings(settings) {
    if (typeof SCRAPER_SETTINGS !== "undefined" && SCRAPER_SETTINGS) return SCRAPER_SETTINGS;
    return settings || {};
  }

  function getTmdbKey(settings) {
    var s = getSettings(settings);
    return s.tmdbApiKey ||
      (typeof TMDB_API_KEY !== "undefined" ? TMDB_API_KEY : "") ||
      TMDB_KEY_FALLBACK;
  }

  function withTimeout(promise, ms) {
    if (typeof setTimeout !== "function") return promise;
    return new Promise(function (resolve, reject) {
      var done = false;
      var timer = setTimeout(function () {
        if (done) return;
        done = true;
        reject(new Error("timeout"));
      }, ms);
      promise.then(function (value) {
        if (done) return;
        done = true;
        if (typeof clearTimeout === "function") clearTimeout(timer);
        resolve(value);
      }, function (err) {
        if (done) return;
        done = true;
        if (typeof clearTimeout === "function") clearTimeout(timer);
        reject(err);
      });
    });
  }

  function request(url, headers) {
    if (START && Date.now() - START > MAX_TOTAL) {
      return Promise.reject(new Error("deadline"));
    }
    var p;
    try {
      p = fetch(url, { headers: headers || { "User-Agent": UA } }).then(function (res) {
        return res.text().then(function (text) {
          return { status: res.status, url: res.url || "", text: text, headers: res.headers };
        });
      });
    } catch (e) {
      return Promise.reject(e);
    }
    return withTimeout(p, TIMEOUT);
  }

  function fetchRetry(url, headers, retries) {
    var left = (typeof retries === "number") ? retries : 1;
    function go() {
      return request(url, headers).then(function (res) {
        if (res && res.status > 0 && res.status < 500) return res;
        if (left-- > 0) return go();
        return res || null;
      }, function () {
        if (left-- > 0) return go();
        return null;
      });
    }
    return go();
  }

  function delay(ms) {
    if (!(ms > 0) || typeof setTimeout !== "function") return Promise.resolve();
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  // Site isteklerini siralar ve aralarinda kisa bekleme koyar; ardisik
  // bircok istek atinca site 429 (rate limit) donduruyor.
  function siteBlocked() {
    return blockedUntil > 0 && Date.now() < blockedUntil;
  }

  function siteFetch(url, headers, retries) {
    if (siteBlocked()) return Promise.resolve(null);

    function run() {
      if (siteBlocked()) return null;
      var wait = SITE_INTERVAL - (Date.now() - lastSiteAt);
      return delay(wait > 0 ? wait : 0).then(function () {
        lastSiteAt = Date.now();
        return fetchRetry(url, headers, retries);
      }).then(function (res) {
        if (res && res.status === 429) {
          var ra = 0;
          try {
            ra = parseInt(res.headers && res.headers.get ? res.headers.get("retry-after") : "0", 10) || 0;
          } catch (e) { ra = 0; }
          var cool = ra > 0 ? Math.min(ra, 900) : 60;
          blockedUntil = Date.now() + cool * 1000;
          if (!blockedLogged) {
            blockedLogged = true;
            log("Site istek siniri (429); " + cool + " sn bekleniyor");
          }
        } else if (res && res.status > 0 && res.status < 400) {
          blockedLogged = false;
        }
        return res;
      });
    }

    var p = siteQueue.then(run, run);
    siteQueue = p.then(function () {}, function () {});
    return p;
  }

  function siteHeaders(referer) {
    return {
      "User-Agent": UA,
      "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "tr-TR,tr;q=0.9,en;q=0.8",
      "Referer": referer || (BASE + "/")
    };
  }

  function tauHeaders() {
    return {
      "User-Agent": UA,
      "Accept": "application/json, text/plain, */*",
      "Accept-Language": "tr-TR,tr;q=0.9,en;q=0.8",
      "Origin": "null"
    };
  }

  function safeJson(text) {
    try { return JSON.parse(text); } catch (e) { return null; }
  }

  function absolute(href, base) {
    href = String(href || "");
    if (!href) return "";
    if (/^https?:\/\//i.test(href)) return href;
    var b = base || (BASE + "/");
    if (href.charAt(0) === "/") {
      var idx = b.indexOf("://");
      var hostEnd = b.indexOf("/", idx + 3);
      if (hostEnd === -1) return b + href;
      return b.slice(0, hostEnd) + href;
    }
    var clean = b.split("#")[0].split("?")[0];
    return clean.slice(0, clean.lastIndexOf("/") + 1) + href;
  }

  function decodeEntities(text) {
    var s = String(text || "");
    s = s.replace(/&#x([0-9a-f]+);/gi, function (_, hex) {
      return String.fromCharCode(parseInt(hex, 16));
    });
    s = s.replace(/&#(\d+);/g, function (_, dec) {
      return String.fromCharCode(parseInt(dec, 10));
    });
    return s
      .replace(/&quot;/gi, '"')
      .replace(/&#0*39;/gi, "'")
      .replace(/&apos;/gi, "'")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&");
  }

  function stripTags(text) {
    return decodeEntities(String(text || "").replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
  }

  var TR_MAP = {
    "ı": "i", "İ": "i", "ş": "s", "Ş": "s", "ğ": "g", "Ğ": "g",
    "ü": "u", "Ü": "u", "ö": "o", "Ö": "o", "ç": "c", "Ç": "c",
    "â": "a", "Â": "a", "î": "i", "Î": "i", "û": "u", "Û": "u",
    "é": "e", "è": "e", "ê": "e", "á": "a", "à": "a", "ä": "a",
    "å": "a", "ñ": "n", "ø": "o", "æ": "ae", "ß": "ss",
    "'": "", "’": ""
  };

  function norm(text) {
    var src = String(text || "");
    var out = "";
    for (var i = 0; i < src.length; i++) {
      var ch = src.charAt(i);
      out += (TR_MAP[ch] !== undefined ? TR_MAP[ch] : ch);
    }
    return out
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function uniqueTitles(list) {
    var out = [], seen = {};
    for (var i = 0; i < list.length; i++) {
      var t = String(list[i] || "").trim();
      if (!t) continue;
      var k = norm(t);
      if (!k || seen[k]) continue;
      seen[k] = 1;
      out.push(t);
    }
    return out;
  }

  // ------------------------------------------------------------ base64/json

  var B64CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

  function b64ToBytes(str) {
    str = String(str || "").replace(/[^A-Za-z0-9+/=]/g, "");
    var bytes = "";
    var i = 0;
    while (i < str.length) {
      var c1 = B64CHARS.indexOf(str.charAt(i++));
      var c2 = B64CHARS.indexOf(str.charAt(i++));
      var c3 = B64CHARS.indexOf(str.charAt(i++));
      var c4 = B64CHARS.indexOf(str.charAt(i++));
      if (c1 < 0 || c2 < 0) break;
      var n = (c1 << 18) | (c2 << 12) | ((c3 < 0 ? 0 : c3) << 6) | (c4 < 0 ? 0 : c4);
      bytes += String.fromCharCode((n >> 16) & 255);
      if (c3 >= 0) bytes += String.fromCharCode((n >> 8) & 255);
      if (c4 >= 0) bytes += String.fromCharCode(n & 255);
    }
    return bytes;
  }

  function utf8FromBytes(bytes) {
    var out = "";
    var i = 0;
    var len = bytes.length;
    while (i < len) {
      var c = bytes.charCodeAt(i++);
      if (c < 0x80) {
        out += String.fromCharCode(c);
      } else if (c >= 0xc0 && c < 0xe0) {
        var c2 = bytes.charCodeAt(i++);
        out += String.fromCharCode(((c & 0x1f) << 6) | (c2 & 0x3f));
      } else if (c >= 0xe0 && c < 0xf0) {
        var d2 = bytes.charCodeAt(i++);
        var d3 = bytes.charCodeAt(i++);
        out += String.fromCharCode(((c & 0x0f) << 12) | ((d2 & 0x3f) << 6) | (d3 & 0x3f));
      } else if (c >= 0xf0 && c < 0xf8) {
        var e2 = bytes.charCodeAt(i++);
        var e3 = bytes.charCodeAt(i++);
        var e4 = bytes.charCodeAt(i++);
        var cp = (((c & 0x07) << 18) | ((e2 & 0x3f) << 12) | ((e3 & 0x3f) << 6) | (e4 & 0x3f)) - 0x10000;
        out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
      } else {
        out += String.fromCharCode(c);
      }
    }
    return out;
  }

  function b64DecodeUtf8(str) {
    return utf8FromBytes(b64ToBytes(str));
  }

  function extractVar(html, name) {
    var re = new RegExp("var\\s+" + name + "\\s*=\\s*JSON\\.parse\\(atob\\((\"(?:\\\\.|[^\"\\\\])*\")\\)\\)");
    var m = String(html || "").match(re);
    if (!m) return null;
    var literal;
    try { literal = JSON.parse(m[1]); } catch (e) { return null; }
    try { return JSON.parse(b64DecodeUtf8(literal)); } catch (e2) { return null; }
  }

  function extractServers(html) {
    var list = extractVar(html, "servers");
    if (list && list.length) return list;
    var byLang = extractVar(html, "serversByLang");
    if (byLang) {
      var out = [];
      for (var k in byLang) {
        if (!byLang.hasOwnProperty(k)) continue;
        var arr = byLang[k];
        if (arr && arr.length) out = out.concat(arr);
      }
      if (out.length) return out;
    }
    return [];
  }

  // ------------------------------------------------------------------ TMDB

  function tmdbInfo(tmdbId, isTv, apiKey) {
    var path = isTv ? "tv" : "movie";
    var cacheKey = path + ":" + tmdbId + ":" + apiKey;
    if (infoCache[cacheKey]) return infoCache[cacheKey];

    var url = "https://api.themoviedb.org/3/" + path + "/" + encodeURIComponent(tmdbId) +
      "?api_key=" + encodeURIComponent(apiKey) +
      "&language=tr-TR&append_to_response=alternative_titles";

    var p = fetchRetry(url, { "User-Agent": UA, "Accept": "application/json" }, 1).then(function (res) {
      if (!res || res.status >= 400) return null;
      var d = safeJson(res.text);
      if (!d || d.success === false) return null;

      var main = isTv ? (d.name || "") : (d.title || "");
      var original = isTv ? (d.original_name || "") : (d.original_title || "");
      var altRaw = (d.alternative_titles && (isTv ? d.alternative_titles.results : d.alternative_titles.titles)) || [];
      var alternatives = [];
      for (var i = 0; i < altRaw.length && alternatives.length < 12; i++) {
        var t = altRaw[i] && altRaw[i].title;
        if (t) alternatives.push(t);
      }

      var seasons = [];
      var total = 0;
      if (isTv && d.seasons && d.seasons.length) {
        for (var j = 0; j < d.seasons.length; j++) {
          var sn = d.seasons[j];
          if (!sn || !sn.season_number || sn.season_number <= 0) continue;
          var count = parseInt(sn.episode_count, 10) || 0;
          seasons.push({ n: sn.season_number, count: count });
          total += count;
        }
      }

      return {
        title: main,
        original: original,
        alternatives: alternatives,
        year: String((isTv ? d.first_air_date : d.release_date) || "").slice(0, 4),
        seasons: seasons,
        totalEpisodes: total
      };
    });

    infoCache[cacheKey] = p;
    p.then(function (v) {
      if (!v) delete infoCache[cacheKey];
    }, function () {
      delete infoCache[cacheKey];
    });
    return p;
  }

  // -------------------------------------------------------------- arama

  function parseSearch(html) {
    var blocks = String(html || "").split('<div class="film-item');
    var out = [];
    for (var i = 1; i < blocks.length; i++) {
      var b = blocks[i];
      var hrefM = b.match(/href="(\/(?:diziler|film)\/[^"]+)"/);
      if (!hrefM) continue;
      var nameM = b.match(/data-anime-name="([^"]*)"/) ||
        b.match(/class="film-name"[^>]*>([\s\S]*?)<\/a>/);
      var name = nameM ? stripTags(nameM[1]) : "";
      if (!name) continue;
      var names = [name];
      var altM = b.match(/data-alt-title="([^"]*)"/);
      if (altM) {
        var alt = stripTags(altM[1]);
        if (alt) names.push(alt);
      }
      out.push({ href: hrefM[1], name: name, names: names });
    }
    return out;
  }

  function searchSite(query) {
    if (searchCache[query]) return searchCache[query];

    var url = BASE + "/ara/?q=" + encodeURIComponent(query);
    var p = siteFetch(url, siteHeaders(BASE + "/"), 1).then(function (res) {
      if (!res || res.status >= 400) return [];
      return parseSearch(res.text);
    });

    searchCache[query] = p;
    p.then(function (items) {
      if (!items || !items.length) delete searchCache[query];
    }, function () {
      delete searchCache[query];
    });
    return p;
  }

  function matchScore(name, title) {
    var n = norm(name);
    var t = norm(title);
    if (!n || !t) return 0;
    if (n === t) return 10;
    if (n.indexOf(t) !== -1 || t.indexOf(n) !== -1) return 6;

    var words = t.split(" ");
    var good = [];
    for (var i = 0; i < words.length; i++) {
      if (words[i].length > 2) good.push(words[i]);
    }
    if (!good.length) return 0;
    for (var j = 0; j < good.length; j++) {
      if (n.indexOf(good[j]) === -1) return 0;
    }
    return 4;
  }

  function itemScore(item, titles) {
    var best = 0;
    var names = item.names || [item.name];
    for (var i = 0; i < names.length; i++) {
      for (var j = 0; j < titles.length; j++) {
        var s = matchScore(names[i], titles[j]);
        if (s > best) best = s;
      }
    }
    return best;
  }

  var CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

  // ------------------------------------------------------- dizi/bolum sayfa

  function parseEpisodes(html) {
    var re = /href="([^"]*?-(\d+)-sezon-(\d+)-bolum-izle\/)"/g;
    var seen = {};
    var list = [];
    var map = {};
    var m;
    while ((m = re.exec(html)) !== null) {
      var href = m[1];
      if (seen[href]) continue;
      seen[href] = 1;
      var s = parseInt(m[2], 10);
      var e = parseInt(m[3], 10);
      var item = { href: href, s: s, e: e };
      list.push(item);
      var key = s + "-" + e;
      if (!map[key]) map[key] = href;
    }
    return { list: list, map: map };
  }

  function loadSeries(href) {
    var key = href;
    if (seriesCache[key]) return seriesCache[key];

    var url = absolute(href, BASE + "/");
    var p = siteFetch(url, siteHeaders(BASE + "/"), 1).then(function (res) {
      if (!res || res.status >= 400) return null;
      var html = res.text;

      var name = (html.match(/anime-banner-title">([^<]+)</) || [])[1] || "";
      if (!name) name = (html.match(/<title>([^<]+)<\/title>/) || [])[1] || "";
      name = stripTags(name).replace(/\s*-\s*CizgiMax.*$/i, "").trim();

      var year = (html.match(/Yay[ıi]n Y[ıi]l[ıi]:<\/span><strong>(\d{4})/) || [])[1] ||
        (html.match(/"datePublished"\s*:\s*"(\d{4})/) || [])[1] || "";

      var eps = parseEpisodes(html);
      if (!eps.list.length) return null;

      return {
        href: href,
        url: url,
        name: name,
        year: year,
        list: eps.list,
        map: eps.map
      };
    });

    seriesCache[key] = p;
    p.then(function (series) {
      if (!series) delete seriesCache[key];
    }, function () {
      delete seriesCache[key];
    });
    return p;
  }

  function chooseCandidate(list, info) {
    var firstSeries = null;
    var firstCand = null;

    function step(i) {
      if (i >= list.length || i >= 3 || (START && Date.now() - START > CHOOSE_CAP)) {
        if (firstSeries) {
          return { candidate: firstCand, series: firstSeries, yearMismatch: true };
        }
        return null;
      }
      var cand = list[i];
      return loadSeries(cand.href).then(function (series) {
        if (series) {
          if (!firstSeries) {
            firstSeries = series;
            firstCand = cand;
          }
          var ok = true;
          if (info.year && series.year) {
            ok = Math.abs(parseInt(info.year, 10) - parseInt(series.year, 10)) <= 1;
          }
          if (ok) {
            return { candidate: cand, series: series, yearMismatch: false };
          }
        }
        return step(i + 1);
      });
    }

    return step(0);
  }

  function slugify(title) {
    var s = norm(title);
    if (!s) return "";
    return s.replace(/ /g, "-");
  }

  function directCandidate(href, info) {
    return loadSeries(href).then(function (series) {
      if (!series) return null;
      var ok = true;
      if (info.year && series.year) {
        ok = Math.abs(parseInt(info.year, 10) - parseInt(series.year, 10)) <= 1;
      }
      if (!ok) return null;
      return {
        candidate: { href: href, names: [series.name] },
        series: series,
        yearMismatch: false
      };
    }, function () {
      return null;
    });
  }

  function searchAndChoose(titles, info) {
    var queries = [];
    var seenQ = {};
    for (var i = 0; i < titles.length && queries.length < 5; i++) {
      var t = titles[i];
      if (!t || seenQ[t]) continue;
      if (CJK_RE.test(t)) continue;
      seenQ[t] = 1;
      queries.push(t);
    }

    var candidates = {};
    var order = [];
    var best = 0;

    function step(idx) {
      if (idx >= queries.length) return Promise.resolve();
      // Yeterince iyi bir eslesme bulunduysa siteyi fazla yorma.
      if (best >= 8) return Promise.resolve();
      if (START && Date.now() - START > SEARCH_CAP) return Promise.resolve();
      var queryTitles = [queries[idx]];
      return searchSite(queries[idx]).then(function (items) {
        var qBest = 0;
        for (var j = 0; j < items.length; j++) {
          var it = items[j];
          var sc = itemScore(it, titles);
          if (sc <= 0) continue;
          // Erken cikis yalnizca o sorguya ozel eslesmeye bakmalidir; aksi
          // halde "Naruto" sonucu "Naruto Shippuden" aramasini erken keser.
          var qs = itemScore(it, queryTitles);
          if (qs > qBest) qBest = qs;
          if (!candidates[it.href]) {
            candidates[it.href] = { href: it.href, names: it.names, score: sc };
            order.push(candidates[it.href]);
          } else if (sc > candidates[it.href].score) {
            candidates[it.href].score = sc;
          }
        }
        if (qBest > best) best = qBest;
        return step(idx + 1);
      }, function () {
        return step(idx + 1);
      });
    }

    return step(0).then(function () {
      order.sort(function (a, b) { return b.score - a.score; });
      if (!order.length) return null;
      return chooseCandidate(order, info);
    });
  }

  function findTargetUncached(titles, info) {
    // 1) Basliktan dogrudan slug tahmini: arama istegini (ve rate limit
    //    riskini) buyuk olcude azaltir.
    var slug = slugify(titles[0] || "");
    if (!slug) return searchAndChoose(titles, info);

    var href = "/diziler/" + slug + "-izle/";
    return directCandidate(href, info).then(function (chosen) {
      if (chosen) return chosen;
      return searchAndChoose(titles, info);
    });
  }

  function findTarget(titles, info) {
    var sig = titles.join("|") + "#" + (info.year || "");
    if (targetCache[sig]) return targetCache[sig];

    var p = findTargetUncached(titles, info);
    targetCache[sig] = p;
    p.then(function (chosen) {
      if (!chosen) delete targetCache[sig];
    }, function () {
      delete targetCache[sig];
    });
    return p;
  }

  function pickEpisode(series, s, e, info) {
    var href = series.map[s + "-" + e];

    if (!href && info && info.seasons && info.seasons.length) {
      var abs = 0;
      for (var i = 0; i < info.seasons.length; i++) {
        if (info.seasons[i].n < s) abs += info.seasons[i].count;
      }
      abs += e;
      if (abs > 0) {
        var idx = abs - 1;
        if (idx >= series.list.length) idx = series.list.length - 1;
        href = series.list[idx].href;
        log("S" + s + "E" + e + " dogrudan yok, mutlak bolum " + abs + " kullanildi");
      }
    }

    return href || "";
  }

  // --------------------------------------------------------------- cozumleme

  function langLabel(lang) {
    if (lang === "dub") return "Dublaj";
    if (lang === "sub") return "Altyazi";
    if (lang === "any") return "";
    return lang ? String(lang) : "";
  }

  function qualityNumber(q) {
    var m = String(q || "").match(/(\d{3,4})/);
    if (!m) return 0;
    var n = parseInt(m[1], 10) || 0;
    return n >= 2000 ? 2160 : n;
  }

  function normQuality(label) {
    var s = String(label || "").toLowerCase();
    if (/4k|2160/.test(s)) return "4K";
    var m = s.match(/(\d{3,4})p/);
    if (m) return m[1] + "p";
    return "";
  }

  function hlsQuality(master) {
    var best = 0;
    var re = /RESOLUTION=(\d+)x(\d+)/g;
    var m;
    while ((m = re.exec(String(master || ""))) !== null) {
      var h = parseInt(m[2], 10);
      if (h > best) best = h;
    }
    if (!best) return "";
    if (best >= 2000) return "4K";
    if (best >= 1400) return "1440p";
    if (best >= 1000) return "1080p";
    if (best >= 700) return "720p";
    if (best >= 450) return "480p";
    return best + "p";
  }

  function extractHls(html) {
    var m = String(html || "").match(/"streams"\s*:\s*\[\s*\{\s*"url"\s*:\s*"([^"]+?)"\s*,\s*"type"\s*:\s*"hls"/);
    if (m) return m[1].replace(/\\\//g, "/");
    var m2 = String(html || "").match(/https?:\/\/[^"'\s\\]+\.m3u8[^"'\s\\]*/);
    return m2 ? m2[0].replace(/\\\//g, "/") : "";
  }

  function extractMp4(html) {
    var m = String(html || "").match(/https?:\/\/[^"'\s\\]+\.mp4[^"'\s\\]*/);
    return m ? m[0].replace(/\\\//g, "/") : "";
  }

  function extractDriveId(text) {
    var s = String(text || "");
    var m = s.match(/\/file\/d\/([A-Za-z0-9_-]{20,})/) ||
      s.match(/[?&]id=([A-Za-z0-9_-]{20,})/);
    return m ? m[1] : "";
  }

  function driveUrl(id) {
    return "https://drive.usercontent.google.com/download?id=" +
      encodeURIComponent(id) + "&export=download&confirm=t";
  }

  function makeStream(src, display, slug, lang) {
    var q = src.quality || "";
    var source = src.source || "Kaynak";
    var title = display + " | " + (q || "Auto") + " | " + source;
    if (lang) title += " | " + lang;
    return {
      name: "CizgiMax | " + source + (q ? " " + q : ""),
      title: title,
      url: src.url,
      quality: q || undefined,
      isM3u8: !!src.isHls,
      type: src.isHls ? "hls" : "mp4",
      language: "tr",
      provider: "cizgimax",
      headers: { "User-Agent": UA },
      behaviorHints: { bingeGroup: "cizgimax-" + slug }
    };
  }

  function resolveNative(server, epUrl, out, slug, display) {
    var lang = langLabel(server.lang);
    var resolveUrl = absolute(server.resolveUrl, epUrl);

    return siteFetch(resolveUrl, siteHeaders(epUrl), 1).then(function (res) {
      if (!res || res.status >= 400) return;
      var data = safeJson(res.text);
      var id = data && data.id;
      if (!id) return;

      return fetchRetry("https://tau-video.xyz/api/video/" + encodeURIComponent(id), tauHeaders(), 2)
        .then(function (tr) {
          if (!tr || tr.status >= 400) return;
          var j = safeJson(tr.text);
          var urls = (j && j.urls) || [];
          var items = [];
          for (var i = 0; i < urls.length; i++) {
            var it = urls[i];
            if (!it || typeof it.url !== "string" || !/^https?:\/\//i.test(it.url)) continue;
            items.push({ url: it.url, quality: normQuality(it.label) });
          }
          items.sort(function (a, b) {
            return qualityNumber(b.quality) - qualityNumber(a.quality);
          });
          var added = 0;
          for (var k = 0; k < items.length && added < 4; k++) {
            if (!items[k].url) continue;
            out.push(makeStream({
              url: items[k].url,
              quality: items[k].quality,
              isHls: false,
              source: "Dzen"
            }, display, slug, lang));
            added++;
          }
        });
    });
  }

  function resolveIframe(server, epUrl, out, slug, display) {
    var lang = langLabel(server.lang);
    var url = absolute(server.src, epUrl);

    return siteFetch(url, siteHeaders(epUrl), 1).then(function (res) {
      if (!res || res.status >= 400) return;
      var html = res.text;

      var isDrive = /drive\.google\.com|drive\.usercontent\.google\.com/i.test(html) ||
        /drive\.google\.com/i.test(res.url || "");
      var driveId = isDrive ? (extractDriveId(html) || extractDriveId(res.url || "")) : "";
      if (driveId) {
        out.push(makeStream({
          url: driveUrl(driveId),
          quality: "",
          isHls: false,
          source: (server.label || "Drive").replace(/^.*-\s*/, "") || "Drive"
        }, display, slug, lang));
        return;
      }

      var hls = extractHls(html);
      if (hls) {
        return request(hls, { "User-Agent": UA }).then(function (mr) {
          var q = (mr && mr.status > 0 && mr.status < 400) ? hlsQuality(mr.text) : "";
          out.push(makeStream({
            url: hls,
            quality: q,
            isHls: true,
            source: "Dzen"
          }, display, slug, lang));
        }, function () {
          out.push(makeStream({
            url: hls,
            quality: "",
            isHls: true,
            source: "Dzen"
          }, display, slug, lang));
        });
      }

      var mp4 = extractMp4(html);
      if (mp4) {
        out.push(makeStream({
          url: mp4,
          quality: "",
          isHls: false,
          source: (server.label || "Embed")
        }, display, slug, lang));
      }
    });
  }

  function isSibnetCopyright(s) {
    return !!s && s.notice === "copyright" && /sibnet/i.test(s.label || "");
  }

  function resolveAll(servers, epUrl, slug, display) {
    var out = [];
    var started = Date.now();
    var limit = 6;

    // Baska calisabilir kaynak varsa telifli Sibnet'i denemeyip zaman kazan.
    var hasWorking = false;
    for (var h = 0; h < servers.length; h++) {
      var cand = servers[h] || {};
      if (cand.resolveUrl || (cand.src && !isSibnetCopyright(cand))) {
        hasWorking = true;
        break;
      }
    }

    function next(i) {
      if (i >= servers.length || i >= limit) return Promise.resolve(out);
      if (Date.now() - started > DEADLINE) return Promise.resolve(out);
      if (START && Date.now() - START > MAX_TOTAL) return Promise.resolve(out);

      var s = servers[i] || {};

      // Telif nedeniyle kaldirilmis Sibnet kaynaklari genelde 403 donuyor.
      if (isSibnetCopyright(s) && hasWorking) {
        return next(i + 1);
      }
      // media upstream'i 502; fallback'i Byse JS oynaticisi -> dogrudan akis yok.
      if (s.type === "media") {
        return next(i + 1);
      }

      var p;
      if (s.resolveUrl) {
        p = resolveNative(s, epUrl, out, slug, display);
      } else if (s.src) {
        p = resolveIframe(s, epUrl, out, slug, display);
      } else if (s.fallbackSrc) {
        p = resolveIframe({ src: s.fallbackSrc, label: s.label, lang: s.lang }, epUrl, out, slug, display);
      } else {
        p = Promise.resolve();
      }

      return p.then(function () {
        return next(i + 1);
      }, function () {
        return next(i + 1);
      });
    }

    return next(0);
  }

  function dedupe(streams) {
    var out = [];
    var seen = {};
    for (var i = 0; i < streams.length; i++) {
      var s = streams[i];
      var key = s.url + "|" + (s.quality || "");
      if (seen[key]) continue;
      seen[key] = 1;
      out.push(s);
    }
    return out;
  }

  function fetchEpisode(url) {
    if (episodeCache[url]) return episodeCache[url];

    var p = siteFetch(url, siteHeaders(BASE + "/"), 1).then(function (res) {
      if (!res || res.status >= 400) return null;
      var servers = extractServers(res.text);
      return { url: url, servers: servers };
    });

    episodeCache[url] = p;
    p.then(function (ep) {
      if (!ep || !ep.servers || !ep.servers.length) delete episodeCache[url];
    }, function () {
      delete episodeCache[url];
    });
    return p;
  }

  // -------------------------------------------------------------- getStreams

  function getStreams(tmdbId, mediaType, season, episode, settings) {
    var isTv = mediaType === "tv" || mediaType === "series" || mediaType === "show";
    var s = parseInt(season, 10) || 1;
    var e = parseInt(episode, 10) || 1;
    var apiKey = getTmdbKey(settings);
    START = Date.now();

    return tmdbInfo(tmdbId, isTv, apiKey).then(function (info) {
      if (!info || !info.title) {
        log("TMDB bilgisi alinamadi");
        return [];
      }

      var titles = uniqueTitles([info.title, info.original].concat(info.alternatives || []));
      log("Araniyor: " + titles.slice(0, 5).join(" | ") + (info.year ? " (" + info.year + ")" : ""));

      return findTarget(titles, info).then(function (chosen) {
        if (!chosen) {
          log("Dizi sayfasi bulunamadi");
          return [];
        }

        var series = chosen.series;
        if (chosen.yearMismatch) {
          log("Yil dogrulanamadi, en iyi baslik adayi kullanildi: " + (series.name || "?"));
        }

        var display = (series.name || info.title) + (info.year ? " (" + info.year + ")" : "");
        if (isTv) display += " S" + s + "E" + e;

        var targetS = isTv ? s : 1;
        var targetE = isTv ? e : 1;
        var href = pickEpisode(series, targetS, targetE, info);
        if (!href) {
          log("Bolum bulunamadi: S" + targetS + "E" + targetE);
          return [];
        }

        var epUrl = absolute(href, BASE + "/");
        log("Bolum: " + epUrl);

        return fetchEpisode(epUrl).then(function (ep) {
          if (!ep || !ep.servers.length) {
            log("Oynatilabilir sunucu yok");
            return [];
          }
          var slug = series.href.replace(/^\/diziler\//, "").replace(/\/$/, "");
          return resolveAll(ep.servers, epUrl, slug, display).then(function (streams) {
            var out = dedupe(streams);
            log("Kaynak sayisi: " + out.length);
            return out;
          });
        });
      });
    }).catch(function (err) {
      log("Hata: " + (err && err.message ? err.message : err));
      return [];
    });
  }

  function onSettings() {
    return [];
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = { getStreams: getStreams, onSettings: onSettings };
  } else {
    var root = (typeof globalThis !== "undefined") ? globalThis :
      (typeof self !== "undefined") ? self :
      (typeof global !== "undefined") ? global : null;
    if (root) {
      root.getStreams = getStreams;
      root.onSettings = onSettings;
    }
  }
})();

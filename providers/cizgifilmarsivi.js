/**
 * cizgifilmarsivi - Turkce Cizgi Film Arsivi (turkcecizgifilmarsivi.online) provider for Nuvio
 *
 * Akis:
 *   TMDB id -> TMDB basliklari (tr + orijinal + alternatifler) + imdb_id + yil
 *   -> once /api/movies/find-by-imdb (imdb_id ile kesin eslesme, slug doner)
 *   -> yoksa /api/movies?q= aramasi (title_tr/title_en + yil ile puanlama,
 *      content_type: film <-> dizi kesin ayirimi)
 *   -> /api/episodes/{id} : film = tek bolum (S1E1), dizi = sezon/bolum listesi;
 *      her bolumun kaynaklari (embed sunuculari) bu JSON'da gelir
 *   -> kaynak cozumu (saglayiciya gore):
 *      Vidmoly    : .me/.net/.to -> .biz cekirdegi, file:"...m3u8"
 *      StreamRuby : file:"...m3u8" (genel yol)
 *      Filemoon   : byse-*.com / filemoon.sx "Byse" zinciri (/api/videos/access
 *                   attest (ECDSA) + PoW captcha + AES-256-GCM playback blob)
 *      OK.ru      : data-options metadata.videos + hlsManifestUrl
 *      Pixeldrain : /api/file/{id} dogrudan dosya
 *      Dzen       : embed sayfasindaki m3u8 (genel yol)
 *      Drive      : uc?export=download dogrudan dosya
 *
 * Notlar:
 * - Eslesme onceligi: IMDb id > tam baslik + yil > baslik oneki. Alakasiz
 *   icerikle eslesmektense bos sonuc donulur.
 * - Sezon eslesmezse TMDB sezon bolum sayilarindan mutlak bolum sirasiyla
 *   yedek denenir (site tek sezon toplu listeleyen diziler icin).
 * - 'dosya' tipindeki kaynaklar, ayni kodun 'embed' surumu cozulebildiyse
 *   atlanir (yinelenen ayni video); yalniz dosya varsa o da denenir.
 * - Filemoon attest sunucu tarafinda IP/tablogu engelleyebilir ("automated
 *   access blocked"); o durumda zincir bos doner, diger kaynaklar calisir.
 * - Hermes uyumlu: async/await yok, yalnizca Promise zinciri (+ BigInt,
 *   Filemoon ECDSA/GHASH icin; sezonlukdizi saglayicisiyla ayni altyapı).
 */
(function () {
  "use strict";

  var BASE = "https://turkcecizgifilmarsivi.online";
  var UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
  var TMDB_KEY_FALLBACK = "439c478a771f35c05022f9feabcca01c";
  var TIMEOUT = 20000;
  var TAG = "[cizgifilmarsivi]";

  // --------------------------------------------------------------- fetch yardimcilari
  // Cookie yakalama + fetch yardimcilari (sezonlukdizi saglayicisindan alindi)
  // Cookie yakalama (en iyi caba): ortam cookie saklamiyorsa oturumu tasir.
  var cookieJar = {};
  function hostOf(url) {
    var m = String(url || "").match(/^https?:\/\/([^\/]+)/i);
    return m ? m[1].toLowerCase() : "";
  }
  function captureCookie(res, url) {
    try {
      if (!res || !res.headers || typeof res.headers.get !== "function") return;
      var sc = res.headers.get("set-cookie");
      if (!sc) return;
      var host = hostOf(url);
      if (!host) return;
      var jar = cookieJar[host] || (cookieJar[host] = {});
      var parts = String(sc).split(/,(?=\s*[^;,=]+\s*=)/);
      for (var i = 0; i < parts.length; i++) {
        var kv = String(parts[i]).split(";")[0].trim();
        var eq = kv.indexOf("=");
        if (eq > 0) jar[kv.slice(0, eq)] = kv.slice(eq + 1);
      }
    } catch (e) {}
  }
  function cookieFor(url) {
    var jar = cookieJar[hostOf(url)];
    if (!jar) return null;
    var out = [];
    for (var k in jar) {
      if (Object.prototype.hasOwnProperty.call(jar, k)) out.push(k + "=" + jar[k]);
    }
    return out.length ? out.join("; ") : null;
  }

  function fetchRaw(url, opts) {
    opts = opts || {};
    var headers = {};
    var k;
    if (opts.headers) {
      for (k in opts.headers) {
        if (Object.prototype.hasOwnProperty.call(opts.headers, k)) headers[k] = opts.headers[k];
      }
    }
    if (!headers["User-Agent"]) headers["User-Agent"] = UA;
    if (!headers.Cookie) {
      var c = cookieFor(url);
      if (c) headers.Cookie = c;
    }
    var fopts = { headers: headers };
    if (opts.method) fopts.method = opts.method;
    if (opts.body !== undefined && opts.body !== null) fopts.body = opts.body;

    var timer = null;
    var work = fetch(url, fopts);
    var timeout = new Promise(function (_, reject) {
      timer = setTimeout(function () { reject(new Error("timeout")); }, opts.timeout || TIMEOUT);
    });
    return Promise.race([work, timeout])
      .then(function (res) {
        if (timer) clearTimeout(timer);
        captureCookie(res, url);
        if (!res || !res.ok) return null;
        return res.text();
      })
      .catch(function () {
        if (timer) clearTimeout(timer);
        return null;
      });
  }

  function fetchText(url, headers) {
    return fetchRaw(url, { headers: headers });
  }

  function formPost(url, data, headers) {
    var body = "";
    for (var k in data) {
      if (Object.prototype.hasOwnProperty.call(data, k)) {
        if (body) body += "&";
        body += encodeURIComponent(k) + "=" + encodeURIComponent(data[k]);
      }
    }
    var h = { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8", "X-Requested-With": "XMLHttpRequest" };
    var kk;
    if (headers) for (kk in headers) h[kk] = headers[kk];
    return fetchRaw(url, { method: "POST", headers: h, body: body });
  }

  function jsonPost(url, obj, headers) {
    var h = { "Content-Type": "application/json" };
    var kk;
    if (headers) for (kk in headers) h[kk] = headers[kk];
    return fetchRaw(url, { method: "POST", headers: h, body: JSON.stringify(obj) });
  }

  function parseJson(txt) {
    if (!txt) return null;
    try { return JSON.parse(txt); } catch (e) { return null; }
  }

  function fetchJson(url, headers) {
    return fetchText(url, headers).then(function (txt) { return parseJson(txt); });
  }

  function decodeEntities(s) {
    s = String(s || "");
    s = s.replace(/&#x([0-9a-f]+);/gi, function (_, h) { return String.fromCharCode(parseInt(h, 16)); });
    s = s.replace(/&#(\d+);/g, function (_, d) { return String.fromCharCode(parseInt(d, 10)); });
    return s.replace(/&quot;/gi, '"').replace(/&#0*39;|&apos;/gi, "'")
      .replace(/&lt;/gi, "<").replace(/&gt;/gi, ">")
      .replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&");
  }

  function cleanNoSpace(s) {
    return String(s || "").toLowerCase()
      .replace(/[ıİ]/g, "i").replace(/[üÜ]/g, "u").replace(/[öÖ]/g, "o")
      .replace(/[şŞ]/g, "s").replace(/[ğĞ]/g, "g").replace(/[çÇ]/g, "c")
      .replace(/[^a-z0-9]/g, "");
  }

  function norm(s) {
    return String(s || "").toLowerCase()
      .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gi, "")
      .replace(/[ıİ]/g, "i").replace(/[üÜ]/g, "u").replace(/[öÖ]/g, "o")
      .replace(/[şŞ]/g, "s").replace(/[ğĞ]/g, "g").replace(/[çÇ]/g, "c")
      .replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
  }

  function originOf(url) {
    var m = String(url || "").match(/^(https?:\/\/[^/]+)/i);
    return m ? m[1] : BASE;
  }

  function resolveUrl(base, rel) {
    rel = String(rel || "").trim();
    if (!rel) return rel;
    if (/^https?:\/\//i.test(rel)) return rel;
    if (rel.indexOf("//") === 0) return "https:" + rel;
    var origin = originOf(base);
    if (rel.charAt(0) === "/") return origin + rel;
    return String(base || "").replace(/[^/]*$/, "") + rel;
  }

  // ------------------------------------------------------------------ TMDB

  function tmdbInfo(tmdbId, isTv, apiKey) {
    var raw = String(tmdbId || "").trim();
    if (raw.indexOf(":") !== -1) raw = raw.split(":")[0];
    function byNumeric(numId) {
      var path = isTv ? "tv" : "movie";
      var url = "https://api.themoviedb.org/3/" + path + "/" + encodeURIComponent(numId) +
        "?api_key=" + encodeURIComponent(apiKey) + "&language=tr-TR" +
        "&append_to_response=alternative_titles,external_ids";
      return fetchJson(url, { "User-Agent": UA, "Accept": "application/json" }).then(function (d) {
        if (!d || d.success === false) return null;
        var main = isTv ? (d.name || "") : (d.title || "");
        var original = isTv ? (d.original_name || "") : (d.original_title || "");
        var altList = (d.alternative_titles && (isTv ? d.alternative_titles.results : d.alternative_titles.titles)) || [];
        var altTitles = [];
        for (var i = 0; i < altList.length && altTitles.length < 6; i++) {
          var t = altList[i] && altList[i].title;
          if (t && norm(t) !== norm(main) && altTitles.indexOf(t) === -1) altTitles.push(t);
        }
        var seasons = [];
        if (isTv && Array.isArray(d.seasons)) {
          for (var j = 0; j < d.seasons.length; j++) {
            var sn = d.seasons[j] && d.seasons[j].season_number;
            var ec = d.seasons[j] && d.seasons[j].episode_count;
            if (typeof sn === "number" && sn > 0 && ec > 0) seasons.push({ season: sn, episodes: ec });
          }
          seasons.sort(function (a, b) { return a.season - b.season; });
        }
        return {
          title: main,
          original: original,
          alternatives: altTitles,
          year: parseInt(String((isTv ? d.first_air_date : d.release_date) || "").slice(0, 4), 10) || 0,
          imdbId: (d.imdb_id || (d.external_ids && d.external_ids.imdb_id) || ""),
          seasons: seasons
        };
      });
    }
    if (raw.indexOf("tt") === 0) {
      var findUrl = "https://api.themoviedb.org/3/find/" + encodeURIComponent(raw) +
        "?api_key=" + encodeURIComponent(apiKey) + "&external_source=imdb_id";
      return fetchJson(findUrl, { "User-Agent": UA, "Accept": "application/json" }).then(function (d) {
        var item = d && (isTv ? (d.tv_results && d.tv_results[0]) : (d.movie_results && d.movie_results[0]));
        return item ? byNumeric(item.id) : Promise.resolve(null);
      });
    }
    return byNumeric(raw);
  }

  // ------------------------------------------------------------------ site API

  function apiGet(path) {
    return fetchJson(BASE + path, { "User-Agent": UA, "Accept": "application/json", "Referer": BASE + "/" });
  }

  // IMDb id ile kesin eslesme: {slug, content_type} doner ya da null.
  function findByImdb(imdbId) {
    if (!imdbId) return Promise.resolve(null);
    var u = "https://www.imdb.com/title/" + encodeURIComponent(imdbId) + "/";
    return apiGet("/api/movies/find-by-imdb?url=" + encodeURIComponent(u)).then(function (d) {
      if (!d || d.found !== true || !d.slug) return null;
      return d;
    });
  }

  function searchMovies(query) {
    return apiGet("/api/movies?q=" + encodeURIComponent(query) + "&page=1").then(function (d) {
      return (d && Array.isArray(d.movies)) ? d.movies : [];
    });
  }

  function scoreItem(item, titles, year) {
    var cands = [item.title_tr, item.title_en, item.title, item.subtitle].filter(Boolean);
    var best = 0;
    for (var i = 0; i < titles.length; i++) {
      var want = cleanNoSpace(titles[i]);
      if (!want) continue;
      for (var j = 0; j < cands.length; j++) {
        var c = cleanNoSpace(cands[j]);
        if (!c) continue;
        var s = 0;
        if (c === want) s = 100;
        else if (c.indexOf(want) !== -1 || want.indexOf(c) !== -1) s = 70;
        else {
          var words = norm(titles[i]).split(" ").filter(function (w) { return w.length > 2; });
          var all = words.length > 0;
          for (var k = 0; k < words.length; k++) {
            if (norm(cands[j]).indexOf(words[k]) === -1) { all = false; break; }
          }
          if (all) s = 40;
        }
        if (s > best) best = s;
      }
    }
    if (!best) return 0;
    var iy = parseInt(item.year, 10) || 0;
    if (year && iy) {
      var diff = Math.abs(iy - year);
      if (diff === 0) best += 15;
      else if (diff === 1) best += 0;
      else best -= 25 * diff;
    }
    return best;
  }

  function pickCandidate(items, titles, year, isTv) {
    var wantType = isTv ? "dizi" : "film";
    var best = null, bestScore = 0;
    for (var i = 0; i < (items || []).length; i++) {
      var it = items[i];
      if (!it || it.content_type !== wantType || !it.id) continue;
      var s = scoreItem(it, titles, year);
      if (s > bestScore) { bestScore = s; best = it; }
    }
    // Esik: tam/on ek eslesme genelde 70+15=85; kelime-eslesmesi 40. 40 alti alakasiz sayilir.
    return (best && bestScore >= 40) ? best : null;
  }

  function movieBySlugOrId(slugOrId) {
    return apiGet("/api/movies/" + encodeURIComponent(slugOrId)).then(function (d) {
      if (!d || !d.id) return null;
      return {
        id: d.id, slug: d.slug, content_type: d.content_type,
        title_tr: d.title_tr, title_en: d.title_en,
        title: d.title, subtitle: d.subtitle, year: d.year,
        languages: d.languages || []
      };
    });
  }

  function episodesOf(id) {
    return apiGet("/api/episodes/" + encodeURIComponent(id)).then(function (d) {
      if (!d || !Array.isArray(d.seasons)) return [];
      var out = [];
      for (var i = 0; i < d.seasons.length; i++) {
        var s = d.seasons[i];
        var eps = (s && s.episodes) || [];
        for (var j = 0; j < eps.length; j++) {
          if (eps[j]) out.push(eps[j]);
        }
      }
      return out;
    });
  }

  function pickEpisode(eps, season, episode, tmdbSeasons) {
    var i;
    for (i = 0; i < eps.length; i++) {
      if ((eps[i].season_no || 0) === season && (eps[i].episode_no || 0) === episode) return eps[i];
    }
    // Mutlak bolum yedegi: site tek sezon/birlesik listeliyorsa ya da sezonlar kaymissa.
    if (tmdbSeasons && tmdbSeasons.length) {
      var abs = 0, found = false;
      for (i = 0; i < tmdbSeasons.length; i++) {
        if (tmdbSeasons[i].season === season) { abs += episode; found = true; break; }
        abs += tmdbSeasons[i].episodes;
      }
      if (found && abs > 0 && abs <= eps.length) {
        var sorted = eps.slice().sort(function (a, b) {
          return ((a.season_no || 0) - (b.season_no || 0)) || ((a.episode_no || 0) - (b.episode_no || 0));
        });
        return sorted[abs - 1] || null;
      }
    }
    if (season === 1) {
      for (i = 0; i < eps.length; i++) {
        if ((eps[i].episode_no || 0) === episode) return eps[i];
      }
    }
    return null;
  }

  // ------------------------------------------------------------------ byte + kripto yardimcilari (Filemoon zinciri)
  // Byte yardimcilari (sezonlukdizi saglayicisindan alindi)
  // ---------------------------------------------------------- byte helpers

  function utf8Encode(str) {
    var out = [];
    var s = String(str || "");
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      if (c < 0x80) {
        out.push(c);
      } else if (c < 0x800) {
        out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
      } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
        var c2 = s.charCodeAt(++i);
        var cp = 0x10000 + ((c & 0x3ff) << 10) + (c2 & 0x3ff);
        out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
      } else {
        out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
      }
    }
    return out;
  }

  function utf8Decode(bytes) {
    var out = "", i = 0, b, b2, b3;
    while (i < bytes.length) {
      b = bytes[i++];
      if (b < 0x80) {
        out += String.fromCharCode(b);
      } else if (b < 0xe0 && i < bytes.length) {
        b2 = bytes[i++];
        out += String.fromCharCode(((b & 0x1f) << 6) | (b2 & 0x3f));
      } else if (b < 0xf0 && i + 1 < bytes.length) {
        b2 = bytes[i++]; b3 = bytes[i++];
        out += String.fromCharCode(((b & 0x0f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f));
      } else if (i + 2 < bytes.length) {
        var b4 = bytes[i + 2];
        b2 = bytes[i++]; b3 = bytes[i++];
        var cp = ((b & 7) << 18) | ((b2 & 0x3f) << 12) | ((b3 & 0x3f) << 6) | (bytes[i] & 0x3f);
        i++;
        cp -= 0x10000;
        out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
      } else {
        out += String.fromCharCode(b);
      }
    }
    return out;
  }

  var B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  function b64urlDecode(s) {
    var clean = String(s || "").replace(/-/g, "+").replace(/_/g, "/").replace(/[^A-Za-z0-9+\/]/g, "");
    var pad = (4 - (clean.length % 4)) % 4;
    if (pad === 3) return [];
    var i;
    for (i = 0; i < pad; i++) clean += "=";
    var out = [];
    for (var i = 0; i < clean.length; i += 4) {
      var a = B64.indexOf(clean.charAt(i));
      var b = B64.indexOf(clean.charAt(i + 1));
      var c = clean.charAt(i + 2) === "=" ? 0 : B64.indexOf(clean.charAt(i + 2));
      var d = clean.charAt(i + 3) === "=" ? 0 : B64.indexOf(clean.charAt(i + 3));
      if (a < 0) a = 0; if (b < 0) b = 0; if (c < 0) c = 0; if (d < 0) d = 0;
      out.push(((a << 2) | (b >> 4)) & 0xff, (((b & 15) << 4) | (c >> 2)) & 0xff, (((c & 3) << 6) | d) & 0xff);
    }
    if (pad > 0) out.length -= pad;
    return out;
  }

  function b64urlEncode(bytes) {
    var out = "";
    for (var i = 0; i < bytes.length; i += 3) {
      var a = bytes[i], b = i + 1 < bytes.length ? bytes[i + 1] : 0, c = i + 2 < bytes.length ? bytes[i + 2] : 0;
      out += B64.charAt(a >> 2);
      out += B64.charAt(((a & 3) << 4) | (b >> 4));
      if (i + 1 < bytes.length) out += B64.charAt(((b & 15) << 2) | (c >> 6));
      if (i + 2 < bytes.length) out += B64.charAt(c & 63);
    }
    return out.replace(/\+/g, "-").replace(/\//g, "_");
  }

  function bytesToHex(bytes) {
    var hex = "0123456789abcdef", out = "";
    for (var i = 0; i < bytes.length; i++) {
      out += hex.charAt((bytes[i] >> 4) & 15) + hex.charAt(bytes[i] & 15);
    }
    return out;
  }

  function hexToBytes(hex) {
    var out = [];
    var h = String(hex || "").replace(/[^0-9a-fA-F]/g, "");
    for (var i = 0; i + 1 < h.length; i += 2) out.push(parseInt(h.substr(i, 2), 16));
    return out;
  }

  function randomBytes(n) {
    var out = [];
    var i;
    try {
      if (typeof crypto !== "undefined" && crypto && typeof crypto.getRandomValues === "function") {
        var arr = new Uint8Array(n);
        crypto.getRandomValues(arr);
        for (i = 0; i < n; i++) out.push(arr[i]);
        return out;
      }
    } catch (e) {}
    for (i = 0; i < n; i++) out.push(Math.floor(Math.random() * 256));
    return out;
  }
  // SHA-256 / AES-GCM / ECDSA P-256 / PoW (Filemoon "Byse" zinciri icin saf JS; sezonlukdizi saglayicisindan alindi)
  // --------------------------------------------------------------- SHA-256

  var SHA256_K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ];
  function rotr(x, n) { return ((x >>> n) | (x << (32 - n))) >>> 0; }
  function sha256Bytes(input) {
    var h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    var msg = input.slice();
    var bitLen = msg.length * 8;
    msg.push(0x80);
    while (msg.length % 64 !== 56) msg.push(0);
    var hi = Math.floor(bitLen / 4294967296) >>> 0;
    var lo = bitLen >>> 0;
    msg.push((hi >>> 24) & 255, (hi >>> 16) & 255, (hi >>> 8) & 255, hi & 255);
    msg.push((lo >>> 24) & 255, (lo >>> 16) & 255, (lo >>> 8) & 255, lo & 255);
    var w = new Array(64);
    for (var off = 0; off < msg.length; off += 64) {
      var i;
      for (i = 0; i < 16; i++) {
        w[i] = ((msg[off + i * 4] << 24) | (msg[off + i * 4 + 1] << 16) | (msg[off + i * 4 + 2] << 8) | msg[off + i * 4 + 3]) >>> 0;
      }
      for (i = 16; i < 64; i++) {
        var s0 = (rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)) >>> 0;
        var s1 = (rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)) >>> 0;
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
      }
      var a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
      for (i = 0; i < 64; i++) {
        var S1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
        var ch = ((e & f) ^ (~e & g)) >>> 0;
        var t1 = (hh + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
        var S0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
        var maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
        var t2 = (S0 + maj) >>> 0;
        hh = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
      }
      h[0] = (h[0] + a) >>> 0; h[1] = (h[1] + b) >>> 0; h[2] = (h[2] + c) >>> 0; h[3] = (h[3] + d) >>> 0;
      h[4] = (h[4] + e) >>> 0; h[5] = (h[5] + f) >>> 0; h[6] = (h[6] + g) >>> 0; h[7] = (h[7] + hh) >>> 0;
    }
    var out = [];
    for (var j = 0; j < 8; j++) out.push((h[j] >>> 24) & 255, (h[j] >>> 16) & 255, (h[j] >>> 8) & 255, h[j] & 255);
    return out;
  }

  // ------------------------------------------------------------- AES + GCM

  var AES_SBOX = [
    0x63,0x7c,0x77,0x7b,0xf2,0x6b,0x6f,0xc5,0x30,0x01,0x67,0x2b,0xfe,0xd7,0xab,0x76,
    0xca,0x82,0xc9,0x7d,0xfa,0x59,0x47,0xf0,0xad,0xd4,0xa2,0xaf,0x9c,0xa4,0x72,0xc0,
    0xb7,0xfd,0x93,0x26,0x36,0x3f,0xf7,0xcc,0x34,0xa5,0xe5,0xf1,0x71,0xd8,0x31,0x15,
    0x04,0xc7,0x23,0xc3,0x18,0x96,0x05,0x9a,0x07,0x12,0x80,0xe2,0xeb,0x27,0xb2,0x75,
    0x09,0x83,0x2c,0x1a,0x1b,0x6e,0x5a,0xa0,0x52,0x3b,0xd6,0xb3,0x29,0xe3,0x2f,0x84,
    0x53,0xd1,0x00,0xed,0x20,0xfc,0xb1,0x5b,0x6a,0xcb,0xbe,0x39,0x4a,0x4c,0x58,0xcf,
    0xd0,0xef,0xaa,0xfb,0x43,0x4d,0x33,0x85,0x45,0xf9,0x02,0x7f,0x50,0x3c,0x9f,0xa8,
    0x51,0xa3,0x40,0x8f,0x92,0x9d,0x38,0xf5,0xbc,0xb6,0xda,0x21,0x10,0xff,0xf3,0xd2,
    0xcd,0x0c,0x13,0xec,0x5f,0x97,0x44,0x17,0xc4,0xa7,0x7e,0x3d,0x64,0x5d,0x19,0x73,
    0x60,0x81,0x4f,0xdc,0x22,0x2a,0x90,0x88,0x46,0xee,0xb8,0x14,0xde,0x5e,0x0b,0xdb,
    0xe0,0x32,0x3a,0x0a,0x49,0x06,0x24,0x5c,0xc2,0xd3,0xac,0x62,0x91,0x95,0xe4,0x79,
    0xe7,0xc8,0x37,0x6d,0x8d,0xd5,0x4e,0xa9,0x6c,0x56,0xf4,0xea,0x65,0x7a,0xae,0x08,
    0xba,0x78,0x25,0x2e,0x1c,0xa6,0xb4,0xc6,0xe8,0xdd,0x74,0x1f,0x4b,0xbd,0x8b,0x8a,
    0x70,0x3e,0xb5,0x66,0x48,0x03,0xf6,0x0e,0x61,0x35,0x57,0xb9,0x86,0xc1,0x1d,0x9e,
    0xe1,0xf8,0x98,0x11,0x69,0xd9,0x8e,0x94,0x9b,0x1e,0x87,0xe9,0xce,0x55,0x28,0xdf,
    0x8c,0xa1,0x89,0x0d,0xbf,0xe6,0x42,0x68,0x41,0x99,0x2d,0x0f,0xb0,0x54,0xbb,0x16
  ];
  var AES_RCON = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36];

  function aesExpandKey(key) {
    var Nk = key.length / 4;
    var Nr = Nk + 6;
    var w = [];
    var i;
    for (i = 0; i < key.length; i++) w.push(key[i]);
    for (i = Nk; i < 4 * (Nr + 1); i++) {
      var t = [w[(i - 1) * 4], w[(i - 1) * 4 + 1], w[(i - 1) * 4 + 2], w[(i - 1) * 4 + 3]];
      if (i % Nk === 0) {
        t = [AES_SBOX[t[1]] ^ AES_RCON[(i / Nk) - 1], AES_SBOX[t[2]], AES_SBOX[t[3]], AES_SBOX[t[0]]];
      } else if (Nk > 6 && i % Nk === 4) {
        t = [AES_SBOX[t[0]], AES_SBOX[t[1]], AES_SBOX[t[2]], AES_SBOX[t[3]]];
      }
      for (var j = 0; j < 4; j++) w.push(w[(i - Nk) * 4 + j] ^ t[j]);
    }
    return { w: w, Nr: Nr };
  }

  function aesXtime(a) {
    a <<= 1;
    if (a & 0x100) a ^= 0x11b;
    return a & 0xff;
  }

  function aesEncryptBlock(expanded, input) {
    var w = expanded.w, Nr = expanded.Nr;
    var s = input.slice(0, 16);
    var round, i, r, c;
    function addRK(rnd) {
      for (i = 0; i < 16; i++) s[i] ^= w[rnd * 16 + i];
    }
    function subBytes() {
      for (i = 0; i < 16; i++) s[i] = AES_SBOX[s[i]];
    }
    function shiftRows() {
      var t;
      t = s[1]; s[1] = s[5]; s[5] = s[9]; s[9] = s[13]; s[13] = t;
      t = s[2]; s[2] = s[10]; s[10] = t;
      t = s[6]; s[6] = s[14]; s[14] = t;
      t = s[3]; s[3] = s[15]; s[15] = s[11]; s[11] = s[7]; s[7] = t;
    }
    function mixColumns() {
      for (c = 0; c < 4; c++) {
        var o = c * 4;
        var a0 = s[o], a1 = s[o + 1], a2 = s[o + 2], a3 = s[o + 3];
        var x0 = aesXtime(a0), x1 = aesXtime(a1), x2 = aesXtime(a2), x3 = aesXtime(a3);
        s[o] = x0 ^ (x1 ^ a1) ^ a2 ^ a3;
        s[o + 1] = a0 ^ x1 ^ (x2 ^ a2) ^ a3;
        s[o + 2] = a0 ^ a1 ^ x2 ^ (x3 ^ a3);
        s[o + 3] = (x0 ^ a0) ^ a1 ^ a2 ^ x3;
      }
    }
    addRK(0);
    for (round = 1; round < Nr; round++) {
      subBytes(); shiftRows(); mixColumns(); addRK(round);
    }
    subBytes(); shiftRows(); addRK(Nr);
    return s;
  }

  var BZERO = BigInt(0), BONE = BigInt(1);
  var GHASH_R = null;
  try { GHASH_R = BigInt(225) << BigInt(120); } catch (e) { GHASH_R = null; }

  function bytesToBig(bytes, off, len) {
    var v = BZERO;
    for (var i = 0; i < len; i++) v = (v << BigInt(8)) | BigInt(bytes[off + i] & 255);
    return v;
  }
  function bigToBytes16(v) {
    var out = new Array(16);
    var tmp = v;
    for (var i = 15; i >= 0; i--) {
      out[i] = Number(tmp & BigInt(255));
      tmp = tmp >> BigInt(8);
    }
    return out;
  }
  function gfMul128(x, y) {
    var z = BZERO, v = y;
    for (var i = 0; i < 128; i++) {
      if (((x >> BigInt(127 - i)) & BONE) === BONE) z = z ^ v;
      if ((v & BONE) === BONE) v = (v >> BONE) ^ GHASH_R;
      else v = v >> BONE;
    }
    return z;
  }
  function ghash(hBytes, data) {
    var h = bytesToBig(hBytes, 0, 16);
    var y = BZERO;
    for (var off = 0; off < data.length; off += 16) {
      var block = [];
      for (var i = 0; i < 16; i++) block.push(off + i < data.length ? data[off + i] : 0);
      y = gfMul128(y ^ bytesToBig(block, 0, 16), h);
    }
    return y;
  }

  function aesGcmDecrypt(key, iv, payload) {
    if (!GHASH_R || !key || !iv || !payload || payload.length < 16) return null;
    var expanded = aesExpandKey(key);
    var ctLen = payload.length - 16;
    var ct = payload.slice(0, ctLen);
    var tag = payload.slice(ctLen);
    var zero16 = [];
    for (var zi = 0; zi < 16; zi++) zero16.push(0);
    var H = aesEncryptBlock(expanded, zero16);
    if (!H || H.length !== 16) return null;

    var J0;
    if (iv.length === 12) {
      J0 = iv.slice(0);
      J0.push(0, 0, 0, 1);
    } else {
      var gdata = iv.slice(0);
      while (gdata.length % 16 !== 0) gdata.push(0);
      var bitLen = iv.length * 8;
      var lenBlock = [0,0,0,0,0,0,0,0,0,0,0,0,(bitLen>>>24)&255,(bitLen>>>16)&255,(bitLen>>>8)&255,bitLen&255];
      gdata = gdata.concat(lenBlock);
      J0 = bigToBytes16(ghash(H, gdata));
    }

    var authData = ct.slice(0);
    while (authData.length % 16 !== 0) authData.push(0);
    var cBits = ct.length * 8;
    authData.push(0,0,0,0,0,0,0,0,0,0,0,0,(cBits>>>24)&255,(cBits>>>16)&255,(cBits>>>8)&255,cBits&255);
    var S = ghash(H, authData);
    var ej0 = aesEncryptBlock(expanded, J0);
    var sBytes = bigToBytes16(S);
    for (var ti = 0; ti < 16; ti++) {
      if ((sBytes[ti] ^ ej0[ti]) !== tag[ti]) return null;
    }

    var out = [];
    var counter = J0.slice(0);
    for (var off2 = 0; off2 < ct.length; off2 += 16) {
      var c0 = counter[15];
      counter[15] = (c0 + 1) & 255;
      if (counter[15] === 0) {
        counter[14] = (counter[14] + 1) & 255;
        if (counter[14] === 0) {
          counter[13] = (counter[13] + 1) & 255;
          if (counter[13] === 0) counter[12] = (counter[12] + 1) & 255;
        }
      }
      var ks = aesEncryptBlock(expanded, counter);
      var n = Math.min(16, ct.length - off2);
      for (var bi = 0; bi < n; bi++) out.push(ct[off2 + bi] ^ ks[bi]);
    }
    return out;
  }

  function decryptPlayback(enc) {
    if (!enc || !enc.key_parts || Object.prototype.toString.call(enc.key_parts) !== "[object Array]" || !enc.key_parts.length) return null;
    var parts = enc.key_parts;
    var sel = parts;
    var v = String(enc.version || "").replace(/^\s+|\s+$/g, "");
    var vi = parseInt(v, 10);
    if (v && String(vi) === v && vi >= 1 && vi <= 20) {
      var i1 = vi - 1, i2 = 31 - vi - 1;
      if (i1 < parts.length && i2 < parts.length) {
        var cand = [];
        if (typeof parts[i1] === "string" && parts[i1].length) cand.push(parts[i1]);
        if (typeof parts[i2] === "string" && parts[i2].length) cand.push(parts[i2]);
        if (cand.length) sel = cand;
      }
    }
    var key = [];
    for (var i = 0; i < sel.length; i++) {
      if (typeof sel[i] !== "string" || !sel[i].length) continue;
      var dec = b64urlDecode(sel[i]);
      for (var j = 0; j < dec.length; j++) key.push(dec[j]);
    }
    if (!key.length) return null;
    var plain = aesGcmDecrypt(key, b64urlDecode(enc.iv), b64urlDecode(enc.payload));
    if (!plain) return null;
    return parseJson(utf8Decode(plain));
  }

  // ---------------------------------------------------------- ECDSA P-256

  var EC_P = BigInt("0xffffffff00000001000000000000000000000000ffffffffffffffffffffffff");
  var EC_N = BigInt("0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551");
  var EC_GX = BigInt("0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296");
  var EC_GY = BigInt("0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5");
  var EC_A = null;
  try { EC_A = EC_P - BigInt(3); } catch (e) { EC_A = null; }

  function bm(a, m) {
    var r = a % m;
    return r < BZERO ? r + m : r;
  }
  function bmodInv(a, m) {
    var oldR = bm(a, m), r = m;
    var oldS = BONE, s = BZERO;
    while (r !== BZERO) {
      var q = oldR / r;
      var tmp = r; r = oldR - q * r; oldR = tmp;
      tmp = s; s = oldS - q * s; oldS = tmp;
    }
    return bm(oldS, m);
  }
  function bytesToBigInt(bytes) {
    var v = BZERO;
    for (var i = 0; i < bytes.length; i++) v = (v << BigInt(8)) | BigInt(bytes[i] & 255);
    return v;
  }
  function bigIntTo32(v) {
    var out = new Array(32);
    var tmp = v;
    for (var i = 31; i >= 0; i--) {
      out[i] = Number(tmp & BigInt(255));
      tmp = tmp >> BigInt(8);
    }
    return out;
  }
  function ecAdd(p1, p2) {
    if (!p1) return p2;
    if (!p2) return p1;
    var x1 = p1[0], y1 = p1[1], x2 = p2[0], y2 = p2[1];
    var slope;
    if (x1 === x2) {
      if (bm(y1 + y2, EC_P) === BZERO) return null;
      slope = bm((BigInt(3) * x1 * x1 + EC_A) * bmodInv(BigInt(2) * y1, EC_P), EC_P);
    } else {
      slope = bm((y2 - y1) * bmodInv(x2 - x1, EC_P), EC_P);
    }
    var x3 = bm(slope * slope - x1 - x2, EC_P);
    var y3 = bm(slope * (x1 - x3) - y1, EC_P);
    return [x3, y3];
  }
  function ecMul(k, point) {
    var result = null;
    var addend = point;
    var n = k;
    while (n > BZERO) {
      if ((n & BONE) === BONE) result = ecAdd(result, addend);
      addend = ecAdd(addend, addend);
      n = n >> BONE;
    }
    return result;
  }
  function ecRandomScalar() {
    for (var tries = 0; tries < 16; tries++) {
      var v = bytesToBigInt(randomBytes(32));
      v = bm(v, EC_N);
      if (v !== BZERO) return v;
    }
    return BONE;
  }
  function ecGenerate() {
    var d = ecRandomScalar();
    var q = ecMul(d, [EC_GX, EC_GY]);
    return {
      d: d,
      pubJwk: { kty: "EC", crv: "P-256", x: b64urlEncode(bigIntTo32(q[0])), y: b64urlEncode(bigIntTo32(q[1])) }
    };
  }
  function ecSign(key, msgBytes) {
    var z = bm(bytesToBigInt(sha256Bytes(msgBytes)), EC_N);
    for (var tries = 0; tries < 16; tries++) {
      var k = ecRandomScalar();
      var R = ecMul(k, [EC_GX, EC_GY]);
      var r = bm(R[0], EC_N);
      if (r === BZERO) continue;
      var s = bm(bmodInv(k, EC_N) * (z + r * key.d), EC_N);
      if (s === BZERO) continue;
      return bigIntTo32(r).concat(bigIntTo32(s));
    }
    return null;
  }

  // ------------------------------------------------------------------- PoW
  // Bundle hash'i: dort-word durum + 512-word karistirma (ye=G fonksiyonu).
  // Hiz icin G adimlari yerel degiskenlere gomulu, RBUF yeniden kullaniliyor.

  var POW_R = new Array(512);
  function powLeadingZeros(bytes, len) {
    var a = 1779033703, b = 3144134277, c = 1013904242, d = 2773480762;
    var i, s;
    for (i = 0; i < len; i++) {
      a = (a + bytes[i]) >>> 0;
      a = ((a << 7) | (a >>> 25)) >>> 0;
      a = (a + b) >>> 0; d = ((d ^ a) << 16 | (d ^ a) >>> 16) >>> 0;
      c = (c + d) >>> 0; b = ((b ^ c) << 12 | (b ^ c) >>> 20) >>> 0;
      a = (a + b) >>> 0; d = ((d ^ a) << 8 | (d ^ a) >>> 24) >>> 0;
      c = (c + d) >>> 0; b = ((b ^ c) << 7 | (b ^ c) >>> 25) >>> 0;
    }
    for (i = 0; i < 8; i++) {
      a = (a + b) >>> 0; d = ((d ^ a) << 16 | (d ^ a) >>> 16) >>> 0;
      c = (c + d) >>> 0; b = ((b ^ c) << 12 | (b ^ c) >>> 20) >>> 0;
      a = (a + b) >>> 0; d = ((d ^ a) << 8 | (d ^ a) >>> 24) >>> 0;
      c = (c + d) >>> 0; b = ((b ^ c) << 7 | (b ^ c) >>> 25) >>> 0;
    }
    for (i = 0; i < 512; i++) {
      a = (a + b) >>> 0; d = ((d ^ a) << 16 | (d ^ a) >>> 16) >>> 0;
      c = (c + d) >>> 0; b = ((b ^ c) << 12 | (b ^ c) >>> 20) >>> 0;
      a = (a + b) >>> 0; d = ((d ^ a) << 8 | (d ^ a) >>> 24) >>> 0;
      c = (c + d) >>> 0; b = ((b ^ c) << 7 | (b ^ c) >>> 25) >>> 0;
      POW_R[i] = (a ^ c) >>> 0;
    }
    var rnd, v, idx, dv, word, acc, base, j;
    for (rnd = 0; rnd < 2; rnd++) {
      for (s = 0; s < 512; s++) {
        idx = POW_R[s] & 511;
        v = (POW_R[s] + POW_R[idx]) >>> 0;
        v = ((v << 13) | (v >>> 19)) >>> 0;
        v = (v ^ Math.imul(POW_R[(s + 1) & 511], 2654435761)) >>> 0;
        POW_R[s] = v;
        a = (a ^ v) >>> 0;
        a = (a + b) >>> 0; d = ((d ^ a) << 16 | (d ^ a) >>> 16) >>> 0;
        c = (c + d) >>> 0; b = ((b ^ c) << 12 | (b ^ c) >>> 20) >>> 0;
        a = (a + b) >>> 0; d = ((d ^ a) << 8 | (d ^ a) >>> 24) >>> 0;
        c = (c + d) >>> 0; b = ((b ^ c) << 7 | (b ^ c) >>> 25) >>> 0;
      }
    }
    for (var wi = 0; wi < 8; wi++) {
      a = (a + b) >>> 0; d = ((d ^ a) << 16 | (d ^ a) >>> 16) >>> 0;
      c = (c + d) >>> 0; b = ((b ^ c) << 12 | (b ^ c) >>> 20) >>> 0;
      a = (a + b) >>> 0; d = ((d ^ a) << 8 | (d ^ a) >>> 24) >>> 0;
      c = (c + d) >>> 0; b = ((b ^ c) << 7 | (b ^ c) >>> 25) >>> 0;
      acc = a;
      base = wi * 64;
      for (j = 0; j < 64; j++) {
        dv = POW_R[base + j];
        acc = (acc + dv) >>> 0;
        acc = ((acc << 5) | (acc >>> 27)) >>> 0;
        acc = (acc ^ Math.imul(dv, 2246822519)) >>> 0;
      }
      word = (acc ^ c) >>> 0;
      if (word !== 0) {
        var lz = wi * 32;
        var w = word;
        while ((w & 0x80000000) === 0) { lz++; w = (w << 1) >>> 0; }
        return lz;
      }
    }
    return 256;
  }

  function solvePow(nonce, difficulty) {
    var diff = parseInt(difficulty, 10) || 0;
    if (diff <= 0) return "0";
    var prefix = utf8Encode(String(nonce) + ":");
    var buf = [];
    var i;
    for (i = 0; i < prefix.length + 12; i++) buf.push(0);
    for (i = 0; i < prefix.length; i++) buf[i] = prefix[i];
    var deadline = Date.now() + 30000;
    for (var counter = 0; ; counter++) {
      var cs = String(counter);
      var len = prefix.length + cs.length;
      for (i = 0; i < cs.length; i++) buf[prefix.length + i] = cs.charCodeAt(i) & 255;
      if (powLeadingZeros(buf, len) >= diff) return String(counter);
      if (counter % 1024 === 1023 && Date.now() > deadline) return null;
    }
  }
  // Filemoon cozucu: attest + PoW captcha + playback (sezonlukdizi saglayicisindan alindi;
  // X-Embed-* ustbilgileri bu siteye gore uyarlandi)
  // ------------------------------------------------------- Filemoon resolve

  var fpCache = null; // {fp, expiresAt}

  function fmAttest(origin) {
    var now = Date.now();
    if (fpCache && fpCache.fp && fpCache.expiresAt > now + 30000) {
      return Promise.resolve(fpCache.fp);
    }
    return fetchRaw(origin + "/api/videos/access/challenge", { method: "POST", headers: { Referer: origin + "/" } })
      .then(function (txt) {
        var ch = parseJson(txt);
        if (!ch || !ch.nonce || !ch.challenge_id) return null;
        var key = ecGenerate();
        var sig = ecSign(key, utf8Encode(ch.nonce));
        if (!sig) return null;
        var client = {
          user_agent: UA,
          languages: ["tr-TR", "tr", "en-US", "en"],
          language: "tr-TR",
          timezone: "Europe/Istanbul",
          hardware_concurrency: 4,
          touch_points: 0,
          platform: "Win32",
          extra: { vendor: "Google Inc.", appVersion: "5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" }
        };
        var body = {
          viewer_id: "",
          device_id: "",
          challenge_id: ch.challenge_id,
          nonce: ch.nonce,
          signature: b64urlEncode(sig),
          public_key: key.pubJwk,
          client: client,
          storage: { cookie: "", local_storage: "", indexed_db: "", cache_storage: "" },
          attributes: { entropy: "low" }
        };
        return jsonPost(origin + "/api/videos/access/attest", body, { Referer: origin + "/" }).then(function (atxt) {
          var att = parseJson(atxt);
          if (!att || !att.token) return null;
          var fp = { token: att.token, viewer_id: att.viewer_id || "", device_id: att.device_id || "", confidence: att.confidence };
          var exp = att.expires_at ? Date.parse(att.expires_at) : NaN;
          fpCache = { fp: fp, expiresAt: isNaN(exp) ? Date.now() + 240000 : exp - 30000 };
          return fp;
        });
      })
      .catch(function () { return null; });
  }

  function fmEmbedHeaders(origin, fid, epUrl) {
    return {
      "Referer": origin + "/e/" + fid,
      "X-Embed-Origin": BASE,
      "X-Embed-Referer": epUrl,
      "X-Embed-Parent": BASE
    };
  }

  function resolveFilemoon(embedUrl, epUrl) {
    var m = String(embedUrl || "").match(/^(https?:\/\/[^\/]+)\/e\/([A-Za-z0-9_-]+)/i) ||
      String(embedUrl || "").match(/^(https?:\/\/[^\/]+)\/d\/([A-Za-z0-9_-]+)/i);
    if (!m) return Promise.resolve(null);
    var origin = m[1], fid = m[2];
    var eh = fmEmbedHeaders(origin, fid, epUrl);
    var base = origin + "/api/videos/" + fid;

    function playback(fp, captchaToken) {
      var h = {};
      var k;
      for (k in eh) h[k] = eh[k];
      if (captchaToken) h["X-Captcha-Token"] = captchaToken;
      var body = fp ? { fingerprint: fp } : {};
      return jsonPost(base + "/embed/playback", body, h).then(function (txt) {
        var d = parseJson(txt);
        if (!d || !d.playback) return null;
        return decryptPlayback(d.playback);
      });
    }

    return fmAttest(origin).then(function (fp) {
      var startBody = fp ? { fingerprint: fp } : {};
      return jsonPost(base + "/embed/captcha", startBody, eh).then(function (txt) {
        var cap = parseJson(txt);
        if (!cap || !cap.pow_nonce) {
          if (fp) {
            return jsonPost(base + "/embed/captcha", {}, eh).then(function (t2) { return parseJson(t2); });
          }
          return null;
        }
        return cap;
      }).then(function (cap) {
        if (!cap || !cap.pow_nonce || !cap.pow_token) return null;
        console.log(TAG + " Filemoon PoW: difficulty " + cap.pow_difficulty);
        var sol = solvePow(cap.pow_nonce, cap.pow_difficulty);
        if (sol === null) {
          console.log(TAG + " Filemoon PoW zaman asimi");
          return null;
        }
        var verifyBody = { pow_token: cap.pow_token, solution: sol };
        if (fp) verifyBody.fingerprint = fp;
        return jsonPost(base + "/embed/captcha/verify", verifyBody, eh).then(function (txt) {
          var ver = parseJson(txt);
          if (!ver || ver.status !== "ok" || !ver.token) return null;
          return playback(fp, ver.token);
        });
      }).then(function (pb) {
        if (!pb) return null;
        return { origin: origin, fid: fid, sources: pb.sources || [], tracks: pb.tracks || [], poster: pb.poster_url || "" };
      });
    }).catch(function () { return null; });
  }

  // ------------------------------------------------------------------ kalite / altyazi

  function qualityFromMaster(master) {
    var best = 0;
    var re = /RESOLUTION=(\d+)x(\d+)/g, m;
    while ((m = re.exec(String(master || ""))) !== null) {
      var side = Math.min(parseInt(m[1], 10), parseInt(m[2], 10));
      if (side > best) best = side;
    }
    if (!best) return "";
    if (best >= 2000) return "4K";
    if (best >= 1400) return "1440p";
    if (best >= 1000) return "1080p";
    if (best >= 700) return "720p";
    if (best >= 450) return "480p";
    return best + "p";
  }

  function extractVttSubs(html) {
    var subs = [], seen = {};
    var re = /https?:\/\/[^\s"'\\]+\.vtt[^\s"'\\]*/gi, m;
    while ((m = re.exec(String(html || ""))) !== null) {
      var u = decodeEntities(m[0]);
      if (seen[u] || /thumb|sprite/i.test(u)) continue;
      seen[u] = 1;
      var lang = /tur|_tr\b/i.test(u) ? "tr" : (/eng|_en\b/i.test(u) ? "en" : "tr");
      subs.push({ url: u, language: lang, name: lang === "tr" ? "Türkçe" : "English", lang: lang });
    }
    return subs;
  }

  function enrichHls(url, headers) {
    return fetchText(url, headers).then(function (master) {
      return qualityFromMaster(master);
    }).catch(function () { return ""; });
  }

  // ------------------------------------------------------------------ kaynak cozuculer

  function makeStream(display, hostName, url, isHls, quality, headers, subtitles, langLabel) {
    var tag = hostName + (quality ? " " + quality : "") + (isHls ? "" : "");
    var title = display + " | " + tag + (langLabel ? " | " + langLabel : "");
    return {
      name: "CizgiFilmArsivi " + tag,
      title: title,
      url: url,
      quality: quality || "Auto",
      isM3u8: !!isHls,
      type: isHls ? "hls" : "direct",
      language: "tr",
      provider: "cizgifilmarsivi",
      headers: headers || { "User-Agent": UA, "Referer": BASE + "/" },
      subtitles: subtitles || [],
      behaviorHints: {}
    };
  }

  function pushStream(out, display, hostName, url, isHls, headers, subtitles, langLabel) {
    if (!url || out.some(function (x) { return x.url === url; })) return Promise.resolve(null);
    var stream = makeStream(display, hostName, url, isHls, "", headers, subtitles, langLabel);
    out.push(stream);
    if (!isHls) return Promise.resolve(stream);
    return enrichHls(url, headers).then(function (q) {
      if (q) {
        stream.quality = q;
        stream.name = "CizgiFilmArsivi " + hostName + " " + q;
        stream.title = display + " | " + hostName + " " + q + (langLabel ? " | " + langLabel : "");
      }
      return stream;
    });
  }

  function resolveVidmoly(url, display, out, langLabel) {
    var full = String(url).replace(/vidmoly\.(?:to|me|net|biz|cc|sx)/i, "vidmoly.biz");
    var headers = { "User-Agent": UA, "Referer": BASE + "/" };
    return fetchText(full, headers).then(function (html) {
      if (!html) return null;
      var m = html.match(/file\s*:\s*["'](https?:\/\/[^"'\s<>]+\.m3u8[^"'\s<>]*)["']/i);
      if (!m) return null;
      var h = { "User-Agent": UA, "Referer": "https://vidmoly.biz/" };
      return pushStream(out, display, "VidMoly", m[1], true, h, extractVttSubs(html), langLabel);
    }).catch(function () { return null; });
  }

  function resolveOkRu(url, display, out, langLabel) {
    var headers = { "User-Agent": UA, "Referer": BASE + "/" };
    return fetchText(url, headers).then(function (html) {
      if (!html) return null;
      var m = html.match(/data-options=["']([^"']+)["']/i);
      if (!m) return resolveGeneric(url, display, out, langLabel, "OK.ru");
      var opts;
      try { opts = JSON.parse(decodeEntities(m[1])); } catch (e) { return null; }
      var flashvars = (opts && opts.flashvars) || {};
      var metadata = flashvars.metadata;
      if (typeof metadata === "string") {
        try { metadata = JSON.parse(metadata); } catch (e) { metadata = {}; }
      }
      if (!metadata || typeof metadata !== "object") metadata = {};
      var vids = metadata.videos || flashvars.videos || [];
      var nameMap = { "full": "1080p", "hd": "720p", "sd": "480p", "low": "360p", "lowest": "240p", "mobile": "240p" };
      var h = { "User-Agent": UA, "Referer": "https://ok.ru/" };
      var chain = Promise.resolve(null);
      (vids || []).forEach(function (v) {
        if (!v || !v.url) return;
        var q = nameMap[v.name] || v.name || "";
        chain = chain.then(function () {
          var st = makeStream(display, "OK.ru" + (q ? " " + q : ""), v.url, false, q, h, [], langLabel);
          if (!out.some(function (x) { return x.url === v.url; })) out.push(st);
          return st;
        });
      });
      var hlsUrl = metadata.hlsManifestUrl || flashvars.hlsManifestUrl;
      if (hlsUrl) {
        chain = chain.then(function () {
          return pushStream(out, display, "OK.ru", hlsUrl, true, h, [], langLabel);
        });
      }
      return chain;
    }).catch(function () { return null; });
  }

  function resolvePixeldrain(url, display, out, langLabel) {
    var m = String(url).match(/pixeldrain\.com\/(?:u|d|file|e)\/([A-Za-z0-9_-]+)/i);
    if (!m) return Promise.resolve(null);
    var id = m[1];
    var headers = { "User-Agent": UA, "Referer": BASE + "/" };
    return fetchJson("https://pixeldrain.com/api/file/" + encodeURIComponent(id) + "/info", headers).then(function (info) {
      if (!info || info.success !== true) return null;
      var direct = "https://pixeldrain.com/api/file/" + encodeURIComponent(id);
      var sizeGb = info.size ? " " + (info.size / 1073741824).toFixed(1) + "GB" : "";
      var st = makeStream(display, "Pixeldrain" + sizeGb, direct, false, "", headers, [], langLabel);
      if (!out.some(function (x) { return x.url === direct; })) out.push(st);
      return st;
    }).catch(function () { return null; });
  }

  function resolveDrive(url, display, out, langLabel) {
    var m = String(url).match(/drive\.google\.com\/file\/d\/([A-Za-z0-9_-]+)/i) ||
      String(url).match(/[?&]id=([A-Za-z0-9_-]+)/i);
    if (!m) return Promise.resolve(null);
    var direct = "https://drive.google.com/uc?id=" + encodeURIComponent(m[1]) + "&export=download&confirm=t";
    var headers = { "User-Agent": UA, "Referer": BASE + "/" };
    var st = makeStream(display, "Google Drive", direct, false, "", headers, [], langLabel);
    if (!out.some(function (x) { return x.url === direct; })) out.push(st);
    return Promise.resolve(st);
  }

  function resolveGeneric(url, display, out, langLabel, hostName) {
    var headers = { "User-Agent": UA, "Referer": BASE + "/" };
    return fetchText(url, headers).then(function (html) {
      if (!html) return null;
      var subs = extractVttSubs(html);
      var name = hostName || "";
      if (!name) {
        try { name = new URL(url).hostname.replace(/^www\./, ""); } catch (e) { name = "Embed"; }
      }
      var m = html.match(/file\s*:\s*["'](https?:\/\/[^"'\s<>]+\.m3u8[^"'\s<>]*)["']/i) ||
        html.match(/["'](https?:\/\/[^"'\s<>]+\.m3u8[^"'\s<>]*)["']/i);
      if (m) {
        var h = { "User-Agent": UA, "Referer": originOf(url) + "/" };
        return pushStream(out, display, name, m[1], true, h, subs, langLabel);
      }
      var mp = html.match(/file\s*:\s*["'](https?:\/\/[^"'\s<>]+\.mp4[^"'\s<>]*)["']/i) ||
        html.match(/["'](https?:\/\/[^"'\s<>]+\.mp4(\?[^"'\s<>]*)?)["']/i);
      if (mp) {
        var h2 = { "User-Agent": UA, "Referer": originOf(url) + "/" };
        var st = makeStream(display, name, mp[1], false, "", h2, subs, langLabel);
        if (!out.some(function (x) { return x.url === mp[1]; })) out.push(st);
        return st;
      }
      return null;
    }).catch(function () { return null; });
  }

  function resolveFilemoonSmart(url, epPageUrl, display, out, langLabel) {
    var m = String(url || "").match(/^(https?:\/\/[^\/]+)\/e\/([A-Za-z0-9_-]+)/i) ||
      String(url || "").match(/^(https?:\/\/[^\/]+)\/d\/([A-Za-z0-9_-]+)/i);
    if (!m) return Promise.resolve(null);
    var tries = [url];
    if (m[1].indexOf("filemoon.sx") === -1) tries.push("https://filemoon.sx/e/" + m[2]);
    var idx = 0;
    function attempt() {
      if (idx >= tries.length) return Promise.resolve(null);
      var u = tries[idx++];
      return resolveFilemoon(u, epPageUrl).then(function (res) {
        if (!res) return attempt();
        var subs = [];
        (res.tracks || []).forEach(function (t) {
          if (!t || !t.url) return;
          var lang = String(t.language || "und").toLowerCase();
          if (lang === "tur") lang = "tr"; else if (lang === "eng") lang = "en";
          subs.push({ url: t.url, language: lang, name: t.title || lang, lang: lang, headers: { "User-Agent": UA, "Referer": res.origin + "/e/" + res.fid } });
        });
        var chain = Promise.resolve(null);
        (res.sources || []).forEach(function (src) {
          if (!src || !src.url) return;
          var isHls = /mpegurl/i.test(String(src.mime_type || "")) || /\.m3u8($|\?)/.test(src.url);
          var h = { "User-Agent": UA, "Referer": res.origin + "/e/" + res.fid };
          chain = chain.then(function () {
            return pushStream(out, display, "Filemoon", src.url, isHls, h, subs, langLabel);
          });
        });
        return chain;
      }).catch(function () { return attempt(); });
    }
    return attempt();
  }

  function sourceHost(url, name) {
    var u = String(url || "").toLowerCase();
    var n = String(name || "").toLowerCase();
    if (u.indexOf("vidmoly") !== -1 || n.indexOf("vidmoly") !== -1) return "vidmoly";
    if (/byse[a-z]*\.com\//i.test(u) || u.indexOf("filemoon") !== -1 || n.indexOf("filemoon") !== -1) return "filemoon";
    if (u.indexOf("ok.ru") !== -1 || u.indexOf("odnoklassniki") !== -1 || n.indexOf("ok.ru") !== -1) return "okru";
    if (u.indexOf("pixeldrain") !== -1 || n.indexOf("pixeldrain") !== -1) return "pixeldrain";
    if (u.indexOf("drive.google") !== -1 || n.indexOf("google drive") !== -1) return "drive";
    if (u.indexOf("dzen.ru") !== -1 || n.indexOf("dzen") !== -1) return "dzen";
    if (u.indexOf("rubystm") !== -1 || u.indexOf("streamruby") !== -1 || n.indexOf("streamruby") !== -1 || n.indexOf("ruby") !== -1) return "streamruby";
    return "generic";
  }

  function resolveSource(src, epPageUrl, display, out, langLabel) {
    var url = src.url;
    var host = sourceHost(url, src.name);
    if (host === "vidmoly") return resolveVidmoly(url, display, out, langLabel);
    if (host === "filemoon") return resolveFilemoonSmart(url, epPageUrl, display, out, langLabel);
    if (host === "okru") return resolveOkRu(url, display, out, langLabel);
    if (host === "pixeldrain") return resolvePixeldrain(url, display, out, langLabel);
    if (host === "drive") return resolveDrive(url, display, out, langLabel);
    var hostName = src.name || (host === "dzen" ? "Dzen" : (host === "streamruby" ? "StreamRuby" : ""));
    return resolveGeneric(url, display, out, langLabel, hostName);
  }

  // 'dosya' kopyasi, embed cozumuyle ayni kodsa atlanir.
  function codeKey(url) {
    var u = String(url || "");
    var m = u.match(/\/(?:embed-|e\/|dl\/|d\/|u\/)([A-Za-z0-9_-]+)/i) || u.match(/-([A-Za-z0-9_-]{8,})(\.|$|\?)/);
    return m ? m[1].toLowerCase() : "";
  }

  function streamsForEpisode(ep, movie, isTv, display, langLabel) {
    var sources = (ep && ep.sources) || [];
    var epPageUrl = BASE + (isTv ? "/dizi/" : "/film/") + (movie.slug || movie.id);
    var embeds = [], files = [];
    sources.forEach(function (s) {
      if (!s || !s.url) return;
      if (s.type === "dosya") files.push(s); else embeds.push(s);
    });
    var out = [];
    var chain = Promise.resolve(out);
    var doneCodes = {};
    embeds.forEach(function (src) {
      chain = chain.then(function (acc) {
        var before = acc.length;
        return resolveSource(src, epPageUrl, display, acc, langLabel).then(function () {
          if (acc.length > before) {
            var ck = codeKey(src.url);
            if (ck) doneCodes[ck] = 1;
          }
          return acc;
        }).catch(function () { return acc; });
      });
    });
    chain = chain.then(function (acc) {
      if (acc.length) return acc;
      var c2 = Promise.resolve(acc);
      files.forEach(function (src) {
        c2 = c2.then(function (a2) {
          if (doneCodes[codeKey(src.url)]) return a2;
          return resolveSource(src, epPageUrl, display, a2, langLabel).catch(function () { return a2; });
        });
      });
      return c2;
    });
    return chain;
  }

  // ------------------------------------------------------------------ getStreams

  function getStreams(tmdbId, mediaType, season, episode, settings) {
    var isTv = mediaType === "tv" || mediaType === "series";
    var s = parseInt(season, 10) || 1;
    var e = parseInt(episode, 10) || 1;
    var apiKey = (typeof TMDB_API_KEY !== "undefined" && TMDB_API_KEY) || TMDB_KEY_FALLBACK;
    try {
      if (typeof SCRAPER_SETTINGS !== "undefined" && SCRAPER_SETTINGS && SCRAPER_SETTINGS.tmdbApiKey) apiKey = SCRAPER_SETTINGS.tmdbApiKey;
      else if (settings && settings.tmdbApiKey) apiKey = settings.tmdbApiKey;
    } catch (err) {}

    return tmdbInfo(tmdbId, isTv, apiKey).then(function (info) {
      if (!info || (!info.title && !info.original)) {
        console.log(TAG + " TMDB bilgisi alinamadi");
        return [];
      }
      var titles = [info.title, info.original].concat(info.alternatives || []);
      titles = titles.filter(function (t, i) { return t && titles.indexOf(t) === i; });
      var displayBase = (info.title || info.original) + (info.year ? " (" + info.year + ")" : "");
      var display = isTv ? displayBase + " S" + s + "E" + e : displayBase;
      console.log(TAG + " Araniyor: " + titles.join(" | ") + (info.year ? " (" + info.year + ")" : ""));

      function afterMovie(movie) {
        if (!movie || !movie.id) return [];
        var wantType = isTv ? "dizi" : "film";
        if (movie.content_type && movie.content_type !== wantType) {
          console.log(TAG + " tip uyusmazligi: " + movie.content_type + " (istenen " + wantType + ")");
          return [];
        }
        var langs = movie.languages || [];
        var langLabel = "";
        if (langs.length === 1 && /dublaj/i.test(langs[0])) langLabel = "TR Dublaj";
        else if (langs.length === 1 && /altyaz/i.test(langs[0])) langLabel = "TR Altyazı";
        else if (langs.length) langLabel = langs.join("/");
        console.log(TAG + " Eslesme: " + (movie.title_tr || movie.title_en || movie.title || movie.id) + " [" + movie.content_type + "]" + (langLabel ? " " + langLabel : ""));
        return episodesOf(movie.id).then(function (eps) {
          if (!eps.length) return [];
          var ep;
          if (!isTv) {
            ep = eps[0];
          } else {
            ep = pickEpisode(eps, s, e, info.seasons);
            if (!ep) {
              console.log(TAG + " bolum bulunamadi S" + s + "E" + e);
              return [];
            }
          }
          return streamsForEpisode(ep, movie, isTv, display, langLabel).then(function (streams) {
            streams.forEach(function (st) { st.behaviorHints = { bingeGroup: "cizgifilmarsivi-" + movie.id }; });
            console.log(TAG + " Kaynak bulundu: " + streams.length);
            return streams;
          });
        });
      }

      // 1) IMDb kesin eslesme
      var first = info.imdbId ? findByImdb(info.imdbId).then(function (hit) {
        if (!hit) return null;
        var hitIsTv = hit.content_type === "dizi";
        if (hitIsTv !== isTv) return null;
        return movieBySlugOrId(hit.slug);
      }) : Promise.resolve(null);

      return first.then(function (movie) {
        if (movie) return afterMovie(movie);
        // 2) Baslik aramasi (her aday baslik sirasiyla)
        var chain = Promise.resolve(null);
        titles.forEach(function (q) {
          chain = chain.then(function (found) {
            if (found) return found;
            return searchMovies(q).then(function (items) {
              var best = pickCandidate(items, titles, info.year, isTv);
              return best ? best : null;
            });
          });
        });
        return chain.then(function (best) {
          if (!best) {
            console.log(TAG + " Sayfa bulunamadi");
            return [];
          }
          return afterMovie(best);
        });
      });
    }).catch(function (err) {
      console.log(TAG + " Hata: " + (err && err.message));
      return [];
    });
  }

  function onSettings() { return []; }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = { getStreams: getStreams, onSettings: onSettings };
  } else {
    this.getStreams = getStreams;
    this.onSettings = onSettings;
  }
})();

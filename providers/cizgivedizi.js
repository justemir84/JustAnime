(function () {
  "use strict";

  var BASE = "https://cizgivedizi.org";
  var VIDEO_ORIGIN = "https://video.cizgivedizi.org";
  var VIDEO_ORIGIN_OLD = "https://video.cizgivedizi.net";
  var UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
  var TMDB_API_KEY_FALLBACK = "439c478a771f35c05022f9feabcca01c";
  var TIMEOUT = 15000;
  var TAG = "[cizgivedizi]";

  var jar = {};

  function getSettings(settings) {
    if (typeof SCRAPER_SETTINGS !== "undefined" && SCRAPER_SETTINGS) return SCRAPER_SETTINGS;
    return settings || {};
  }

  function getTmdbKey(settings) {
    var s = getSettings(settings);
    return s.tmdbApiKey || (typeof TMDB_API_KEY !== "undefined" ? TMDB_API_KEY : "") || TMDB_API_KEY_FALLBACK;
  }

  function storeCookies(res) {
    try {
      if (!res || !res.headers) return;
      var arr = [];
      if (typeof res.headers.getSetCookie === "function") {
        try { arr = res.headers.getSetCookie() || []; } catch (e) { arr = []; }
      }
      if (!arr.length && typeof res.headers.get === "function") {
        var sc = res.headers.get("set-cookie") || res.headers.get("Set-Cookie");
        if (sc) arr = String(sc).split(/,(?=\s*[A-Za-z0-9_-]+=)/);
      }
      arr.forEach(function (c) {
        var kv = String(c).split(";")[0].split("=");
        if (kv.length >= 2) jar[kv[0].trim()] = kv.slice(1).join("=").trim();
      });
    } catch (e) {}
  }

  function cookieHeader() {
    var parts = [];
    for (var k in jar) parts.push(k + "=" + jar[k]);
    return parts.join("; ");
  }

  function fetchRaw(url, headers, ms) {
    var timer = null;
    var timeoutPromise = new Promise(function (_, reject) {
      timer = setTimeout(function () { reject(new Error("timeout")); }, ms || TIMEOUT);
    });
    var h = {};
    var k;
    if (headers) for (k in headers) h[k] = headers[k];
    if (!h["User-Agent"]) h["User-Agent"] = UA;
    var ch = cookieHeader();
    if (ch && !h["Cookie"]) h["Cookie"] = ch;
    return Promise.race([fetch(url, { headers: h }), timeoutPromise])
      .then(function (res) {
        if (timer) clearTimeout(timer);
        storeCookies(res);
        return res;
      })
      .catch(function () {
        if (timer) clearTimeout(timer);
        return null;
      });
  }

  function fetchText(url, headers, ms) {
    return fetchRaw(url, headers, ms).then(function (res) {
      if (!res || !res.ok) return null;
      return res.text();
    });
  }

  function fetchJson(url, headers, ms) {
    return fetchText(url, headers, ms).then(function (txt) {
      if (!txt) return null;
      try { return JSON.parse(txt); } catch (e) { return null; }
    });
  }

  function decodeEntities(s) {
    s = String(s || "");
    s = s.replace(/&#x([0-9a-f]+);/gi, function (_, h) { return String.fromCharCode(parseInt(h, 16)); });
    s = s.replace(/&#(\d+);/g, function (_, d) { return String.fromCharCode(parseInt(d, 10)); });
    return s.replace(/&quot;/gi, '"').replace(/&#0*39;|&apos;/gi, "'")
      .replace(/&lt;/gi, "<").replace(/&gt;/gi, ">")
      .replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&");
  }

  function stripTags(s) {
    return decodeEntities(String(s || "").replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
  }

  function cleanNoSpace(s) {
    return String(s || "").toLowerCase()
      .replace(/[ıİ]/g, "i").replace(/[üÜ]/g, "u").replace(/[öÖ]/g, "o")
      .replace(/[şŞ]/g, "s").replace(/[ğĞ]/g, "g").replace(/[çÇ]/g, "c")
      .replace(/[^a-z0-9]/g, "")
      .trim();
  }

  function resolveUrl(base, rel) {
    rel = String(rel || "").trim();
    if (!rel) return rel;
    if (/^https?:\/\//i.test(rel)) return rel;
    if (rel.indexOf("//") === 0) return "https:" + rel;
    var om = String(base || "").match(/^(https?:\/\/[^/]+)/i);
    var origin = om ? om[1] : BASE;
    if (rel.charAt(0) === "/") return origin + rel;
    return String(base || "").replace(/[^/]*$/, "") + rel;
  }

  // ------------------------------------------------------------------ TMDB

  function tmdbTitles(tmdbId, apiKey) {
    var raw = String(tmdbId || "").trim();
    if (raw.indexOf(":") !== -1) raw = raw.split(":")[0];
    function byNumeric(numId) {
      var url = "https://api.themoviedb.org/3/tv/" + encodeURIComponent(numId) +
        "?api_key=" + encodeURIComponent(apiKey) + "&language=tr-TR&append_to_response=alternative_titles";
      return fetchJson(url, { "User-Agent": UA, "Accept": "application/json" }).then(function (d) {
        if (!d || d.success === false) return [];
        var out = [];
        [d.name, d.original_name].forEach(function (t) {
          if (t && out.indexOf(t) === -1) out.push(t);
        });
        var alt = (d.alternative_titles && d.alternative_titles.results) || [];
        for (var i = 0; i < alt.length && out.length < 7; i++) {
          var t2 = alt[i] && alt[i].title;
          if (t2 && cleanNoSpace(t2) && out.indexOf(t2) === -1) out.push(t2);
        }
        return out;
      });
    }
    if (raw.indexOf("tt") === 0) {
      var findUrl = "https://api.themoviedb.org/3/find/" + encodeURIComponent(raw) +
        "?api_key=" + encodeURIComponent(apiKey) + "&external_source=imdb_id";
      return fetchJson(findUrl, { "User-Agent": UA, "Accept": "application/json" }).then(function (d) {
        var item = d && d.tv_results && d.tv_results[0];
        return item ? byNumeric(item.id) : [];
      });
    }
    return byNumeric(raw);
  }

  // ------------------------------------------------------------------ arama

  function slugTitle(url) {
    var parts = String(url || "").replace(/\/$/, "").split("/");
    var slug = "";
    try { slug = decodeURIComponent(parts[parts.length - 1] || ""); } catch (e) { slug = parts[parts.length - 1] || ""; }
    return slug.replace(/[_-]+/g, " ").replace(/[^a-zA-Z0-9çğıöşüÇĞİÖŞÜ ]/g, " ").replace(/\s+/g, " ").trim();
  }

  function seriesCandidates(html) {
    var out = [];
    var seen = {};
    // 1) JSON-LD ListItem girisleri (url + name; host bagimsiz)
    var reJ = /"url"\s*:\s*"(https?:\/\/[^"]+\/dizi\/[^"]+)"/g;
    var m;
    while ((m = reJ.exec(html)) !== null) {
      var nm = html.slice(m.index, m.index + 300).match(/"name"\s*:\s*"([^"]+)"/);
      var u = resolveUrl(BASE + "/", decodeEntities(m[1]));
      var ser = seriesLevel(u);
      if (ser && !seen[ser]) {
        seen[ser] = 1;
        out.push({ url: ser, title: nm ? decodeEntities(nm[1]) : slugTitle(ser), slug: slugTitle(ser) });
      }
    }
    // 2) Anchor kartlari (dizi seviyesi: /dizi/<kod>/<slug>). Kart metni cogunlukla
    // "Bölümler"/"İzlemeye Başla" gibi jenerik oldugu icin slug basligina duser.
    var reA = /<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
    while ((m = reA.exec(html)) !== null) {
      var href = resolveUrl(BASE + "/", decodeEntities(m[1]));
      var lvl = seriesLevel(href);
      if (!lvl || seen[lvl]) continue;
      var txt = stripTags(m[2]);
      var generic = !txt || /^(bölümler|izlemeye başla|izle|detaylar?|hepsini gör)$/i.test(txt);
      seen[lvl] = 1;
      out.push({ url: lvl, title: generic ? slugTitle(lvl) : txt, slug: slugTitle(lvl) });
    }
    return out;
  }

  function seriesLevel(url) {
    var m = String(url || "").match(/^https?:\/\/[^/]+\/dizi\/[^/]+\/[^/]+\/?$/i);
    return m ? url.replace(/\/$/, "") : null;
  }

  function pickSeries(cands, titles) {
    if (!cands.length) return null;
    var i, j;
    function names(cand) {
      return [cand.title, cand.slug].filter(function (t) { return !!t; });
    }
    // tam eslesme (baslik veya slug'dan turetilen baslik)
    for (i = 0; i < titles.length; i++) {
      var want = cleanNoSpace(titles[i]);
      if (!want) continue;
      for (j = 0; j < cands.length; j++) {
        var ns = names(cands[j]);
        for (var k = 0; k < ns.length; k++) {
          if (cleanNoSpace(ns[k]) === want) return cands[j];
        }
      }
    }
    // onek eslesmesi
    for (i = 0; i < titles.length; i++) {
      var w2 = cleanNoSpace(titles[i]);
      if (!w2) continue;
      for (j = 0; j < cands.length; j++) {
        var ns2 = names(cands[j]);
        for (var k2 = 0; k2 < ns2.length; k2++) {
          var c = cleanNoSpace(ns2[k2]);
          if (c && (c.indexOf(w2) === 0 || w2.indexOf(c) === 0)) return cands[j];
        }
      }
    }
    // Ilk adaya dusme YOK: alakasiz diziyle eslesmektense bos don (yanlis icerik riski).
    return null;
  }

  function searchSite(query) {
    return fetchText(BASE + "/?s=" + encodeURIComponent(query), {
      "User-Agent": UA,
      "Accept-Language": "tr-TR,tr;q=0.9",
      "Referer": BASE + "/"
    }).then(function (html) {
      return html ? seriesCandidates(html) : [];
    });
  }

  // ------------------------------------------------------------------ bolumler

  function parseEpisodes(html, seriesUrl) {
    var out = [];
    var seen = {};
    var prefix = seriesUrl.replace(/\/$/, "") + "/";
    var re = /<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
    var m;
    while ((m = re.exec(html)) !== null) {
      var href = resolveUrl(BASE + "/", decodeEntities(m[1]));
      if (href.indexOf(prefix) !== 0 || seen[href]) continue;
      var rest = href.slice(prefix.length);
      if (rest.indexOf("/") === -1) continue; // dizi sayfasinin kendisi
      var txt = stripTags(m[2]);
      var sm = txt.match(/(\d+)\.\s*Sezon\s*(\d+)\.\s*Bölüm/i);
      var season = sm ? parseInt(sm[1], 10) : null;
      var episode = sm ? parseInt(sm[2], 10) : null;
      if (season === null) {
        // fallback: eski format URL anahtari "<sezon>-<bolum>" ise kullan;
        // yeni formatta ilk parca sezon no, bolum no metinden okunamadiysa atla
        // (yanlis bolum donmektense hic donme).
        var key = rest.split("/")[0];
        var km = key.match(/^(\d+)-(\d+)$/);
        if (km) {
          season = parseInt(km[1], 10);
          episode = parseInt(km[2], 10);
        } else {
          continue;
        }
      }
      seen[href] = 1;
      out.push({ url: href, season: season, episode: episode });
    }
    return out;
  }

  // ------------------------------------------------------------------ player

  function resolveEmbed(embedPath, pageUrl) {
    var embedUrl = resolveUrl(BASE + "/", embedPath);
    return fetchText(embedUrl, { "User-Agent": UA, "Referer": pageUrl }).then(function (html) {
      if (!html) return null;
      var bk = (html.match(/const cvdBridgeKey\s*=\s*"([^"]+)"/) || [])[1] || "";
      if (!bk) return null;
      var origins = [VIDEO_ORIGIN, VIDEO_ORIGIN_OLD];
      var chain = Promise.resolve(null);
      origins.forEach(function (origin) {
        chain = chain.then(function (found) {
          if (found) return found;
          var authUrl = origin + "/yetki.php?k=" + encodeURIComponent(bk);
          return fetchRaw(authUrl, {
            "User-Agent": UA,
            "Referer": embedUrl,
            "Origin": BASE,
            "Accept": "*/*",
            "Sec-Fetch-Dest": "empty",
            "Sec-Fetch-Mode": "cors",
            "Sec-Fetch-Site": "same-site"
          }).then(function (res) {
            if (!res || !res.ok) return null;
            var opaque = "";
            try { opaque = res.headers.get("X-CVD-Video-URL") || ""; } catch (e) {}
            if (!/^\/[A-Za-z0-9_-]{43}$/.test(opaque)) return null;
            var ch = cookieHeader();
            var headers = { "User-Agent": UA, "Referer": embedUrl };
            if (ch) headers["Cookie"] = ch;
            return { url: origin + opaque, headers: headers };
          });
        });
      });
      return chain;
    });
  }

  function streamsForEpisode(epPageUrl, display) {
    return fetchText(epPageUrl, { "User-Agent": UA, "Accept-Language": "tr-TR,tr;q=0.9", "Referer": BASE + "/" }).then(function (html) {
      if (!html) return [];
      var diziid = (html.match(/window\.__diziid\s*=\s*"([^"]+)"/) || [])[1] || "";
      var epKey = (html.match(/window\.__cvdVideoEpisodeKey\s*=\s*"([^"]+)"/) || [])[1] ||
        (html.match(/window\.__bolum\s*=\s*"([^"]+)"/) || [])[1] || "";
      if (!diziid || !epKey) return [];
      var vsUrl = BASE + "/diziyeni/video_sources.php?s=" + encodeURIComponent(diziid) + "&b=" + encodeURIComponent(epKey);
      return fetchJson(vsUrl, { "User-Agent": UA, "Referer": epPageUrl, "Accept": "application/json" }).then(function (j) {
        var sources = (j && j.ok && Array.isArray(j.sources)) ? j.sources : [];
        var out = [];
        var seen = {};
        var chain = Promise.resolve(out);
        sources.forEach(function (src) {
          chain = chain.then(function (acc) {
            if (!src || !src.embed || seen[src.embed]) return acc;
            seen[src.embed] = 1;
            return resolveEmbed(src.embed, epPageUrl).then(function (resolved) {
              if (resolved && resolved.url && !acc.some(function (x) { return x.url === resolved.url; })) {
                var label = src.kanal || src.ad || "Sunucu";
                acc.push({
                  name: "ÇizgiVeDizi " + label,
                  title: display + " | " + label,
                  url: resolved.url,
                  quality: "Auto",
                  isM3u8: false,
                  type: "direct",
                  language: "tr",
                  provider: "cizgivedizi",
                  headers: resolved.headers,
                  subtitles: []
                });
              }
              return acc;
            });
          });
        });
        return chain;
      });
    });
  }

  // ------------------------------------------------------------------ getStreams

  function getStreams(tmdbId, mediaType, season, episode, settings) {
    jar = {};
    var s = parseInt(season, 10) || 1;
    var e = parseInt(episode, 10) || 1;
    var apiKey = getTmdbKey(settings);

    return tmdbTitles(tmdbId, apiKey).then(function (titles) {
      if (!titles.length) {
        console.log(TAG + " TMDB basligi alinamadi");
        return [];
      }
      var triedEps = {};
      var chain = Promise.resolve(null);
      titles.forEach(function (q) {
        chain = chain.then(function (found) {
          if (found) return found;
          return searchSite(q).then(function (cands) {
            var hit = pickSeries(cands, titles);
            if (!hit) return null;
            return fetchText(hit.url, { "User-Agent": UA, "Accept-Language": "tr-TR,tr;q=0.9", "Referer": BASE + "/" }).then(function (html) {
              if (!html) return null;
              var eps = parseEpisodes(html, hit.url);
              var target = null;
              for (var i = 0; i < eps.length; i++) {
                if (eps[i].season === s && eps[i].episode === e) { target = eps[i]; break; }
              }
              if (!target && s === 1) {
                for (var j = 0; j < eps.length; j++) {
                  if (eps[j].episode === e) { target = eps[j]; break; }
                }
              }
              if (!target) {
                console.log(TAG + " bolum bulunamadi: " + hit.url + " S" + s + "E" + e + " (liste: " + eps.length + ")");
                return null;
              }
              if (triedEps[target.url]) return null;
              triedEps[target.url] = 1;
              var display = (titles[0] || hit.title) + " S" + s + "E" + e;
              console.log(TAG + " eslesme: " + hit.title + " -> " + target.url);
              return streamsForEpisode(target.url, display).then(function (streams) {
                return streams.length ? streams : null;
              });
            });
          });
        });
      });
      return chain.then(function (found) { return found || []; });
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

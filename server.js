
// Lumo Proxy with Eclipsia provider support.
// Existing /fetch endpoint is preserved.
//
// Environment variables:
//   PROXY_KEY       Required secret passphrase (32+ characters recommended)
//   ALLOWED_ORIGIN  Your Lumo website URL; multiple origins separated by commas
//   TMDB_API_KEY    Optional TMDB API key; Brellor has a fallback key.
//
// Eclipsia:
//   /eclipsia/manifest
//   /eclipsia/providers
//   /eclipsia/streams?provider=brellor&tmdbId=603&type=movie
//
// Only Brellor is currently enabled for stream execution.
// Other Eclipsia providers are listed but return 501 until implemented.

const http = require("http");
const https = require("https");
const dns = require("dns");
const net = require("net");
const crypto = require("crypto");

const KEY = process.env.PROXY_KEY || "";
const ORIGINS = (process.env.ALLOWED_ORIGIN || "")
  .split(",")
  .map(s => s.trim().replace(/\/$/, ""))
  .filter(Boolean);

const PORT = process.env.PORT || 8080;
const MAX_BYTES = 5 * 1024 * 1024;
const LIMIT_PER_MIN = 300;

const ECLIPSIA_MANIFEST =
  "https://codeberg.org/eclipsia/eclipsia-nuvio/raw/branch/main/stable/manifest.json";

const TMDB_KEY =
  process.env.TMDB_API_KEY ||
  "307b7b8ef035c6aa336900aef4e203bd";

// --------------------------------------------------
// NETWORK SAFETY
// --------------------------------------------------

function isPrivate(ip) {
  ip = String(ip).toLowerCase();

  if (ip.startsWith("::ffff:")) {
    ip = ip.slice(7);
  }

  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);

    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 192 && b === 0)
    );
  }

  if (net.isIPv6(ip)) {
    return (
      ip === "::" ||
      ip === "::1" ||
      ip.startsWith("fc") ||
      ip.startsWith("fd") ||
      ip.startsWith("fe8") ||
      ip.startsWith("fe9") ||
      ip.startsWith("fea") ||
      ip.startsWith("feb") ||
      ip.startsWith("ff")
    );
  }

  return true;
}

function safeLookup(host, opts, cb) {
  dns.lookup(host, opts, (err, addr, fam) => {
    if (err) return cb(err);

    const list = Array.isArray(addr)
      ? addr
      : [{ address: addr, family: fam }];

    for (const a of list) {
      if (isPrivate(a.address)) {
        return cb(new Error("blocked address"));
      }
    }

    cb(null, addr, fam);
  });
}

// --------------------------------------------------
// HTTP GET WITH REDIRECT AND SIZE PROTECTION
// --------------------------------------------------

function get(target, hops = 0) {
  return new Promise((resolve, reject) => {
    let url;

    try {
      url = new URL(target);
    } catch {
      return reject(new Error("bad url"));
    }

    if (!["http:", "https:"].includes(url.protocol)) {
      return reject(new Error("bad protocol"));
    }

    const host = url.hostname.replace(/^\[|\]$/g, "");

    if (net.isIP(host) && isPrivate(host)) {
      return reject(new Error("blocked address"));
    }

    const lib = url.protocol === "https:" ? https : http;

    const req = lib.request(
      url,
      {
        method: "GET",
        headers: {
          "user-agent": "Lumo-Proxy/1.0",
          accept: "application/json,*/*"
        },
        lookup: safeLookup,
        timeout: 15000
      },
      res => {
        if (
          [301, 302, 303, 307, 308].includes(res.statusCode) &&
          res.headers.location
        ) {
          res.resume();

          if (hops >= 5) {
            return reject(new Error("too many redirects"));
          }

          return resolve(
            get(new URL(res.headers.location, url).toString(), hops + 1)
          );
        }

        const chunks = [];
        let n = 0;

        res.on("data", d => {
          n += d.length;

          if (n > MAX_BYTES) {
            req.destroy();
            return reject(new Error("too large"));
          }

          chunks.push(d);
        });

        res.on("end", () => {
          resolve({
            status: res.statusCode,
            type:
              res.headers["content-type"] ||
              "application/octet-stream",
            body: Buffer.concat(chunks)
          });
        });

        res.on("error", reject);
      }
    );

    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end();
  });
}

async function getJson(url) {
  const response = await get(url);

  if (response.status < 200 || response.status >= 300) {
    throw new Error("upstream returned an error");
  }

  return JSON.parse(response.body.toString("utf8"));
}

// --------------------------------------------------
// AUTHENTICATION AND RATE LIMITING
// --------------------------------------------------

const sha = s =>
  crypto.createHash("sha256").update(String(s)).digest();

const keyOk = given =>
  KEY.length > 0 &&
  crypto.timingSafeEqual(sha(given), sha(KEY));

const hits = new Map();

const limited = ip => {
  const now = Date.now();
  const h = hits.get(ip) || { n: 0, t: now };

  if (now - h.t > 60000) {
    h.n = 0;
    h.t = now;
  }

  h.n++;
  hits.set(ip, h);

  return h.n > LIMIT_PER_MIN;
};

// --------------------------------------------------
// ECLIPSIA MANIFEST AND PROVIDER LIST
// --------------------------------------------------

let manifestCache = {
  time: 0,
  data: null
};

async function getEclipsiaManifest() {
  if (
    manifestCache.data &&
    Date.now() - manifestCache.time < 10 * 60 * 1000
  ) {
    return manifestCache.data;
  }

  const manifest = await getJson(ECLIPSIA_MANIFEST);

  if (!manifest || typeof manifest !== "object") {
    throw new Error("invalid Eclipsia manifest");
  }

  manifestCache = {
    time: Date.now(),
    data: manifest
  };

  return manifest;
}

function providerId(item) {
  if (typeof item === "string") {
    return item.toLowerCase();
  }

  if (!item || typeof item !== "object") {
    return "";
  }

  return String(
    item.id ||
    item.name ||
    item.provider ||
    ""
  ).toLowerCase();
}

async function getEclipsiaProviders() {
  const manifest = await getEclipsiaManifest();

  const source =
    manifest.scrapers ||
    manifest.providers ||
    [];

  const providers = source
    .map(item => {
      const id = providerId(item);

      if (!id) return null;

      return {
        id,
        name:
          typeof item === "object"
            ? item.name || item.id || id
            : item,
        enabled: id === "brellor",
        supported: id === "brellor"
      };
    })
    .filter(Boolean);

  return {
    name: manifest.name || "Eclipsia",
    version: manifest.version || "",
    count: providers.length,
    providers
  };
}

// --------------------------------------------------
// BRELLOR PROVIDER
// Internet Archive movie searches
// --------------------------------------------------

function qualityOf(name) {
  const n = String(name || "").toLowerCase();

  if (/2160|4k|uhd/.test(n)) return "2160p";
  if (/1080/.test(n)) return "1080p";
  if (/720/.test(n)) return "720p";
  if (/480/.test(n)) return "480p";
  if (/360/.test(n)) return "360p";

  return "Auto";
}

function archiveServeUrl(identifier, fileName) {
  const parts = String(fileName)
    .split("/")
    .map(part => encodeURIComponent(part));

  return (
    "https://archive.org/serve/" +
    encodeURIComponent(identifier) +
    "/" +
    parts.join("/")
  );
}

async function getTmdbDetails(tmdbId) {
  const url =
    "https://api.themoviedb.org/3/movie/" +
    encodeURIComponent(tmdbId) +
    "?api_key=" +
    encodeURIComponent(TMDB_KEY);

  const data = await getJson(url);

  return {
    title: data.title || "",
    year: String(data.release_date || "").slice(0, 4)
  };
}

async function searchArchive(title, year) {
  let query =
    "title:(" + title + ") AND mediatype:movies";

  if (year) {
    const y = parseInt(year, 10);

    if (!Number.isNaN(y)) {
      query +=
        " AND year:[" +
        (y - 1) +
        " TO " +
        (y + 1) +
        "]";
    }
  }

  const url =
    "https://archive.org/advancedsearch.php?q=" +
    encodeURIComponent(query) +
    "&fl[]=identifier&fl[]=title&sort[]=downloads+desc&rows=3&output=json";

  const data = await getJson(url);

  return data &&
    data.response &&
    Array.isArray(data.response.docs)
    ? data.response.docs
    : [];
}

async function getArchiveMetadata(doc) {
  const url =
    "https://archive.org/metadata/" +
    encodeURIComponent(doc.identifier);

  return getJson(url);
}

async function streamsForArchiveItem(doc) {
  const identifier = doc.identifier;
  const metadata = await getArchiveMetadata(doc);

  const files = Array.isArray(metadata.files)
    ? metadata.files
    : [];

  const mp4s = files
    .filter(file => /\.mp4$/i.test(file.name || ""))
    .map(file => ({
      name: file.name,
      size: parseInt(file.size || "0", 10) || 0
    }));

  const largeFiles = mp4s.filter(
    file => file.size >= 50 * 1024 * 1024
  );

  const pool = (largeFiles.length ? largeFiles : mp4s)
    .sort((a, b) => b.size - a.size)
    .slice(0, 3);

  const itemTitle =
    (metadata.metadata || {}).title ||
    doc.title ||
    identifier;

  return pool.map(file => {
    const label =
      "Internet Archive • " + itemTitle;

    return {
      name: label,
      title: label,
      url: archiveServeUrl(identifier, file.name),
      quality: qualityOf(file.name),
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/155.0 Safari/537.36",
        "Referer":
          "https://archive.org/details/" +
          encodeURIComponent(identifier)
      }
    };
  });
}

async function getBrellorStreams(tmdbId, mediaType) {
  mediaType = String(mediaType || "")
    .toLowerCase()
    .trim();

  if (
    mediaType === "series" ||
    mediaType === "show" ||
    mediaType === "other"
  ) {
    mediaType = "tv";
  }

  // Brellor currently supports movies only.
  if (mediaType !== "movie") {
    return [];
  }

  if (!/^\d+$/.test(String(tmdbId))) {
    return [];
  }

  const details = await getTmdbDetails(tmdbId);

  if (!details.title) {
    return [];
  }

  const docs = await searchArchive(
    details.title,
    details.year
  );

  if (!docs.length) {
    return [];
  }

  const replies = await Promise.all(
    docs.slice(0, 3).map(async doc => {
      try {
        return await streamsForArchiveItem(doc);
      } catch {
        return [];
      }
    })
  );

  const seen = new Set();
  const streams = [];

  for (const reply of replies) {
    for (const stream of reply) {
      if (!stream.url || seen.has(stream.url)) {
        continue;
      }

      seen.add(stream.url);
      streams.push(stream);
    }
  }

  return streams;
}

// --------------------------------------------------
// SERVER
// --------------------------------------------------

http.createServer(async (req, res) => {
  const origin = req.headers.origin || "";
  const okOrigin = ORIGINS.includes(origin);

  const cors = {
    Vary: "Origin"
  };

  if (okOrigin) {
    cors["Access-Control-Allow-Origin"] = origin;
    cors["Access-Control-Allow-Headers"] = "x-lumo-key";
    cors["Access-Control-Allow-Methods"] = "GET,OPTIONS";
    cors["Access-Control-Max-Age"] = "86400";
  }

  const json = (code, body) => {
    res.writeHead(code, {
      ...cors,
      "Content-Type": "application/json",
      "Cache-Control": "no-store"
    });

    res.end(JSON.stringify(body));
  };

  if (req.method === "OPTIONS") {
    res.writeHead(okOrigin ? 204 : 403, cors);
    return res.end();
  }

  const u = new URL(req.url, "http://x");

  if (u.pathname === "/") {
    res.writeHead(200, {
      "Content-Type": "text/plain"
    });

    return res.end("Lumo Proxy is running.");
  }

  if (u.pathname === "/health") {
    return json(200, {
      ok: true,
      ready: KEY.length >= 16 && ORIGINS.length > 0,
      eclipsia: true,
      brellor: true
    });
  }

  // All protected endpoints require the Lumo origin and key.
  const protectedPaths = [
    "/fetch",
    "/eclipsia/manifest",
    "/eclipsia/providers",
    "/eclipsia/streams"
  ];

  if (protectedPaths.includes(u.pathname)) {
    if (req.method !== "GET") {
      return json(405, {
        error: "GET only"
      });
    }

    if (!okOrigin) {
      return json(403, {
        error: "origin not allowed"
      });
    }

    if (!keyOk(req.headers["x-lumo-key"] || "")) {
      return json(401, {
        error: "bad key"
      });
    }

    const ip = String(
      req.headers["x-forwarded-for"] ||
      req.socket.remoteAddress ||
      ""
    )
      .split(",")[0]
      .trim();

    if (limited(ip)) {
      return json(429, {
        error: "slow down"
      });
    }
  }

  // ------------------------------------------------
  // EXISTING FETCH ENDPOINT
  // ------------------------------------------------

  if (u.pathname === "/fetch") {
    try {
      const r = await get(
        u.searchParams.get("u") || ""
      );

      res.writeHead(r.status, {
        ...cors,
        "Content-Type": r.type,
        "Cache-Control": "no-store"
      });

      return res.end(r.body);
    } catch {
      return json(502, {
        error: "upstream failed"
      });
    }
  }

  // ------------------------------------------------
  // ECLIPSIA MANIFEST
  // ------------------------------------------------

  if (u.pathname === "/eclipsia/manifest") {
    try {
      const manifest = await getEclipsiaManifest();

      return json(200, manifest);
    } catch {
      return json(502, {
        error: "Eclipsia manifest unavailable"
      });
    }
  }

  // ------------------------------------------------
  // ECLIPSIA PROVIDER LIST
  // ------------------------------------------------

  if (u.pathname === "/eclipsia/providers") {
    try {
      const result = await getEclipsiaProviders();

      return json(200, result);
    } catch {
      return json(502, {
        error: "Eclipsia providers unavailable"
      });
    }
  }

  // ------------------------------------------------
  // ECLIPSIA STREAMS
  // ------------------------------------------------

  if (u.pathname === "/eclipsia/streams") {
    const provider = String(
      u.searchParams.get("provider") || ""
    ).toLowerCase();

    const tmdbId =
      u.searchParams.get("tmdbId") || "";

    const mediaType =
      u.searchParams.get("type") || "movie";

    if (!provider) {
      return json(400, {
        error: "provider required"
      });
    }

    if (provider !== "brellor") {
      return json(501, {
        error: "provider not enabled yet",
        provider
      });
    }

    if (!/^\d+$/.test(tmdbId)) {
      return json(400, {
        error: "a numeric TMDB ID is required"
      });
    }

    try {
      const streams = await getBrellorStreams(
        tmdbId,
        mediaType
      );

      return json(200, {
        provider: "Brellor",
        providerId: "brellor",
        type: mediaType,
        count: streams.length,
        streams
      });
    } catch {
      return json(502, {
        provider: "Brellor",
        providerId: "brellor",
        count: 0,
        streams: [],
        error: "provider request failed"
      });
    }
  }

  return json(404, {
    error: "not found"
  });

}).listen(PORT, () => {
  console.log(
    `Lumo Proxy listening on ${PORT}; ` +
    `key ${KEY ? "set" : "MISSING"}; ` +
    `origins ${ORIGINS.length}`
  );
});

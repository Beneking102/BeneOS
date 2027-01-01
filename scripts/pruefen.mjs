/* Prüfung vor dem Livegang. Braucht nur Node ab 22, keine fremden Pakete.

     node scripts/pruefen.mjs pakete    Abhängigkeiten, läuft vor dem Bauen
     node scripts/pruefen.mjs seite     die fertigen Dateien, läuft nach dem Bauen
     node scripts/pruefen.mjs browser   jede Seite wirklich laden, braucht Chrome oder Edge
     node scripts/pruefen.mjs alles     alles nacheinander, mit Bauen dazwischen
     node scripts/pruefen.mjs push      ruft Git vor jedem Push auf, siehe haken/pre-push

   Stimmt etwas nicht, endet das Programm mit Fehler und der alte Stand bleibt online.
   Einstellungen stehen in pruefen.json daneben. Dieselbe Datei liegt in mehreren Projekten. */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const K = JSON.parse(readFileSync(new URL("./pruefen.json", import.meta.url), "utf8"));
const wurzel = resolve(fileURLToPath(new URL(".", import.meta.url)), K.wurzel ?? "..");
const ordner = resolve(wurzel, K.ordner ?? "dist");
const TAG = 864e5, warte = (ms) => new Promise((r) => setTimeout(r, ms)), frist = (p, ms) => { let u; return Promise.race([p, new Promise((r) => { u = setTimeout(r, ms); })]).finally(() => clearTimeout(u)); };
let fehler = 0;
const schlecht = (t) => { fehler++; console.log("  FEHLER   " + t); }, hinweis = (t) => console.log("  Hinweis  " + t), gut = (t) => console.log("  ok       " + t);

/* Ausnahmen gelten nur mit Grund und Enddatum, damit keine für immer stehen bleibt */
const ausgenommen = (...namen) => {
  const a = (K.ausnahmen ?? []).find((q) => namen.includes(q.was)); if (!a) return false;
  if (!a.grund || !a.bis || Date.now() > new Date(a.bis + "T23:59:59Z")) { hinweis(`Ausnahme für ${a.was} ist abgelaufen oder hat keinen Grund`); return false; }
  hinweis(`${a.was} ist ausgenommen bis ${a.bis}: ${a.grund}`); return true;
};
const hole = async (url, opt = {}, versuche = 3) => { for (let i = 1; ; i++) try { const r = await fetch(url, { ...opt, signal: AbortSignal.timeout(opt.zeit ?? 15000) }); if (r.status >= 500 && i < versuche) throw new Error("HTTP " + r.status); return r; } catch (e) { if (i >= versuche) throw e; await warte(700 * i); } };
const viele = async (liste, n, tun) => { let i = 0; await Promise.all(Array.from({ length: Math.min(n, liste.length) }, async () => { while (i < liste.length) { const j = i++; await tun(liste[j], j); } })); };

/* ---------- Abhängigkeiten ---------- */
async function pakete() {
  console.log("\nAbhängigkeiten"); const pfad = join(wurzel, "package-lock.json");
  if (!existsSync(pfad)) { if (existsSync(join(wurzel, "package.json"))) schlecht("package-lock.json fehlt, damit ist nicht festgelegt, was installiert wird"); else gut("keine Pakete"); return; }
  const lock = JSON.parse(readFileSync(pfad, "utf8")), pkg = JSON.parse(readFileSync(join(wurzel, "package.json"), "utf8")), kopf = lock.packages?.[""] ?? {};
  const alle = Object.entries(lock.packages ?? {}).filter(([k, v]) => k && !v.link).map(([k, v]) => ({ ...v, name: v.name ?? k.slice(k.lastIndexOf("node_modules/") + 13) })), P = [...new Map(alle.map((p) => [`${p.name}@${p.version}`, p])).values()], id = (p) => `${p.name}@${p.version}`;

  for (const art of ["dependencies", "devDependencies"]) for (const n of new Set([...Object.keys(pkg[art] ?? {}), ...Object.keys(kopf[art] ?? {})])) if (pkg[art]?.[n] !== kopf[art]?.[n]) schlecht(`${n}: package.json und package-lock.json passen nicht zusammen`);
  for (const p of alle) { if (p.inBundle) continue; if (!p.resolved?.startsWith("https://registry.npmjs.org/")) schlecht(`${id(p)} kommt nicht von npm, sondern von ${p.resolved ?? "unbekannt"}`); if (!p.integrity?.startsWith("sha512-")) schlecht(`${id(p)} hat keine sichere Prüfsumme`); }
  /* Installationsskripte sind der übliche Weg für Schadcode. Sie sind abgeschaltet, neue fallen trotzdem auf. */
  for (const p of P) if (p.hasInstallScript && !(K.installskripte ?? []).includes(p.name) && !ausgenommen(id(p))) schlecht(`${id(p)} will beim Installieren ein Skript ausführen und ist nicht freigegeben`);
  const rc = existsSync(join(wurzel, ".npmrc")) ? readFileSync(join(wurzel, ".npmrc"), "utf8") : ""; if (!/^ignore-scripts\s*=\s*true/m.test(rc)) schlecht("In .npmrc fehlt ignore-scripts=true");

  /* Zwei Quellen: npm selbst und OSV, dort stehen auch gemeldete Schadpakete. Eine muss antworten. */
  let quellen = 0, luecken = 0; const osv = [];
  const [audit] = await Promise.all([
    new Promise((ok) => { let s = ""; const c = spawn("npm audit --json", { cwd: wurzel, shell: true, stdio: ["ignore", "pipe", "ignore"] }); c.stdout.on("data", (d) => { s += d; }); c.on("close", () => { try { const a = JSON.parse(s); ok(a.vulnerabilities ? a : null); } catch { ok(null); } }); }),
    (async () => { try { for (let i = 0; i < P.length; i += 500) { const teil = P.slice(i, i + 500), r = await hole("https://api.osv.dev/v1/querybatch", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ queries: teil.map((p) => ({ version: p.version, package: { name: p.name, ecosystem: "npm" } })) }) }); if (!r.ok) throw new Error("HTTP " + r.status); (await r.json()).results.forEach((q, j) => (q.vulns ?? []).forEach((v) => osv.push([teil[j], v.id]))); } quellen++; } catch (e) { hinweis("OSV antwortet nicht: " + e.message); } })(),
  ]);
  if (audit) { quellen++; for (const v of Object.values(audit.vulnerabilities)) { const via = v.via.filter((q) => typeof q === "object"); if (!via.length) continue; for (const q of via) { const kennung = q.url?.split("/").at(-1) ?? "", t = `${v.name} (${q.severity}): ${q.title} ${q.url ?? ""}`; if (["high", "critical"].includes(q.severity)) { if (!ausgenommen(kennung, v.name)) { luecken++; schlecht(t); } } else hinweis(t); } } } else hinweis("npm audit antwortet nicht");
  for (const [p, v] of osv) if (v.startsWith("MAL-")) { luecken++; schlecht(`${id(p)} ist als Schadpaket gemeldet: https://osv.dev/vulnerability/${v}`); } else if (!audit && !ausgenommen(v, p.name)) { luecken++; schlecht(`${id(p)} hat eine gemeldete Lücke: https://osv.dev/vulnerability/${v}`); }
  if (!quellen) schlecht("Keine der beiden Quellen für Sicherheitslücken antwortet, deshalb geht nichts online"); else if (!luecken) gut(`${P.length} Pakete ohne schwere Lücke und ohne Schadcode-Meldung (${quellen} von 2 Quellen)`);

  /* Gekaperte Versionen fliegen meist nach Stunden auf. Darum kommt nichts ganz Frisches hinein. */
  const min = K.mindestalter ?? 3, mit = P.filter((p) => p.resolved?.startsWith("https://registry.npmjs.org/")); let jung = 0, ohne = [], juengst = [1e9, ""];
  await viele(mit, 24, async (p) => { let z; try { z = new Date((await hole(p.resolved, { method: "HEAD" })).headers.get("last-modified")); } catch { /* zählt als unbekannt */ } if (!z || Number.isNaN(+z) || +z < 1e11) { ohne.push(id(p)); return; } const t = (Date.now() - z) / TAG; if (t < juengst[0]) juengst = [t, id(p)]; if (t < min && !ausgenommen(id(p))) { jung++; schlecht(`${id(p)} ist erst ${t.toFixed(1)} Tage alt, erlaubt ist ab ${min}`); } });
  if (ohne.length) schlecht(`Alter unbekannt bei ${ohne.length}: ${ohne.slice(0, 3).join(", ")}`); else if (!jung) gut(`alle Versionen mindestens ${min} Tage alt, jüngste ${juengst[1]} mit ${juengst[0].toFixed(0)} Tagen`);
}

/* ---------- Fertige Dateien ---------- */
const TEXT = new Set([".html", ".js", ".mjs", ".css", ".json", ".txt", ".xml", ".svg", ".webmanifest", ".md", ".map"]);
const GEHEIM = [["ein GitHub-Schlüssel", /\bgh[pousr]_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{40,}/], ["ein npm-Schlüssel", /\bnpm_[A-Za-z0-9]{36}\b/], ["ein AWS-Schlüssel", /\bAKIA[0-9A-Z]{16}\b/], ["ein privater Schlüssel", /-----BEGIN [A-Z ]*PRIVATE KEY-----\s*[A-Za-z0-9+/=]{20}/], ["ein API-Schlüssel", /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{32,}|\bAIza[0-9A-Za-z_-]{35}\b|\bxox[bap]-[0-9A-Za-z-]{20,}/], ["eine private Mailadresse", /[a-z0-9._%+-]{3,}@(?:gmail|googlemail|gmx|web|outlook|hotmail)\.(?:com|de|net)/i]];
const weg = () => { const f = join(ordner, ".assetsignore"); return new Set([...(existsSync(f) ? readFileSync(f, "utf8").split(/\r?\n/).map((z) => z.trim()).filter((z) => z && !z.includes("*")) : []), ".git", "node_modules", ...(K.ohne ?? [])]); };
const dateien = () => { const aus = weg(), o = [], geh = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name), r = relative(ordner, p).split(sep).join("/"); if (aus.has(r) || aus.has(e.name)) continue; if (e.isDirectory()) geh(p); else o.push(r); } }; geh(ordner); return o; };
const routen = () => (K.seiten ?? ["/"]).map((s) => (typeof s === "string" ? { pfad: s } : s));
/* Gibt es hinter dieser Adresse etwas? */
const gibtEs = (alle, pfad) => { let p; try { p = decodeURIComponent(pfad.split(/[?#]/)[0]); } catch { return false; } p = p.replace(/^\/+/, ""); return alle.has(p) || alle.has(posix.join(p, "index.html")) || alle.has(p.replace(/\/$/, "") + ".html") || routen().some((r) => !r.status && r.pfad.replace(/\/$/, "") === ("/" + p).replace(/\/$/, "")) || (K.dynamisch ?? []).some((d) => ("/" + p).startsWith(d)); };

function seite() {
  console.log("\nFertige Dateien"); if (!existsSync(ordner)) return schlecht(`${relative(wurzel, ordner) || ordner} fehlt, wurde gebaut?`);
  const liste = dateien(), alle = new Set(liste), eigen = K.adresse, tot = new Set(); let zahl = 0;
  const pruef = (von, ziel) => { let z = ziel.trim().replaceAll("&amp;", "&"); if (eigen && z.startsWith(eigen)) z = z.slice(eigen.length) || "/"; if (!z || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(z)) return; zahl++; const p = z.startsWith("/") ? z : "/" + posix.join(posix.dirname(von), z.split(/[?#]/)[0]) + (z.split(/[?#]/)[0].endsWith("/") ? "/" : ""); if (!gibtEs(alle, p)) tot.add(`${von} verweist auf ${ziel}, das gibt es nicht`); };
  for (const f of liste) {
    if (/(^|\/)\.(?!well-known\/)/.test(f)) schlecht(`${f} ist eine Einstellungsdatei und darf nicht online gehen`); const art = extname(f).toLowerCase(); if (!TEXT.has(art)) continue; const s = readFileSync(join(ordner, f), "utf8");
    for (const [was, re] of GEHEIM) { const m = s.match(re); if (m && !(K.erlaubt ?? []).includes(m[0])) schlecht(`${f} enthält ${was} (Zeichen ${m.index})`); }
    if (art === ".map") hinweis(`${f} zeigt den Quelltext`);
    if (art === ".html") { const t = s.replace(/<!--[\s\S]*?-->/g, "").replace(/(<script\b[^>]*>)[\s\S]*?<\/script>/g, "$1"); for (const m of t.matchAll(/\s(?:src|href|poster)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) pruef(f, m[1] ?? m[2]); for (const m of t.matchAll(/\ssrcset\s*=\s*"([^"]*)"/gi)) m[1].split(",").forEach((q) => pruef(f, q.trim().split(/\s+/)[0])); if (!/<title>\s*[^<\s]/i.test(t)) schlecht(`${f} hat keinen Titel`); const og = t.match(/property="og:image"\s+content="([^"]+)"/i); if (og) pruef(f, og[1]); else if (f === "index.html") hinweis("index.html hat kein Vorschaubild für Messenger (og:image)"); for (const m of t.matchAll(/\shref="#([^"]+)"/g)) if (!new RegExp(`\\s(?:id|name)=["']${m[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["']`).test(t) && !K.app) tot.add(`${f} springt zu #${m[1]}, das gibt es nicht`); }
    if (art === ".css") for (const m of s.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/g)) pruef(f, m[1]);
    if (art === ".webmanifest") try { const m = JSON.parse(s); for (const i of m.icons ?? []) pruef(f, i.src); } catch { schlecht(`${f} ist kein gültiges JSON`); }
    if (f === "sitemap.xml") for (const m of s.matchAll(/<loc>([^<]+)<\/loc>/g)) pruef(f, m[1]);
    if (f.endsWith("security.txt")) { const bis = new Date(s.match(/^Expires:\s*(\S+)/m)?.[1]), t = (bis - Date.now()) / TAG; if (!(t > 0)) schlecht("security.txt ist abgelaufen"); else if (t < 45) hinweis(`security.txt läuft in ${t.toFixed(0)} Tagen ab`); }
  }
  tot.forEach(schlecht); if (!tot.size) gut(`${liste.length} Dateien, ${zahl} interne Verweise, alle Ziele da`);
}

/* ---------- Im echten Browser ---------- */
const ARTEN = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".woff2": "font/woff2", ".webmanifest": "application/manifest+json", ".txt": "text/plain; charset=utf-8", ".xml": "application/xml", ".mp4": "video/mp4", ".webm": "video/webm", ".pdf": "application/pdf", ".wasm": "application/wasm" };
/* Kleiner Server mit derselben Inhaltsrichtlinie wie online, sonst fallen gesperrte Dateien erst live auf */
const server = () => {
  const lies = (p) => (existsSync(p) ? readFileSync(p, "utf8") : ""), csp = (lies(join(ordner, "_headers")) + "\n" + lies(join(wurzel, "netlify.toml"))).match(/Content-Security-Policy\s*[:=]\s*"?([^"\r\n]+)/)?.[1], um = lies(join(ordner, "_redirects")).split(/\r?\n/).map((z) => z.trim().split(/\s+/)).filter((z) => z[0]?.startsWith("/"));
  const s = createServer((q, a) => {
    const pfad = decodeURIComponent(new URL(q.url, "http://x").pathname), kopf = csp ? { "Content-Security-Policy": csp } : {}; if ((K.dynamisch ?? []).some((d) => pfad.startsWith(d))) { a.writeHead(200, { ...kopf, "Content-Type": "application/json" }); return a.end("{}"); }
    const sende = (f, st = 200) => { a.writeHead(st, { ...kopf, "Content-Type": ARTEN[extname(f).toLowerCase()] ?? "application/octet-stream" }); a.end(readFileSync(f)); }; for (const f of [pfad, join(pfad, "index.html"), pfad + ".html"].map((p) => join(ordner, p))) if (f.startsWith(ordner) && existsSync(f) && statSync(f).isFile()) return sende(f);
    for (const [von, nach, st] of um) if (von === pfad || (von.endsWith("/*") && pfad.startsWith(von.slice(0, -1)))) return sende(join(ordner, nach), parseInt(st ?? "301", 10)); const nf = join(ordner, "404.html"); if (existsSync(nf)) return sende(nf, 404); a.writeHead(404, kopf); a.end();
  }); return new Promise((ok) => s.listen(0, "127.0.0.1", () => ok({ url: `http://127.0.0.1:${s.address().port}`, zu: () => s.close() })));
};
const eigenerServer = async () => { const port = 20000 + Math.floor(Math.random() * 20000), [prog, ...arg] = K.server.replace("{port}", port).split(" "), c = spawn(prog === "node" ? process.execPath : prog, arg, { cwd: wurzel, stdio: "ignore" }), url = `http://127.0.0.1:${port}`; for (let i = 0; i < 40; i++) { try { await fetch(url); break; } catch { await warte(150); } } return { url, zu: () => c.kill() }; };

const findeBrowser = () => [process.env.CHROME, "C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((p) => p && existsSync(p));
async function starte() {
  const prog = findeBrowser(); if (!prog) return null; const ort = mkdtempSync(join(tmpdir(), "pruefen-")), c = spawn(prog, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${ort}`, "--no-first-run", "--no-default-browser-check", "--mute-audio", ...(process.env.CI ? ["--no-sandbox"] : []), "about:blank"], { stdio: "ignore" }), f = join(ort, "DevToolsActivePort");
  for (let i = 0; i < 100 && !(existsSync(f) && readFileSync(f, "utf8").includes("\n")); i++) await warte(100); const [port, weg2] = readFileSync(f, "utf8").trim().split(/\r?\n/), ws = new WebSocket(`ws://127.0.0.1:${port}${weg2}`); await new Promise((ok, nein) => { ws.onopen = ok; ws.onerror = nein; });
  let nr = 0; const offen = new Map(), hoerer = new Map(); ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id) { const o = offen.get(d.id); offen.delete(d.id); d.error ? o?.nein(new Error(d.error.message)) : o?.ok(d.result); } else hoerer.get(d.sessionId)?.(d.method, d.params); };
  const sag = (method, params = {}, sessionId) => new Promise((ok, nein) => { const id = ++nr; offen.set(id, { ok, nein }); ws.send(JSON.stringify({ id, method, params, sessionId })); });
  return { sag, hoerer, async zu() { const fertig = new Promise((r) => c.once("exit", r)); try { await frist(sag("Browser.close"), 2000); } catch { /* schon zu */ } await frist(fertig, 4000); if (c.exitCode === null) c.kill(); for (let i = 0; i < 12; i++) try { rmSync(ort, { recursive: true, force: true }); break; } catch { await warte(250); } } };
}

async function browser() {
  console.log("\nIm Browser"); const b = await starte(); if (!b) return process.env.CI ? hinweis("kein Browser da, übersprungen") : schlecht("weder Chrome noch Edge gefunden"); const s = K.server ? await eigenerServer() : await server(), links = new Map(), alle = new Set(dateien()); let n = 0; const vorher = fehler;
  try {
    const auf = routen().flatMap((r) => [[375, 740], [1280, 800]].map((g) => ({ r, g })));
    await viele(auf, 4, async ({ r, g: [w, h] }) => {
      const { targetId } = await b.sag("Target.createTarget", { url: "about:blank" }), { sessionId } = await b.sag("Target.attachToTarget", { targetId, flatten: true }), S = (m, p) => b.sag(m, p, sessionId), wo = `${r.pfad} (${w} px)`, da = new Set(); let status = 0, geladen; const laden = new Promise((ok) => { geladen = ok; }), still = (u = "") => u.endsWith("/favicon.ico") || (K.still ?? []).some((q) => u.includes(q));
      b.hoerer.set(sessionId, (m, p) => {
        if (m === "Page.loadEventFired") geladen(); else if (m === "Runtime.exceptionThrown") da.add("Skriptfehler: " + (p.exceptionDetails.exception?.description ?? p.exceptionDetails.text).split("\n").slice(0, 2).join(" ").slice(0, 220)); else if (m === "Runtime.consoleAPICalled" && p.type === "error") da.add("Konsole: " + p.args.map((a) => a.value ?? a.description ?? "").join(" ").slice(0, 200));
        else if (m === "Log.entryAdded" && p.entry.level === "error" && !["network", "intervention"].includes(p.entry.source)) da.add("Browser: " + p.entry.text.slice(0, 200)); else if (m === "Network.responseReceived") { if (p.type === "Document" && !status) status = p.response.status; else if (p.response.status >= 400 && !still(p.response.url)) da.add(`${p.response.status} bei ${p.response.url.replace(s.url, "")}`); } else if (m === "Network.loadingFailed" && !p.canceled && p.errorText !== "net::ERR_ABORTED") da.add(`nicht geladen: ${p.errorText} ${p.blockedReason ?? ""}`.trim());
      });
      await Promise.all(["Page.enable", "Runtime.enable", "Log.enable", "Network.enable"].map((m) => S(m))); await S("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: w < 700 }); await S("Page.navigate", { url: s.url + r.pfad }); if (!(await frist(laden.then(() => true), 12000))) da.add("lädt länger als 12 Sekunden"); await warte(K.ruhe ?? 1500);
      const { result } = await S("Runtime.evaluate", { returnByValue: true, expression: "({ t: document.title, breit: document.documentElement.scrollWidth - document.documentElement.clientWidth, text: document.body.innerText.trim().length, bild: !!document.querySelector('canvas,svg,img'), kaputt: [...document.images].filter((i) => i.complete && !i.naturalWidth && i.currentSrc).map((i) => i.currentSrc), a: [...document.querySelectorAll('a[href]')].map((a) => a.href) })" }), v = result.value;
      if (status !== (r.status ?? 200)) da.add(`antwortet mit ${status} statt ${r.status ?? 200}`); if (!v.t) da.add("kein Titel"); if (v.text < 20 && !v.bild) da.add("die Seite ist leer"); if (v.breit > 1) da.add(`${v.breit} px zu breit`); v.kaputt.forEach((u) => da.add("Bild kaputt: " + u.replace(s.url, ""))); v.a.forEach((u) => links.has(u) || links.set(u, r.pfad)); da.forEach((t) => schlecht(`${wo}: ${t}`)); n++; b.hoerer.delete(sessionId); await b.sag("Target.closeTarget", { targetId });
    });
    if (fehler === vorher) gut(`${n} Aufrufe in zwei Breiten ohne Fehler`);
  } finally { await b.zu(); s.zu(); }

  /* Links, wie sie wirklich auf der Seite stehen */
  const innen = [...links].filter(([u]) => u.startsWith(s.url)), aussen = [...new Map([...links].filter(([u]) => /^https?:/.test(u) && !u.startsWith(s.url)).map(([u, von]) => [u.split("#")[0], von]))].filter(([u]) => K.linksNur === undefined || K.linksNur.some((q) => u.includes(q))), v2 = fehler, unklar = [];
  for (const [u, von] of innen) if (!gibtEs(alle, u.slice(s.url.length) || "/")) schlecht(`${von} verlinkt ${u.slice(s.url.length)}, das gibt es nicht`);
  await viele(aussen, 12, async ([u, von]) => { const ruf = (method) => hole(u, { method, zeit: 9000, redirect: "follow", headers: { "User-Agent": "Mozilla/5.0 (compatible; Linkpruefung)" } }, 2); try { let r = await ruf("HEAD"); if (r.status >= 400) r = await ruf("GET"); await r.body?.cancel(); if (r.status === 404 || r.status === 410) schlecht(`${von} verlinkt ${u}, antwortet mit ${r.status}`); else if (r.status >= 400) unklar.push(`${new URL(u).host} ${r.status}`); } catch (e) { if (/ENOTFOUND/.test(e.cause?.code ?? "")) schlecht(`${von} verlinkt ${u}, die Adresse gibt es nicht`); else unklar.push(`${new URL(u).host} ${e.cause?.code ?? e.name}`); } });
  if (unklar.length) hinweis(`${unklar.length} fremde Seiten lassen sich nicht automatisch prüfen: ${[...new Set(unklar)].slice(0, 8).join(", ")}`); if (fehler === v2) gut(`${innen.length} interne und ${aussen.length} fremde Links, keiner tot`);
}

/* ---------- Vor dem Push ---------- */
/* Nur ein Push auf main geht live. Geänderte Pakete muss vorher pkgsnitch auf dem Zweig "pakete" gesehen haben. */
function push() {
  const git = (...a) => spawnSync("git", a, { cwd: wurzel, encoding: "utf8" }).stdout.trim(), ziel = readFileSync(0, "utf8").trim().split("\n").map((z) => z.split(" ")).find((z) => z[2] === "refs/heads/main"); if (!ziel || /^0+$/.test(ziel[1])) return false;
  const [, neu, , alt] = ziel, offen = git("status", "--porcelain", ".").split("\n").filter(Boolean); if (offen.length) hinweis(`${offen.length} Dateien sind geändert, aber nicht eingecheckt. Geprüft wird der Stand im Ordner.`);
  if (K.pkgsnitch && (/^0+$/.test(alt) || git("diff", "--name-only", alt, neu, "--", "package-lock.json"))) {
    const r = spawnSync("gh", ["api", `repos/${K.pkgsnitch}/actions/workflows/pakete.yml/runs?head_sha=${neu}`, "-q", "[.workflow_runs[].conclusion]|join(\" \")"], { encoding: "utf8" });
    if (!r.stdout?.split(/\s+/).includes("success")) schlecht("Die Pakete haben sich geändert und pkgsnitch hat diesen Stand noch nicht freigegeben.\n           Erst: git push origin HEAD:pakete\n           Dann warten, bis der Lauf auf GitHub grün ist, und noch einmal auf main pushen."); else gut("pkgsnitch hat die neuen Pakete freigegeben");
  } return true;
}

/* ---------- Ablauf ---------- */
let was = process.argv[2] ?? "alles", TEIL = { pakete, seite, browser }, t0 = Date.now(); if (was === "push") { if (!push()) process.exit(0); was = "alles"; }
if (was !== "alles" && !TEIL[was]) { console.log("Unbekannt: " + was + ". Möglich sind pakete, seite, browser, alles und push."); process.exit(2); }
if (was === "alles") { if (!fehler) await pakete(); if (!fehler && K.bauen) { console.log("\nBauen"); const r = spawnSync(K.bauen, { cwd: wurzel, shell: true, encoding: "utf8" }); if (r.status) schlecht("Bauen fehlgeschlagen:\n" + (r.stdout + r.stderr).trim().split("\n").slice(-15).join("\n")); else gut(K.bauen); } if (!fehler) { seite(); await browser(); } } else await TEIL[was]();
console.log(fehler ? `\n${fehler} Fehler nach ${((Date.now() - t0) / 1000).toFixed(0)} s. So geht das nicht online.` : `\nAlles in Ordnung, ${((Date.now() - t0) / 1000).toFixed(0)} s.`); process.exitCode = fehler ? 1 : 0;

// ==UserScript==
// @name         Bahn: historische Zugfinder-Daten
// @namespace    https://github.com/tiuub/userscripts
// @author       tiuub
// @version      1.2.7
// @description  Ergänzt fehlende historische Echtzeitdaten in der Verbindungssuche.
// @require      https://raw.githubusercontent.com/tiuub/userscripts/main/config-encryption/config-encryption.js
// @homepageURL  https://github.com/tiuub/userscripts
// @supportURL   https://github.com/tiuub/userscripts/issues
// @updateURL    https://raw.githubusercontent.com/tiuub/userscripts/main/bahn-zugfinder-realtime/bahn-zugfinder-realtime.user.js
// @downloadURL  https://raw.githubusercontent.com/tiuub/userscripts/main/bahn-zugfinder-realtime/bahn-zugfinder-realtime.user.js
// @match        https://www.bahn.de/*
// @match        https://int.bahn.de/*
// @run-at       document-start
// @sandbox      DOM
// @noframes
// @grant        GM_xmlhttpRequest
// @grant        GM_addElement
// @grant        GM_registerMenuCommand
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      www.zugfinder.net
// ==/UserScript==

(() => {
    "use strict";

    const legacyConfig = {
        zugfinderEmail: "",
        zugfinderPassword: "",
    };

    let loginPromise;
    let hasActiveCredentials = false;
    function validateConfig(value) {
        if (!value || Array.isArray(value) || typeof value !== "object"
            || typeof value.zugfinderEmail !== "string" || typeof value.zugfinderPassword !== "string") {
            throw new Error("Die Konfiguration benötigt zugfinderEmail und zugfinderPassword als Text.");
        }
        if (Boolean(value.zugfinderEmail.trim()) !== Boolean(value.zugfinderPassword)) {
            throw new Error("Zugfinder-E-Mail und Passwort müssen beide ausgefüllt oder beide leer sein.");
        }
        return { zugfinderEmail: value.zugfinderEmail, zugfinderPassword: value.zugfinderPassword };
    }
    let configVault;

    const normalize = value => String(value || "").replace(/\s+/g, " ").trim();
    const trainName = value => normalize(value).replace(/\s+/g, "_");
    const compactName = value => normalize(value).replace(/\s+/g, "").toUpperCase();
    const regionalCategory = value => /^(RE|RB)\d+$/i.exec(compactName(value))?.[1]?.toUpperCase();

    function zugfinderTrain(section, displayedName) {
        const name = normalize(section.verkehrsmittel?.name);
        if (section.verkehrsmittel?.typ && section.verkehrsmittel.typ !== "PUBLICTRANSPORT") return null;
        if (/^\d+$/.test(name)) {
            const category = regionalCategory(section.verkehrsmittel?.mittelText || displayedName);
            return category ? `${category}_${name}` : null;
        }
        return name ? trainName(name) : null;
    }

    function matchesTrains(connection, displayedNames) {
        const sections = connection.verbindungsAbschnitte;
        return sections.length === displayedNames.length && sections.every((section, index) => {
            const name = normalize(section.verkehrsmittel?.name);
            const display = section.verkehrsmittel?.mittelText;
            if (display) return compactName(display) === compactName(displayedNames[index]);
            return /^\d+$/.test(name)
                ? !!regionalCategory(displayedNames[index])
                : !!name && compactName(name) === compactName(displayedNames[index]);
        });
    }
    const stamp = value => {
        if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(value)) return null;
        if (!/(?:Z|[+-]\d\d:\d\d)$/i.test(value)) return value.slice(0, 16);
        const time = new Date(value);
        if (Number.isNaN(time.getTime())) return null;
        const parts = new Intl.DateTimeFormat("sv-SE", {
            timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit",
            hour: "2-digit", minute: "2-digit", hourCycle: "h23",
        }).formatToParts(time);
        const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
        return `${values.year}-${values.month}-${values.day}T${values.hour}:${values.minute}`;
    };
    const minute = value => {
        const match = /^(\d{1,2}):(\d{2})$/.exec(String(value || ""));
        if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) return null;
        return Number(match[1]) * 60 + Number(match[2]);
    };
    const dayAdd = (date, days) => {
        const d = new Date(`${date}T00:00:00Z`);
        d.setUTCDate(d.getUTCDate() + days);
        return d.toISOString().slice(0, 10);
    };
    const dstDay = value => {
        const date = value?.slice(0, 10);
        if (!/^\d{4}-(03|10)-\d{2}$/.test(date || "")) return false;
        const day = new Date(`${date}T00:00:00Z`);
        return day.getUTCDay() === 0 && day.getUTCDate() + 7 > 31;
    };

    function connectionKey(date, start, end, departure, arrival) {
        return JSON.stringify([date, normalize(start), normalize(end), departure, arrival]);
    }

    function routeKey(connection) {
        const sections = connection.verbindungsAbschnitte;
        if (!Array.isArray(sections) || !sections.length) return null;
        const first = sections[0];
        const last = sections[sections.length - 1];
        const departure = stamp(first.abfahrt?.sollzeit);
        const arrival = stamp(last.ankunft?.sollzeit);
        if (!departure || !arrival || !first.abfahrtsOrt || !last.ankunftsOrt) return null;
        if (!sections.every(section => normalize(section.verkehrsmittel?.name))) return null;
        return connectionKey(departure.slice(0, 10), first.abfahrtsOrt, last.ankunftsOrt,
            departure.slice(11), arrival.slice(11));
    }

    function boardDate(text) {
        const months = { jan: 1, januar: 1, feb: 2, februar: 2, mär: 3, märz: 3, mar: 3,
            apr: 4, april: 4, mai: 5, jun: 6, juni: 6, jul: 7, juli: 7,
            aug: 8, august: 8, sep: 9, september: 9, okt: 10, oktober: 10,
            nov: 11, november: 11, dez: 12, dezember: 12,
            dec: 12, sept: 9,
            january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
            july: 7, august: 8, september: 9, october: 10, november: 11, december: 12 };
        const normalized = normalize(text).toLowerCase();
        let match = normalized.match(/(\d{1,2})(?:st|nd|rd|th)?\.?\s*([a-zäöü]+)\.?[,]?\s*(\d{4})/);
        if (match) {
            const month = months[match[2].replace(/\.$/, "")];
            if (month && Number(match[1]) >= 1 && Number(match[1]) <= 31) {
                return `${match[3]}-${String(month).padStart(2, "0")}-${match[1].padStart(2, "0")}`;
            }
        }
        match = normalized.match(/([a-zäöü]+)\s+(\d{1,2})(?:st|nd|rd|th)?[,]?\s*(\d{4})/);
        if (match) {
            const month = months[match[1].replace(/\.$/, "")];
            if (month && Number(match[2]) >= 1 && Number(match[2]) <= 31) {
                return `${match[3]}-${String(month).padStart(2, "0")}-${match[2].padStart(2, "0")}`;
            }
        }
        const iso = normalized.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
        if (iso) return `${iso[1]}-${iso[2].padStart(2, "0")}-${iso[3].padStart(2, "0")}`;
        return null;
    }

    function currentBerlinMinute() {
        const parts = new Intl.DateTimeFormat("sv-SE", {
            timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit",
            hour: "2-digit", minute: "2-digit", hourCycle: "h23",
        }).formatToParts(new Date());
        const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
        return `${values.year}-${values.month}-${values.day}T${values.hour}:${values.minute}`;
    }

    function findStops(stops, journeyDate, section) {
        const departure = stamp(section.abfahrt?.sollzeit);
        const arrival = stamp(section.ankunft?.sollzeit);
        if (!departure || !arrival) return null;
        let last = null;
        let offset = 0;
        const candidates = [];
        for (const stop of stops) {
            const raw = String(stop.zeit ?? "");
            const padded = /^\d{1,4}$/.test(raw) ? raw.padStart(4, "0") : "";
            const clock = minute(`${padded.slice(0, 2)}:${padded.slice(2)}`);
            if (clock !== null) {
                if (last !== null && clock < last) offset++;
                last = clock;
            }
            candidates.push({ stop, date: dayAdd(journeyDate, offset), clock });
        }
        const matches = (entry, station, scheduled, field) => {
            if (normalize(entry.stop.bhf) !== normalize(station) || entry.date !== scheduled.slice(0, 10)) return false;
            const fieldTime = minute(entry.stop[field]);
            const plannedTime = minute(scheduled.slice(11));
            return (fieldTime === null ? entry.clock : fieldTime) === plannedTime;
        };
        const pairs = [];
        for (let i = 0; i < candidates.length; i++) {
            if (!matches(candidates[i], section.abfahrtsOrt, departure, "dep")) continue;
            for (let j = i + 1; j < candidates.length; j++) {
                if (matches(candidates[j], section.ankunftsOrt, arrival, "arr")) {
                    pairs.push([candidates[i].stop, candidates[j].stop]);
                }
            }
        }
        return pairs.length === 1 ? pairs[0] : null;
    }

    function delayValue(stop, field) {
        const raw = stop?.[field];
        if (raw === "" || raw === undefined || raw === null || !/^-?\d+$/.test(String(raw))) return null;
        const delay = Number(raw);
        return delay >= -1 ? delay : null;
    }

    function resultTime(scheduled, realtime, stop, delayField, cancelled = false) {
        const planned = stamp(scheduled);
        const actual = stamp(realtime);
        if (!planned) return { status: "unknown" };
        if (cancelled) return { status: "cancelled", planned };
        if (actual) return { status: "known", planned, actual, source: "DB" };
        const delay = delayValue(stop, delayField);
        if (delay === -1) return { status: "cancelled", planned };
        if (delay === null) return { status: "unknown", planned };
        if (dstDay(planned) || dstDay(dayAdd(planned.slice(0, 10), 1)) ||
            dstDay(dayAdd(planned.slice(0, 10), -1))) return { status: "unknown", planned };
        const milliseconds = Date.parse(`${planned}:00Z`) + delay * 60000;
        return { status: "known", planned, actual: new Date(milliseconds).toISOString().slice(0, 16), source: "Zugfinder", delay };
    }

    function transferStatus(arrival, departure) {
        if (arrival.status === "cancelled" || departure.status === "cancelled") return "missed";
        if (arrival.status !== "known" || departure.status !== "known") return "unknown";
        if ([arrival.planned, arrival.actual, departure.planned, departure.actual].some(dstDay)) return "unknown";
        const actualGap = Date.parse(`${departure.actual}:00Z`) - Date.parse(`${arrival.actual}:00Z`);
        const plannedGap = Date.parse(`${departure.planned}:00Z`) - Date.parse(`${arrival.planned}:00Z`);
        if (actualGap <= 0) return "missed";
        if (actualGap < plannedGap) return "shortened";
        return "ok";
    }

    function delayClass(value) {
        if (value.status === "cancelled") return "zf-delay-red";
        if (value.status !== "known") return "";
        let delay = value.delay;
        if (delay === undefined) {
            if (dstDay(value.planned) || dstDay(value.actual)) return "";
            delay = (Date.parse(`${value.actual}:00Z`) - Date.parse(`${value.planned}:00Z`)) / 60000;
        }
        return delay >= 60 ? "zf-delay-red" : delay > 0 ? "zf-delay-yellow" : "";
    }

    function stationboardUrl(station, scheduled, direction) {
        const date = stamp(scheduled)?.slice(0, 10);
        if (!date || !normalize(station)) return null;
        const name = encodeURIComponent(normalize(station).replace(/\s+/g, "_"));
        return `https://www.zugfinder.net/en/stationboard-${name}-${date.replace(/-/g, "")}-${direction}`;
    }

    if (typeof module !== "undefined" && module.exports) {
        module.exports = { boardDate, routeKey, connectionKey, matchesTrains, zugfinderTrain, findStops, resultTime, transferStatus, delayClass, stationboardUrl };
        return;
    }

    const configEncryption = globalThis.TiuubConfigEncryption;
    delete globalThis.TiuubConfigEncryption;
    configVault = configEncryption.create({
        storageKey: "zugfinderRealtimeEncryptedConfig",
        title: "Zugfinder",
        defaultConfig: legacyConfig,
        validateConfig,
        onSave: config => {
            hasActiveCredentials = Boolean(config.zugfinderEmail && config.zugfinderPassword);
            loginPromise = null;
        },
    });
    configVault.registerMenuCommand();

    const routes = new Map();
    const fetches = new Map();
    const states = new WeakMap();
    let activeRequests = 0;
    const waiting = [];
    let scheduledScan = false;
    let receivedTimetable = false;
    let bridgeReady = false;
    let bridgeFailed = false;

    console.info("Zugfinder: Skript gestartet; warte auf Bahn-Seitenbrücke.");

    function queueScan() {
        if (scheduledScan) return;
        scheduledScan = true;
        setTimeout(() => {
            scheduledScan = false;
            scan();
        }, 0);
    }

    function rememberResponse(data) {
        if (!Array.isArray(data?.verbindungen)) {
            console.warn("Zugfinder: Bahn-Antwort enthält keine Verbindungsliste.");
            return;
        }
        receivedTimetable = true;
        console.info(`Zugfinder: Bahn-Antwort erhalten: ${data.verbindungen.length} Verbindung(en).`);
        const grouped = new Map();
        for (const connection of data.verbindungen) {
            const key = routeKey(connection);
            if (!key) continue;
            if (!grouped.has(key)) grouped.set(key, []);
            grouped.get(key).push(connection);
        }
        for (const [key, values] of grouped) routes.set(key, values);
        for (const connection of data.verbindungen) {
            const sections = connection.verbindungsAbschnitte;
            if (!Array.isArray(sections) || !sections.length) continue;
            const arrival = stamp(sections[sections.length - 1].ankunft?.sollzeit);
            if (!arrival || arrival >= currentBerlinMinute()) continue;
            for (const section of sections) {
                if (stamp(section.abfahrt?.echtzeit) && stamp(section.ankunft?.echtzeit)) continue;
                const train = zugfinderTrain(section);
                const departure = stamp(section.abfahrt?.sollzeit);
                if (!train || !departure) {
                    console.warn("Zugfinder: Abschnitt ohne erkennbare Zugnummer oder Abfahrtsdatum übersprungen.");
                    continue;
                }
                console.info(`Zugfinder: Zug erkannt: ${train}, ${departure.slice(0, 10)}.`);
                requestStops(train, departure.slice(0, 10))
                    .catch(error => console.error("Zugfinder: Abruf fehlgeschlagen", error));
            }
        }
        queueScan();
    }

    function pageBridge() {
        const isTimetable = url => {
            try {
                const parsed = new URL(url, location.href);
                return parsed.origin === location.origin && parsed.pathname === "/web/api/angebote/fahrplan";
            } catch {
                console.error("Zugfinder: ungültige Bahn-Anfrage.");
                return false;
            }
        };
        const publish = (type, data) => window.postMessage({ source: "zugfinder-bahn-timetable", type, data }, location.origin);
        const originalFetch = window.fetch;
        window.fetch = function (input) {
            const promise = originalFetch.apply(this, arguments);
            const url = typeof input === "string" || input instanceof URL ? String(input) : input?.url;
            if (url && isTimetable(url)) {
                promise.then(response => {
                    if (!response.ok) return;
                    return response.clone().json().then(data => publish("timetable", data));
                }).catch(() => console.error("Zugfinder: Bahn-Antwort konnte nicht gelesen werden."));
            }
            return promise;
        };
        const originalSend = window.XMLHttpRequest.prototype.send;
        window.XMLHttpRequest.prototype.send = function () {
            this.addEventListener("loadend", () => {
                if (this.status < 200 || this.status >= 300 || !this.responseURL || !isTimetable(this.responseURL)) return;
                try {
                    publish("timetable", this.responseType === "json" ? this.response : JSON.parse(this.responseText));
                } catch {
                    console.error("Zugfinder: Bahn-Antwort konnte nicht gelesen werden.");
                }
            }, { once: true });
            return originalSend.apply(this, arguments);
        };
        publish("ready");
    }

    window.addEventListener("message", event => {
        if (event.origin !== location.origin || event.data?.source !== "zugfinder-bahn-timetable") return;
        if (event.data.type === "ready") {
            bridgeReady = true;
            bridgeFailed = false;
            console.info("Zugfinder: Bahn-Seitenbrücke bereit.");
            queueScan();
        } else if (event.data.type === "timetable") {
            rememberResponse(event.data.data);
        }
    });
    try {
        GM_addElement("script", { textContent: `(${pageBridge.toString()})();` });
    } catch {
        bridgeFailed = true;
        console.error("Zugfinder: Bahn-Seitenbrücke konnte nicht eingefügt werden.");
    }
    setTimeout(() => {
        if (bridgeReady) return;
        bridgeFailed = true;
        console.error("Zugfinder: Keine Bestätigung der Bahn-Seitenbrücke erhalten.");
        queueScan();
    }, 5000);

    function zugfinderRequest(options) {
        return new Promise((resolve, reject) => {
            try {
                GM_xmlhttpRequest({
                    ...options,
                    timeout: 20000,
                    onload: resolve,
                    onerror: () => reject(new Error("Zugfinder-Netzwerkfehler")),
                    ontimeout: () => reject(new Error("Zugfinder-Zeitüberschreitung")),
                });
            } catch {
                reject(new Error("Zugfinder-Anfrage konnte nicht gestartet werden"));
            }
        });
    }

    function login() {
        if (!loginPromise) {
            loginPromise = configVault.getConfig().then(config => {
                if (!config) return;
                hasActiveCredentials = Boolean(config.zugfinderEmail && config.zugfinderPassword);
                if (!config.zugfinderEmail && !config.zugfinderPassword) return;
                if (!config.zugfinderEmail || !config.zugfinderPassword) {
                    throw new Error("Zugfinder-E-Mail und Passwort müssen beide konfiguriert sein");
                }
                console.info("Zugfinder: Anmeldung wird angefragt.");
                const form = new URLSearchParams({
                    email: config.zugfinderEmail,
                    pass: config.zugfinderPassword,
                    fullpage: "true",
                    lang: "de",
                });
                return zugfinderRequest({
                    method: "POST", url: "https://www.zugfinder.net/pro/login.php",
                    headers: { "Content-Type": "application/x-www-form-urlencoded" },
                    data: form.toString(),
                }).then(response => {
                    console.info(`Zugfinder: Login-Antwort: HTTP ${response.status}.`);
                    if (response.status < 200 || response.status >= 300) {
                        throw new Error(`Zugfinder-Anmeldung fehlgeschlagen (HTTP ${response.status})`);
                    }
                    if (/<input[^>]+name=["']pass["']/i.test(response.responseText || "")) {
                        console.warn("Zugfinder: Login-Antwort enthält ein Anmeldeformular; Anmeldung nicht bestätigt. Prüfe den Datenzugriff.");
                    }
                    console.info("Zugfinder: Anmeldeantwort erhalten; Pro-Zugriff wird beim Datenabruf geprüft.");
                });
            }, error => {
                loginPromise = null;
                throw error;
            });
        }
        return loginPromise;
    }

    let verificationAttempted = false;
    let limitError = null;
    async function reactivateLimit() {
        if (verificationAttempted) throw new Error("Zugfinder-Abfragelimit erreicht; bitte manuell bestätigen");
        verificationAttempted = true;
        const url = "https://www.zugfinder.net/pro/limitreaktivieren.php";
        const challenge = await zugfinderRequest({ method: "GET", url });
        if (challenge.status < 200 || challenge.status >= 300 ||
            !/<legend>\s*Wieviel ist F(?:&uuml;|ü)nf plus Drei\?\s*<\/legend>/i.test(challenge.responseText || "") ||
            !/name=["']loesung["']/i.test(challenge.responseText || "")) {
            throw new Error("Zugfinder-Sicherheitsfrage nicht erkannt; bitte manuell bestätigen");
        }
        const form = new FormData();
        form.append("loesung", "8");
        const result = await zugfinderRequest({ method: "POST", url, data: form });
        if (result.status < 200 || result.status >= 300 || !/Vielen Dank/i.test(result.responseText || "")) {
            throw new Error("Zugfinder-Abfragelimit konnte nicht aufgehoben werden");
        }
    }

    function requestStops(train, date) {
        const key = `${train}|${date}`;
        if (fetches.has(key)) return fetches.get(key);
        const promise = new Promise((resolve, reject) => {
            const run = () => {
                activeRequests++;
                const url = new URL("https://www.zugfinder.net/js/zuginfo_json.php");
                url.searchParams.set("z", train);
                url.searchParams.set("d", date);
                const finish = () => {
                    activeRequests--;
                    if (waiting.length) waiting.shift()();
                };
                (async () => {
                    await login();
                    if (limitError) throw limitError;
                    console.info(`Zugfinder: Anfrage für ${train}, ${date}.`);
                    let response = await zugfinderRequest({ method: "GET", url: url.href });
                    if (/zu viele abfragen in zu kurzer zeit/i.test(response.responseText || "")) {
                        try {
                            await reactivateLimit();
                        } catch (error) {
                            limitError = error;
                            throw error;
                        }
                        response = await zugfinderRequest({ method: "GET", url: url.href });
                    }
                    if (response.status === 429) {
                        limitError = new Error("Zugfinder-Abfragelimit erreicht; bitte später erneut versuchen");
                        throw limitError;
                    }
                    if (response.status < 200 || response.status >= 300) throw new Error(`Zugfinder: HTTP ${response.status}`);
                    if (/zu viele abfragen in zu kurzer zeit/i.test(response.responseText || "")) {
                        limitError = new Error("Zugfinder-Abfragelimit weiterhin aktiv; bitte manuell bestätigen");
                        throw limitError;
                    }
                    let stops;
                    try { stops = JSON.parse(response.responseText); }
                    catch { throw new Error("Zugfinder lieferte kein gültiges JSON"); }
                    if (!Array.isArray(stops)) throw new Error("Ungültige Zugfinder-Antwort");
                    const restricted = stops.some(stop => stop?.arr === "proaccount" || stop?.dep === "proaccount");
                    console.info(`Zugfinder: ${train}, ${date}: ${stops.length} Halt(e) erhalten${restricted ? "; Pro-Daten eingeschränkt" : ""}.`);
                    if (restricted && hasActiveCredentials) {
                        throw new Error("Zugfinder-Pro-Zugriff trotz Login nicht verfügbar: Anmeldung, Pro-Abo und Browser-Cookies prüfen");
                    }
                    return stops;
                })().then(resolve, reject).finally(finish)
                    .catch(error => console.error("Zugfinder: Warteschlange fehlgeschlagen", error));
            };
            if (activeRequests === 0) run();
            else waiting.push(run);
        });
        fetches.set(key, promise);
        promise.catch(() => fetches.delete(key));
        return promise;
    }

    async function lookupSection(section, displayedName) {
        const departure = stamp(section.abfahrt?.sollzeit);
        const train = zugfinderTrain(section, displayedName);
        if (!departure || !train || !section.ankunftsOrt || !section.abfahrtsOrt) return null;
        for (let offset = 0; offset <= 2; offset++) {
            const date = dayAdd(departure.slice(0, 10), -offset);
            const stops = await requestStops(train, date);
            const pair = findStops(stops, date, section);
            if (pair) {
                console.info(`Zugfinder: Passende Halte für ${train}, ${date} gefunden.`);
                return pair;
            }
        }
        console.info(`Zugfinder: Keine passenden Halte für ${train} gefunden.`);
        return null;
    }

    function element(tag, text, className) {
        const node = document.createElement(tag);
        node.textContent = text;
        if (className) node.className = className;
        return node;
    }

    function describe(value) {
        if (value.status === "cancelled") return "Ausfall (Zugfinder)";
        if (value.status !== "known") return "keine Daten";
        return `${value.actual.slice(11)}${value.source === "Zugfinder" ? ` (${value.delay >= 0 ? "+" : ""}${value.delay} Min., Zugfinder)` : " (DB)"}`;
    }

    function enrich(plan, connection, displayedNames, state) {
        const panel = element("div", "", "zf-history");
        plan.querySelector(".zf-history")?.remove();
        plan.querySelector(".reiseplan__infos")?.appendChild(panel);
        const sections = connection.verbindungsAbschnitte;
        const results = sections.map(section => ({
            section,
            departure: resultTime(section.abfahrt?.sollzeit, section.abfahrt?.echtzeit, null, "ddelay", section.originCancelled),
            arrival: resultTime(section.ankunft?.sollzeit, section.ankunft?.echtzeit, null, "adelay", section.destinationCancelled),
            loading: !stamp(section.abfahrt?.echtzeit) || !stamp(section.ankunft?.echtzeit),
            error: null,
        }));

        function render() {
            if (states.get(plan) !== state || !plan.isConnected) return;
            panel.replaceChildren();
            panel.appendChild(element("strong", "Historische Daten:"));
            for (const item of results) {
                const label = normalize(item.section.verkehrsmittel?.name) || "Abschnitt";
                const show = value => item.loading && value.status === "unknown" ? "wird geladen …" : describe(value);
                const row = element("div", `${label}: `);
                const addStop = (station, scheduled, direction, value) => {
                    const url = stationboardUrl(station, scheduled, direction);
                    const name = element(url ? "a" : "span", station);
                    if (url) {
                        name.href = url;
                        name.target = "_blank";
                        name.rel = "noopener noreferrer";
                    }
                    row.appendChild(name);
                    row.appendChild(element("span", ` ${show(value)}`, delayClass(value)));
                };
                addStop(item.section.abfahrtsOrt, item.section.abfahrt?.sollzeit, "dep", item.departure);
                row.appendChild(element("span", " → "));
                addStop(item.section.ankunftsOrt, item.section.ankunft?.sollzeit, "arr", item.arrival);
                if (item.error) row.appendChild(element("span", ` (${item.error.message})`));
                panel.appendChild(row);
            }
            for (let i = 0; i + 1 < results.length; i++) {
                const current = results[i];
                const next = results[i + 1];
                if (normalize(current.section.verkehrsmittel?.name) &&
                    normalize(current.section.verkehrsmittel?.name) === normalize(next.section.verkehrsmittel?.name)) continue;
                if (normalize(current.section.ankunftsOrt) !== normalize(next.section.abfahrtsOrt)) {
                    panel.appendChild(element("div", "Umstieg: nicht eindeutig prüfbar", "zf-unknown"));
                    continue;
                }
                const status = transferStatus(current.arrival, next.departure);
                if (status === "missed") panel.appendChild(element("div", `✕ Umstieg in ${current.section.ankunftsOrt} nicht erreichbar`, "zf-missed"));
                else if (status === "shortened") panel.appendChild(element("div", `Umstieg in ${current.section.ankunftsOrt}: weniger Zeit als geplant`, "zf-unknown"));
                else if (status === "unknown" && !current.loading && !next.loading) {
                    panel.appendChild(element("div", `Umstieg in ${current.section.ankunftsOrt}: nicht prüfbar`, "zf-unknown"));
                }
            }
            if (results.some(item => !item.loading && !item.error && (item.departure.status === "unknown" || item.arrival.status === "unknown"))) {
                panel.appendChild(element("div", "Fehlende Daten: Zugfinder Pro bzw. Anmeldung erforderlich oder keine passenden Daten vorhanden.", "zf-unknown"));
            }
        }
        render();
        results.forEach((item, index) => {
            if (!item.loading) return;
            lookupSection(item.section, displayedNames[index]).then(pair => {
                item.departure = resultTime(item.section.abfahrt?.sollzeit, item.section.abfahrt?.echtzeit, pair?.[0], "ddelay", item.section.originCancelled);
                item.arrival = resultTime(item.section.ankunft?.sollzeit, item.section.ankunft?.echtzeit, pair?.[1], "adelay", item.section.destinationCancelled);
            }).catch(error => {
                item.error = error;
                console.error("Zugfinder: Abruf fehlgeschlagen", error);
            }).finally(() => {
                item.loading = false;
                render();
            }).catch(error => console.error("Zugfinder: Anzeige fehlgeschlagen", error));
        });
    }

    function scan() {
        const date = boardDate(document.querySelector("#SearchZeitauswahlButton")?.textContent);
        const plans = document.querySelectorAll("#ReiseloesungList .reiseplan");
        if (!date) {
            for (const plan of plans) {
                if (states.get(plan)?.key === "missing-date") continue;
                plan.querySelector(".zf-history")?.remove();
                plan.querySelector(".reiseplan__infos")?.appendChild(element("div", "Zugfinder: Suchdatum nicht erkennbar.", "zf-history"));
                states.set(plan, { key: "missing-date" });
            }
            return;
        }
        for (const plan of plans) {
            const departure = plan.querySelector(".reiseplan__uebersicht-uhrzeit-von time[datetime]")?.getAttribute("datetime");
            const arrival = plan.querySelector(".reiseplan__uebersicht-uhrzeit-nach time[datetime]")?.getAttribute("datetime");
            const start = plan.querySelector(".test-reise-beschreibung-start-value")?.getAttribute("title");
            const end = plan.querySelector(".test-reise-beschreibung-ziel-value")?.getAttribute("title");
            const trains = Array.from(plan.querySelectorAll(".test-verbindungsabschnittVisualisierung-verkehrsmittelText"), node => normalize(node.textContent));
            if (!departure || !arrival || !start || !end || !trains.length) continue;
            const key = connectionKey(date, start, end, departure, arrival);
            const stateKey = JSON.stringify([key, trains]);
            if (states.get(plan)?.key !== stateKey) {
                states.delete(plan);
                plan.querySelector(".zf-history")?.remove();
            }
            const candidates = routes.get(key);
            const matches = candidates?.filter(connection => matchesTrains(connection, trains));
            if (!matches || matches.length !== 1) {
                if (`${date}T${departure}` < currentBerlinMinute()) {
                    const message = matches?.length > 1
                        ? "Zugfinder: Verbindung nicht eindeutig zuordenbar."
                        : receivedTimetable
                            ? "Zugfinder: Keine passende Verbindung in der Bahn-Antwort gefunden."
                            : bridgeFailed
                                ? "Zugfinder: Bahn-Seitenbrücke nicht verfügbar. Bitte Konsole prüfen."
                                : "Zugfinder: Keine Bahn-Antwort abgefangen. Bitte Seite neu laden oder Suche erneut ausführen.";
                    if (states.get(plan)?.fingerprint !== message) {
                        console.warn(message);
                        plan.querySelector(".zf-history")?.remove();
                        plan.querySelector(".reiseplan__infos")?.appendChild(element("div", message, "zf-history"));
                        states.set(plan, { key: stateKey, fingerprint: message });
                    }
                }
                continue;
            }
            const connection = matches[0];
            const sections = connection.verbindungsAbschnitte;
            if (stamp(sections[sections.length - 1].ankunft?.sollzeit) >= currentBerlinMinute()) continue;
            const fingerprint = JSON.stringify(sections.map(section => [
                section.abfahrtsOrt, section.ankunftsOrt, section.verkehrsmittel?.name,
                section.abfahrt, section.ankunft, section.originCancelled, section.destinationCancelled,
            ]));
            if (states.get(plan)?.fingerprint === fingerprint) continue;
            const state = { key: stateKey, fingerprint };
            states.set(plan, state);
            enrich(plan, connection, trains, state);
        }
    }

    const style = document.createElement("style");
    style.textContent = ".zf-history{margin:.5rem 0;padding:.5rem;border-left:3px solid #536a83;font-size:.875rem;line-height:1.4}.zf-missed,.zf-delay-red{color:#ba001a;font-weight:700}.zf-delay-red{background:#ffe0e4}.zf-delay-yellow{color:#765000;background:#fff0a6;font-weight:700}.zf-unknown{color:#765000}";
    document.documentElement.appendChild(style);
    new MutationObserver(queueScan).observe(document.documentElement, { childList: true, subtree: true });
    document.addEventListener("DOMContentLoaded", queueScan);
})();

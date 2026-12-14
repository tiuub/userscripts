// ==UserScript==
// @name         Auto-FGR bahn.de
// @namespace    https://github.com/tiuub/userscripts
// @author       tiuub
// @version      0.2.2
// @description  Fahrgastrechte-Antrag aus einer geteilten Bahn-Verbindung erstellen
// @homepageURL  https://github.com/tiuub/userscripts
// @supportURL   https://github.com/tiuub/userscripts/issues
// @updateURL    https://raw.githubusercontent.com/tiuub/userscripts/main/auto-fgr.user.js
// @downloadURL  https://raw.githubusercontent.com/tiuub/userscripts/main/auto-fgr.user.js
// @match        https://www.bahn.de/*
// @match        https://int.bahn.de/*
// @run-at       document-start
// @inject-into  page
// @sandbox      raw
// @grant        GM_registerMenuCommand
// @grant        GM_xmlhttpRequest
// @grant        GM_info
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        unsafeWindow
// @connect      *
// ==/UserScript==

(() => {
    "use strict";

    // Diese Angaben in Tampermonkey ausfüllen. Keine Bahn-Zugangsdaten eintragen.
    const legacyConfig = {
        geburtsdatum: "",
        anrede: "",
        vorname: "",
        nachname: "",
        email: "",
        strasse: "",
        plz: "",
        ort: "",
        land: "DEU",
        kontoinhaber: "",
        iban: "",
        sheetLogging: {
            url: "", // z.B. https://auto-fgr.example.de/sheets/claims
            apiKey: "",
        },
        seasons: [
            // { from: "2026-09-14", to: "2027-09-13", bahncard_nummer: "7081..." },
        ],
    };

    const sharePath = "/web/api/angebote/verbindung/teilen";
    const apiBase = `${location.origin}/web/api/`;
    const pageWindow = unsafeWindow;
    const originalFetch = pageWindow.fetch;
    const xhrOpen = pageWindow.XMLHttpRequest.prototype.open;
    const xhrSend = pageWindow.XMLHttpRequest.prototype.send;
    const requests = new WeakMap();
    const completed = new Set();
    const vaultName = "autoFgrEncryptedConfig";
    const unlockDuration = 30 * 60 * 1000;
    let cachedKey = null;
    let cachedUntil = 0;
    let keyTimer = null;
    let unlocking = null;
    let editingConfig = false;
    let active = false;

    function configDialog(title, config, needsPassword, confirmPassword) {
        return new Promise(resolve => {
            const overlay = document.createElement("div");
            overlay.style.cssText = "position:fixed;inset:0;z-index:2147483647;background:#000a;display:flex;align-items:center;justify-content:center";
            const box = document.createElement("div");
            box.style.cssText = "background:white;color:black;padding:20px;max-width:90vw;max-height:90vh;overflow:auto;font:16px sans-serif";
            const heading = document.createElement("h2");
            heading.textContent = title;
            box.appendChild(heading);
            let editor;
            if (config) {
                const info = document.createElement("p");
                info.textContent = "Konfiguration als JSON bearbeiten. Keine Bahn-Zugangsdaten eingeben.";
                box.appendChild(info);
                editor = document.createElement("textarea");
                editor.value = JSON.stringify(config, null, 2);
                editor.style.cssText = "width:100%;min-width: min(70vw, 500px);height:45vh;box-sizing:border-box";
                box.appendChild(editor);
            }
            function passwordInput(label) {
                const wrapper = document.createElement("label");
                wrapper.textContent = label;
                wrapper.style.cssText = "display:block;margin:10px 0";
                const input = document.createElement("input");
                input.type = "password";
                input.autocomplete = confirmPassword ? "new-password" : "current-password";
                input.style.cssText = "display:block;width:100%;box-sizing:border-box";
                wrapper.appendChild(input);
                box.appendChild(wrapper);
                return input;
            }
            const password = needsPassword ? passwordInput("Tresor-Passwort") : null;
            const confirmation = confirmPassword ? passwordInput("Passwort wiederholen") : null;
            const error = document.createElement("p");
            error.style.color = "#a00";
            box.appendChild(error);
            const save = document.createElement("button");
            save.textContent = "OK";
            const cancel = document.createElement("button");
            cancel.textContent = "Abbrechen";
            cancel.style.marginLeft = "10px";
            box.appendChild(save);
            box.appendChild(cancel);
            overlay.appendChild(box);
            document.body.appendChild(overlay);
            cancel.addEventListener("click", () => { overlay.remove(); resolve(null); });
            save.addEventListener("click", () => {
                try {
                    if (needsPassword && !password.value) throw new Error("Bitte das Passwort eingeben.");
                    if (confirmPassword && password.value.length < 12) {
                        throw new Error("Bitte ein Passwort mit mindestens 12 Zeichen verwenden.");
                    }
                    if (confirmPassword && password.value !== confirmation.value) {
                        throw new Error("Die Passwörter stimmen nicht überein.");
                    }
                    const value = editor ? JSON.parse(editor.value) : null;
                    if (editor && (!value || Array.isArray(value) || typeof value !== "object"
                        || !Array.isArray(value.seasons) || !value.sheetLogging
                        || typeof value.sheetLogging !== "object" || Array.isArray(value.sheetLogging))) {
                        throw new Error("Die Konfiguration benötigt seasons und sheetLogging.");
                    }
                    const result = { config: value, password: password?.value };
                    overlay.remove();
                    resolve(result);
                } catch (reason) {
                    error.textContent = reason.message;
                }
            });
            (password || editor).focus();
        });
    }

    async function deriveVaultKey(password, salt) {
        const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveKey"]);
        return crypto.subtle.deriveKey(
            { name: "PBKDF2", hash: "SHA-256", salt, iterations: 600000 },
            material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"],
        );
    }

    function rememberKey(key) {
        clearTimeout(keyTimer);
        cachedKey = key;
        cachedUntil = Date.now() + unlockDuration;
        keyTimer = setTimeout(() => { cachedKey = null; cachedUntil = 0; }, unlockDuration);
    }

    function readVault() {
        const vault = GM_getValue(vaultName, null);
        if (vault !== null && (!vault || vault.version !== 1 || !Array.isArray(vault.salt)
            || vault.salt.length !== 16 || !Array.isArray(vault.iv) || vault.iv.length !== 12
            || !Array.isArray(vault.data) || vault.data.length < 16
            || ![...vault.salt, ...vault.iv, ...vault.data].every(n => Number.isInteger(n) && n >= 0 && n <= 255))) {
            throw new Error("Der verschlüsselte Tresor ist beschädigt oder hat ein unbekanntes Format.");
        }
        return vault;
    }

    async function decryptConfig(vault, key) {
        let plaintext;
        try {
            plaintext = await crypto.subtle.decrypt(
                { name: "AES-GCM", iv: new Uint8Array(vault.iv) }, key, new Uint8Array(vault.data),
            );
        } catch {
            throw new Error("Tresor konnte nicht entschlüsselt werden: Passwort falsch oder Daten beschädigt.");
        }
        return JSON.parse(new TextDecoder().decode(plaintext));
    }

    async function getConfig() {
        const vault = readVault();
        if (!vault) return legacyConfig;
        if (cachedKey && Date.now() < cachedUntil) {
            return decryptConfig(vault, cachedKey);
        }
        cachedKey = null;
        if (!unlocking) {
            unlocking = (async () => {
                const input = await configDialog("Auto-FGR Tresor entsperren", null, true, false);
                if (!input) return null;
                const key = await deriveVaultKey(input.password, new Uint8Array(vault.salt));
                const config = await decryptConfig(vault, key);
                rememberKey(key);
                return config;
            })().finally(() => { unlocking = null; });
        }
        return unlocking;
    }

    GM_registerMenuCommand("Konfiguration verschlüsselt speichern", async () => {
        if (editingConfig) return;
        editingConfig = true;
        try {
            const vault = readVault();
            const config = await getConfig();
            if (!config) return;
            const input = await configDialog("Auto-FGR Konfiguration", config, !vault, !vault);
            if (!input) return;
            const salt = vault ? new Uint8Array(vault.salt) : crypto.getRandomValues(new Uint8Array(16));
            const key = vault ? cachedKey : await deriveVaultKey(input.password, salt);
            if (!key || (vault && Date.now() >= cachedUntil)) {
                throw new Error("Der Tresor wurde gesperrt. Bitte erneut versuchen.");
            }
            const iv = crypto.getRandomValues(new Uint8Array(12));
            const data = await crypto.subtle.encrypt(
                { name: "AES-GCM", iv }, key, new TextEncoder().encode(JSON.stringify(input.config)),
            );
            if (JSON.stringify(readVault()) !== JSON.stringify(vault)) {
                throw new Error("Der Tresor wurde in einem anderen Tab geändert. Bitte erneut versuchen.");
            }
            GM_setValue(vaultName, { version: 1, salt: Array.from(salt), iv: Array.from(iv), data: Array.from(new Uint8Array(data)) });
            if (!vault) rememberKey(key);
            alert("Auto-FGR: Konfiguration verschlüsselt gespeichert. Entferne ggf. alte Klartextdaten aus dem Script.");
        } catch (error) {
            report(error);
        } finally {
            editingConfig = false;
        }
    });

    function isShare(url, method) {
        try {
            const parsed = new URL(url, document.baseURI);
            return method.toUpperCase() === "POST"
                && ["www.bahn.de", "int.bahn.de"].includes(parsed.hostname)
                && parsed.protocol === "https:"
                && parsed.pathname === sharePath;
        } catch {
            return false;
        }
    }

    function report(error) {
        console.error("[Auto-FGR]", error);
        alert(`Auto-FGR: ${error.message}`);
    }

    async function request(path, options = {}) {
        const response = await originalFetch.call(pageWindow, new URL(path, apiBase), {
            credentials: "same-origin",
            ...options,
        });
        if (!response.ok) {
            throw new Error(`Bahn-Anfrage ${path} fehlgeschlagen (HTTP ${response.status}).`);
        }
        return response;
    }

    function token() {
        let value;
        try {
            value = JSON.parse(sessionStorage.getItem("token"));
        } catch {
            throw new Error("Die Bahn-Anmeldung konnte nicht gelesen werden. Bitte erneut anmelden.");
        }
        if (!value || typeof value.accessToken !== "string" || !value.accessToken
            || typeof value.expiresAtClientTimeS !== "number"
            || value.expiresAtClientTimeS <= Date.now() / 1000 + 30) {
            throw new Error("Kein gültiges Bahn-Token vorhanden. Bitte die Bahn-Seite neu laden und erneut anmelden.");
        }
        return value.accessToken;
    }

    function checkedConfig(departure, config) {
        for (const key of ["geburtsdatum", "anrede", "vorname", "nachname", "email",
            "strasse", "plz", "ort", "land", "kontoinhaber", "iban"]) {
            if (typeof config[key] !== "string" || !config[key].trim()) {
                throw new Error(`Bitte ${key} in der Userscript-Konfiguration ausfüllen.`);
            }
        }
        const parts = new Intl.DateTimeFormat("en-CA", {
            timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit",
        }).formatToParts(new Date(departure));
        const dateParts = Object.fromEntries(parts.map(part => [part.type, part.value]));
        const day = `${dateParts.year}-${dateParts.month}-${dateParts.day}`;
        const matching = config.seasons.filter(s => s.from <= day && day <= s.to);
        if (matching.length !== 1 || !/^\d+$/.test(matching[0].bahncard_nummer)
            || !Number.isSafeInteger(Number(matching[0].bahncard_nummer))) {
            throw new Error("Für den Reisetag muss genau eine Saison mit gültiger BahnCard-Nummer konfiguriert sein.");
        }
        return Number(matching[0].bahncard_nummer);
    }

    function berlinTime(value) {
        if (typeof value !== "string") throw new Error("Geplante Reisezeit fehlt.");
        if (/(?:Z|[+-]\d\d:\d\d)$/i.test(value)) {
            const parsed = new Date(value);
            if (Number.isNaN(parsed.getTime())) throw new Error("Ungültige Reisezeit.");
            return parsed.toISOString();
        }
        const match = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::(\d\d)(?:\.\d+)?)?$/.exec(value);
        if (!match) throw new Error("Unbekanntes Format der geplanten Reisezeit.");
        const target = match.slice(1).map(Number);
        const wallTime = Date.UTC(target[0], target[1] - 1, target[2], target[3], target[4], target[5] || 0);
        const formatter = new Intl.DateTimeFormat("en-GB", {
            timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit",
            hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
        });
        const matches = [1, 2].map(hours => new Date(wallTime - hours * 3600000)).filter(date => {
            const parts = Object.fromEntries(formatter.formatToParts(date).map(part => [part.type, part.value]));
            return [parts.year, parts.month, parts.day, parts.hour, parts.minute, parts.second]
                .map(Number).every((part, index) => part === (target[index] || 0));
        });
        if (matches.length !== 1) {
            throw new Error("Die Reisezeit ist ungültig oder wegen der Zeitumstellung nicht eindeutig.");
        }
        return matches[0].toISOString();
    }

    async function connection(shared) {
        if (!shared || typeof shared.hinfahrtRecon !== "string" || !shared.hinfahrtRecon
            || typeof shared.hinfahrtDatum !== "string") {
            throw new Error("Die geteilte Verbindung enthält keine verwendbaren Recon-Daten.");
        }
        const response = await request("angebote/recon", {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            body: JSON.stringify({
                klasse: "KLASSE_2",
                reisende: [{ typ: "ERWACHSENER", ermaessigungen: [{ art: "KEINE_ERMAESSIGUNG", klasse: "KLASSENLOS" }], anzahl: 1, alter: [] }],
                anfrageZeitpunkt: shared.hinfahrtDatum.replace(/\+0[12]:00$/, ""),
                ctxRecon: shared.hinfahrtRecon,
                reservierungsKontingenteVorhanden: false,
                nurFahrbareVerbindungen: false,
                nurDeutschlandTicketVerbindungen: false,
                deutschlandTicketVorhanden: false,
                autonomeReservierungOnly: false,
            }),
        });
        const data = await response.json();
        const sections = data.verbindungen?.[0]?.verbindungsAbschnitte;
        if (!Array.isArray(sections) || sections.length === 0) {
            throw new Error("Bahn hat keine vollständige Verbindung zurückgegeben.");
        }
        const first = sections[0];
        const last = sections[sections.length - 1];
        if (!first.abfahrtsOrt || !last.ankunftsOrt) throw new Error("Start oder Ziel der Verbindung fehlt.");
        const start = berlinTime(first.abfahrt?.sollzeit);
        const end = berlinTime(last.ankunft?.sollzeit);
        if (Date.parse(end) < Date.parse(start)) throw new Error("Ankunft liegt vor der Abfahrt.");
        return {
            start: first.abfahrtsOrt,
            end: last.ankunftsOrt,
            departure: start,
            arrival: end,
            stops: sections.flatMap(section => (section.halte || []).map(stop => stop.name)).filter(Boolean),
        };
    }

    function claimFor(connectionData, config) {
        const description = `${connectionData.start} → ${connectionData.end}\n`
            + `${new Date(connectionData.departure).toLocaleString("de-DE", { timeZone: "Europe/Berlin" })} – `
            + `${new Date(connectionData.arrival).toLocaleString("de-DE", { timeZone: "Europe/Berlin" })}`;
        const applicant = `${config.vorname.trim()} ${[...config.nachname.trim()][0]}`;
        const choice = prompt(`${description}\n\nAntragsteller: ${applicant}\n\nAntragsgrund: 1 = Verspätung, 2 = Nichtantritt, 3 = Abbruch`);
        if (choice === null) return null;
        const antrag = {
            fahrtrichtung: "HINFAHRT",
            startbahnhof: connectionData.start,
            zielbahnhof: connectionData.end,
            abfahrtszeitGeplant: connectionData.departure,
            ankunftszeitGeplant: connectionData.arrival,
            verspaetungUeberEineStunde: false,
            rueckfahrtUngenutzt: true,
            hasVerkehrsmittelNebenbelege: false,
            hasWeitereNebenbelege: false,
            hasHotelNebenbelege: false,
        };
        if (choice.trim() === "1") {
            const input = prompt("Verspätung bei der Ankunft in ganzen Minuten:");
            if (input === null) return null;
            if (!/^\d+$/.test(input.trim()) || !Number.isSafeInteger(Number(input))
                || Number(input) > 10080) throw new Error("Bitte eine Verspätung von 0 bis 10080 Minuten eingeben.");
            const minutes = Number(input);
            antrag.antragsTyp = "antragstyp-verspaetung";
            antrag.ankunftszeitIst = new Date(Date.parse(connectionData.arrival) + minutes * 60000).toISOString();
            antrag.verspaetungUeberEineStunde = minutes >= 60;
        } else if (choice.trim() === "2") {
            antrag.antragsTyp = "antragstyp-nicht-angetreten";
        } else if (choice.trim() === "3") {
            const stops = [...new Set([connectionData.start, ...connectionData.stops, connectionData.end])];
            const input = prompt(`Abbruchbahnhof auswählen:\n${stops.map((stop, i) => `${i + 1}: ${stop}`).join("\n")}`);
            if (input === null) return null;
            if (!/^\d+$/.test(input.trim()) || Number(input) < 1 || Number(input) > stops.length) {
                throw new Error("Ungültiger Abbruchbahnhof.");
            }
            antrag.antragsTyp = "antragstyp-abgebrochen";
            antrag.abbruchbahnhof = stops[Number(input) - 1];
        } else {
            throw new Error("Ungültiger Antragsgrund. Bitte 1, 2 oder 3 eingeben.");
        }
        return antrag;
    }

    async function logToSheet(ids, departure, config) {
        if (!config.sheetLogging?.url) return "Sheets-Protokollierung deaktiviert.";
        const url = new URL(config.sheetLogging.url);
        if (url.protocol !== "https:" || url.username || url.password) {
            throw new Error("Für den Sheets-Endpunkt bitte eine HTTPS-URL ohne Zugangsdaten verwenden.");
        }
        const version = /^(\d+)\.(\d+)(?:\.|$)/.exec(GM_info.version || "");
        if (GM_info.scriptHandler !== "Tampermonkey" || !version
            || Number(version[1]) < 5 || (Number(version[1]) === 5 && Number(version[2]) < 4)) {
            throw new Error("Für Sheets wird Tampermonkey ab Version 5.4 benötigt (Weiterleitungsschutz).");
        }
        for (const id of ids) {
            const response = await new Promise((resolve, reject) => {
                let request;
                const timer = setTimeout(() => {
                    reject(new Error("Sheets-Zeitüberschreitung nach 20 Sekunden."));
                    request.abort();
                }, 20000);
                const finish = callback => value => {
                    clearTimeout(timer);
                    callback(value);
                };
                try {
                    request = GM_xmlhttpRequest({
                        method: "POST",
                        url: url.href,
                        anonymous: true,
                        redirect: "error",
                        headers: {
                            "Content-Type": "application/json",
                            ...(config.sheetLogging.apiKey ? { "X-API-Key": config.sheetLogging.apiKey } : {}),
                        },
                        data: JSON.stringify({ antrag_id: id, abfahrtszeitGeplant: departure }),
                        onload: finish(resolve),
                        onerror: finish(() => reject(new Error("Sheets-Netzwerkfehler oder Weiterleitung blockiert."))),
                        ontimeout: finish(() => reject(new Error("Sheets-Zeitüberschreitung."))),
                        onabort: finish(() => reject(new Error("Sheets-Anfrage abgebrochen."))),
                    });
                } catch (error) {
                    clearTimeout(timer);
                    reject(error);
                }
            });
            if (response.status < 200 || response.status >= 300) {
                throw new Error(`Sheets-Endpunkt meldet HTTP ${response.status}.`);
            }
            const result = JSON.parse(response.responseText);
            if (!result || !["ok", "duplicate"].includes(result.status)) {
                throw new Error("Der Sheets-Endpunkt hat das Schreiben nicht bestätigt.");
            }
        }
        return "Im Google Sheet protokolliert.";
    }

    GM_registerMenuCommand("Sheets-Testeintrag schreiben", async () => {
        let config;
        try {
            config = await getConfig();
        } catch (error) {
            report(error);
            return;
        }
        if (!config) return;
        if (!config.sheetLogging?.url) {
            report(new Error("Bitte zuerst die Sheets-URL konfigurieren."));
            return;
        }
        const input = prompt("Sheets-Test: Es wird ein echter Testeintrag geschrieben.\n"
            + "Datum für die Ziel-Saison eingeben (JJJJ-MM-TT), oder abbrechen:");
        if (input === null) return;
        const date = input.trim();
        const departure = new Date(`${date}T12:00:00Z`);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(departure.getTime())
            || departure.toISOString().slice(0, 10) !== date) {
            report(new Error("Bitte ein gültiges Datum im Format JJJJ-MM-TT eingeben."));
            return;
        }
        const id = `TEST-${crypto.randomUUID()}`;
        try {
            await logToSheet([id], departure.toISOString(), config);
            alert(`Auto-FGR: Sheets-Testeintrag geschrieben.\nID: ${id}\nDer Eintrag kann im Sheet gelöscht werden.`);
        } catch (error) {
            console.error("[Auto-FGR] Sheets-Test fehlgeschlagen:", error);
            alert(`Auto-FGR: Sheets-Test nicht bestätigt: ${error.message}\n`
                + `Bitte im Sheet nach ${id} suchen; der Eintrag könnte trotzdem angelegt worden sein.`);
        }
    });

    async function processShare(body) {
        if (active) throw new Error("Ein Antrag wird bereits bearbeitet.");
        active = true;
        try {
            const shared = JSON.parse(body);
            if (completed.has(shared.hinfahrtRecon)) {
                throw new Error("Für diese Verbindung wurde in diesem Tab bereits ein Antrag abgeschickt.");
            }
            const config = await getConfig();
            if (!config) return;
            const details = await connection(shared);
            const number = checkedConfig(details.departure, config);
            const claim = claimFor(details, config);
            if (!claim) return;
            const authorization = `Bearer ${token()}`;
            const headers = {
                Authorization: authorization,
                Accept: "application/json",
                "Content-Type": "application/x.db.vendo.web.streamable+json; charset=utf-8",
            };
            const create = await request("buchung/fahrgastrechte/bc100", { method: "POST", headers });
            const id = (await create.text()).trim().replace(/^"|"$/g, "");
            if (!id) throw new Error("Bahn hat keine Einreichungs-ID zurückgegeben.");
            const payload = {
                einreichungId: id,
                fahrtberechtigung: { bahncard: { nummer: number, geburtsdatum: config.geburtsdatum } },
                antraege: [claim],
                antragsteller: Object.fromEntries(["anrede", "nachname", "vorname", "email", "strasse", "land", "ort", "plz"].map(k => [k, config[k]])),
                entschaedigung: { entschaedigungsart: "ueberweisung", bankverbindung: { inhaber: config.kontoinhaber, iban: config.iban } },
                bestaetigungEmail: true,
                kundenbefragung: false,
                nebenbelegInhalte: [],
            };
            // A network failure after PUT may still mean the claim was accepted.
            completed.add(shared.hinfahrtRecon);
            let response;
            try {
                response = await request("buchung/fahrgastrechte/einreichung", {
                    method: "PUT", headers, body: JSON.stringify(payload),
                });
            } catch (error) {
                throw new Error(`Einreichung nicht bestätigt: ${error.message} Bitte zuerst im Bahn-Konto prüfen, bevor du erneut einreichst.`);
            }
            let result;
            try {
                result = await response.json();
            } catch {
                throw new Error("Bahn hat eine unlesbare Antwort gesendet. Bitte im Bahn-Konto prüfen, bevor du erneut einreichst.");
            }
            if (!Array.isArray(result.validAntragIds) || !result.validAntragIds.length) {
                throw new Error("Bahn hat keine Antrags-ID bestätigt. Bitte im Bahn-Konto prüfen, bevor du erneut einreichst.");
            }
            const confirmation = `Auto-FGR: Eingereicht. Antrags-ID: ${result.validAntragIds.join(", ")}`;
            try {
                const sheetStatus = await logToSheet(result.validAntragIds, details.departure, config);
                alert(`${confirmation}\n${sheetStatus}`);
            } catch (error) {
                console.error("[Auto-FGR] Sheets-Protokollierung fehlgeschlagen:", error);
                alert(`${confirmation}\nSheets-Protokollierung fehlgeschlagen: ${error.message}`
                    + "\nDer Bahn-Antrag ist eingereicht. Nicht erneut bei der Bahn einreichen; nur den Sheet-Eintrag nachtragen.");
            }
        } finally {
            active = false;
        }
    }

    function handleShare(body) {
        Promise.resolve().then(() => processShare(body)).catch(report);
    }

    function closeShareDialog() {
        const observer = new MutationObserver(closeIfOpen);
        const timer = setTimeout(() => {
            observer.disconnect();
            console.warn("[Auto-FGR] Teilen-Dialog wurde nicht gefunden.");
        }, 5000);
        function closeIfOpen() {
            const button = document.querySelector("dialog[open] .ReiseTeilenModal button.test-dialog-close-btn");
            if (!button) return;
            observer.disconnect();
            clearTimeout(timer);
            button.click();
        }
        observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["open"] });
        closeIfOpen();
    }

    pageWindow.fetch = function (input, init) {
        const method = init?.method || (input instanceof pageWindow.Request ? input.method : "GET");
        const url = input instanceof pageWindow.Request ? input.url : input;
        if (!isShare(url, method)) return originalFetch.apply(this, arguments);
        const body = typeof init?.body === "string" ? Promise.resolve({ value: init.body })
            : input instanceof pageWindow.Request
                ? input.clone().text().then(value => ({ value }), error => ({ error }))
                : Promise.resolve({ value: null });
        const result = originalFetch.apply(this, arguments);
        result.then(response => {
            if (response.status === 201) {
                closeShareDialog();
                body.then(result => {
                    if (result.error) report(result.error);
                    else handleShare(result.value);
                }).catch(report);
            }
        }, () => {});
        return result;
    };

    pageWindow.XMLHttpRequest.prototype.open = function (method, url) {
        requests.set(this, isShare(url, method));
        return xhrOpen.apply(this, arguments);
    };
    pageWindow.XMLHttpRequest.prototype.send = function (body) {
        if (requests.get(this)) {
            this.addEventListener("load", () => {
                if (this.status === 201) {
                    closeShareDialog();
                    handleShare(body);
                }
            }, { once: true });
        }
        return xhrSend.apply(this, arguments);
    };
})();

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { webcrypto } = require("node:crypto");

const scriptPath = require.resolve("./auto-fgr.user.js");
const encryptionPath = require.resolve("../config-encryption/config-encryption.js");
const source = fs.readFileSync(scriptPath, "utf8");
const encryptionSource = fs.readFileSync(encryptionPath, "utf8");
const config = {
    geburtsdatum: "1990-01-01T00:00:00Z",
    anrede: "HR", vorname: "Max", nachname: "Muster", email: "max@example.test",
    strasse: "Musterstrasse 1", plz: "10115", ort: "Berlin", land: "DEU",
    kontoinhaber: "Max Muster", iban: "DE89370400440532013000",
    seasons: [{ from: "2026-01-01", to: "2026-12-31", bahncard_nummer: "7081000000" }],
};

function harness({ answers = [], dateAnswers = [], departure = "2026-12-12T06:17:00", arrival = "2026-12-12T09:12:00",
    tokenValid = true, submitError = false, responseBody = { validAntragIds: ["test-id"] },
    sheetLogging = { url: "", apiKey: "" }, sheetStatus = 200, sheetResult = { status: "ok" }, sheetRawResponse,
    sheetFailure = "", pingFailure = "", pingStatus = 200, continueOnPingFailure = true,
    diagnosticResults = {}, diagnosticHang = false,
    scriptHandler = "Tampermonkey", managerVersion = "5.4.0",
    noRandomUUID = false, storage = {}, dialogs = [], clock = { now: Date.now() },
    shareStatus = 201, shareDialogOpen = false } = {}) {
    const calls = [];
    const alerts = [];
    const errors = [];
    const prompts = [];
    const dateDefaults = [];
    const confirmations = [];
    const timeouts = [];
    let aborts = 0;
    const menu = {};
    const observers = [];
    let dialogCloseCount = 0;
    let dialogTimeout;
    class MutationObserver {
        constructor(callback) { this.callback = callback; this.connected = false; observers.push(this); }
        observe() { this.connected = true; }
        disconnect() { this.connected = false; }
    }
    class FakeDate extends Date {
        static now() { return clock.now; }
    }
    class Element {
        constructor(tag) { this.tag = tag; this.children = []; this.style = {}; this.listeners = {}; }
        appendChild(child) { this.children.push(child); return child; }
        addEventListener(name, callback) { this.listeners[name] = callback; }
        remove() {}
        focus() {}
    }
    const body = new Element("body");
    body.appendChild = overlay => {
        const elements = [];
        const visit = element => { elements.push(element); element.children.forEach(visit); };
        visit(overlay);
        const reply = dialogs.shift();
        if (!reply) throw new Error("Unexpected configuration dialog");
        const form = elements.find(element => element.tag === "form");
        assert.equal(form.autocomplete, "on");
        const passwords = elements.filter(element => element.tag === "input");
        assert.ok(passwords.every(input => input.type === "password" && input.name
            && ["current-password", "new-password"].includes(input.autocomplete)));
        queueMicrotask(() => {
            if (reply.cancel) elements.find(element => element.textContent === "Abbrechen").listeners.click();
            else {
                const editor = elements.find(element => element.tag === "textarea");
                if (editor && reply.config) editor.value = JSON.stringify(reply.config);
                passwords.forEach(input => { input.value = reply.password; });
                form.listeners.submit({ preventDefault() {} });
            }
        });
        return overlay;
    };
    const response = (status, data) => ({
        status, ok: status >= 200 && status < 300,
        json: async () => data,
        text: async () => typeof data === "string" ? data : JSON.stringify(data),
    });
    const fetch = async (input, options = {}) => {
        const url = String(input);
        calls.push({ url, ...options });
        if (url.endsWith("/teilen")) return response(shareStatus, { vbid: "abc" });
        if (url.endsWith("/angebote/recon")) return response(201, {
            verbindungen: [{ verbindungsAbschnitte: [{
                abfahrtsOrt: "Startort", ankunftsOrt: "Zielort",
                abfahrt: { sollzeit: departure }, ankunft: { sollzeit: arrival },
                halte: [{ name: "Startort" }, { name: "Zwischenhalt" }, { name: "Zielort" }],
            }] }],
        });
        if (url.endsWith("/bc100")) return response(201, '"submission-id"');
        if (url.endsWith("/einreichung")) {
            if (submitError) throw new Error("network error");
            return response(200, responseBody);
        }
        throw new Error(`Unexpected request: ${url}`);
    };
    class XHR {
        open() {}
        send() {
            this.status = shareStatus;
            this.listener();
        }
        addEventListener(name, callback) { this.listener = callback; }
    }
    const browser = {
        fetch, XMLHttpRequest: XHR, Request, URL, Intl, Date: FakeDate,
        crypto: noRandomUUID ? { subtle: webcrypto.subtle, getRandomValues: webcrypto.getRandomValues.bind(webcrypto) } : webcrypto,
        TextEncoder, TextDecoder, MutationObserver,
        GM_info: { scriptHandler, version: managerVersion },
        GM_getValue: (key, fallback) => Object.hasOwn(storage, key) ? storage[key] : fallback,
        GM_setValue: (key, value) => { storage[key] = value; },
        GM_registerMenuCommand: (name, callback) => { menu[name] = callback; },
        GM_xmlhttpRequest: options => {
            calls.push(options);
            queueMicrotask(() => {
                if (options.method === "HEAD" && options.redirect) {
                    if (diagnosticHang) return;
                    const result = diagnosticResults[options.redirect] || { type: "load", status: 200 };
                    if (result.type === "network") options.onerror({ status: result.status });
                    else if (result.type === "timeout") options.ontimeout();
                    else if (result.type === "abort") options.onabort();
                    else options.onload({ status: result.status });
                } else if (options.method === "HEAD") {
                    if (pingFailure === "network") options.onerror();
                    else if (pingFailure === "timeout") options.ontimeout();
                    else if (pingFailure === "abort") options.onabort();
                    else options.onload({ status: pingStatus, responseText: "" });
                } else if (sheetFailure === "network") options.onerror({ status: sheetStatus });
                else if (sheetFailure === "timeout") options.ontimeout();
                else if (sheetFailure !== "hang") options.onload({
                    status: sheetStatus, responseText: sheetRawResponse === undefined ? JSON.stringify(sheetResult) : sheetRawResponse,
                });
            });
            return { abort() { aborts++; options.onabort(); } };
        },
        setTimeout: (callback, ms) => {
            if (ms === 5000) { dialogTimeout = callback; return 0; }
            timeouts.push(ms);
            if (ms === 1800000) return 0;
            if (ms === 10000 && diagnosticHang) { queueMicrotask(callback); return 0; }
            if (sheetFailure === "hang") { queueMicrotask(callback); return; }
            return setTimeout(callback, ms);
        },
        clearTimeout,
        location: { origin: "https://www.bahn.de", href: "https://www.bahn.de/buchung/fahrplan/suche" },
        document: {
            baseURI: "https://www.bahn.de/web/", body, documentElement: { appendChild: overlay => body.appendChild(overlay) },
            createElement: tag => new Element(tag),
            querySelector: selector => {
                assert.equal(selector, "dialog[open] .ReiseTeilenModal button.test-dialog-close-btn");
                return shareDialogOpen ? { click: () => { dialogCloseCount++; shareDialogOpen = false; } } : null;
            },
        },
        sessionStorage: { getItem: () => JSON.stringify({
            accessToken: "test-token", expiresAtClientTimeS: Date.now() / 1000 + (tokenValid ? 300 : -1),
        }) },
        alert: message => alerts.push(message),
        prompt: (message, defaultValue) => {
            prompts.push(message);
            if (defaultValue === undefined) return answers.shift();
            dateDefaults.push(defaultValue);
            return dateAnswers.length ? dateAnswers.shift() : defaultValue;
        },
        confirm: message => { confirmations.push(message); return continueOnPingFailure; },
        console: { error: (...args) => errors.push(args), warn: (...args) => errors.push(args) },
    };
    browser.window = browser;
    const sandbox = { ...browser, unsafeWindow: browser };
    sandbox.window = sandbox;
    const code = source.replace(/const legacyConfig = \{[\s\S]*?\n    \};/,
        `const legacyConfig = ${JSON.stringify({ ...config, sheetLogging })};`);
    vm.runInNewContext(encryptionSource, sandbox);
    vm.runInNewContext(code, sandbox);
    const shared = JSON.stringify({ hinfahrtRecon: "recon-data", hinfahrtDatum: "2026-12-12T05:17:00.000Z" });
    const wait = () => new Promise(resolve => setTimeout(resolve, 20));
    const share = async () => {
        await browser.fetch("https://www.bahn.de/web/api/angebote/verbindung/teilen", { method: "POST", body: shared });
        await wait();
    };
    return {
        browser, calls, alerts, errors, prompts, dateDefaults, confirmations, timeouts, menu, shared, wait, share, getAborts: () => aborts,
        openShareDialog: () => {
            shareDialogOpen = true;
            observers.filter(observer => observer.connected).forEach(observer => observer.callback());
        },
        getDialogCloseCount: () => dialogCloseCount, observers, expireDialog: () => dialogTimeout(),
    };
}

test("sharing submits a delay claim using the session token and planned Berlin times", async () => {
    const h = harness({ answers: ["1", "60"] });
    await h.share();
    const recon = h.calls.find(c => c.url.endsWith("/angebote/recon"));
    assert.equal(JSON.parse(recon.body).anfrageZeitpunkt, "2026-12-12T05:17:00.000Z");
    const submission = h.calls.find(c => c.url.endsWith("/einreichung"));
    assert.equal(submission.method, "PUT");
    assert.equal(submission.headers.Authorization, "Bearer test-token");
    for (const call of h.calls.filter(c => /\/(?:bc100|einreichung)$/.test(c.url))) {
        assert.equal(call.headers["Content-Type"], "application/x.db.vendo.web.streamable+json; charset=utf-8");
    }
    const payload = JSON.parse(submission.body);
    assert.equal(payload.einreichungId, "submission-id");
    assert.equal(payload.fahrtberechtigung.bahncard.nummer, 7081000000);
    assert.equal(payload.antraege[0].abfahrtszeitGeplant, "2026-12-12T05:17:00.000Z");
    assert.equal(payload.antraege[0].ankunftszeitGeplant, "2026-12-12T08:12:00.000Z");
    assert.equal(payload.antraege[0].ankunftszeitIst, "2026-12-12T09:12:00.000Z");
    assert.equal(payload.antraege[0].verspaetungUeberEineStunde, true);
    assert.match(h.alerts[0], /test-id/);
    await h.share();
    assert.equal(h.calls.filter(c => c.url.endsWith("/einreichung")).length, 1);
    assert.match(h.alerts[1], /bereits/);
});

test("XHR sharing supports abandonment at a selected stop", async () => {
    const h = harness({ answers: ["3", "2"] });
    const xhr = new h.browser.XMLHttpRequest();
    xhr.open("POST", "/web/api/angebote/verbindung/teilen");
    xhr.send(h.shared);
    await h.wait();
    const payload = JSON.parse(h.calls.find(c => c.url.endsWith("/einreichung")).body);
    assert.equal(payload.antraege[0].antragsTyp, "antragstyp-abgebrochen");
    assert.equal(payload.antraege[0].abbruchbahnhof, "Zwischenhalt");
});

test("XHR sharing resolves relative URLs against the document base", async () => {
    const h = harness({ answers: [null] });
    const xhr = new h.browser.XMLHttpRequest();
    xhr.open("POST", "api/angebote/verbindung/teilen");
    xhr.send(h.shared);
    await h.wait();
    assert.equal(h.calls.filter(c => c.url.endsWith("/angebote/recon")).length, 1);
    assert.equal(h.calls.some(c => c.url.endsWith("/bc100")), false);
});

test("cancellation and expired tokens never create a submission", async () => {
    for (const options of [{ answers: [null] }, { answers: ["2"], tokenValid: false }]) {
        const h = harness(options);
        await h.share();
        assert.equal(h.calls.some(c => c.url.endsWith("/bc100")), false);
        assert.equal(h.calls.some(c => c.url.endsWith("/einreichung")), false);
        if (!options.tokenValid && options.tokenValid !== undefined) assert.match(h.alerts[0], /Token/);
    }
});

test("ambiguous daylight saving times are rejected before creating a claim", async () => {
    const h = harness({ departure: "2026-10-25T02:30:00", arrival: "2026-10-25T03:30:00" });
    await h.share();
    assert.match(h.alerts[0], /Zeitumstellung/);
    assert.equal(h.calls.some(c => c.url.endsWith("/bc100")), false);
});

test("an uncertain submission is not retried on another share", async () => {
    const h = harness({ answers: ["2"], submitError: true });
    await h.share();
    assert.match(h.alerts[0], /nicht bestätigt/);
    await h.share();
    assert.match(h.alerts[1], /bereits/);
    assert.equal(h.calls.filter(c => c.url.endsWith("/einreichung")).length, 1);
});

test("a successful HTTP response without an ID is not treated as success", async () => {
    const h = harness({ answers: ["2"], responseBody: {} });
    await h.share();
    assert.match(h.alerts[0], /keine Antrags-ID/);
});

test("only confirmed claim IDs and the departure are sent to the configured sheet endpoint", async () => {
    const h = harness({
        answers: ["2"], responseBody: { validAntragIds: ["first-id", "second-id"] },
        sheetLogging: { url: "https://auto-fgr.example.test/sheets/claims", apiKey: "sheet-key" },
    });
    await h.share();
    const sheetCalls = h.calls.filter(c => c.url.endsWith("/sheets/claims"));
    assert.equal(sheetCalls.length, 2);
    assert.deepEqual(h.timeouts, [20000, 20000]);
    assert.deepEqual(sheetCalls.map(c => JSON.parse(c.data)), [
        { antrag_id: "first-id", abfahrtszeitGeplant: "2026-12-12T05:17:00.000Z" },
        { antrag_id: "second-id", abfahrtszeitGeplant: "2026-12-12T05:17:00.000Z" },
    ]);
    assert.ok(h.calls.indexOf(sheetCalls[0]) > h.calls.findIndex(c => c.url.endsWith("/einreichung")));
    assert.equal(sheetCalls[0].headers.Authorization, undefined);
    assert.equal(sheetCalls[0].headers["X-API-Key"], "sheet-key");
    assert.equal(sheetCalls[0].anonymous, true);
    assert.equal(sheetCalls[0].redirect, "error");
    assert.match(h.alerts[0], /Im Google Sheet/);
});

test("sharing pings the configured Sheets host before loading the connection", async () => {
    const h = harness({
        answers: ["2"],
        sheetLogging: { url: "https://auto-fgr.example.test/sheets/claims", apiKey: "sheet-key" },
        pingStatus: 503,
    });
    await h.share();
    const ping = h.calls.find(call => call.method === "HEAD");
    assert.ok(ping);
    assert.equal(new URL(ping.url).origin, "https://auto-fgr.example.test");
    assert.equal(ping.timeout, 5000);
    assert.equal(ping.anonymous, true);
    assert.equal(ping.headers, undefined);
    assert.ok(h.calls.indexOf(ping) < h.calls.findIndex(call => call.url.endsWith("/angebote/recon")));
    assert.equal(h.confirmations.length, 0);
});

test("an unreachable Sheets host asks before continuing the Bahn submission", async () => {
    for (const pingFailure of ["network", "timeout", "abort"]) {
        const h = harness({
            answers: ["2"],
            sheetLogging: { url: "https://auto-fgr.example.test/sheets/claims" },
            pingFailure,
            continueOnPingFailure: false,
        });
        await h.share();
        assert.match(h.confirmations[0], /auto-fgr\.example\.test.*nicht erreichbar/);
        assert.equal(h.calls.some(call => call.url.endsWith("/angebote/recon")), false);
        assert.equal(h.prompts.length, 0);
        assert.equal(h.calls.some(call => call.url.endsWith("/einreichung")), false);
        assert.equal(h.alerts.length, 0);
    }
});

test("the user can continue after an unreachable Sheets host", async () => {
    const h = harness({
        answers: ["2"],
        sheetLogging: { url: "https://auto-fgr.example.test/sheets/claims" },
        pingFailure: "network",
        continueOnPingFailure: true,
    });
    await h.share();
    assert.equal(h.confirmations.length, 1);
    assert.equal(h.calls.some(call => call.url.endsWith("/einreichung")), true);
    assert.match(h.alerts[0], /Eingereicht/);
});

test("sheet logging without an API key supports servers with authentication disabled", async () => {
    const h = harness({
        answers: ["2"],
        sheetLogging: { url: "https://auto-fgr.example.test/sheets/claims", apiKey: "" },
    });
    await h.share();
    const sheetCall = h.calls.find(c => c.url.endsWith("/sheets/claims"));
    assert.ok(sheetCall);
    assert.equal(sheetCall.headers["X-API-Key"], undefined);
    assert.match(h.alerts[0], /Im Google Sheet/);
});

test("sheet failures preserve the accepted claim and never cause another Bahn submission", async () => {
    for (const options of [{ sheetStatus: 502 }, { sheetResult: { status: "disabled" } }]) {
        const h = harness({
            ...options, answers: ["2"],
            sheetLogging: { url: "https://auto-fgr.example.test/sheets/claims", apiKey: "sheet-key" },
        });
        await h.share();
        assert.match(h.alerts[0], /Eingereicht.*test-id/);
        assert.match(h.alerts[0], /Sheets-Protokollierung fehlgeschlagen/);
        await h.share();
        assert.equal(h.calls.filter(c => c.url.endsWith("/einreichung")).length, 1);
        assert.equal(h.calls.filter(c => c.url.endsWith("/sheets/claims")).length, 1);
    }
});

test("unconfirmed or cancelled Bahn claims are never logged to Sheets", async () => {
    for (const options of [{ answers: [null] }, { answers: ["2"], submitError: true },
        { answers: ["2"], responseBody: {} }]) {
        const h = harness({
            ...options, sheetLogging: { url: "https://auto-fgr.example.test/sheets/claims", apiKey: "sheet-key" },
        });
        await h.share();
        assert.equal(h.calls.some(c => c.url.endsWith("/sheets/claims")), false);
    }
});

test("the Sheets menu prefills the current Berlin date and writes an identifiable test entry", async () => {
    const h = harness({
        clock: { now: Date.parse("2026-12-12T23:30:00Z") },
        sheetLogging: { url: "https://auto-fgr.example.test/sheets/claims", apiKey: "sheet-key" },
    });
    await h.menu["Sheets-Testeintrag schreiben"]();
    assert.equal(h.calls.length, 1);
    const call = h.calls[0];
    const body = JSON.parse(call.data);
    assert.match(body.antrag_id, /^TEST-[0-9a-f-]{36}$/);
    assert.deepEqual(h.dateDefaults, ["2026-12-13"]);
    assert.equal(body.abfahrtszeitGeplant, "2026-12-13T12:00:00.000Z");
    assert.equal(call.headers["X-API-Key"], "sheet-key");
    assert.deepEqual(h.timeouts, [20000]);
    assert.match(h.alerts[0], /Testeintrag geschrieben/);
    assert.ok(h.alerts[0].includes(body.antrag_id));
});

test("Sheets diagnostics compare HEAD requests without credentials, payload, or URL parameters", async () => {
    const h = harness({
        sheetLogging: { url: "https://auto-fgr.example.test/sheets/claims?secret=value#fragment", apiKey: "sheet-key" },
        diagnosticResults: { error: { type: "network", status: 0 }, follow: { type: "load", status: 405 } },
    });
    await h.menu["Sheets-Verbindung diagnostizieren"]();
    assert.equal(h.calls.length, 2);
    assert.deepEqual(h.calls.map(call => call.redirect), ["error", "follow"]);
    for (const call of h.calls) {
        assert.equal(call.method, "HEAD");
        assert.equal(call.url, "https://auto-fgr.example.test/sheets/claims");
        assert.equal(call.anonymous, true);
        assert.equal(call.headers, undefined);
        assert.equal(call.data, undefined);
    }
    assert.match(h.alerts[0], /Ohne Weiterleitung: Netzwerkfehler \(kein HTTP-Status\)/);
    assert.match(h.alerts[0], /Mit Weiterleitung: HTTP 405/);
    assert.match(h.alerts[0], /HEAD ohne URL-Parameter kann anders reagieren/);
    assert.doesNotMatch(h.alerts[0], /sheet-key|secret=value/);
});

test("Sheets diagnostics stop when cancelled or redirect protection is unavailable", async () => {
    for (const options of [{ continueOnPingFailure: false }, { managerVersion: "5.3.0" }, { sheetLogging: { url: "" } }]) {
        const h = harness({
            sheetLogging: { url: "https://auto-fgr.example.test/sheets/claims", apiKey: "sheet-key" },
            ...options,
        });
        await h.menu["Sheets-Verbindung diagnostizieren"]();
        assert.equal(h.calls.length, 0);
    }
});

test("Sheets diagnostics time out and abort both unresponsive requests", async () => {
    const h = harness({
        diagnosticHang: true,
        sheetLogging: { url: "https://auto-fgr.example.test/sheets/claims" },
    });
    await h.menu["Sheets-Verbindung diagnostizieren"]();
    assert.equal(h.getAborts(), 2);
    assert.match(h.alerts[0], /Ohne Weiterleitung: Zeitüberschreitung nach 10 Sekunden/);
    assert.match(h.alerts[0], /Mit Weiterleitung: Zeitüberschreitung nach 10 Sekunden/);
});

test("the Sheets menu accepts a manually entered date", async () => {
    const h = harness({
        dateAnswers: ["2026-02-01"],
        sheetLogging: { url: "https://auto-fgr.example.test/sheets/claims" },
    });
    await h.menu["Sheets-Testeintrag schreiben"]();
    assert.equal(JSON.parse(h.calls[0].data).abfahrtszeitGeplant, "2026-02-01T12:00:00.000Z");
});

test("the Sheets menu does not write when disabled, cancelled, or given an invalid date", async () => {
    for (const options of [
        {},
        { dateAnswers: [null], sheetLogging: { url: "https://auto-fgr.example.test/sheets/claims" } },
        { dateAnswers: ["2026-02-30"], sheetLogging: { url: "https://auto-fgr.example.test/sheets/claims" } },
    ]) {
        const expectsError = options.dateAnswers?.[0] !== null;
        const h = harness(options);
        await h.menu["Sheets-Testeintrag schreiben"]();
        assert.equal(h.calls.length, 0);
        assert.equal(h.errors.length, expectsError ? 1 : 0);
    }
});

test("the Sheets menu reports an unconfirmed test entry and its ID on failure", async () => {
    const h = harness({
        sheetStatus: 502,
        sheetLogging: { url: "https://auto-fgr.example.test/sheets/claims" },
    });
    await h.menu["Sheets-Testeintrag schreiben"]();
    const id = JSON.parse(h.calls[0].data).antrag_id;
    assert.match(h.alerts[0], /nicht bestätigt.*HTTP 502/);
    assert.ok(h.alerts[0].includes(id));
});

test("the Sheets menu reports a test ID failure without sending a request", async () => {
    const h = harness({
        noRandomUUID: true,
        sheetLogging: { url: "https://auto-fgr.example.test/sheets/claims" },
    });
    await h.menu["Sheets-Testeintrag schreiben"]();
    assert.equal(h.calls.length, 0);
    assert.match(h.alerts[0], /Test-ID konnte nicht erzeugt werden/);
    assert.match(h.alerts[0], /kein Testeintrag gesendet/);
});

test("the Sheets menu explains invalid URLs and non-JSON responses", async () => {
    for (const [options, expected] of [
        [{ sheetLogging: { url: "not-a-url" } }, /Sheets-URL ist ungültig/],
        [{ sheetLogging: { url: "https://auto-fgr.example.test/sheets/claims" }, sheetRawResponse: "<html>" },
            /keine gültige JSON-Antwort/],
    ]) {
        const h = harness(options);
        await h.menu["Sheets-Testeintrag schreiben"]();
        assert.match(h.alerts[0], expected);
    }
});

test("Sheets rejects unsupported script managers before sending the API key", async () => {
    for (const options of [
        { scriptHandler: "Violentmonkey" },
        { managerVersion: "5.3.0" },
        { managerVersion: "" },
    ]) {
        const h = harness({
            ...options,
            sheetLogging: { url: "https://auto-fgr.example.test/sheets/claims", apiKey: "sheet-key" },
        });
        await h.menu["Sheets-Testeintrag schreiben"]();
        assert.equal(h.calls.length, 0);
        assert.match(h.alerts[0], /Tampermonkey ab Version 5\.4/);
        assert.ok(h.alerts[0].includes(options.scriptHandler || "Tampermonkey"));
        assert.ok(h.alerts[0].includes(options.managerVersion === undefined ? "5.4.0" : options.managerVersion || "unbekannt"));
    }
});

test("Sheets reports network and timeout errors without retrying", async () => {
    for (const sheetFailure of ["network", "timeout"]) {
        const h = harness({
            sheetFailure, sheetStatus: 0,
            sheetLogging: { url: "https://auto-fgr.example.test/sheets/claims" },
        });
        await h.menu["Sheets-Testeintrag schreiben"]();
        assert.equal(h.calls.length, 1);
        assert.match(h.alerts[0], sheetFailure === "timeout" ? /Zeitüberschreitung/ : /Netzwerkfehler/);
    }
});

test("Sheets includes an available HTTP status in network errors", async () => {
    const h = harness({
        sheetFailure: "network", sheetStatus: 302,
        sheetLogging: { url: "https://auto-fgr.example.test/sheets/claims" },
    });
    await h.menu["Sheets-Testeintrag schreiben"]();
    assert.match(h.alerts[0], /Netzwerkfehler oder Weiterleitung blockiert \(HTTP 302\)/);
});

test("the 20-second deadline aborts a pending Sheets request", async () => {
    const h = harness({
        sheetFailure: "hang",
        sheetLogging: { url: "https://auto-fgr.example.test/sheets/claims" },
    });
    await h.menu["Sheets-Testeintrag schreiben"]();
    assert.deepEqual(h.timeouts, [20000]);
    assert.equal(h.getAborts(), 1);
    assert.match(h.alerts[0], /Zeitüberschreitung nach 20 Sekunden/);
});

test("vault encrypts configuration, unlocks per tab, and expires after 30 minutes", async () => {
    const storage = {};
    const clock = { now: Date.now() };
    const secretConfig = { ...config, sheetLogging: { url: "https://auto-fgr.example.test/sheets/claims", apiKey: "secret-key" } };
    const h = harness({
        storage, clock,
        dialogs: [{ password: "a secure passphrase", config: secretConfig }, { password: "a secure passphrase" }],
    });
    await h.menu["Auto-FGR: Konfiguration verschlüsselt speichern"]();
    assert.ok(storage.autoFgrEncryptedConfig);
    assert.doesNotMatch(JSON.stringify(storage), /secret-key|Muster|DE893704/);
    await h.menu["Sheets-Testeintrag schreiben"]();
    clock.now += 1799999;
    await h.menu["Sheets-Testeintrag schreiben"]();
    clock.now += 1;
    await h.menu["Sheets-Testeintrag schreiben"]();
    assert.equal(h.calls.length, 3);
    assert.ok(h.calls.every(call => call.headers["X-API-Key"] === "secret-key"));

    const freshTab = harness({ storage, dialogs: [{ password: "wrong password" }] });
    await freshTab.menu["Sheets-Testeintrag schreiben"]();
    assert.equal(freshTab.calls.length, 0);
    assert.match(freshTab.alerts[0], /Passwort falsch oder Daten beschädigt/);
    const cancelled = harness({ storage, dialogs: [{ cancel: true }] });
    await cancelled.menu["Sheets-Testeintrag schreiben"]();
    assert.equal(cancelled.calls.length, 0);
});

test("vault rejects corrupted ciphertext and preserves the encrypted data", async () => {
    const storage = {};
    const h = harness({
        storage, dialogs: [{ password: "a secure passphrase",
            config: { ...config, sheetLogging: { url: "https://auto-fgr.example.test/sheets/claims", apiKey: "secret-key" } } }],
    });
    await h.menu["Auto-FGR: Konfiguration verschlüsselt speichern"]();
    storage.autoFgrEncryptedConfig.data[0] ^= 1;
    const copy = JSON.stringify(storage);
    const freshTab = harness({ storage, dialogs: [{ password: "a secure passphrase" }] });
    await freshTab.menu["Auto-FGR: Konfiguration verschlüsselt speichern"]();
    assert.equal(JSON.stringify(storage), copy);
    assert.match(freshTab.alerts[0], /Passwort falsch oder Daten beschädigt/);
});

test("claims use the unlocked vault rather than the plaintext fallback", async () => {
    const storage = {};
    const vaultConfig = {
        ...config, nachname: "VaultName",
        sheetLogging: { url: "https://auto-fgr.example.test/sheets/claims", apiKey: "vault-key" },
    };
    const setup = harness({ storage, dialogs: [{ password: "a secure passphrase", config: vaultConfig }] });
    await setup.menu["Auto-FGR: Konfiguration verschlüsselt speichern"]();
    const h = harness({
        storage, dialogs: [{ password: "a secure passphrase" }],
        answers: ["2"],
    });
    await h.menu["Sheets-Testeintrag schreiben"]();
    await h.share();
    const submission = h.calls.find(call => call.url.endsWith("/einreichung"));
    assert.equal(JSON.parse(submission.body).antragsteller.nachname, "VaultName");
    assert.match(h.prompts[1], /^A → B\n[^\n]+\n\nAntragsteller: Max V\n\nAntragsgrund: 1 = Verspätung, 2 = Nichtantritt, 3 = Abbruch$/);
    const sheetCalls = h.calls.filter(call => call.url.endsWith("/sheets/claims"));
    assert.equal(sheetCalls.length, 2);
    assert.ok(sheetCalls.every(call => call.headers["X-API-Key"] === "vault-key"));
});

test("editing the vault keeps the password and saves the updated configuration", async () => {
    const storage = {};
    const first = { ...config, sheetLogging: { url: "https://auto-fgr.example.test/sheets/claims", apiKey: "old-key" } };
    const updated = { ...first, sheetLogging: { ...first.sheetLogging, apiKey: "new-key" } };
    const h = harness({
        storage, dialogs: [{ password: "a secure passphrase", config: first }, { config: updated }],
    });
    await h.menu["Auto-FGR: Konfiguration verschlüsselt speichern"]();
    const firstIv = storage.autoFgrEncryptedConfig.iv;
    await h.menu["Auto-FGR: Konfiguration verschlüsselt speichern"]();
    assert.notDeepEqual(storage.autoFgrEncryptedConfig.iv, firstIv);
    const freshTab = harness({ storage, dialogs: [{ password: "a secure passphrase" }] });
    await freshTab.menu["Sheets-Testeintrag schreiben"]();
    assert.equal(freshTab.calls[0].headers["X-API-Key"], "new-key");
});

test("the share dialog is closed when already open or inserted after a successful share", async () => {
    for (const alreadyOpen of [true, false]) {
        const h = harness({ answers: [null], shareDialogOpen: alreadyOpen });
        await h.share();
        if (!alreadyOpen) h.openShareDialog();
        assert.equal(h.getDialogCloseCount(), 1);
        assert.equal(h.observers.length, 1);
        assert.equal(h.observers[0].connected, false);
        assert.equal(h.calls.filter(call => call.url.endsWith("/angebote/recon")).length, 1);
    }
});

test("failed shares do not close dialogs and observation expires if no share dialog appears", async () => {
    const failed = harness({ shareStatus: 500, shareDialogOpen: true });
    await failed.share();
    assert.equal(failed.observers.length, 0);
    assert.equal(failed.getDialogCloseCount(), 0);

    const missing = harness({ answers: [null] });
    await missing.share();
    missing.expireDialog();
    missing.openShareDialog();
    assert.equal(missing.getDialogCloseCount(), 0);
    assert.equal(missing.observers[0].connected, false);
    assert.match(missing.errors[0][0], /Teilen-Dialog wurde nicht gefunden/);
});

test("XHR share requests close the sharing dialog too", async () => {
    const h = harness({ answers: [null], shareDialogOpen: true });
    const xhr = new h.browser.XMLHttpRequest();
    xhr.open("POST", "/web/api/angebote/verbindung/teilen");
    xhr.send(h.shared);
    await h.wait();
    assert.equal(h.getDialogCloseCount(), 1);
    assert.equal(h.calls.filter(call => call.url.endsWith("/angebote/recon")).length, 1);
});

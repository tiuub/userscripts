const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const scriptPath = require.resolve("./bahn-zugfinder-realtime.user.js");
const encryptionPath = require.resolve("../config-encryption/config-encryption.js");
const { webcrypto } = require("node:crypto");
const {
    boardDate, routeKey, connectionKey, matchesTrains, zugfinderTrain, findStops, resultTime, transferStatus, delayClass, stationboardUrl,
} = require("./bahn-zugfinder-realtime.user.js");

async function waitFor(predicate) {
    const deadline = Date.now() + 2000;
    while (!predicate()) {
        if (Date.now() >= deadline) assert.fail("Timed out waiting for the userscript");
        await new Promise(resolve => setTimeout(resolve, 10));
    }
}

function setupBridge(context, page, { storage = {}, dialogReplies = [] } = {}) {
    const listeners = [];
    const commands = {};
    const originalAppend = context.document.documentElement.appendChild.bind(context.document.documentElement);
    const originalCreate = context.document.createElement.bind(context.document);
    page.addEventListener = (event, listener) => { if (event === "message") listeners.push(listener); };
    page.postMessage = (data, origin) => {
        queueMicrotask(() => {
            for (const listener of listeners) listener({ source: {}, origin, data });
        });
    };
    context.document.documentElement.appendChild = element => {
        originalAppend(element);
        if (element.tagName !== "div") return element;
        const reply = dialogReplies.shift();
        if (!reply) throw new Error("Unexpected configuration dialog");
        const elements = [];
        const visit = node => { elements.push(node); node.children?.forEach(visit); };
        visit(element);
        const form = elements.find(node => node.tagName === "form");
        const passwordFields = elements.filter(node => node.tagName === "input");
        assert.equal(form.autocomplete, "on");
        assert.ok(passwordFields.every(node => node.type === "password" && node.name
            && ["current-password", "new-password"].includes(node.autocomplete)));
        queueMicrotask(() => {
            if (reply.cancel) elements.find(node => node.textContent === "Abbrechen").listeners.click();
            else {
                const editor = elements.find(node => node.tagName === "textarea");
                if (editor && reply.config) editor.value = JSON.stringify(reply.config);
                passwordFields
                    .forEach((input, index) => { input.value = index ? (reply.confirmation || reply.password) : reply.password; });
                form.listeners.submit({ preventDefault() {} });
            }
        });
        return element;
    };
    context.document.createElement = tag => {
        const node = originalCreate(tag) || {};
        if (!node.tagName) node.tagName = tag;
        if (!Array.isArray(node.children)) node.children = [];
        if (!node.style) node.style = {};
        if (!node.listeners) node.listeners = {};
        if (typeof node.appendChild !== "function") {
            node.appendChild = child => { node.children.push(child); return child; };
        }
        if (typeof node.addEventListener !== "function") {
            node.addEventListener = (name, callback) => { node.listeners[name] = callback; };
        }
        if (typeof node.focus !== "function") node.focus = () => {};
        if (typeof node.remove !== "function") node.remove = () => {};
        return node;
    };
    context.window = page;
    context.FormData = FormData;
    context.crypto = webcrypto;
    context.TextEncoder = TextEncoder;
    context.TextDecoder = TextDecoder;
    const originalSetTimeout = context.setTimeout || setTimeout;
    context.setTimeout = (callback, delay, ...args) => {
        const timer = originalSetTimeout(callback, delay, ...args);
        if (delay === 30 * 60 * 1000) timer?.unref?.();
        return timer;
    };
    context.clearTimeout = clearTimeout;
    context.GM_getValue = (key, fallback) => Object.hasOwn(storage, key) ? storage[key] : fallback;
    context.GM_setValue = (key, value) => { storage[key] = value; };
    context.GM_registerMenuCommand = (name, callback) => { commands[name] = callback; };
    context.GM_addElement = (tag, attributes) => {
        assert.equal(tag, "script");
        assert.doesNotMatch(attributes.textContent, /zugfinderPassword|zugfinderEmail|example-password/);
        vm.runInNewContext(attributes.textContent, { window: page, location: context.location, URL, console });
    };
    vm.runInNewContext(fs.readFileSync(encryptionPath, "utf8"), context);
    return { storage, commands };
}

const section = {
    abfahrtsOrt: "Leipzig Hbf",
    ankunftsOrt: "Erfurt Hbf",
    verkehrsmittel: { name: "ICE 693" },
    abfahrt: { sollzeit: "2026-12-10T16:49:00" },
    ankunft: { sollzeit: "2026-12-10T17:28:00" },
};

test("matches the Bahn list to the selected date, stations, times and trains", () => {
    const second = {
        abfahrtsOrt: "Erfurt Hbf", ankunftsOrt: "Bamberg",
        verkehrsmittel: { name: "ICE 801" },
        abfahrt: { sollzeit: "2026-12-10T17:35:00" },
        ankunft: { sollzeit: "2026-12-10T18:16:00" },
    };
    const key = routeKey({ verbindungsAbschnitte: [section, second] });
    assert.equal(boardDate("Do. 10. Dez. 2026"), "2026-12-10");
    assert.equal(boardDate("Thu, Dec 10, 2026"), "2026-12-10");
    assert.equal(boardDate("Thursday, December 10, 2026"), "2026-12-10");
    assert.equal(boardDate("Tue, 22 Dec 2026"), "2026-12-22");
    assert.equal(boardDate("2026-12-10"), "2026-12-10");
    assert.equal(key, connectionKey("2026-12-10", "Leipzig Hbf", "Bamberg", "16:49", "18:16", ["ICE 693", "ICE 801"]));
    assert.notEqual(key, connectionKey("2026-12-09", "Leipzig Hbf", "Bamberg", "16:49", "18:16", ["ICE 693", "ICE 801"]));
    const utc = { ...section, abfahrt: { sollzeit: "2026-12-10T15:49:00Z" } };
    assert.equal(routeKey({ verbindungsAbschnitte: [utc, second] }), key);
});

test("matches regional line labels to the train number from Bahn", () => {
    const regional = { verkehrsmittel: { name: "4919", mittelText: "RE29" } };
    const connection = { verbindungsAbschnitte: [section, regional] };
    assert.ok(matchesTrains(connection, ["ICE 693", "RE29"]));
    assert.ok(!matchesTrains(connection, ["ICE 693", "RB29"]));
    assert.ok(!matchesTrains(connection, ["ICE 694", "RE29"]));
    assert.equal(zugfinderTrain(regional, "RE29"), "RE_4919");
    assert.equal(zugfinderTrain(regional), "RE_4919");
    assert.equal(zugfinderTrain({ verkehrsmittel: { name: "84431", mittelText: "RB26" } }), "RB_84431");
    assert.equal(zugfinderTrain({ verkehrsmittel: { name: "4919" } }), null);
    assert.equal(zugfinderTrain(section, "ICE 693"), "ICE_693");
});

test("matches the correct overnight service and refuses mismatched stops", () => {
    const overnight = {
        abfahrtsOrt: "Erfurt Hbf", ankunftsOrt: "Leipzig Hbf",
        abfahrt: { sollzeit: "2026-12-10T00:30:00" },
        ankunft: { sollzeit: "2026-12-10T01:58:00" },
    };
    const stops = [
        { bhf: "München Hbf", zeit: "1845", dep: "18:45" },
        { bhf: "Erfurt Hbf", zeit: "30", dep: "00:30", ddelay: "8" },
        { bhf: "Leipzig Hbf", zeit: "158", arr: "01:58", adelay: "65" },
    ];
    assert.deepEqual(findStops(stops, "2026-12-09", overnight), [stops[1], stops[2]]);
    assert.equal(findStops(stops, "2026-12-10", overnight), null);
    assert.equal(findStops(stops, "2026-12-09", { ...overnight, ankunftsOrt: "Berlin" }), null);
});

test("uses Bahn realtime first, and does not invent delays or bypass Pro", () => {
    const planned = "2026-12-10T17:28:00";
    assert.equal(resultTime(planned, "2026-12-10T17:30:00", { adelay: "60" }, "adelay").actual, "2026-12-10T17:30");
    assert.equal(resultTime(planned, null, { adelay: "60" }, "adelay").actual, "2026-12-10T18:28");
    assert.equal(resultTime(planned, null, { arr: "proaccount", adelay: "" }, "adelay").status, "unknown");
    assert.equal(resultTime(planned, null, { adelay: "-1" }, "adelay").status, "cancelled");
    assert.equal(resultTime("2026-03-29T01:50:00", null, { adelay: "30" }, "adelay").status, "unknown");
});

test("marks only definite misses red and reports unknown or shortened connections separately", () => {
    const arrival = resultTime("2026-12-10T17:28:00", null, { adelay: "8" }, "adelay");
    const departure = resultTime("2026-12-10T17:35:00", null, { ddelay: "0" }, "ddelay");
    assert.equal(transferStatus(arrival, departure), "missed");
    assert.equal(transferStatus(resultTime("2026-12-10T17:28:00", null, { adelay: "2" }, "adelay"), departure), "shortened");
    assert.equal(transferStatus(resultTime("2026-12-10T17:28:00", null, null, "adelay"), departure), "unknown");
    assert.equal(transferStatus(resultTime("2026-12-10T17:28:00", null, { adelay: "-1" }, "adelay"), departure), "missed");
});

test("classifies delays and cancellations without marking on-time or unknown data", () => {
    const planned = "2020-12-10T23:30:00";
    for (const [delay, expected] of [[0, ""], [1, "zf-delay-yellow"], [39, "zf-delay-yellow"], [59, "zf-delay-yellow"], [60, "zf-delay-red"], [61, "zf-delay-red"], [-1, "zf-delay-red"]]) {
        assert.equal(delayClass(resultTime(planned, null, { adelay: String(delay) }, "adelay")), expected);
    }
    assert.equal(delayClass(resultTime(planned, "2020-12-11T00:30:00", null, "adelay")), "zf-delay-red");
    assert.equal(delayClass(resultTime(planned, null, null, "adelay", true)), "zf-delay-red");
    assert.equal(delayClass(resultTime(planned, null, null, "adelay")), "");
});

test("links to the correct station board and local scheduled date", () => {
    assert.equal(stationboardUrl("Hamburg Hbf", "2026-08-23T12:00:00", "dep"),
        "https://www.zugfinder.net/en/stationboard-Hamburg_Hbf-20260823-dep");
    assert.equal(stationboardUrl("Breitengüßbach", "2026-08-23T22:30:00Z", "arr"),
        "https://www.zugfinder.net/en/stationboard-Breiteng%C3%BC%C3%9Fbach-20260824-arr");
    assert.equal(stationboardUrl("Hamburg Hbf", null, "dep"), null);
});

test("enriches a matching result from intercepted Bahn and Zugfinder responses", async () => {
    class Node {
        constructor(text = "", tagName = "") { this._text = text; this.tagName = tagName; this.children = []; this.isConnected = true; }
        get textContent() { return this._text + this.children.map(child => child.textContent).join(""); }
        set textContent(value) { this._text = value; this.children = []; }
        appendChild(node) { node.parent = this; this.children.push(node); return node; }
        replaceChildren() { this._text = ""; this.children = []; }
        remove() { if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this); }
        getAttribute(name) { return this[name]; }
    }
    const infos = new Node();
    const values = {
        ".reiseplan__infos": infos,
        ".reiseplan__uebersicht-uhrzeit-von time[datetime]": Object.assign(new Node(), { datetime: "16:49" }),
        ".reiseplan__uebersicht-uhrzeit-nach time[datetime]": Object.assign(new Node(), { datetime: "18:16" }),
        ".test-reise-beschreibung-start-value": Object.assign(new Node(), { title: "Leipzig Hbf" }),
        ".test-reise-beschreibung-ziel-value": Object.assign(new Node(), { title: "Bamberg" }),
    };
    const plan = new Node();
    plan.querySelector = selector => selector === ".zf-history"
        ? infos.children.find(child => child.className === "zf-history") : values[selector];
    plan.querySelectorAll = () => [new Node("ICE 693"), new Node("ICE 801")];
    const first = { ...section,
        abfahrt: { sollzeit: "2020-12-10T16:49:00" },
        ankunft: { sollzeit: "2020-12-10T17:28:00" },
    };
    const second = {
        abfahrtsOrt: "Erfurt Hbf", ankunftsOrt: "Bamberg", verkehrsmittel: { name: "ICE 801" },
        abfahrt: { sollzeit: "2020-12-10T17:35:00" }, ankunft: { sollzeit: "2020-12-10T18:16:00" },
    };
    const data = { verbindungen: [{ verbindungsAbschnitte: [first, second] }] };
    const calls = [];
    let onReady;
    class XHR { open() {} send() {} }
    const page = {
        fetch: async () => ({ ok: true, clone: () => ({ json: async () => data }) }),
        XMLHttpRequest: XHR,
    };
    const context = {
        unsafeWindow: page, URL, Intl, Date, setTimeout, console,
        location: { href: "https://www.bahn.de/buchung/fahrplan/suche", origin: "https://www.bahn.de" },
        document: {
            documentElement: new Node(),
            createElement: tag => new Node("", tag),
            addEventListener: (event, handler) => { if (event === "DOMContentLoaded") onReady = handler; },
            querySelector: () => new Node("Do. 10. Dez. 2020"),
            querySelectorAll: () => [plan],
        },
        MutationObserver: class { observe() {} },
        GM_xmlhttpRequest: request => {
            const url = new URL(request.url);
            calls.push([url.searchParams.get("z"), url.searchParams.get("d")]);
            const stops = url.searchParams.get("z") === "ICE_693"
                ? [{ bhf: "Leipzig Hbf", zeit: "1649", dep: "16:49", ddelay: "0" },
                    { bhf: "Erfurt Hbf", zeit: "1728", arr: "17:28", adelay: "8" }]
                : [{ bhf: "Erfurt Hbf", zeit: "1735", dep: "17:35", ddelay: "0" },
                    { bhf: "Bamberg", zeit: "1816", arr: "18:16", adelay: "3" }];
            request.onload({ status: 200, responseText: JSON.stringify(stops) });
        },
    };
    setupBridge(context, page);
    vm.runInNewContext(fs.readFileSync(scriptPath, "utf8"), context);
    onReady();
    await waitFor(() => infos.children[0]?.textContent.includes("Keine Bahn-Antwort abgefangen"));
    assert.match(infos.children[0].textContent, /Keine Bahn-Antwort abgefangen/);
    await page.fetch("https://www.bahn.de/web/api/angebote/fahrplan");
    await waitFor(() => infos.children[0]?.children.some(child => child.className === "zf-missed"));
    const panel = infos.children.find(child => child.className === "zf-history");
    assert.ok(panel);
    assert.ok(panel.children.some(child => child.className === "zf-missed" && child.textContent.includes("Erfurt Hbf")));
    assert.ok(panel.children.some(child => child.textContent.includes("18:19 (+3 Min., Zugfinder)")));
    const firstRow = panel.children.find(child => child.textContent.includes("ICE 693:"));
    const links = firstRow.children.filter(child => child.tagName === "a");
    assert.equal(links[0].href, "https://www.zugfinder.net/en/stationboard-Leipzig_Hbf-20201210-dep");
    assert.equal(links[1].href, "https://www.zugfinder.net/en/stationboard-Erfurt_Hbf-20201210-arr");
    assert.ok(firstRow.children.some(child => child.className === "zf-delay-yellow" && child.textContent.includes("+8 Min.")));
    assert.deepEqual(calls, [["ICE_693", "2020-12-10"], ["ICE_801", "2020-12-10"]]);
    first.originCancelled = true;
    await page.fetch("https://www.bahn.de/web/api/angebote/fahrplan");
    await waitFor(() => infos.children[0]?.children.some(row =>
        row.children.some(child => child.className === "zf-delay-red" && child.textContent.includes("Ausfall"))));
    delete first.originCancelled;
    second.verkehrsmittel.name = "ICE 693";
    second.abfahrt.echtzeit = "2020-12-10T17:35:00";
    second.ankunft.echtzeit = "2020-12-10T18:16:00";
    plan.querySelectorAll = () => [new Node("ICE 693"), new Node("ICE 693")];
    await page.fetch("https://www.bahn.de/web/api/angebote/fahrplan");
    await waitFor(() => infos.children[0] !== panel && infos.children[0]?.children.some(child => child.textContent.includes("18:16 (DB)")));
    const throughPanel = infos.children.find(child => child.className === "zf-history");
    assert.ok(throughPanel);
    assert.ok(!throughPanel.children.some(child => child.textContent.includes("Umstieg")));

    second.verkehrsmittel.name = "4919";
    delete second.abfahrt.echtzeit;
    delete second.ankunft.echtzeit;
    plan.querySelectorAll = () => [new Node("ICE 693"), new Node("RE29")];
    await page.fetch("https://www.bahn.de/web/api/angebote/fahrplan");
    await waitFor(() => infos.children[0]?.children.some(child => child.textContent.includes("18:19 (+3 Min., Zugfinder)")));
    assert.ok(calls.some(([train]) => train === "RE_4919"));
    const regionalPanel = infos.children.find(child => child.className === "zf-history");
    assert.ok(regionalPanel.children.some(child => child.textContent.includes("18:19 (+3 Min., Zugfinder)")));

    data.verbindungen.push({
        verbindungsAbschnitte: [first, { ...second, verkehrsmittel: { name: "4920" } }],
    });
    await page.fetch("https://www.bahn.de/web/api/angebote/fahrplan");
    await waitFor(() => infos.children[0]?.textContent.includes("nicht eindeutig zuordenbar"));
    const ambiguousPanel = infos.children.find(child => child.className === "zf-history");
    assert.match(ambiguousPanel.textContent, /nicht eindeutig zuordenbar/);
    assert.ok(!calls.some(([train]) => train === "RE_4920"));

    plan.querySelectorAll = () => [new Node("ICE 999"), new Node("RE29")];
    await page.fetch("https://www.bahn.de/web/api/angebote/fahrplan");
    await waitFor(() => infos.children[0]?.textContent.includes("Keine passende Verbindung in der Bahn-Antwort gefunden"));
    assert.match(infos.children.find(child => child.className === "zf-history").textContent,
        /Keine passende Verbindung in der Bahn-Antwort gefunden/);
});

test("prefetches a 201 XHR before rendering and updates each section as it arrives", async () => {
    class Node {
        constructor(text = "") { this._text = text; this.children = []; this.isConnected = true; }
        get textContent() { return this._text + this.children.map(child => child.textContent).join(""); }
        set textContent(value) { this._text = value; this.children = []; }
        appendChild(node) { node.parent = this; this.children.push(node); return node; }
        replaceChildren() { this._text = ""; this.children = []; }
        remove() { if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this); }
        getAttribute(name) { return this[name]; }
    }
    const first = {
        abfahrtsOrt: "Breitengüßbach", ankunftsOrt: "Bamberg",
        verkehrsmittel: { name: "4935", mittelText: "RE14", typ: "PUBLICTRANSPORT" },
        abfahrt: { sollzeit: "2020-07-28T22:31:00" }, ankunft: { sollzeit: "2020-07-28T22:37:00" },
    };
    const second = {
        abfahrtsOrt: "Bamberg", ankunftsOrt: "Leipzig Hbf",
        verkehrsmittel: { name: "ICE 908", mittelText: "ICE 908", typ: "PUBLICTRANSPORT" },
        abfahrt: { sollzeit: "2020-07-28T22:42:00" }, ankunft: { sollzeit: "2020-07-28T23:59:00" },
    };
    const data = { verbindungen: [{ verbindungsAbschnitte: [first, second] }] };
    const infos = new Node();
    const values = {
        ".reiseplan__infos": infos,
        ".reiseplan__uebersicht-uhrzeit-von time[datetime]": Object.assign(new Node(), { datetime: "22:31" }),
        ".reiseplan__uebersicht-uhrzeit-nach time[datetime]": Object.assign(new Node(), { datetime: "23:59" }),
        ".test-reise-beschreibung-start-value": Object.assign(new Node(), { title: "Breitengüßbach" }),
        ".test-reise-beschreibung-ziel-value": Object.assign(new Node(), { title: "Leipzig Hbf" }),
    };
    const plan = new Node();
    plan.querySelector = selector => selector === ".zf-history"
        ? infos.children.find(child => child.className === "zf-history") : values[selector];
    plan.querySelectorAll = () => [new Node("RE14"), new Node("ICE 908")];
    let visible = false;
    let onReady;
    const requests = [];
    class XHR {
        constructor() { this.listeners = {}; this.status = 201; this.responseType = ""; this.responseText = JSON.stringify(data); }
        open() { this.responseURL = "https://www.bahn.de/web/api/angebote/fahrplan"; }
        addEventListener(event, callback) { this.listeners[event] = callback; }
        send() { this.listeners.loadend(); return "original response"; }
    }
    const xhr = new XHR();
    xhr.open();
    const page = { fetch() {}, XMLHttpRequest: XHR };
    const context = {
        unsafeWindow: page, URL, Intl, Date, setTimeout, console,
        location: { href: "https://www.bahn.de/buchung/fahrplan/suche", origin: "https://www.bahn.de" },
        document: {
            documentElement: new Node(), createElement: () => new Node(),
            addEventListener: (event, handler) => { if (event === "DOMContentLoaded") onReady = handler; },
            querySelector: () => new Node("Di. 28. Juli 2020"),
            querySelectorAll: () => visible ? [plan] : [],
        },
        MutationObserver: class { observe() {} },
        GM_xmlhttpRequest: request => { requests.push(request); },
    };
    setupBridge(context, page);
    vm.runInNewContext(fs.readFileSync(scriptPath, "utf8"), context);
    assert.equal(xhr.send(), "original response");
    await waitFor(() => requests.length === 1);
    assert.equal(new URL(requests[0].url).searchParams.get("z"), "RE_4935");
    assert.equal(requests.length, 1);
    assert.equal(infos.children.length, 0);

    visible = true;
    onReady();
    await waitFor(() => infos.children[0]?.children.some(child => child.textContent.includes("wird geladen")));
    const panel = infos.children.find(child => child.className === "zf-history");
    assert.ok(panel.children.some(child => child.textContent.includes("wird geladen")));
    requests[0].onload({ status: 200, responseText: JSON.stringify([
        { bhf: "Breitengüßbach", zeit: "2231", dep: "22:31", ddelay: "0" },
        { bhf: "Bamberg", zeit: "2237", arr: "22:37", adelay: "8" },
    ]) });
    await waitFor(() => panel.children.some(child => child.textContent.includes("22:45 (+8 Min., Zugfinder)")));
    assert.equal(new URL(requests[1].url).searchParams.get("z"), "ICE_908");
    assert.ok(panel.children.some(child => child.textContent.includes("22:45 (+8 Min., Zugfinder)")));
    assert.ok(panel.children.some(child => child.textContent.includes("wird geladen")));
    assert.ok(!panel.children.some(child => child.className === "zf-missed"));

    requests[1].onload({ status: 200, responseText: JSON.stringify([
        { bhf: "Bamberg", zeit: "2242", dep: "22:42", ddelay: "0" },
        { bhf: "Leipzig Hbf", zeit: "2359", arr: "23:59", adelay: "2" },
    ]) });
    await waitFor(() => panel.children.some(child => child.className === "zf-missed"));
    assert.ok(panel.children.some(child => child.className === "zf-missed"));
    assert.ok(panel.children.some(child => child.textContent.includes("00:01 (+2 Min., Zugfinder)")));
});

function requestHarness(email = "", password = "", skipBridge = false, options = {}) {
    const first = {
        ...section,
        abfahrt: { sollzeit: "2020-12-10T16:49:00" },
        ankunft: { sollzeit: "2020-12-10T17:28:00" },
    };
    const second = { ...first, verkehrsmittel: { name: "ICE 801" } };
    const data = { verbindungen: [{ verbindungsAbschnitte: [first] }, { verbindungsAbschnitte: [second] }] };
    const requests = [];
    const errors = [];
    const logs = [];
    const alerts = [];
    const bridgeTimers = [];
    class XHR { send() {} }
    const page = { fetch: async () => ({ ok: true, clone: () => ({ json: async () => data }) }), XMLHttpRequest: XHR };
    const context = {
        URL, URLSearchParams, Intl, Date, setTimeout: (callback, delay) => {
            if (delay === 5000) return bridgeTimers.push(callback);
            return setTimeout(callback, delay);
        }, console: {
            error: (...args) => errors.push(args),
            info: (...args) => logs.push(args),
            warn: (...args) => logs.push(args),
        },
        location: { href: "https://www.bahn.de/buchung/fahrplan/suche", origin: "https://www.bahn.de" },
        document: {
            documentElement: { appendChild() {} },
            createElement: () => ({}), addEventListener() {},
            querySelector: () => null, querySelectorAll: () => [],
        },
        MutationObserver: class { observe() {} },
        GM_xmlhttpRequest: request => requests.push(request),
        alert: message => alerts.push(message),
    };
    const { storage, commands } = setupBridge(context, page, options);
    if (skipBridge) context.GM_addElement = () => {};
    const source = fs.readFileSync(scriptPath, "utf8")
        .replace('zugfinderEmail: ""', `zugfinderEmail: ${JSON.stringify(email)}`)
        .replace('zugfinderPassword: ""', `zugfinderPassword: ${JSON.stringify(password)}`);
    vm.runInNewContext(source, context);
    return { page, requests, errors, logs, alerts, bridgeTimers, storage, commands };
}

test("stores Zugfinder credentials encrypted and requires the vault password to unlock them", async () => {
    const credentials = {
        zugfinderEmail: "test+tag@example.invalid",
        zugfinderPassword: "example+password &ä",
    };
    const passphrase = "a secure passphrase";
    const setup = requestHarness("", "", false, {
        dialogReplies: [{ config: credentials, password: passphrase, confirmation: passphrase }],
    });
    await setup.commands["Zugfinder: Konfiguration verschlüsselt speichern"]();
    assert.match(setup.alerts[0], /verschlüsselt gespeichert/);
    assert.ok(setup.storage.zugfinderRealtimeEncryptedConfig);
    assert.doesNotMatch(JSON.stringify(setup.storage), /test\+tag@example\.invalid|example\+password/);

    const unlocked = requestHarness("", "", false, {
        storage: setup.storage,
        dialogReplies: [{ password: passphrase }],
    });
    await unlocked.page.fetch("https://www.bahn.de/web/api/angebote/fahrplan");
    await waitFor(() => unlocked.requests.length === 1);
    const loginData = new URLSearchParams(unlocked.requests[0].data);
    assert.equal(loginData.get("email"), credentials.zugfinderEmail);
    assert.equal(loginData.get("pass"), credentials.zugfinderPassword);

    const locked = requestHarness("", "", false, {
        storage: setup.storage,
        dialogReplies: [{ password: "incorrect passphrase" }, { password: passphrase }],
    });
    await locked.page.fetch("https://www.bahn.de/web/api/angebote/fahrplan");
    await waitFor(() => locked.errors.some(args => String(args[1]).includes("Passwort falsch")));
    assert.equal(locked.requests.length, 0);
    await locked.page.fetch("https://www.bahn.de/web/api/angebote/fahrplan");
    await waitFor(() => locked.requests.length === 1);
    assert.equal(new URLSearchParams(locked.requests[0].data).get("pass"), credentials.zugfinderPassword);
});

test("reports a missing bridge and ignores messages from other origins", async () => {
    const { page, requests, errors, bridgeTimers } = requestHarness("", "", true);
    page.postMessage({
        source: "zugfinder-bahn-timetable", type: "timetable",
        data: { verbindungen: [{ verbindungsAbschnitte: [section] }] },
    }, "https://example.invalid");
    await new Promise(resolve => setTimeout(resolve, 10));
    bridgeTimers[0]();
    assert.equal(requests.length, 0);
    assert.ok(errors.some(args => String(args[0]).includes("Keine Bestätigung der Bahn-Seitenbrücke")));
});

test("logs in once and retries a limited request after the known verification", async () => {
    const { page, requests, logs, errors } = requestHarness("test+tag@example.invalid", "example+password &ä");
    await page.fetch("https://www.bahn.de/web/api/angebote/fahrplan");
    await waitFor(() => requests.length === 1);
    assert.equal(requests[0].url, "https://www.zugfinder.net/pro/login.php");
    assert.equal(requests[0].headers["Content-Type"], "application/x-www-form-urlencoded");
    const loginData = new URLSearchParams(requests[0].data);
    assert.equal(loginData.get("email"), "test+tag@example.invalid");
    assert.equal(loginData.get("pass"), "example+password &ä");
    assert.equal(loginData.get("fullpage"), "true");
    assert.equal(loginData.get("lang"), "de");
    requests[0].onload({ status: 200, responseText: "<h1>Angemeldet</h1>" });
    await waitFor(() => requests.length === 2);
    assert.equal(new URL(requests[1].url).searchParams.get("z"), "ICE_693");
    requests[1].onload({ status: 200, responseText: "Zu viele Abfragen in zu kurzer Zeit." });
    await waitFor(() => requests.length === 3);
    assert.equal(requests[2].method, "GET");
    assert.equal(requests[2].url, "https://www.zugfinder.net/pro/limitreaktivieren.php");
    requests[2].onload({
        status: 200,
        responseText: '<form><fieldset><legend>Wieviel ist F&uuml;nf plus Drei?</legend><input name="loesung"></fieldset></form>',
    });
    await waitFor(() => requests.length === 4);
    assert.equal(requests[3].method, "POST");
    assert.equal(requests[3].data.get("loesung"), "8");
    requests[3].onload({ status: 200, responseText: "<h2>Kein Bot</h2><p>Vielen Dank!</p>" });
    await waitFor(() => requests.length === 5);
    assert.equal(requests[4].url, requests[1].url);
    requests[4].onload({ status: 200, responseText: "[]" });
    await waitFor(() => requests.length === 6);
    assert.equal(new URL(requests[5].url).searchParams.get("z"), "ICE_801");
    requests[5].onload({ status: 200, responseText: "[]" });
    assert.equal(requests.filter(request => request.url.endsWith("/pro/login.php")).length, 1);
    await waitFor(() => logs.some(args => String(args[0]).includes("ICE_801, 2020-12-10: 0 Halt")));
    const output = JSON.stringify([logs, errors]);
    assert.match(output, /Bahn-Seitenbrücke bereit/);
    assert.match(output, /Bahn-Antwort erhalten: 2 Verbindung/);
    assert.match(output, /Zug erkannt: ICE_693/);
    assert.match(output, /Anfrage für ICE_693, 2020-12-10/);
    assert.doesNotMatch(output, /test\+tag@example\.invalid|example\+password/);
});

test("stops the queue rather than answering a different verification question", async () => {
    const { page, requests, errors } = requestHarness();
    await page.fetch("https://www.bahn.de/web/api/angebote/fahrplan");
    await waitFor(() => requests.length === 1);
    requests[0].onload({ status: 200, responseText: "Zu viele Abfragen in zu kurzer Zeit." });
    await waitFor(() => requests.length === 2);
    requests[1].onload({ status: 200, responseText: '<legend>Wieviel ist Zwei plus Drei?</legend><input name="loesung">' });
    await waitFor(() => errors.length >= 2);
    assert.equal(requests.length, 2);
    assert.match(String(errors[0][1]), /Sicherheitsfrage nicht erkannt/);
});

test("does not repeatedly attempt a failed login", async () => {
    const { page, requests, errors } = requestHarness("test@example.invalid", "example-password");
    await page.fetch("https://www.bahn.de/web/api/angebote/fahrplan");
    await waitFor(() => requests.length === 1);
    requests[0].onload({ status: 401, responseText: "" });
    await waitFor(() => errors.length >= 2);
    assert.equal(requests.length, 1);
    assert.match(String(errors[0][1]), /Anmeldung fehlgeschlagen/);
});

test("checks data access even when a successful HTTP login response includes a form", async () => {
    const { page, requests, logs } = requestHarness("test@example.invalid", "example-password");
    await page.fetch("https://www.bahn.de/web/api/angebote/fahrplan");
    await waitFor(() => requests.length === 1);
    requests[0].onload({ status: 200, responseText: '<input name="pass" type="password">' });
    await waitFor(() => requests.length === 2);
    assert.ok(logs.some(args => String(args[0]).includes("Anmeldung nicht bestätigt")));
    assert.ok(logs.some(args => String(args[0]).includes("Login-Antwort: HTTP 200")));
    requests[1].onload({ status: 200, responseText: "[]" });
    await waitFor(() => requests.length === 3);
    requests[2].onload({ status: 200, responseText: "[]" });
});

test("reports restricted Pro data explicitly after a login attempt", async () => {
    const { page, requests, errors } = requestHarness("test@example.invalid", "example-password");
    await page.fetch("https://www.bahn.de/web/api/angebote/fahrplan");
    await waitFor(() => requests.length === 1);
    requests[0].onload({ status: 200, responseText: '<input name="pass" type="password">' });
    await waitFor(() => requests.length === 2);
    requests[1].onload({ status: 200, responseText: '[{"arr":"proaccount"}]' });
    await waitFor(() => errors.some(args => String(args[1]).includes("Pro-Zugriff trotz Login")));
    await waitFor(() => requests.length === 3);
    requests[2].onload({ status: 200, responseText: "[]" });
});

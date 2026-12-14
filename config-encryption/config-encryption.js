// Shared encrypted configuration vault for the repository's Tampermonkey scripts.
(() => {
    "use strict";

    function create({ storageKey, title, defaultConfig, validateConfig, onSave = () => {} }) {
        if (typeof storageKey !== "string" || !storageKey ||
            typeof title !== "string" || !title ||
            typeof validateConfig !== "function" ||
            typeof onSave !== "function") {
            throw new TypeError("Ungültige Optionen für den Konfigurationstresor.");
        }

        const unlockDuration = 30 * 60 * 1000;
        let cachedKey = null;
        let cachedUntil = 0;
        let keyTimer = null;
        let unlocking = null;
        let editing = false;

        function configDialog(config, needsPassword, confirmPassword) {
            return new Promise(resolve => {
                const overlay = document.createElement("div");
                overlay.style.cssText = "position:fixed;inset:0;z-index:2147483647;background:#000a;display:flex;align-items:center;justify-content:center";
                const box = document.createElement("div");
                box.style.cssText = "background:white;color:black;padding:20px;max-width:90vw;max-height:90vh;overflow:auto;font:16px sans-serif";
                const heading = document.createElement("h2");
                heading.textContent = config ? `${title}: Konfiguration` : `${title}: Tresor entsperren`;
                box.appendChild(heading);
                const form = document.createElement("form");
                form.autocomplete = "on";
                box.appendChild(form);
                let editor;
                if (config) {
                    const info = document.createElement("p");
                    info.textContent = "Konfiguration als JSON bearbeiten. Sie wird verschlüsselt im Userscript-Manager gespeichert.";
                    form.appendChild(info);
                    editor = document.createElement("textarea");
                    editor.value = JSON.stringify(config, null, 2);
                    editor.style.cssText = "width:100%;min-width:min(70vw, 500px);height:45vh;box-sizing:border-box";
                    form.appendChild(editor);
                }
                function passwordInput(label, autocomplete, name) {
                    const wrapper = document.createElement("label");
                    wrapper.textContent = label;
                    wrapper.style.cssText = "display:block;margin:10px 0";
                    const input = document.createElement("input");
                    input.type = "password";
                    input.autocomplete = autocomplete;
                    input.name = name;
                    input.style.cssText = "display:block;width:100%;box-sizing:border-box";
                    wrapper.appendChild(input);
                    form.appendChild(wrapper);
                    return input;
                }
                const password = needsPassword
                    ? passwordInput("Tresor-Passwort", confirmPassword ? "new-password" : "current-password", "password")
                    : null;
                const confirmation = confirmPassword
                    ? passwordInput("Passwort wiederholen", "new-password", "passwordConfirmation")
                    : null;
                const error = document.createElement("p");
                error.style.color = "#a00";
                form.appendChild(error);
                const save = document.createElement("button");
                save.type = "submit";
                save.textContent = "OK";
                const cancel = document.createElement("button");
                cancel.type = "button";
                cancel.textContent = "Abbrechen";
                cancel.style.marginLeft = "10px";
                form.appendChild(save);
                form.appendChild(cancel);
                overlay.appendChild(box);
                document.documentElement.appendChild(overlay);
                cancel.addEventListener("click", () => {
                    overlay.remove();
                    resolve(null);
                });
                form.addEventListener("submit", event => {
                    event.preventDefault();
                    try {
                        if (needsPassword && !password.value) throw new Error("Bitte das Tresor-Passwort eingeben.");
                        if (confirmPassword && password.value.length < 12) {
                            throw new Error("Bitte ein Passwort mit mindestens 12 Zeichen verwenden.");
                        }
                        if (confirmPassword && password.value !== confirmation.value) {
                            throw new Error("Die Passwörter stimmen nicht überein.");
                        }
                        const value = editor ? validateConfig(JSON.parse(editor.value)) : null;
                        resolve({ config: value, password: password?.value });
                        overlay.remove();
                    } catch (reason) {
                        error.textContent = reason instanceof Error ? reason.message : String(reason);
                    }
                });
                (password || editor).focus();
            });
        }

        async function deriveKey(password, salt) {
            const material = await crypto.subtle.importKey(
                "raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveKey"],
            );
            return crypto.subtle.deriveKey(
                { name: "PBKDF2", hash: "SHA-256", salt, iterations: 600000 },
                material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"],
            );
        }

        function rememberKey(key) {
            clearTimeout(keyTimer);
            cachedKey = key;
            cachedUntil = Date.now() + unlockDuration;
            keyTimer = setTimeout(() => {
                cachedKey = null;
                cachedUntil = 0;
            }, unlockDuration);
        }

        function readVault() {
            const vault = GM_getValue(storageKey, null);
            if (vault !== null && (!vault || vault.version !== 1 || !Array.isArray(vault.salt)
                || vault.salt.length !== 16 || !Array.isArray(vault.iv) || vault.iv.length !== 12
                || !Array.isArray(vault.data) || vault.data.length < 16
                || ![...vault.salt, ...vault.iv, ...vault.data].every(value =>
                    Number.isInteger(value) && value >= 0 && value <= 255))) {
                throw new Error("Der verschlüsselte Tresor ist beschädigt oder hat ein unbekanntes Format.");
            }
            return vault;
        }

        async function decryptConfig(vault, key) {
            let plaintext;
            try {
                plaintext = await crypto.subtle.decrypt(
                    { name: "AES-GCM", iv: new Uint8Array(vault.iv) },
                    key,
                    new Uint8Array(vault.data),
                );
            } catch {
                throw new Error("Tresor konnte nicht entschlüsselt werden: Passwort falsch oder Daten beschädigt.");
            }
            return validateConfig(JSON.parse(new TextDecoder().decode(plaintext)));
        }

        async function getConfig() {
            const vault = readVault();
            if (!vault) return validateConfig(defaultConfig);
            if (cachedKey && Date.now() < cachedUntil) return decryptConfig(vault, cachedKey);
            cachedKey = null;
            if (!unlocking) {
                unlocking = (async () => {
                    const input = await configDialog(null, true, false);
                    if (!input) return null;
                    const key = await deriveKey(input.password, new Uint8Array(vault.salt));
                    const config = await decryptConfig(vault, key);
                    rememberKey(key);
                    return config;
                })().finally(() => { unlocking = null; });
            }
            return unlocking;
        }

        function report(error) {
            console.error(`[${title}]`, error);
            alert(`${title}: ${error.message}`);
        }

        async function saveConfig() {
            if (editing) return;
            editing = true;
            try {
                const vault = readVault();
                const config = await getConfig();
                if (!config) return;
                const input = await configDialog(config, !vault, !vault);
                if (!input) return;
                const value = validateConfig(input.config);
                const salt = vault ? new Uint8Array(vault.salt) : crypto.getRandomValues(new Uint8Array(16));
                const key = vault ? cachedKey : await deriveKey(input.password, salt);
                if (!key || (vault && Date.now() >= cachedUntil)) {
                    throw new Error("Der Tresor wurde gesperrt. Bitte erneut versuchen.");
                }
                const iv = crypto.getRandomValues(new Uint8Array(12));
                const data = await crypto.subtle.encrypt(
                    { name: "AES-GCM", iv },
                    key,
                    new TextEncoder().encode(JSON.stringify(value)),
                );
                if (JSON.stringify(readVault()) !== JSON.stringify(vault)) {
                    throw new Error("Der Tresor wurde in einem anderen Tab geändert. Bitte erneut versuchen.");
                }
                GM_setValue(storageKey, {
                    version: 1,
                    salt: Array.from(salt),
                    iv: Array.from(iv),
                    data: Array.from(new Uint8Array(data)),
                });
                if (!vault) rememberKey(key);
                onSave(value);
                alert(`${title}: Konfiguration verschlüsselt gespeichert. Entferne ggf. alte Klartextdaten aus dem Script.`);
            } catch (error) {
                report(error);
            } finally {
                editing = false;
            }
        }

        function registerMenuCommand() {
            GM_registerMenuCommand(`${title}: Konfiguration verschlüsselt speichern`, saveConfig);
        }

        return Object.freeze({ getConfig, registerMenuCommand });
    }

    globalThis.TiuubConfigEncryption = Object.freeze({ create });
})();

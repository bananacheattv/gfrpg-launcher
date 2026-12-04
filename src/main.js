// Aeloria Launcher — processus principal Electron
// Manifeste distant (mis à jour à chaque push du mod) → Java (Mojang) → Minecraft + NeoForge → mods → auth Microsoft → lancement
const { app, BrowserWindow, ipcMain, shell, clipboard, safeStorage } = require("electron");
const path = require("path");
const fs = require("fs");
const { Auth } = require("msmc");
const { normalizeApi, AccountClient, ensureLinked, microsoftLogin } = require("./account");
const { Game, download, valid } = require("./game");
const { createLogger } = require("./logger");
const { Presence, DEFAULT_APP_ID } = require("./discord");
// Public game version is independent of Minecraft and installer updates.
const GAME_VERSION = "0.0";

const BUNDLED = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "launcher-config.json"), "utf8"));
// (le dossier garde son nom d'origine : il contient les mondes, les mods et la connexion Microsoft des joueurs)
const ROOT = path.join(app.getPath("appData"), ".grandfantacube");        // dossier du jeu
const SETTINGS_FILE = path.join(ROOT, "launcher-settings.json");
const MANIFEST_CACHE = path.join(ROOT, "modpack-manifest.json");

// Journal : fichier launcher.log dans le dossier de données + onglet Logs ; console.* y est recopié.
const logger = createLogger(ROOT, line => send("log-line", line));
for (const level of ["log", "warn", "error"]) {
  const orig = console[level].bind(console);
  console[level] = (...a) => { try { orig(...a); } catch {} logger[level === "log" ? "info" : level](...a); };
}
logger.info(`Aeloria Launcher ${app.getVersion()} — ${process.platform} — journal : ${logger.file}`);
// Rich Presence « Dans le launcher » ; coupée pendant que le jeu tourne (le mod affiche alors classe et zone).
const presence = new Presence({ clientId: BUNDLED.discordAppId || DEFAULT_APP_ID, log: m => logger.info(m) });

let CONFIG = { ...BUNDLED, gameVersion: GAME_VERSION };
let win = null;
let manifestReady = Promise.resolve();
let settings = { ram: 4, msToken: null, playerName: null, aeloriaToken: null, aeloriaUser: null };
let launching = false;
let activeGame = null;
let updating = false, updater = null, launcherUpdate = false, launcherDownloaded = false;
let launcherCheck = Promise.resolve(), installingLauncher = false;
let updateStatus = { available: false, checking: true, busy: false, message: "Vérification des mises à jour…" };
function publishUpdates(extra = {}) {
  updateStatus = { ...updateStatus, ...extra, launcher: launcherUpdate, restart: launcherDownloaded };
  send("update-status", updateStatus);return updateStatus;
}
async function checkUpdates(refresh = true) {
  if (updating) return updateStatus;
  publishUpdates({ checking: true });
  const fresh = refresh ? await loadManifest() : true;
  try {
    const available = require("./updates").needsUpdate(ROOT, CONFIG, valid) || launcherUpdate;
    return publishUpdates({ checking: false, available, message: available ? "Une mise à jour est disponible." : fresh ? "Aeloria est à jour." : "Vérification impossible hors connexion.", offline: !fresh });
  } catch (error) {return publishUpdates({ checking: false, available: false, offline: true, message: error.message });}
}
async function updateGame() {
  if (updating || launching || activeGame) return { ok: false, message: "Ferme Minecraft avant de mettre à jour." };
  updating = true;
  publishUpdates({ busy: true, checking: false, message: "Mise à jour en cours…" });
  try {
    if (!await loadManifest()) throw new Error("Connexion au serveur de mises à jour impossible. Réessaie plus tard.");
    await syncMods((step,percent,label) => publishUpdates({busy:true,percent,message:label}));installLoadingTheme();
    const game = new Game(ROOT, ROOT, (step, percent, label) => publishUpdates({ busy: true, percent, message: label }), msg => console.log(msg));
    await game.prepare(CONFIG.minecraftVersion, CONFIG.neoforgeVersion);
    if (updater && launcherUpdate && !launcherDownloaded) await updater.downloadUpdate();
    updating = false;
    await checkUpdates(false);publishUpdates({ busy: false, percent: 100, message: launcherDownloaded ? "Launcher prêt : redémarre pour installer la mise à jour." : "Aeloria est à jour." });
    return { ok: true };
  } catch (error) {
    publishUpdates({ busy: false, checking: false, available: true, message: String(error.message || error) });
    return { ok: false, message: String(error.message || error) };
  } finally {updating = false;}
}
const primaryInstance = app.requestSingleInstanceLock();
if (!primaryInstance) app.quit();
const authManager = new Auth("select_account");

// ---------- utilitaires ----------
function loadSettings() {
  try { settings = { ...settings, ...JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8")) }; } catch {}
}
function saveSettings() {
  fs.mkdirSync(ROOT, { recursive: true });
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2));
}
function send(channel, data) { if (win && !win.isDestroyed()) win.webContents.send(channel, data); }
function progress(step, percent, label) { send("progress", { step, percent, label }); }

// ---------- manifeste du modpack (release "latest" du dépôt du mod) ----------
function applyManifest(m) {
  CONFIG = {
    ...BUNDLED,
    links: { ...BUNDLED.links, ...m.links },
    gameVersion: m.gameVersion || GAME_VERSION,
    minecraftVersion: m.minecraft || BUNDLED.minecraftVersion,
    neoforgeVersion: m.neoforge || BUNDLED.neoforgeVersion,
    serverIp: m.serverIp || BUNDLED.serverIp,
    accountApi: m.accountApi || BUNDLED.accountApi || "",
    modpackVersion: m.version,
    modpackDate: m.date,
    modpackNotes: Array.isArray(m.notes) ? m.notes : [],
    mods: (m.mods || []).map(x => ({ name: x.name || x.file, filename: x.file, url: x.url, sha1: x.sha1, sha256: x.sha256, sha512: x.sha512 }))
  };
}
async function loadManifest() {
  try {
    const res = await fetch(`${BUNDLED.manifestUrl}?t=${Date.now()}`, { redirect: "follow" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const text = await res.text();
    applyManifest(JSON.parse(text));
    fs.mkdirSync(ROOT, { recursive: true });
    fs.writeFileSync(MANIFEST_CACHE, text);
    return true;
  } catch (e) {
    console.warn("Manifeste distant indisponible :", e.message);
    try { applyManifest(JSON.parse(fs.readFileSync(MANIFEST_CACHE, "utf8"))); } catch {}
    return false;
  }
}

// ---------- mods ----------
async function syncMods(report = progress) {
  const modsDir = path.join(ROOT, "mods");
  fs.mkdirSync(modsDir, { recursive: true });
  // Manifeste local : fichiers gérés par le launcher → les anciens sont supprimés,
  // les mods ajoutés à la main sont conservés.
  const manifestFile = path.join(modsDir, ".aeloria-manifest.json");
  const legacyManifest = path.join(modsDir, ".gfrpg-manifest.json");
  let managed = {};
  try { managed = JSON.parse(fs.readFileSync(fs.existsSync(manifestFile) ? manifestFile : legacyManifest, "utf8")); } catch {}
  const wanted = new Set(CONFIG.mods.map(m => m.filename));
  for (const old of Object.keys(managed)) {
    if (!wanted.has(old) && !old.includes("/") && !old.includes("\\")) {
      fs.rmSync(path.join(modsDir, old), { force: true });
      delete managed[old];
    }
  }
  for (const mod of CONFIG.mods) {
    if (!mod.filename || mod.filename.includes("/") || mod.filename.includes("\\")) continue;
    const dest = path.join(modsDir, mod.filename);
    const [algo, hash] = mod.sha512 ? ["sha512", mod.sha512] : mod.sha256 ? ["sha256", mod.sha256] : ["sha1", mod.sha1];
    if (!(hash ? valid(dest, algo, hash) : fs.existsSync(dest) && managed[mod.filename] === mod.url)) {
      report("mods", 0, `Téléchargement de ${mod.name}…`);
      await download(mod.url, dest, algo, hash, (d, t) => t && report("mods", Math.round((d / t) * 100), `${mod.name} — ${(d / 1048576).toFixed(1)} / ${(t / 1048576).toFixed(1)} Mo`));
    }
    managed[mod.filename] = mod.url;
  }
  fs.writeFileSync(manifestFile, JSON.stringify(managed, null, 2));
  if(fs.existsSync(legacyManifest))fs.rmSync(legacyManifest);
}

// ---------- auth Microsoft ----------
async function restoreSession() {
  if (!settings.msToken) return null;
  try {
    const xbox = await authManager.refresh(settings.msToken);
    const mc = await xbox.getMinecraft();
    settings.msToken = xbox.save();
    settings.playerName = mc.profile?.name || settings.playerName;
    saveSettings();
    return mc;
  } catch { return null; }
}
async function interactiveLogin() {
  const xbox = await authManager.launch("electron");
  const mc = await xbox.getMinecraft();
  settings.msToken = xbox.save();
  settings.playerName = mc.profile?.name || null;
  saveSettings();
  return mc;
}

// ---------- compte Aéloria (créé sur le site) ----------
// Actif seulement si launcher-config.json (ou le manifeste) donne « accountApi » ; sinon le launcher garde son ancien fonctionnement.
function accountClient() {
  const base = normalizeApi(CONFIG.accountApi);
  return base ? new AccountClient(base, { fetchImpl: (...args) => fetch(...args) }) : null;
}
// Jeton de session chiffré par Windows (DPAPI) quand c'est possible.
function sealToken(token) {
  try { if (safeStorage && safeStorage.isEncryptionAvailable()) return "enc:" + safeStorage.encryptString(token).toString("base64"); } catch {}
  return token;
}
function openToken(stored) {
  if (typeof stored !== "string" || !stored) return null;
  if (!stored.startsWith("enc:")) return stored;
  try { return safeStorage.decryptString(Buffer.from(stored.slice(4), "base64")); } catch { return null; }
}
const accountSummary = account => ({ username: account.username, minecraft: account.minecraft ? account.minecraft.name : null });
function saveAccount(token, account) {
  settings.aeloriaToken = token ? sealToken(token) : null;
  settings.aeloriaUser = token && account ? accountSummary(account) : null;
  saveSettings();
}
function mcIdentity(mc) {
  const auth = mc.mclc();
  return { accessToken: auth.access_token, uuid: auth.uuid, name: auth.name };
}
function signupUrl() {
  const links = CONFIG.links || {};
  if (/^https:\/\//i.test(links.account || "")) return links.account;
  return /^https:\/\//i.test(links.website || "") ? links.website.replace(/\/+$/, "") + "/compte.html#inscription" : "";
}
// Le back-end dit si la connexion Microsoft est activée (gardé 10 minutes).
let microsoftCheck = { base: null, at: 0, value: false };
async function microsoftAvailable(client) {
  if (microsoftCheck.base === client.base && Date.now() - microsoftCheck.at < 600000) return microsoftCheck.value;
  const value = await client.health().then(h => h.microsoft === true, () => false);
  microsoftCheck = { base: client.base, at: Date.now(), value };
  return value;
}
async function accountStatus(refresh = true) {
  const client = accountClient();
  const base = { enabled: !!client, signupUrl: signupUrl() };
  if (!client) return base;
  base.microsoft = await microsoftAvailable(client);
  const token = openToken(settings.aeloriaToken);
  if (!token) return { ...base, loggedIn: false };
  const cached = { ...(settings.aeloriaUser || {}) };
  if (!refresh) return { ...base, loggedIn: true, ...cached };
  try {
    const data = await client.me(token);
    settings.aeloriaUser = accountSummary(data.account);saveSettings();
    return { ...base, loggedIn: true, ...settings.aeloriaUser, credits: data.credits };
  } catch (error) {
    if (error.status === 401) { saveAccount(null); return { ...base, loggedIn: false, message: error.message }; }
    return { ...base, loggedIn: true, offline: true, ...cached, message: error.message };
  }
}

// ---------- écran de chargement de NeoForge aux couleurs d'Aeloria ----------
// NeoForge lit config/fml/theme-default.json avant de charger les mods : le launcher le dépose à chaque lancement (le mod fait pareil).
// Un thème personnalisé sans la marque "_aeloria" n'est jamais remplacé.
function installLoadingTheme() {
  try {
    const src = path.join(__dirname, "theme");
    const dir = path.join(ROOT, "config", "fml");
    const current = path.join(dir, "theme-default.json");
    if (fs.existsSync(current) && !fs.readFileSync(current, "utf8").includes('"_aeloria"')) return;
    fs.mkdirSync(dir, { recursive: true });
    for (const f of fs.readdirSync(src)) fs.copyFileSync(path.join(src, f), path.join(dir, f));
  } catch (e) { console.log("Thème de chargement non installé : " + e.message); }
}

// A one-shot launch request survives the silent installer, but never retries the same version.
function consumePlayAfterUpdate() {
  const pending=settings.playAfterUpdate;
  if(!pending)return false;
  delete settings.playAfterUpdate;saveSettings();
  return pending.fromVersion!==app.getVersion()&&pending.expiresAt>Date.now();
}
async function updateLauncherBeforePlay() {
  await launcherCheck;
  if(!updater)return false;
  progress("launcher",0,"Vérification du launcher…");
  try { await updater.checkForUpdates(); }
  catch(error) { if(launcherUpdate&&!launcherDownloaded)throw error; }
  if(!launcherUpdate&&!launcherDownloaded)return false;
  updating=true;
  publishUpdates({busy:true,checking:false,message:"Mise à jour automatique du launcher…"});
  if(!launcherDownloaded)await updater.downloadUpdate();
  if(!launcherDownloaded)throw new Error("Le téléchargement du launcher n’est pas terminé. Réessaie Jouer.");
  settings.playAfterUpdate={fromVersion:app.getVersion(),expiresAt:Date.now()+15*60*1000};saveSettings();
  progress("launcher",100,"Redémarrage du launcher puis lancement de Minecraft…");
  installingLauncher=true;updater.quitAndInstall(true,true);
  return true;
}

// ---------- lancement ----------
async function play(solo = false) {
  if (installingLauncher) return;
  if (updating) {send("error", "Mise à jour en cours. Attends sa fin avant de lancer Minecraft.");return;}
  if (launching || activeGame) {
    send("error", "Minecraft est déjà lancé ou en cours de préparation. Ferme le jeu avant de le relancer.");
    send("state", { playing: true, playerName: settings.playerName });
    return;
  }
  launching = true; // set synchronously, before authentication or any download
  try {
    send("state", { playing: true });
    if(await updateLauncherBeforePlay())return;
    // Serveur : compte Aéloria obligatoire quand les comptes sont activés (le solo reste libre).
    const accounts = solo ? null : accountClient();
    const accountToken = accounts && openToken(settings.aeloriaToken);
    if (accounts && !accountToken) { send("account", await accountStatus(false)); throw new Error("Connecte-toi d’abord à ton compte Aéloria (page Compte)."); }
    let mc = await restoreSession();
    if (!mc) {
      progress("auth", 0, "Connexion Microsoft…");
      mc = await interactiveLogin();
    }
    send("state", { playing: true, playerName: settings.playerName });
    if (accounts) {
      // Première partie : le personnage Microsoft est lié au compte Aéloria (preuve Mojang) ; ensuite il doit rester le même.
      progress("auth", 0, "Vérification du compte Aéloria…");
      try {
        const data = await ensureLinked(accounts, accountToken, mcIdentity(mc));
        settings.aeloriaUser = accountSummary(data.account);saveSettings();
        send("account", await accountStatus(false));
      } catch (error) {
        if (error.status === 401) { saveAccount(null); send("account", await accountStatus(false)); }
        throw error;
      }
    }

    await loadManifest();
    await syncMods();
    installLoadingTheme();
    const game = new Game(ROOT, ROOT, progress, msg => console.log(msg));
    progress("launch", 0, "Préparation de Minecraft " + CONFIG.minecraftVersion + "…");
    await game.prepare(CONFIG.minecraftVersion, CONFIG.neoforgeVersion);

    const auth = mc.mclc();
    const acc = { name: auth.name, uuid: auth.uuid, token: auth.access_token, xuid: auth.meta?.xuid, type: "msa" };
    // Solo : monde local « Aeloria Solo » (ouvert directement s'il existe, sinon menu du mod), sans connexion au serveur.
    const soloWorld = solo && fs.existsSync(path.join(ROOT, "saves", "Aeloria Solo")) ? "Aeloria Solo" : null;
    const server = solo ? null : CONFIG.autoConnect && CONFIG.serverIp && !CONFIG.serverIp.startsWith("A_REMPLACER") ? CONFIG.serverIp : null;
    presence.setActive(false);
    const p = game.launch(acc, [`-Xmx${settings.ram}G`, `-Daeloria.server=${CONFIG.serverIp || "192.168.0.249:25565"}`, ...(solo ? ["-Daeloria.solo=true"] : [])], server, soloWorld);
    activeGame = p;
    p.stdout.on("data", d => { try { process.stdout.write("[mc] " + d); logger.info("[mc] " + String(d).trimEnd()); } catch {} });
    p.stderr.on("data", d => { try { process.stdout.write("[mc] " + d); logger.info("[mc] " + String(d).trimEnd()); } catch {} });
    p.on("error", e => {
      if (activeGame === p) activeGame = null;
      presence.setActive(true);
      send("state", { playing: false, playerName: settings.playerName });
      send("error", "Lancement impossible : " + e.message);
    });
    p.on("close", () => {
      if (activeGame === p) activeGame = null;
      presence.setActive(true);
      send("state", { playing: false, playerName: settings.playerName });
      progress("idle", 0, "");
    });
    progress("launch", 100, "Jeu lancé ! Bon jeu sur Aeloria.");
    setTimeout(() => { if (win) win.minimize(); }, 3000);
  } catch (err) {
    installingLauncher=false;updating=false;
    if(!activeGame)presence.setActive(true);
    if(settings.playAfterUpdate){delete settings.playAfterUpdate;try{saveSettings();}catch{}}
    publishUpdates({busy:false,checking:false});
    console.error(err);
    send("state", { playing: false, playerName: settings.playerName });
    send("error", String(err.message || err));
  } finally {
    if(!installingLauncher)updating=false;
    launching = false;
  }
}

// ---------- fenêtre & IPC ----------
function createWindow() {
  win = new BrowserWindow({
    width: 1100, height: 690, minWidth: 920, minHeight: 600,
    frame: false,                                        // barre de titre dessinée par l'interface (reduire / agrandir / fermer)
    autoHideMenuBar: true,
    backgroundColor: "#0a0810",
    icon: path.join(__dirname, "renderer", "assets", "aeloria_emblem.png"),
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true }
  });
  win.loadFile(path.join(__dirname, "renderer", "index.html"));
}

app.whenReady().then(async () => {
  if (!primaryInstance) return;
  loadSettings();
  manifestReady = loadManifest();
  createWindow();
  presence.start();
  // Mise à jour auto du launcher (GitHub Releases) — silencieux en dev
  if (app.isPackaged) {
    try {
      const { autoUpdater } = require("electron-updater");updater = autoUpdater;
      updater.autoDownload = false;
      updater.on("update-available", () => { launcherUpdate = true;publishUpdates({ available: true, message: "Mise à jour du launcher disponible." }); });
      updater.on("download-progress", info => publishUpdates({ busy: true, percent: info.percent, message: "Téléchargement du launcher… " + Math.round(info.percent) + " %" }));
      updater.on("update-downloaded", () => { launcherDownloaded = true;publishUpdates({ busy: false, available: true, message: "Redémarre le launcher pour installer sa mise à jour." }); });
      launcherCheck=updater.checkForUpdates().catch(() => {});
    } catch {}
  }
  const mc = await restoreSession();
  send("state", { playing: launching || !!activeGame, playerName: settings.playerName, loggedIn: !!mc });
  if(consumePlayAfterUpdate()) {
    if(win.webContents.isLoading())win.webContents.once("did-finish-load",()=>play());
    else play();
  }
});
app.on("second-instance", () => {
  if (win && !win.isDestroyed()) { if (win.isMinimized()) win.restore(); win.focus(); }
});
app.on("window-all-closed", () => app.quit());
app.on("before-quit", () => presence.stop());

ipcMain.handle("get-config", async () => { await manifestReady; return { ...CONFIG, launcherVersion: app.getVersion() }; });
ipcMain.handle("get-update-status", async () => { await manifestReady;return checkUpdates(); });
ipcMain.handle("update-game", () => updateGame());
ipcMain.handle("install-launcher-update", () => { if (updater && launcherDownloaded && !activeGame && !launching && !updating) {updater.quitAndInstall(true, true);return true;}return false; });
ipcMain.handle("get-settings", () => ({ ram: settings.ram, playerName: settings.playerName, loggedIn: !!settings.msToken }));
ipcMain.handle("set-ram", (_e, ram) => { settings.ram = Math.min(16, Math.max(2, Number(ram) || 4)); saveSettings(); return settings.ram; });
ipcMain.handle("login", async () => {
  const mc = await interactiveLogin();
  return { playerName: settings.playerName };
});
ipcMain.handle("logout", () => { settings.msToken = null; settings.playerName = null; saveSettings(); return true; });
ipcMain.handle("account-status", async () => { await manifestReady; return accountStatus(); });
ipcMain.handle("account-login", async (_e, login, password) => {
  const client = accountClient();
  if (!client) return { ok: false, message: "Les comptes Aéloria ne sont pas encore ouverts." };
  try {
    const data = await client.login(String(login || "").trim().slice(0, 254), String(password || "").slice(0, 128));
    saveAccount(data.token, data.account);
    return { ok: true, status: await accountStatus() };
  } catch (error) { return { ok: false, message: error.message }; }
});
// Connexion (ou inscription) avec Microsoft dans le navigateur ; le launcher attend puis récupère la session.
let cancelMicrosoft = null;
ipcMain.handle("account-microsoft", async () => {
  const client = accountClient();
  if (!client) return { ok: false, message: "Les comptes Aéloria ne sont pas encore ouverts." };
  if (cancelMicrosoft) return { ok: false, message: "Connexion Microsoft déjà en cours dans ton navigateur." };
  let cancelled = false;
  cancelMicrosoft = () => { cancelled = true; };
  try {
    const data = await microsoftLogin(client, { open: url => shell.openExternal(url), isCancelled: () => cancelled });
    saveAccount(data.token, data.account);
    if (win && !win.isDestroyed()) { if (win.isMinimized()) win.restore(); win.focus(); }
    return { ok: true, status: await accountStatus() };
  } catch (error) {
    return { ok: false, cancelled: !!error.cancelled, message: error.message };
  } finally {
    cancelMicrosoft = null;
  }
});
ipcMain.handle("account-microsoft-cancel", () => { if (cancelMicrosoft) cancelMicrosoft(); return true; });
ipcMain.handle("account-logout", async () => {
  const client = accountClient(), token = openToken(settings.aeloriaToken);
  saveAccount(null);
  if (client && token) client.logout(token).catch(() => {});
  return accountStatus(false);
});
// Mot de passe oublié : la connexion Microsoft prouve qu'on possède le personnage lié au compte.
ipcMain.handle("account-reset", async (_e, newPassword) => {
  const client = accountClient();
  if (!client) return { ok: false, message: "Les comptes Aéloria ne sont pas encore ouverts." };
  if (launching || activeGame) return { ok: false, message: "Ferme Minecraft avant de changer le mot de passe." };
  try {
    let mc = await restoreSession();
    if (!mc) mc = await interactiveLogin();
    send("state", { playing: false, playerName: settings.playerName });
    const data = await client.resetPassword(mcIdentity(mc), String(newPassword || "").slice(0, 128));
    saveAccount(data.token, data.account);
    return { ok: true, status: await accountStatus() };
  } catch (error) { return { ok: false, message: error && error.message ? error.message : "Connexion Microsoft annulée." }; }
});
ipcMain.handle("play", (_e, solo) => { play(solo === true); return true; });
ipcMain.handle("open-link", (_e, url) => {
  if (typeof url === "string" && /^https?:\/\//i.test(url)) shell.openExternal(url);          // jamais autre chose qu'un lien web
});
ipcMain.handle("install-shaders",async()=>{
  if(updating||launching||activeGame)return{ok:false,message:"Ferme Minecraft avant d’installer les shaders."};
  updating=true;publishUpdates({busy:true,message:"Installation du support des shaders…"});
  try{await manifestReady;await require("./graphics").installGraphics(ROOT,CONFIG.minecraftVersion);return{ok:true,message:"Support installé. Choisis ton pack dans Options → Graphismes → Shaders."};}
  catch(e){return{ok:false,message:e.message};}finally{updating=false;publishUpdates({busy:false});}
});
ipcMain.handle("open-shaders-folder",()=>{const folder=path.join(ROOT,"shaderpacks");fs.mkdirSync(folder,{recursive:true});return shell.openPath(folder);});
ipcMain.handle("get-logs", () => ({ text: logger.text(), file: logger.file }));
ipcMain.handle("copy-logs", () => { clipboard.writeText(logger.text()); return true; });
ipcMain.handle("open-logs-folder", () => shell.openPath(logger.dir));
ipcMain.handle("open-folder", () => { fs.mkdirSync(ROOT, { recursive: true }); return shell.openPath(ROOT); });
ipcMain.handle("win-minimize", () => { if (win) win.minimize(); });
ipcMain.handle("win-maximize", () => { if (win) (win.isMaximized() ? win.unmaximize() : win.maximize()); });
ipcMain.handle("win-close", () => { if (win) win.close(); });
ipcMain.handle("server-status", async () => {
  const addr = CONFIG.serverIp;
  if (!addr || addr.startsWith("A_REMPLACER")) return { online: false };
  const [host, port] = addr.split(":");
  return pingServer(host, Number(port) || 25565);
});

// ---------- etat du serveur (Server List Ping de Minecraft) : joueurs en ligne ----------
function pingServer(host, port, timeoutMs = 3500) {
  const net = require("net");
  const varint = n => { const out = []; do { let t = n & 0x7f; n >>>= 7; if (n) t |= 0x80; out.push(t); } while (n); return Buffer.from(out); };
  const packet = body => Buffer.concat([varint(body.length), body]);
  return new Promise(resolve => {
    let done = false, buf = Buffer.alloc(0);
    const finish = r => { if (done) return; done = true; try { sock.destroy(); } catch {} resolve(r); };
    const sock = net.createConnection({ host, port });
    sock.setTimeout(timeoutMs, () => finish({ online: false }));
    sock.on("error", () => finish({ online: false }));
    sock.on("connect", () => {
      const h = Buffer.from(host, "utf8");
      const port2 = Buffer.alloc(2); port2.writeUInt16BE(port);
      sock.write(packet(Buffer.concat([varint(0), varint(767), varint(h.length), h, port2, varint(1)])));
      sock.write(packet(varint(0)));
    });
    sock.on("data", d => {
      buf = Buffer.concat([buf, d]);
      try {
        let i = 0, len = 0, shift = 0, b;
        do { b = buf[i++]; if (b === undefined) return; len |= (b & 0x7f) << shift; shift += 7; } while (b & 0x80);
        if (buf.length < i + len) return;
        let j = i; do { b = buf[j++]; } while (b & 0x80);                 // identifiant du paquet
        let slen = 0; shift = 0; do { b = buf[j++]; slen |= (b & 0x7f) << shift; shift += 7; } while (b & 0x80);
        const json = JSON.parse(buf.slice(j, j + slen).toString("utf8"));
        finish({ online: true, players: json.players?.online ?? 0, max: json.players?.max ?? 0 });
      } catch { finish({ online: false }); }
    });
  });
}

const { app, BrowserWindow, Menu, Tray, nativeImage, globalShortcut, session, dialog, shell, ipcMain, nativeTheme, desktopCapturer, clipboard, Notification, net, systemPreferences, powerSaveBlocker, powerMonitor, screen } = require('electron');

const path = require('path');
const fs = require('fs');
const os = require('os');
const pkg = require('./package.json');

const IS_MAC = process.platform === 'darwin';
const IS_WIN = process.platform === 'win32';
const IS_LINUX = process.platform === 'linux';
// Electron runs natively on Wayland by default, where screen capture and
// global shortcuts go through xdg-desktop-portal rather than the app.
const IS_WAYLAND = IS_LINUX && process.env.XDG_SESSION_TYPE === 'wayland';

const MEET_URL = 'https://meet.google.com/';
// Meet moved meetings under /meet/ (meet.google.com/meet/abc-defg-hij) in
// late 2026; the bare form still appears in invites and old links.
const MEETING_CODE_RE = /^\/(?:meet\/)?([a-z]{3}-[a-z]{4}-[a-z]{3})(\/|$)/;
// Report the real OS so Meet shows the right shortcut hints (⌘ vs Ctrl).
const UA_PLATFORM = IS_MAC
  ? 'Macintosh; Intel Mac OS X 10_15_7'
  : IS_WIN ? 'Windows NT 10.0; Win64; x64' : 'X11; Linux x86_64';
const USER_AGENT =
  `Mozilla/5.0 (${UA_PLATFORM}) AppleWebKit/537.36 ` +
  '(KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36';

const BUNDLED_CONFIG = path.join(__dirname, 'config.json');
// Default config location: ~/.config/meetloaf/ (or $XDG_CONFIG_HOME) so
// dotfiles managers can pick it up. The user can override this via Settings;
// the override path is stored in a pointer file inside Electron's userData
// dir (which doesn't move). Browser session/cache always stays in userData.
const DEFAULT_CONFIG_DIR = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'meetloaf');
const DEFAULT_CONFIG_PATH = path.join(DEFAULT_CONFIG_DIR, 'config.json');
// On Linux Electron's userData is ~/.config/<name> — the very folder above —
// so cookies and caches would land in the dotfiles dir. Give the browser
// state its own folder, named as on macOS/Windows. Must run before anything
// reads userData.
if (IS_LINUX) app.setPath('userData', path.join(app.getPath('appData'), 'MeetLoaf'));
const POINTER_FILE = path.join(app.getPath('userData'), 'config-path.txt');
// Legacy: pre-XDG-relocation config used to live alongside Electron's
// userData. We migrate on first launch so existing settings aren't lost.
const LEGACY_CONFIG = path.join(app.getPath('userData'), 'config.json');

let USER_CONFIG;
let CONFIG_DIR;

function readPointer() {
  try {
    if (fs.existsSync(POINTER_FILE)) {
      const p = fs.readFileSync(POINTER_FILE, 'utf8').trim();
      if (p) return p;
    }
  } catch (err) {
    console.warn('Could not read config-path pointer:', err.message);
  }
  return null;
}

function writePointer(p) {
  try {
    fs.mkdirSync(path.dirname(POINTER_FILE), { recursive: true });
    fs.writeFileSync(POINTER_FILE, p, 'utf8');
  } catch (err) {
    console.error('Could not write config-path pointer:', err.message);
  }
}

function resolveConfigPath() {
  const pointed = readPointer();
  USER_CONFIG = pointed || DEFAULT_CONFIG_PATH;
  CONFIG_DIR = path.dirname(USER_CONFIG);
}
resolveConfigPath();

// Read once at startup; injected into every Meet page on dom-ready.
const MEET_INJECTION = fs.readFileSync(path.join(__dirname, 'main-inject.js'), 'utf8');
const WAYLAND_SHARE_INJECTION = IS_WAYLAND
  ? fs.readFileSync(path.join(__dirname, 'wayland-share-inject.js'), 'utf8')
  : '';

let mainWindow = null;
let settingsWindow = null;
let welcomeWindow = null;
let tray = null;
let inMeeting = false;
// A meet:// deep link can arrive before the main window exists (cold start,
// where the OS launches us with the URL) or after the app was relaunched.
// We stash the resolved target here so createWindow() opens it as the initial
// page instead of the Meet home page.
let pendingDeepLink = null;
let config = { shortcuts: {}, window: { width: 1200, height: 800 }, screens: {}, homeAssistant: {} };

// Built-in shortcut defaults. Seeded into every loaded config so that keys
// absent from an existing config.json (e.g. after an upgrade) still get their
// intended binding. `leave` defaults to Cmd+W (Ctrl+W on Windows/Linux) and is intentionally NOT global:
// a global Cmd+W would hijack window-close in every app. Local-only means it
// only leaves the meeting while MeetLoaf is focused — matching the muscle
// memory of "Cmd+W closes the thing in front of me".
const DEFAULT_SHORTCUTS = {
  mute: { accelerator: '', global: true },
  camera: { accelerator: '', global: true },
  hand: { accelerator: '', global: true },
  toggleWindow: { accelerator: '', global: true },
  newMeeting: { accelerator: '', global: true },
  presentation: { accelerator: '', global: true },
  presentTab: { accelerator: '', global: true },
  share: { accelerator: '', global: true },
  leave: { accelerator: 'CmdOrCtrl+W', global: false }
};

// Accelerators are stored as typed (and configs written on a Mac say "Cmd"),
// but Electron ignores Cmd outside macOS. Canonicalise to the modifiers this
// platform actually has, in the same fixed order accelFromInput() produces,
// so "Cmd+W" from a synced dotfile still means Ctrl+W on Windows/Linux.
const MODIFIER_ORDER = ['Cmd', 'Super', 'Ctrl', 'Alt', 'Shift'];
const MODIFIER_ALIASES = {
  Cmd: IS_MAC ? 'Cmd' : 'Ctrl', Command: IS_MAC ? 'Cmd' : 'Ctrl',
  CmdOrCtrl: IS_MAC ? 'Cmd' : 'Ctrl', CommandOrControl: IS_MAC ? 'Cmd' : 'Ctrl',
  Super: IS_MAC ? 'Cmd' : 'Super', Meta: IS_MAC ? 'Cmd' : 'Super',
  Ctrl: 'Ctrl', Control: 'Ctrl',
  Alt: 'Alt', Option: 'Alt', AltGr: 'Alt',
  Shift: 'Shift'
};

// Punctuation keys saved by earlier versions, which wrote DOM event.code names
// that Electron rejects. Translated on the way in so an existing binding starts
// working on upgrade rather than staying silently dead.
const LEGACY_KEY_TOKENS = {
  Backquote: '`', Minus: '-', Equal: '=',
  BracketLeft: '[', BracketRight: ']',
  Backslash: '\\', Semicolon: ';', Quote: "'",
  Comma: ',', Period: '.', Slash: '/'
};

function normalizeAccelerator(accel) {
  if (!accel) return '';
  const mods = new Set();
  let key = null;
  for (const part of accel.split('+')) {
    const mod = MODIFIER_ALIASES[part];
    if (mod) mods.add(mod);
    else key = part;
  }
  if (!key) return '';
  key = LEGACY_KEY_TOKENS[key] || key;
  return [...MODIFIER_ORDER.filter((m) => mods.has(m)), key].join('+');
}

// Window preferences. `popOutPresentation` and `presentBrowserTab` default
// on — only an explicit false disables them — so they appear for existing
// configs too.
const WINDOW_DEFAULTS = {
  width: 1200,
  height: 800,
  alwaysOnTop: false,
  popOutPresentation: true,
  presentBrowserTab: true,
  // macOS only: run as a menu-bar app with no Dock icon. Ignored elsewhere.
  hideDock: false,
  // Darken Meet's home page and pre-join screen while the OS is in dark mode.
  meetDarkTheme: true,
  // Open the Meet window in full screen rather than at width × height. The
  // size still applies once it leaves full screen.
  startFullScreen: false
};

function normalizeWindow(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = { ...WINDOW_DEFAULTS };
  if (Number.isFinite(src.width) && src.width > 0) out.width = Math.round(src.width);
  if (Number.isFinite(src.height) && src.height > 0) out.height = Math.round(src.height);
  out.alwaysOnTop = src.alwaysOnTop === true;
  out.popOutPresentation = src.popOutPresentation !== false;
  out.presentBrowserTab = src.presentBrowserTab !== false;
  out.hideDock = src.hideDock === true;
  out.meetDarkTheme = src.meetDarkTheme !== false;
  out.startFullScreen = src.startFullScreen === true;
  return out;
}

// Which display each window opens on, for people with more than one. A
// screen is stored as { label, id } — the label is what the OS calls the
// monitor ("LG ULTRAFINE"), the id is Electron's display id. Both are kept
// because neither is reliable alone: ids change across reboots on Windows,
// and two identical monitors share a label. null means "wherever the OS
// puts it", which is what happened before this setting existed, so an
// upgraded config changes nothing.
const PRESENTATION_SIZES = ['default', 'fill', 'custom'];
const SCREENS_DEFAULTS = {
  mainWindow: null,
  presentationWindow: null,
  // 'default' leaves Meet's own size alone, 'fill' maximizes the window on
  // its screen, 'custom' uses presentationWidth × presentationHeight.
  presentationSize: 'default',
  presentationWidth: 1280,
  presentationHeight: 800
};

function normalizeScreenRef(raw) {
  // A bare string is a label, for hand-edited configs.
  if (typeof raw === 'string') return raw.trim() ? { label: raw.trim(), id: null } : null;
  if (!raw || typeof raw !== 'object') return null;
  const label = typeof raw.label === 'string' ? raw.label.trim() : '';
  const id = Number.isFinite(raw.id) ? raw.id : null;
  if (!label && id === null) return null;
  return { label, id };
}

function normalizeScreens(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = { ...SCREENS_DEFAULTS };
  out.mainWindow = normalizeScreenRef(src.mainWindow);
  out.presentationWindow = normalizeScreenRef(src.presentationWindow);
  if (PRESENTATION_SIZES.includes(src.presentationSize)) out.presentationSize = src.presentationSize;
  if (Number.isFinite(src.presentationWidth) && src.presentationWidth > 0) out.presentationWidth = Math.round(src.presentationWidth);
  if (Number.isFinite(src.presentationHeight) && src.presentationHeight > 0) out.presentationHeight = Math.round(src.presentationHeight);
  return out;
}

// Shortcuts used to be stored as bare accelerator strings; now each is
// { accelerator, global } so users can opt out of OS-global registration
// per shortcut. Older configs are upgraded transparently — pre-existing
// shortcuts default to global:true, which is the previous behavior. Missing
// keys fall back to DEFAULT_SHORTCUTS so new bindings appear on upgrade.
function normalizeShortcuts(raw) {
  const out = {};
  for (const [key, value] of Object.entries(DEFAULT_SHORTCUTS)) {
    out[key] = { ...value };
  }
  for (const [key, value] of Object.entries(raw || {})) {
    if (value && typeof value === 'object') {
      out[key] = {
        accelerator: typeof value.accelerator === 'string' ? value.accelerator : '',
        global: value.global !== false
      };
    } else {
      out[key] = { accelerator: typeof value === 'string' ? value : '', global: true };
    }
  }
  return out;
}

// Home Assistant integration defaults. Disabled until the user fills in a
// target, so an upgraded config never starts firing requests on its own.
//
// `mode: 'webhook'` is the default because it needs no credential: the
// webhook ID is the whole secret, it only grants "trigger this one
// automation", and it's revocable from HA. That matters here because
// config.json is deliberately stored under ~/.config/meetloaf so dotfile
// managers can track it — a long-lived access token in a file people commit
// is a much worse trade. `mode: 'service'` exists for people who'd rather
// call automation.trigger on an existing entity; it needs the token.
const HA_DEFAULTS = {
  enabled: false,
  mode: 'webhook',
  // 'lobby'     fire "join" as soon as the pre-join screen appears. Default,
  //             because these automations are preparation — camera, lights,
  //             mic — and they have to have run before you configure devices.
  // 'connected' fire only once actually admitted and connected.
  joinOn: 'lobby',
  baseUrl: '',
  token: '',
  join: '',
  leave: ''
};

function normalizeHomeAssistant(raw) {
  const out = { ...HA_DEFAULTS };
  const src = raw && typeof raw === 'object' ? raw : {};
  for (const key of ['baseUrl', 'token', 'join', 'leave']) {
    if (typeof src[key] === 'string') out[key] = src[key].trim();
  }
  out.mode = src.mode === 'service' ? 'service' : 'webhook';
  out.joinOn = src.joinOn === 'connected' ? 'connected' : 'lobby';
  out.enabled = src.enabled === true;
  // Trailing slashes would produce //api/webhook/... which HA rejects.
  out.baseUrl = out.baseUrl.replace(/\/+$/, '');
  return out;
}

function loadConfig() {
  try {
    // If a custom path was set but the file's gone (deleted folder, etc.),
    // fall back to the default rather than silently failing.
    if (USER_CONFIG !== DEFAULT_CONFIG_PATH && !fs.existsSync(USER_CONFIG)) {
      console.warn(`Configured path ${USER_CONFIG} missing, reverting to default`);
      USER_CONFIG = DEFAULT_CONFIG_PATH;
      CONFIG_DIR = path.dirname(USER_CONFIG);
      writePointer(USER_CONFIG);
    }

    fs.mkdirSync(CONFIG_DIR, { recursive: true });
    // One-time migration from the old userData location. Existing users
    // already know the app, so we mark welcomeSeen=true on the migrated
    // copy so they don't see the onboarding tour.
    if (!fs.existsSync(USER_CONFIG) && fs.existsSync(LEGACY_CONFIG)) {
      const legacy = JSON.parse(fs.readFileSync(LEGACY_CONFIG, 'utf8'));
      legacy.welcomeSeen = true;
      fs.writeFileSync(USER_CONFIG, JSON.stringify(legacy, null, 2) + '\n');
      console.log(`Migrated config from ${LEGACY_CONFIG} to ${USER_CONFIG}`);
    }
    if (!fs.existsSync(USER_CONFIG)) {
      fs.copyFileSync(BUNDLED_CONFIG, USER_CONFIG);
    }
    const parsed = JSON.parse(fs.readFileSync(USER_CONFIG, 'utf8'));
    config = {
      ...config,
      ...parsed,
      window: normalizeWindow(parsed.window),
      screens: normalizeScreens(parsed.screens),
      shortcuts: normalizeShortcuts(parsed.shortcuts),
      homeAssistant: normalizeHomeAssistant(parsed.homeAssistant)
    };
  } catch (err) {
    console.error('Config load failed, using defaults:', err.message);
  }
}

function saveConfig(next) {
  try {
    const screensBefore = JSON.stringify(normalizeScreens(config.screens));
    fs.mkdirSync(path.dirname(USER_CONFIG), { recursive: true });
    fs.writeFileSync(USER_CONFIG, JSON.stringify(next, null, 2) + '\n', 'utf8');
    config = {
      ...config,
      ...next,
      window: normalizeWindow(next.window),
      screens: normalizeScreens(next.screens),
      shortcuts: normalizeShortcuts(next.shortcuts),
      homeAssistant: normalizeHomeAssistant(next.homeAssistant)
    };
    applyWindowPrefs();
    applyDockPrefs();
    applyMeetTheme();
    // Only when the Screens settings changed: saving anything else mustn't
    // pull back a window the user dragged to another screen.
    if (JSON.stringify(config.screens) !== screensBefore) applyScreenPrefs();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// macOS Dock icon. Hidden, MeetLoaf becomes an accessory app: menu-bar icon
// and global shortcuts only, no Dock tile and no app menu bar. Cached like
// AOT below — dock.hide()/show() flip the activation policy, which is not
// something to do on every settings save.
let lastAppliedDockHidden = null;

function applyDockPrefs() {
  if (!IS_MAC || !app.dock) return;
  // Without a tray there'd be no way back to a hidden window once the Dock
  // is gone too, so the Dock stays until the tray icon exists.
  const hide = !!config.window?.hideDock && !!tray;
  if (hide === lastAppliedDockHidden) return;
  lastAppliedDockHidden = hide;
  // Hiding the Dock pulls key status away from whichever of our windows had
  // it (typically Settings, where the toggle lives), so hand it back.
  const focused = BrowserWindow.getFocusedWindow();
  if (hide) {
    app.dock.hide();
  } else {
    // setActivationPolicy alone doesn't surface the Dock icon — dock.show()
    // is what physically does it.
    app.setActivationPolicy('regular');
    app.dock.show();
  }
  if (focused && !focused.isDestroyed()) {
    setTimeout(() => { if (!focused.isDestroyed()) focused.focus(); }, 50);
  }
}

// Cache the last applied AOT state so we only call the native APIs when
// it actually changes. Repeated no-op calls to setAlwaysOnTop /
// setVisibleOnAllWorkspaces have been observed to demote the app to
// accessory mode on meeting start/end transitions.
let lastAppliedAOT = null;

function applyWindowPrefs() {
  // Always-on-top only kicks in *during* a meeting — the lobby/landing page
  // doesn't need to stay on top. When the URL leaves the meeting code
  // pattern, the behavior automatically deactivates.
  const aotConfigured = !!(config.window && config.window.alwaysOnTop);
  const aot = aotConfigured && inMeeting;

  if (aot !== lastAppliedAOT) {
    lastAppliedAOT = aot;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setAlwaysOnTop(aot, 'floating', 1);
      mainWindow.setVisibleOnAllWorkspaces(aot, { visibleOnFullScreen: true });
    }
    if (settingsWindow && !settingsWindow.isDestroyed()) {
      settingsWindow.setAlwaysOnTop(aot, 'floating', 2);
    }
  }
}

// ─── Screens ───────────────────────────────────────────────────────────────
//
// Which display the Meet window and the presentation pop-out open on, for
// people with more than one. Everything here runs after app ready, which is
// when Electron's screen module becomes usable.

function describeDisplay(d) {
  const primary = screen.getPrimaryDisplay();
  return {
    id: d.id,
    label: d.label || '',
    primary: d.id === primary.id,
    internal: !!d.internal,
    width: d.size.width,
    height: d.size.height
  };
}

function listDisplays() {
  return screen.getAllDisplays().map(describeDisplay);
}

// Stored { label, id } → connected display, or null when it isn't connected
// or nothing is configured. The id is tried first because it tells twin
// monitors apart; the label second because it outlives the id, which changes
// across reboots on Windows. An id that now belongs to a differently-named
// monitor has been recycled and is ignored.
function findDisplay(ref) {
  if (!ref) return null;
  const displays = screen.getAllDisplays();
  if (ref.id !== null) {
    const byId = displays.find((d) => d.id === ref.id);
    if (byId && (!ref.label || byId.label === ref.label)) return byId;
  }
  if (ref.label) {
    const byLabel = displays.find((d) => d.label === ref.label);
    if (byLabel) return byLabel;
  }
  return null;
}

// width × height centred in the display's work area, shrunk to fit. The
// result is always within that display, so a window can't end up somewhere
// the user can't reach.
function centeredBounds(display, width, height) {
  const area = display.workArea;
  const w = Math.min(Math.round(width), area.width);
  const h = Math.min(Math.round(height), area.height);
  return {
    x: area.x + Math.round((area.width - w) / 2),
    y: area.y + Math.round((area.height - h) / 2),
    width: w,
    height: h
  };
}

function mainWindowDisplay() {
  return findDisplay(config.screens?.mainWindow);
}

// Bounds for a new Meet window. Without a configured (and connected) screen
// the OS picks the position, as it always did.
function mainWindowInitialBounds() {
  const width = config.window?.width || 1200;
  const height = config.window?.height || 800;
  const display = mainWindowDisplay();
  return display ? centeredBounds(display, width, height) : { width, height };
}

// Move the Meet window onto its configured screen, keeping its size. No-op
// when nothing is configured, the screen isn't connected, or the window is
// already there. Returns whether it moved.
const FULL_SCREEN_SETTLE_MS = 250;

function placeMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  const display = mainWindowDisplay();
  if (!display) return false;
  const bounds = mainWindow.getBounds();
  const current = screen.getDisplayMatching(bounds);
  if (current.id === display.id) return false;
  // A full-screen window owns its screen (its own Space on macOS) and can't
  // be moved as such: leave full screen, move once that has finished — the
  // transition is animated and asynchronous — and go full screen over there.
  if (mainWindow.isFullScreen()) {
    const win = mainWindow;
    win.once('leave-full-screen', () => {
      // AppKit puts the pre-full-screen frame back after this fires, which
      // would undo a move made right away, so let that land first.
      setTimeout(() => {
        if (win.isDestroyed() || win.isFullScreen()) return;
        const { width, height } = win.getBounds();
        win.setBounds(centeredBounds(display, width, height));
        win.setFullScreen(true);
      }, FULL_SCREEN_SETTLE_MS);
    });
    win.setFullScreen(false);
    return true;
  }
  // Maximized fills whichever screen the window is on, so a maximized window
  // is moved at its configured size and maximized again over there.
  // isMaximized() alone doesn't cut it on macOS: for a zoomed window it asks
  // AppKit's isZoomed, which compares against a "standard frame" that doesn't
  // always match what zoom produced, so a window filling its work area counts.
  const wasMaximized = mainWindow.isMaximized() || fillsWorkArea(bounds, current.workArea);
  if (mainWindow.isMaximized()) mainWindow.unmaximize();
  const size = wasMaximized
    ? { width: config.window?.width || 1200, height: config.window?.height || 800 }
    : bounds;
  mainWindow.setBounds(centeredBounds(display, size.width, size.height));
  if (wasMaximized) mainWindow.maximize();
  return true;
}

function fillsWorkArea(bounds, area) {
  const near = (a, b) => Math.abs(a - b) <= 2;
  return near(bounds.x, area.x) && near(bounds.y, area.y) &&
    near(bounds.width, area.width) && near(bounds.height, area.height);
}

// ─── Dark theme for Meet's home page ───────────────────────────────────────
//
// Meet's home page and pre-join screen only come in light; Google ships no
// dark theme for Meet on the web, and the page ignores prefers-color-scheme
// even though Electron passes the OS setting through. So while the OS is in
// dark mode we turn on Chromium's own auto dark mode for the Meet window —
// the engine behind Chrome's "Auto Dark Mode for Web Contents" flag and the
// DevTools "Emulate auto dark mode" toggle. It's a paint-time filter: light
// backgrounds are darkened and dark text lightened, while images, video and
// anything already dark (Meet's in-call UI) are left as they are. The page
// sees none of it — no injected code, no rewritten styles, nothing for Meet's
// Trusted Types policy to object to — and pages that support a dark scheme
// of their own, like Google's sign-in, are skipped by Chromium itself.
//
// It's switched per window at runtime over the DevTools protocol
// (Emulation.setAutoDarkModeOverride), which is what lets it follow the OS
// theme live. The equivalent command-line switch (blink-settings
// forceDarkModeEnabled) is app-wide and launch-only.

function meetDarkThemeEnabled() {
  return config.window?.meetDarkTheme !== false;
}

// How long after a wake, unlock or display change to re-send the override.
const MEET_THEME_RESUME_MS = 2000;
const MEET_THEME_RESUME_LATE_MS = 10000;

function meetDarkWanted() {
  return meetDarkThemeEnabled() && nativeTheme.shouldUseDarkColors;
}

// Window background behind the page while it loads. Matching the theme avoids
// a white flash in dark mode; #121212 is what Chromium's filter makes of white.
function mainWindowBackground() {
  return meetDarkWanted() ? '#121212' : '#ffffff';
}

// Idempotent: makes the Meet window's dark mode match the current want. Every
// trigger (window creation, OS theme change, settings save, navigation,
// renderer restart) goes through here. The DevTools session is only opened
// when dark is wanted, and closed again when it isn't, so light-mode users
// never have one; closing it also drops the override. Once the renderer has
// acknowledged the override it is part of the session's state and is carried
// across navigations and renderer swaps, so each new document paints dark
// from its first frame. Resolves once the renderer has acknowledged.
// Set when applyMeetTheme() detaches on purpose, so the 'detach' handler in
// createWindow() doesn't take it for a session lost and re-apply on its own.
// A deadline rather than a flag, since the event may arrive after detach()
// has returned.
let meetThemeDetachingUntil = 0;

// `fresh` tears the debugger session down and builds it again before sending
// the override. Needed after a sleep: the session reports attached and the
// command is accepted, yet the page stays light — the renderer behind the
// session has lost the emulation state and only a new session restores it.
// It's what toggling the setting off and on does, which was the thing that
// worked.
function applyMeetTheme({ fresh = false } = {}) {
  if (!mainWindow || mainWindow.isDestroyed()) return Promise.resolve();
  const wc = mainWindow.webContents;
  const want = meetDarkWanted();
  mainWindow.setBackgroundColor(mainWindowBackground());
  const dbg = wc.debugger;
  if (!want || fresh) {
    if (dbg.isAttached()) {
      meetThemeDetachingUntil = Date.now() + 1000;
      dbg.detach();
    }
    if (!want) return Promise.resolve();
  }
  try {
    if (!dbg.isAttached()) dbg.attach('1.3');
  } catch (err) {
    console.warn('Dark theme: could not attach to the Meet window:', err.message);
    return Promise.resolve();
  }
  return dbg.sendCommand('Emulation.setAutoDarkModeOverride', { enabled: true })
    .catch((err) => console.warn('Dark theme: override failed:', err.message));
}

// ─── Presentation pop-out window ───────────────────────────────────────────
//
// The Meet page opens this window itself, via window.open() from the injected
// script. That's not incidental: only a window opened that way is same-origin
// with Meet and shares its renderer, which is what lets a <video> inside it be
// handed Meet's own MediaStream by reference. Nothing is re-captured or
// mirrored. Everything below is about adopting that window afterwards and
// giving it a sensible life — chrome, remembered bounds, always-on-top to
// match the main window, and a clean shutdown when the call ends.

function popOutEnabled() {
  return config.window?.popOutPresentation !== false;
}

// Auto pop-out applies only when there's nothing popped out already and the
// user hasn't just re-docked by hand.
function autoOpenWanted() {
  return popOutEnabled() && phase === 'in_call' &&
    !presentationWindowOpen() && !autoOpenSuppressed;
}

// Which of the autoOpenWanted() conditions is holding a detected presentation
// back. The renderer can see the share and Meet's control and still never be
// told to click, and nothing else says why. Logged on change, not every poll.
// An open presentation window isn't listed: that's the normal state straight
// after a successful pop-out, while the tile is still leaving the main window.
let lastAutoOpenBlock = '';
function logAutoOpenBlock(presenting) {
  const reasons = [];
  if (presenting && !presentationWindowOpen()) {
    if (!popOutEnabled()) reasons.push('auto pop-out off in settings');
    if (phase !== 'in_call') reasons.push(`phase is ${phase} (observed ${phaseObserved})`);
    if (autoOpenSuppressed) reasons.push('suppressed after a re-dock');
  }
  const block = reasons.join(', ');
  if (block === lastAutoOpenBlock) return;
  lastAutoOpenBlock = block;
  if (block) console.log(`[meetloaf] presentation detected but not auto-opening: ${block}`);
}






// Meet's own presentation window. We need a handle on it for two things it
// won't do itself: re-docking on request, and clearing the "No one is sharing
// their screen" placeholder it leaves behind when a share ends.
let presentationWin = null;
// Whether a share was ever live while this window was open. Without it, a
// window opened before anyone shares would be closed on the very next poll.
let presentationWinSawShare = false;
// Set when the user re-docks by hand. Popping the presentation out removes its
// tile from the main window, so a re-dock puts the tile straight back and auto
// pop-out would grab it again on the next poll, undoing the thing they asked
// for. Cleared when the share ends, so the next one pops out normally.
let autoOpenSuppressed = false;
// Why the window is closing. BrowserWindow.close() is asynchronous, so the
// 'closed' handler runs after whatever follows the call and can't be corrected
// afterwards — it has to be told the reason in advance.
let closingForShareEnd = false;
// Meet's DOM churns while it moves a presentation back into the main window, so
// the tile is missing for a poll or two straight after a re-dock — detection
// needs a decoded frame and there isn't one yet. Treating that gap as "the
// share ended" lifts the suppression and auto pop-out immediately undoes the
// re-dock. Same churn EXIT_CONFIRM_MS exists for, so take the same approach and
// require the share to stay gone. Several polls' worth, since one unlucky poll
// landing in the gap is all it takes.
const SHARE_GONE_MS = 6000;
let shareGoneSince = 0;

function presentationWindowOpen() {
  return !!(presentationWin && !presentationWin.isDestroyed());
}

// Where the presentation window goes, from the Screens settings. null means
// nothing is configured that applies right now — Meet's own placement stands.
// `display` is null when a size is set but no screen (or the screen isn't
// connected): the window then stays on whichever screen Meet opened it on.
function presentationPlacement() {
  const s = config.screens || {};
  const display = findDisplay(s.presentationWindow);
  const size = s.presentationSize || 'default';
  if (!display && size === 'default') return null;
  return { display, size, width: s.presentationWidth, height: s.presentationHeight };
}

// Meet opens the presentation window itself, at a size of its choosing. The
// next window.open from the Meet page while in a call with nothing popped out
// is that window, so this is where the open handler finds out whether to
// intervene. Mid-call auth popups are https and never reach it.
function expectingPresentationWindow() {
  return phase === 'in_call' && !presentationWindowOpen() && presentationPlacement() !== null;
}

// Bounds for a window on `display` under the configured size, or null when
// only the window's own size will do (and it doesn't exist yet).
function presentationBoundsOn(display, placement, currentBounds) {
  if (placement.size === 'fill') return { ...display.workArea };
  if (placement.size === 'custom') return centeredBounds(display, placement.width, placement.height);
  if (!currentBounds) return null;
  return centeredBounds(display, currentBounds.width, currentBounds.height);
}

// Put an existing presentation window where the settings say. Safe to call
// on one that is already there; setBounds with the same rect is a no-op.
function placePresentationWindow(win) {
  if (!win || win.isDestroyed()) return;
  const placement = presentationPlacement();
  if (!placement) return;
  const current = win.getBounds();
  const display = placement.display || screen.getDisplayMatching(current);
  const bounds = presentationBoundsOn(display, placement, current);
  if (bounds) win.setBounds(bounds);
}

// Settings changes take effect at once, like the other window preferences,
// so picking a screen moves the window and shows it worked. Also the answer
// to a display being plugged in after launch and to the View menu command.
function applyScreenPrefs() {
  placeMainWindow();
  if (presentationWindowOpen()) placePresentationWindow(presentationWin);
}

function screensConfigured() {
  return !!(config.screens?.mainWindow || config.screens?.presentationWindow);
}

// Display geometry keeps shifting for a moment after a monitor connects
// (macOS re-arranges, then re-arranges again), so let it settle first.
const DISPLAY_SETTLE_MS = 1500;
let displaySettleTimer = null;

// Whether `display` is one of the screens set in Settings → Screens.
function isConfiguredDisplay(display) {
  const s = config.screens || {};
  return [s.mainWindow, s.presentationWindow].some((ref) => findDisplay(ref)?.id === display.id);
}

// Settings always gets the new list. Windows only move when a configured
// screen arrives; any other monitor coming or going leaves them where the
// user put them.
function onDisplaysChanged(_e, display, added) {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.webContents.send('screens:changed', listDisplays());
  }
  if (!added || !display || !isConfiguredDisplay(display)) return;
  if (displaySettleTimer) clearTimeout(displaySettleTimer);
  displaySettleTimer = setTimeout(() => {
    displaySettleTimer = null;
    applyScreenPrefs();
  }, DISPLAY_SETTLE_MS);
}

// Identifying it by title would mean matching "Presentation Window", which Meet
// localises. During a call the only child windows are the auth popup and this
// one, so the newest non-auth child is it — and if a transient popup does slip
// through, it closes itself and hands the reference back.
function adoptPresentationWindow(win) {
  presentationWin = win;
  presentationWinSawShare = false;
  // The open handler may have held the window back (show: false) so it could
  // be placed before anyone saw it; either way it ends up visible.
  placePresentationWindow(win);
  if (!win.isVisible()) win.show();
  win.on('closed', () => {
    if (presentationWin !== win) return;
    presentationWin = null;
    presentationWinSawShare = false;
    // A close we didn't initiate is a decision to have it docked — including
    // the window's own close button, which would otherwise be undone by the
    // next poll. Closing it ourselves because the share ended is not.
    autoOpenSuppressed = !closingForShareEnd;
    closingForShareEnd = false;
  });
}

// Whether Meet's window is actually showing a presentation. This has to be
// asked of that window rather than inferred from the main one: popping out
// removes the tile from the main window, so "no tile" means the pop-out worked
// just as often as it means the share ended. Looks for live video rather than
// the "No one is sharing their screen" text, which Meet localises.
// Returns null when the window can't answer — mid-load or gone — so callers
// can tell "not presenting" apart from "don't know".
async function presentationWindowLive() {
  if (!presentationWindowOpen()) return null;
  try {
    return await presentationWin.webContents.executeJavaScript(`
      (() => {
        for (const v of document.querySelectorAll('video')) {
          if (!v.videoWidth || !v.videoHeight) continue;
          const s = v.srcObject;
          if (!s || typeof s.getVideoTracks !== 'function') continue;
          if (s.getVideoTracks().some((t) => t.readyState === 'live')) return true;
        }
        return false;
      })()
    `);
  } catch {
    return null;
  }
}

// Meet leaves its window up showing the "No one is sharing their screen"
// placeholder once a share ends. Close it — but only once we've seen a share in
// it, so a window opened ahead of a presentation is left alone.
function syncPresentationWindow(docked, popoutLive) {
  // The share counts as live in either window; while it's popped out the main
  // window has no tile at all, so `docked` alone would read as gone.
  const shareLive = docked || popoutLive === true;
  if (shareLive) shareGoneSince = 0;
  else if (!shareGoneSince) shareGoneSince = Date.now();

  if (!presentationWindowOpen()) {
    // Nothing popped out: once the share is really over — not just mid-re-dock
    // — let the next one pop out.
    if (!shareLive && Date.now() - shareGoneSince >= SHARE_GONE_MS) autoOpenSuppressed = false;
    return;
  }
  if (popoutLive === true) {
    presentationWinSawShare = true;
    return;
  }
  // Unknown, or the presentation is simply docked again — either way there's
  // nothing to conclude about the share having ended.
  if (popoutLive === null || docked) return;
  if (!presentationWinSawShare) return;
  console.log('[meetloaf] share ended, closing the empty presentation window');
  closingForShareEnd = true;
  presentationWin.close();
}

// Menu command and shortcut, and a genuine toggle: closing Meet's window is how
// you re-dock, because Meet puts the presentation back in the main window when
// its popup goes away. Deliberately independent of the auto pop-out setting —
// the point is to override it in either direction.
function togglePresentationWindow() {
  if (presentationWindowOpen()) {
    // The 'closed' handler suppresses auto pop-out for us.
    closingForShareEnd = false;
    presentationWin.close();
    return;
  }
  autoOpenSuppressed = false;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.executeJavaScript(
    'window.__meetloafPopout ? window.__meetloafPopout.open() : false'
  ).then((ok) => {
    if (!ok) console.log('[meetloaf] no presentation to open, or Meet\'s control was not present');
  }).catch(() => {});
}

// Confirmation windows for a phase change. Moving *towards* being present
// should feel instant — the whole point of firing at the lobby is that the
// automation has already run by the time you're setting up camera and mic.
// Moving away gets a longer settle window because Meet's DOM churns hard during
// reconnects and layout changes, and a spurious leave/join pair would run the
// user's automations twice.
const ENTER_CONFIRM_MS = 400;
const EXIT_CONFIRM_MS = 2000;
// How often main re-reads the phase itself. This is the safety net for a hidden
// window, where the renderer's observer and timers are throttled.
const PHASE_POLL_MS = 2000;

// Ordering, not just identity: a change that moves up this scale is confirmed
// fast, a change that moves down is confirmed slowly. `away` is our own phase
// for "the URL isn't a meeting at all".
const PHASE_RANK = { away: 0, unknown: 0, post_call: 0, lobby: 1, in_call: 2 };

let phase = 'away';          // confirmed phase
let phaseObserved = 'away';  // latest raw observation
let phaseTimer = null;
let phasePollTimer = null;
// Whether the Home Assistant side currently considers us "in a meeting". Kept
// separate from `inMeeting` (which means *connected*, and drives always-on-top)
// so that choosing to fire automations at the lobby can't quietly change window
// behaviour as a side effect.
let haPresent = false;

// ─── Keep the display awake while connected ───────────────────────────────
// Chromium already keeps the *system* awake for as long as a call has active
// peer connections, and the *display* awake while video is playing. The gap
// is a call with no visible video — everyone's camera off, or the window
// minimised or hidden while you listen — where Chromium drops its video wake
// lock, so with hands off the keyboard and mouse the screen sleeps and locks
// mid-meeting. Hold a display-sleep assertion for exactly as long as we're
// connected. The blocker is tied to the `in_call` phase (not the lobby)
// through commitPhase, so every exit path — leaving, navigating away,
// renderer crash, quit — releases it.
let sleepBlockerId = null;

function setSleepBlocker(active) {
  if (active) {
    if (sleepBlockerId !== null && powerSaveBlocker.isStarted(sleepBlockerId)) return;
    sleepBlockerId = powerSaveBlocker.start('prevent-display-sleep');
    console.log(`[meetloaf] sleep blocker on (#${sleepBlockerId})`);
    return;
  }
  if (sleepBlockerId === null) return;
  if (powerSaveBlocker.isStarted(sleepBlockerId)) powerSaveBlocker.stop(sleepBlockerId);
  console.log(`[meetloaf] sleep blocker off (#${sleepBlockerId})`);
  sleepBlockerId = null;
}

function clearPhaseConfirm() {
  if (phaseTimer) {
    clearTimeout(phaseTimer);
    phaseTimer = null;
  }
}

// The URL is authoritative for "not in a meeting at all" — the home page, the
// landing page, an auth redirect. Within a meeting URL, the DOM decides.
function effectivePhase(raw) {
  if (!isInActiveMeeting()) return 'away';
  return PHASE_RANK[raw] === undefined ? 'unknown' : raw;
}

// Does this phase count as "in a meeting" for the Home Assistant events?
function phaseIsPresent(p) {
  if (p === 'in_call') return true;
  // The waiting room counts unless the user asked for connected-only. It's the
  // default: automations here are preparation (camera, lights, mic), and they
  // need to have run before you start configuring devices.
  if (p === 'lobby') return haConfig().joinOn !== 'connected';
  return false;
}

// Every raw observation — from the DOM watcher or from our own poll — lands
// here. A change only commits once it has held for its confirmation window, so
// a momentary DOM blip cancels itself instead of firing automations.
function observePhase(raw, source) {
  const next = effectivePhase(raw);
  phaseObserved = next;
  if (next === phase) {
    clearPhaseConfirm();
    return;
  }
  if (phaseTimer) return; // a change is already pending; the latest raw wins
  const entering = PHASE_RANK[next] > PHASE_RANK[phase];
  phaseTimer = setTimeout(() => {
    phaseTimer = null;
    if (phaseObserved !== phase) commitPhase(phaseObserved, source);
  }, entering ? ENTER_CONFIRM_MS : EXIT_CONFIRM_MS);
}

// Single funnel for every phase transition. Everything that can change the
// state (DOM watcher, poll, navigation, renderer crash, quit) routes through
// here, so the Home Assistant events fire exactly once per real transition.
function commitPhase(next, reason) {
  clearPhaseConfirm();
  phase = next;
  phaseObserved = next;

  // Always-on-top tracks being *connected* — the lobby doesn't need to float,
  // regardless of when the user wants automations to fire.
  const connected = next === 'in_call';
  if (connected !== inMeeting) {
    inMeeting = connected;
    applyWindowPrefs();
    setSleepBlocker(connected);
  }

  const present = phaseIsPresent(next);
  if (present !== haPresent) {
    haPresent = present;
    console.log(`[meetloaf] meeting ${present ? 'joined' : 'left'} (${next}, ${reason})`);
    fireHomeAssistant(present ? 'join' : 'leave', { reason, phase: next });
  }
}

async function pollPhase() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  // Cheap negative check first — no need to touch the renderer on the home
  // page, and this is also what catches "navigated away while hidden".
  if (!isInActiveMeeting()) {
    observePhase('away', 'poll');
    syncPresentationWindow(false, await presentationWindowLive());
    return;
  }
  try {
    // The pop-out rides on this poll rather than a timer of its own: it's the
    // only clock that keeps full rate while MeetLoaf is hidden in the tray,
    // which is exactly when a presentation starting matters most.
    const state = await mainWindow.webContents.executeJavaScript(`
      (() => ({
        phase: typeof window.__meetloafCallPhase === 'function'
          ? window.__meetloafCallPhase() : null,
        presenting: typeof window.__meetloafPresentationTick === 'function'
          ? window.__meetloafPresentationTick(${autoOpenWanted()}) : false
      }))()
    `);
    if (state && typeof state.phase === 'string') observePhase(state.phase, 'poll');
    if (state) logAutoOpenBlock(!!state.presenting);
    if (state) syncPresentationWindow(!!state.presenting, await presentationWindowLive());
  } catch {
    // Page mid-navigation or renderer gone — the next tick will catch up.
  }
}

// Leaving the meeting URL ends things immediately rather than on a confirmation
// window: there's no ambiguity to settle, and a device left on is the failure
// we most want to avoid.
function checkMeetingState() {
  if (!isInActiveMeeting()) {
    if (phase !== 'away') commitPhase('away', 'navigation');
    return;
  }
  // Nothing behind a meeting is worth going back to, and a stray back action —
  // a mouse side button, a remapped shortcut, a swipe — would hang up the call.
  // Emptying the history makes every one of them a no-op, whatever sent it.
  mainWindow.webContents.navigationHistory.clear();
  // We're on a meeting URL — if a link was asked for, this is it. Runs before
  // the phase work because the link is worth having at the green room, before
  // you've joined.
  copyMeetingLinkIfPending();
  // Arriving at a meeting URL: re-evaluate with whatever the DOM last said.
  // On an in-page navigation the phase string may not change at all, so the
  // renderer's own change-detection wouldn't report anything.
  observePhase(phaseObserved, 'navigation');
}

// ─── Instant meeting ───────────────────────────────────────────────────────
//
// meet.google.com/new creates a meeting and redirects to its real URL, so the
// link can be read straight off the address bar once we land. That's the whole
// reason this doesn't touch the DOM: Meet's "Copy joining info" button would
// mean finding a control by its label, clicking it, and reading back whatever
// it put on the clipboard — three fragile steps to obtain something the URL
// already tells us, and it would yield a multi-line block with a dial-in
// number rather than a link you'd paste into a chat.
const INSTANT_MEETING_URL = 'https://meet.google.com/new';
// How long to keep waiting for the redirect. /new resolves in a second or two;
// longer than this means we were bounced to a sign-in page or refused by a
// Workspace policy, and there is nothing worth copying.
const INSTANT_MEETING_TIMEOUT_MS = 20000;

let instantCopyTimer = null;

function cancelInstantCopy(reason) {
  if (!instantCopyTimer) return;
  clearTimeout(instantCopyTimer);
  instantCopyTimer = null;
  if (reason) console.log(`[meetloaf] instant meeting: ${reason}`);
}

function notify(title, body) {
  try {
    if (!Notification.isSupported()) return;
    // Silent: a global shortcut is usually pressed while you're mid-sentence
    // in another app, and this is a confirmation, not an alert.
    new Notification({ title, body, silent: true }).show();
  } catch (err) {
    console.warn(`Notification failed: ${err.message}`);
  }
}

function startInstantMeeting() {
  // The shortcut is global by default, so it can arrive from another app —
  // possibly from someone who has forgotten they're already in a call.
  // Navigating away would hang up on them without asking.
  if (inMeeting) {
    console.log('[meetloaf] instant meeting ignored — already in a call');
    notify('Already in a meeting', 'Leave the current call first.');
    return;
  }
  if (!app.isReady()) return;
  if (!mainWindow || mainWindow.isDestroyed()) createWindow();
  if (!mainWindow) return;
  mainWindow.show();
  mainWindow.focus();

  cancelInstantCopy();
  instantCopyTimer = setTimeout(
    () => cancelInstantCopy('gave up waiting for the meeting URL'),
    INSTANT_MEETING_TIMEOUT_MS
  );
  mainWindow.loadURL(INSTANT_MEETING_URL);
}

// Called from checkMeetingState, which already runs on every navigation.
//
// Deliberately *not* cancelled when a navigation lands somewhere that isn't a
// meeting: /new redirects, and whether that redirect arrives as one navigation
// or two (server-side vs. from the page) isn't ours to rely on. Cancelling on
// the first non-meeting URL would abandon the copy one step early. The timeout
// is the only thing that gives up, so the worst case is copying a meeting link
// the user reached another way within the window — still a correct link.
function copyMeetingLinkIfPending() {
  if (!instantCopyTimer || !mainWindow || mainWindow.isDestroyed()) return;
  let link;
  try {
    const u = new URL(mainWindow.webContents.getURL());
    // Canonical form only. Meet appends ?authuser=… and friends, which nobody
    // wants pasted into a chat, and the bare code is the form invites use.
    const m = u.pathname.match(MEETING_CODE_RE);
    if (!m) return;
    link = `https://meet.google.com/${m[1]}`;
  } catch {
    return;
  }
  cancelInstantCopy();
  clipboard.writeText(link);
  console.log(`[meetloaf] instant meeting link copied: ${link}`);
  notify('Meeting link copied', link);
}

function startPhasePoll() {
  if (phasePollTimer) clearInterval(phasePollTimer);
  phasePollTimer = setInterval(() => { pollPhase(); }, PHASE_POLL_MS);
}

// ─── Home Assistant integration ────────────────────────────────────────────

// Requests are fire-and-forget from the caller's perspective, but we keep the
// promise around so the quit path can wait for an in-flight "leave" instead of
// killing the process mid-request.
let haPending = Promise.resolve();

function haConfig() {
  return normalizeHomeAssistant(config.homeAssistant);
}

function currentMeetingCode() {
  if (!mainWindow || mainWindow.isDestroyed()) return null;
  try {
    const u = new URL(mainWindow.webContents.getURL());
    const m = u.pathname.match(MEETING_CODE_RE);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

// Which service to call in `service` mode, derived from the entity's domain so
// the user only has to type one thing. Stateful toggles map join/leave onto
// on/off, which is what you want for a single "in a meeting" helper entity;
// automations and scripts just get triggered on both events.
const HA_TOGGLE_DOMAINS = ['input_boolean', 'switch', 'light', 'fan', 'siren'];

function haServiceFor(entityId, event) {
  const domain = String(entityId).split('.')[0];
  if (domain === 'automation') return { domain: 'automation', service: 'trigger' };
  if (domain === 'script') return { domain: 'script', service: 'turn_on' };
  if (domain === 'scene') return { domain: 'scene', service: 'turn_on' };
  if (HA_TOGGLE_DOMAINS.includes(domain)) {
    return { domain, service: event === 'leave' ? 'turn_off' : 'turn_on' };
  }
  return { domain: 'homeassistant', service: event === 'leave' ? 'turn_off' : 'turn_on' };
}

// Turn (config, event) into a concrete request, or an { error } describing what
// the user still needs to fill in. Kept separate from the sending so the
// Settings "Test" button can surface configuration problems verbatim.
function haBuildRequest(ha, event, payload) {
  const target = event === 'leave' ? ha.leave : ha.join;
  if (!target) return { error: `No Home Assistant ${event} target configured` };

  if (ha.mode === 'webhook') {
    let url;
    if (/^https?:\/\//i.test(target)) {
      url = target;
    } else if (!ha.baseUrl) {
      return { error: 'Set the Home Assistant base URL, or paste a full webhook URL' };
    } else {
      url = `${ha.baseUrl}/api/webhook/${encodeURIComponent(target)}`;
    }
    return { url, headers: { 'Content-Type': 'application/json' }, body: payload };
  }

  // service mode
  if (!ha.baseUrl) return { error: 'Set the Home Assistant base URL' };
  if (!ha.token) return { error: 'Set a long-lived access token' };
  if (!/^[a-z_]+\.[a-z0-9_]+$/.test(target)) {
    return { error: `"${target}" isn't an entity ID (expected e.g. automation.meeting_started)` };
  }
  const { domain, service } = haServiceFor(target, event);
  return {
    url: `${ha.baseUrl}/api/services/${domain}/${service}`,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${ha.token}`
    },
    // The REST API takes service data, not our envelope — the context we send
    // to webhooks has nowhere to go here, so only entity_id travels.
    body: { entity_id: target }
  };
}

// Log/report-safe description of where a request went: strips the webhook ID
// (it's a bearer secret) and any query string.
function haRedact(url) {
  return String(url).replace(/(\/api\/webhook\/)[^/?#]+/, '$1\u2026').split('?')[0];
}

// fetch() reports every transport failure as the bare string "fetch failed" and
// puts the actual reason in err.cause. Dropping that cost six days of silent
// failures once: the app said "fetch failed", which is true of a refused
// connection, a DNS miss, an expired certificate and a blocked local network
// alike, and nothing distinguished them.
const CONNECT_FAILURES = new Set([
  'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT', 'EHOSTDOWN', 'EACCES'
]);

function describeFetchError(err, timeoutMs) {
  if (err.name === 'AbortError') return `timed out after ${timeoutMs}ms`;
  const code = err.cause && (err.cause.code || err.cause.message);
  const base = code ? `${err.message}: ${code}` : err.message;
  // A connection-level failure on macOS is very often the Local Network
  // permission rather than anything about Home Assistant — and the OS denies
  // it silently, so nothing else will ever say so.
  if (process.platform === 'darwin' && (!code || CONNECT_FAILURES.has(code))) {
    return `${base} — if Home Assistant is on your LAN, check System Settings → Privacy & Security → Local Network, and any per-app firewall (LuLu, Little Snitch) for a rule covering MeetLoaf`;
  }
  return base;
}

async function haSend(url, headers, body, { timeoutMs = 5000, attempts = 2 } = {}) {
  let lastErr;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      // net.fetch, not the global fetch. They are not interchangeable here:
      // net.fetch goes through Chromium's network stack, the global one through
      // Node's sockets. On macOS the local-network permission is only granted
      // to the Chromium path, so a Home Assistant on the LAN answers net.fetch
      // and refuses Node with EHOSTUNREACH — but *only* when the app is
      // launched normally. Launched from a terminal it inherits the terminal's
      // own grant and both work, which is what made this take six days to find.
      const res = await net.fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal
      });
      if (!res.ok) {
        // 4xx is a configuration problem — a retry will fail identically.
        if (res.status >= 400 && res.status < 500) {
          return { ok: false, status: res.status, error: `HTTP ${res.status} from ${haRedact(url)}` };
        }
        lastErr = `HTTP ${res.status}`;
      } else {
        return { ok: true, status: res.status };
      }
    } catch (err) {
      lastErr = describeFetchError(err, timeoutMs);
    } finally {
      clearTimeout(timer);
    }
    if (attempt < attempts) await new Promise((r) => setTimeout(r, 600));
  }
  return { ok: false, error: `${lastErr} (${haRedact(url)})` };
}

// `event` is 'join' | 'leave'. Failures are logged, never surfaced as dialogs —
// a smart-home hook going quiet must not interrupt a meeting.
function fireHomeAssistant(event, extra = {}) {
  const ha = haConfig();
  if (!ha.enabled) return Promise.resolve({ ok: false, skipped: true });

  const payload = {
    event,
    app: 'meetloaf',
    version: pkg.version,
    meeting_code: currentMeetingCode(),
    url: mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents.getURL() : null,
    timestamp: new Date().toISOString(),
    ...extra
  };

  const req = haBuildRequest(ha, event, payload);
  if (req.error) {
    console.warn(`[meetloaf] Home Assistant ${event} not sent: ${req.error}`);
    return Promise.resolve({ ok: false, error: req.error });
  }

  const run = haSend(req.url, req.headers, req.body).then((result) => {
    if (result.ok) console.log(`[meetloaf] Home Assistant ${event} sent -> ${haRedact(req.url)}`);
    else console.warn(`[meetloaf] Home Assistant ${event} failed: ${result.error}`);
    return result;
  });

  // Chain rather than replace, so a quit-time flush waits for everything.
  haPending = haPending.then(() => run).catch(() => {});
  return run;
}

// Settings "Test" button: same path as a real event, but always sends (even
// when the integration is disabled) and reports the outcome to the renderer.
ipcMain.handle('ha:test', async (_e, which) => {
  const event = which === 'leave' ? 'leave' : 'join';
  const ha = haConfig();
  const payload = {
    event,
    app: 'meetloaf',
    version: pkg.version,
    meeting_code: currentMeetingCode(),
    url: null,
    phase: event === 'leave' ? 'away' : (ha.joinOn === 'connected' ? 'in_call' : 'lobby'),
    test: true,
    timestamp: new Date().toISOString()
  };
  const req = haBuildRequest(ha, event, payload);
  if (req.error) return { ok: false, error: req.error };
  const result = await haSend(req.url, req.headers, req.body, { attempts: 1 });
  return result.ok ? { ok: true, status: result.status } : { ok: false, error: result.error };
});

// Reported by the DOM watcher in main-inject.js (via main-preload.js), which
// keys off the presence of Meet's "Leave call" control.
ipcMain.on('main:meeting-phase', (e, raw) => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  // Only the Meet window speaks for meeting state — not auth popups or the
  // transient windows Meet opens.
  if (e.sender !== mainWindow.webContents) return;
  observePhase(typeof raw === 'string' ? raw : 'unknown', 'dom');
});

// Triggered by the injected "MeetLoaf Settings" link in Meet's own modal.
ipcMain.on('main:open-settings', () => openSettingsWindow());
ipcMain.on('main:present-tab', () => presentInBrowser());

// ─── Firefox extension routing helpers ─────────────────────────────────────

// Firefox-family browsers — all share Mozilla's WebExtensions runtime and
// accept signed XPIs. Order matters: more-canonical builds first so we
// pick a "real" Firefox if both are installed.
//
// On macOS each entry is an .app bundle; on Windows it's a list of likely
// .exe locations (per-machine installs under Program Files, per-user ones
// under %LOCALAPPDATA%). The first path that exists wins.
const WIN_DIRS = {
  pf: process.env.ProgramFiles || 'C:\\Program Files',
  pf86: process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
  local: process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
};

function winPaths(rel) {
  return [WIN_DIRS.pf, WIN_DIRS.pf86, WIN_DIRS.local, path.join(WIN_DIRS.local, 'Programs')]
    .map((base) => path.join(base, rel));
}

// Linux browsers live on PATH-ish locations rather than one app folder, and
// may be a snap or a flatpak. `extra` are absolute paths for tarball/PPA
// installs; `flatpakId` adds the system and user exported launchers.
function linuxPaths(bin, extra = [], flatpakId = null) {
  const paths = ['/usr/bin', '/usr/local/bin', '/snap/bin'].map((dir) => path.join(dir, bin)).concat(extra);
  if (flatpakId) {
    paths.push(
      path.join('/var/lib/flatpak/exports/bin', flatpakId),
      path.join(os.homedir(), '.local/share/flatpak/exports/bin', flatpakId)
    );
  }
  return paths;
}

const FIREFOX_CANDIDATES = IS_WIN ? [
  { name: 'Firefox', paths: winPaths('Mozilla Firefox\\firefox.exe') },
  { name: 'Firefox Developer Edition', paths: winPaths('Firefox Developer Edition\\firefox.exe') },
  { name: 'Firefox Nightly', paths: winPaths('Firefox Nightly\\firefox.exe') },
  { name: 'Zen Browser', paths: winPaths('Zen Browser\\zen.exe') },
  { name: 'LibreWolf', paths: winPaths('LibreWolf\\librewolf.exe') },
  { name: 'Waterfox', paths: winPaths('Waterfox\\waterfox.exe') },
  { name: 'Floorp', paths: winPaths('Ablaze Floorp\\floorp.exe') }
] : IS_LINUX ? [
  // Ubuntu's /usr/bin/firefox is the snap shim; /snap/bin covers a removed
  // shim, /usr/lib the Mozilla PPA/deb build, flatpak its exported launcher.
  { name: 'Firefox', paths: linuxPaths('firefox', ['/usr/lib/firefox/firefox', '/opt/firefox/firefox'], 'org.mozilla.firefox') },
  { name: 'Firefox Developer Edition', paths: linuxPaths('firefox-developer-edition') },
  { name: 'Firefox ESR', paths: linuxPaths('firefox-esr') },
  { name: 'Zen Browser', paths: linuxPaths('zen-browser', [], 'app.zen_browser.zen') },
  { name: 'LibreWolf', paths: linuxPaths('librewolf', [], 'io.gitlab.librewolf-community') },
  { name: 'Waterfox', paths: linuxPaths('waterfox', [], 'net.waterfox.waterfox') },
  { name: 'Floorp', paths: linuxPaths('floorp', [], 'one.ablaze.floorp') }
] : [
  { name: 'Firefox', path: '/Applications/Firefox.app' },
  { name: 'Firefox Developer Edition', path: '/Applications/Firefox Developer Edition.app' },
  { name: 'Firefox Nightly', path: '/Applications/Firefox Nightly.app' },
  { name: 'Firefox ESR', path: '/Applications/Firefox ESR.app' },
  { name: 'Zen Browser', path: '/Applications/Zen Browser.app' },
  { name: 'Zen', path: '/Applications/Zen.app' },
  { name: 'LibreWolf', path: '/Applications/LibreWolf.app' },
  { name: 'Waterfox', path: '/Applications/Waterfox.app' },
  { name: 'Floorp', path: '/Applications/Floorp.app' }
];

// Chromium-family browsers, in preference order. Used by the Routing tab
// (installing the extension) and by "Present a Browser Tab".
const CHROMIUM_CANDIDATES = IS_WIN ? [
  { name: 'Google Chrome', paths: winPaths('Google\\Chrome\\Application\\chrome.exe') },
  { name: 'Google Chrome Canary', paths: winPaths('Google\\Chrome SxS\\Application\\chrome.exe') },
  { name: 'Chromium', paths: winPaths('Chromium\\Application\\chrome.exe') },
  { name: 'Brave Browser', paths: winPaths('BraveSoftware\\Brave-Browser\\Application\\brave.exe') },
  { name: 'Vivaldi', paths: winPaths('Vivaldi\\Application\\vivaldi.exe') },
  { name: 'Opera', paths: winPaths('Opera\\opera.exe') },
  { name: 'Thorium', paths: winPaths('Thorium\\Application\\thorium.exe') },
  // Last: Edge ships with Windows, so it's nearly always present and would
  // otherwise shadow the browser people actually use.
  { name: 'Microsoft Edge', paths: winPaths('Microsoft\\Edge\\Application\\msedge.exe') }
] : IS_LINUX ? [
  { name: 'Google Chrome', paths: linuxPaths('google-chrome', ['/opt/google/chrome/chrome'], 'com.google.Chrome') },
  { name: 'Chromium', paths: linuxPaths('chromium', [], 'org.chromium.Chromium').concat(linuxPaths('chromium-browser')) },
  { name: 'Brave Browser', paths: linuxPaths('brave-browser', [], 'com.brave.Browser') },
  { name: 'Vivaldi', paths: linuxPaths('vivaldi', [], 'com.vivaldi.Vivaldi') },
  { name: 'Opera', paths: linuxPaths('opera') },
  { name: 'Thorium', paths: linuxPaths('thorium-browser') },
  { name: 'Microsoft Edge', paths: linuxPaths('microsoft-edge', [], 'com.microsoft.Edge') }
] : [
  { name: 'Google Chrome', path: '/Applications/Google Chrome.app' },
  { name: 'Google Chrome Canary', path: '/Applications/Google Chrome Canary.app' },
  { name: 'Chromium', path: '/Applications/Chromium.app' },
  { name: 'Brave Browser', path: '/Applications/Brave Browser.app' },
  { name: 'Microsoft Edge', path: '/Applications/Microsoft Edge.app' },
  { name: 'Arc', path: '/Applications/Arc.app' },
  { name: 'Vivaldi', path: '/Applications/Vivaldi.app' },
  { name: 'Opera', path: '/Applications/Opera.app' },
  { name: 'Thorium', path: '/Applications/Thorium.app' }
];

function findInList(candidates) {
  for (const c of candidates) {
    for (const p of c.paths || [c.path]) {
      if (fs.existsSync(p)) return { name: c.name, path: p };
    }
  }
  return null;
}

function findFirefox() { return findInList(FIREFOX_CANDIDATES); }
function findChromium() { return findInList(CHROMIUM_CANDIDATES); }

// The default browser if it's Chromium-based, else the first one installed.
// Without this someone who lives in Arc but also has Chrome installed gets
// sent to Chrome. Matched by path or name, and the default's own path is
// used, so a copy outside /Applications still counts. Electron can't report
// the default browser on Linux; that just falls back to the list.
async function preferredChromium() {
  try {
    const info = await app.getApplicationInfoForProtocol('https://');
    const norm = (p) => (IS_WIN ? path.resolve(p).toLowerCase() : path.resolve(p));
    const hit = CHROMIUM_CANDIDATES.find((c) =>
      c.name === info.name.replace(/\.app$/, '') || (c.paths || [c.path]).some((p) => norm(p) === norm(info.path)));
    if (hit) return { name: hit.name, path: info.path };
  } catch {
    // No default registered, or unsupported platform.
  }
  return findChromium();
}

// Open `arg` (a URL or file) in a specific browser.
// macOS: `open -a <full path>` is unambiguous for variant browsers (Zen,
// LibreWolf, etc.) whose canonical app name might not match what `open`
// expects when given just the human name.
// Windows/Linux: run the executable directly. Spawned detached rather than
// via execFile, because a cold-started browser doesn't exit until it's
// closed and we'd otherwise wait on it for the whole session.
function openInBrowser(browser, arg) {
  const { execFile, spawn } = require('child_process');
  return new Promise((resolve) => {
    if (IS_MAC) {
      execFile('open', ['-a', browser.path, arg], (err) => {
        if (err) resolve({ ok: false, error: err.message });
        else resolve({ ok: true });
      });
      return;
    }
    try {
      const child = spawn(browser.path, [arg], { detached: true, stdio: 'ignore' });
      child.once('error', (err) => resolve({ ok: false, error: err.message }));
      child.once('spawn', () => { child.unref(); resolve({ ok: true }); });
    } catch (err) {
      resolve({ ok: false, error: err.message });
    }
  });
}

// Present a browser tab: Chrome's tab sharing (tab list, tab audio, "share
// this tab instead") only exists when Chrome itself serves getDisplayMedia(),
// and MeetLoaf can only offer screens and windows. So join the same meeting
// from the browser in Meet's Companion mode — no mic, camera or speaker, so
// no echo and no double audio — and present from there. `?companion=1` lands
// straight on the Companion join screen; the Chrome extension lets links
// carrying it through instead of handing them back to MeetLoaf.
function presentTabEnabled() {
  return config.window?.presentBrowserTab !== false;
}

// Tells the injected Share-button popover whether to appear. Run on every
// page load (the flag lives on the page's window) and whenever settings save.
function syncPresentTabToPage() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents
    .executeJavaScript(`window.__meetloafPresentTab = ${presentTabEnabled()};`)
    .catch(() => {});
}

async function presentInBrowser() {
  if (!presentTabEnabled()) return;
  const code = currentMeetingCode();
  if (!inMeeting || !code) {
    notify('Not in a meeting', 'Join a meeting first, then present a browser tab.');
    return;
  }
  const browser = await preferredChromium();
  if (!browser) {
    notify('No Chrome found', 'Presenting a browser tab needs Chrome or another Chromium browser.');
    return;
  }
  const res = await openInBrowser(browser, `https://meet.google.com/${code}?companion=1`);
  if (!res.ok) {
    console.warn(`[meetloaf] present in browser failed: ${res.error}`);
    notify(`Couldn't open ${browser.name}`, res.error);
  }
}

// The signed Firefox extension. Packaged builds ship it in Resources/ via
// extraResources rather than inside app.asar: Electron's fs reads into the
// archive fine, but the browser we hand the path to can't.
function firefoxExtensionXpi() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'firefox-extension.xpi')
    : path.join(__dirname, 'firefox-extension.xpi');
}

ipcMain.handle('firefox:detect', async () => {
  const ff = findFirefox();
  const chromium = await preferredChromium();
  const xpi = firefoxExtensionXpi();
  return {
    firefox: ff,                    // { name, path } or null
    chromium,                       // { name, path } or null — informational
    extensionBundled: fs.existsSync(xpi),
    xpiPath: xpi
  };
});

// Path to the bundled Chrome/Chromium extension folder. In dev (`npm start`)
// it lives next to the app source; in a packaged build it's copied to
// Resources/ via electron-builder's extraResources.
function chromeExtensionDir() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'extension-chrome')
    : path.join(__dirname, '..', 'extension-chrome');
}

function bundledChromeExtensionVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(chromeExtensionDir(), 'manifest.json'), 'utf8')).version || null;
  } catch {
    return null;
  }
}

// ─── Chrome extension version check ────────────────────────────────────────
// The extension is loaded unpacked, so it never updates itself: after a
// MeetLoaf update the browser keeps running the old code until someone hits
// reload. Its hand-off links carry its version (?mlext=0.2.4); we remember
// the last one seen and, when it's older than the copy bundled with this
// MeetLoaf, say so once. Kept in userData rather than config.json, which
// people track in dotfiles and which would otherwise change on every link.
// Links without a stamp (older extensions, Velja, Firefox) are ignored —
// there's no telling those apart.
const EXTENSION_STATE_FILE = path.join(app.getPath('userData'), 'extension-state.json');
const EXTENSION_STAMP_RE = /([?&])mlext=([^&#]*)&?/;

function stripExtensionStamp(raw) {
  return raw.replace(EXTENSION_STAMP_RE, (_m, sep) => sep).replace(/[?&](?=#|$)/, '');
}

function readExtensionState() {
  try {
    return JSON.parse(fs.readFileSync(EXTENSION_STATE_FILE, 'utf8')) || {};
  } catch {
    return {};
  }
}

function writeExtensionState(state) {
  try {
    fs.writeFileSync(EXTENSION_STATE_FILE, JSON.stringify(state, null, 2));
  } catch (err) {
    console.warn(`[meetloaf] couldn't save extension state: ${err.message}`);
  }
}

// Numeric, dot-separated; missing parts count as 0. Returns <0, 0, >0.
function compareVersions(a, b) {
  const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

// Status for the Routing tab and the prompt: { seen, bundled, outdated }.
function chromeExtensionStatus() {
  const seen = readExtensionState().chrome?.version || null;
  const bundled = bundledChromeExtensionVersion();
  return { seen, bundled, outdated: !!(seen && bundled && compareVersions(seen, bundled) < 0) };
}

// Called with every incoming meet:// link, before it's normalized.
function noteExtensionStamp(raw) {
  const m = String(raw).match(EXTENSION_STAMP_RE);
  if (!m) return;
  const version = decodeURIComponent(m[2]);
  if (!/^\d+(\.\d+)*$/.test(version)) return;
  const state = readExtensionState();
  state.chrome = { version, seenAt: new Date().toISOString() };
  writeExtensionState(state);
  promptIfExtensionOutdated();
}

let extensionPromptOpen = false;
async function promptIfExtensionOutdated() {
  const { seen, bundled, outdated } = chromeExtensionStatus();
  if (!outdated || extensionPromptOpen) return;
  // Once per seen→bundled pair: "Later" means later, not on every link.
  const pair = `${seen}->${bundled}`;
  const state = readExtensionState();
  if (state.promptedFor === pair) return;
  state.promptedFor = pair;
  writeExtensionState(state);

  // The link that carried the stamp is usually opening a meeting; let that
  // get going rather than putting a sheet over the join.
  await new Promise((r) => setTimeout(r, 4000));
  if (!app.isReady()) return;
  const browser = await preferredChromium();
  const name = browser ? browser.name : 'your browser';
  extensionPromptOpen = true;
  try {
    const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
    const opts = {
      type: 'info',
      buttons: ['Open Extensions', 'Show Folder', 'Later'],
      defaultId: 0,
      cancelId: 2,
      message: 'Reload the MeetLoaf browser extension',
      detail: `Your browser is running version ${seen} of the MeetLoaf extension, but this MeetLoaf comes with ${bundled}. ` +
        `Unpacked extensions don't update themselves — open ${name}'s extensions page and click the reload button on MeetLoaf Router.`
    };
    const { response } = parent ? await dialog.showMessageBox(parent, opts) : await dialog.showMessageBox(opts);
    if (response === 0) openChromeExtensions();
    else if (response === 1) showChromeExtensionFolder();
  } finally {
    extensionPromptOpen = false;
  }
}

function showChromeExtensionFolder() {
  const dir = chromeExtensionDir();
  if (!fs.existsSync(dir)) return { ok: false, error: 'Extension folder missing' };
  // Reveal the folder itself, selected, in Finder / Explorer.
  shell.showItemInFolder(dir);
  return { ok: true };
}

async function openChromeExtensions() {
  const browser = await preferredChromium();
  if (!browser) return { ok: false, error: 'No Chromium-based browser found' };
  // chrome://extensions works for Chrome, Arc, Brave, Edge, and Vivaldi —
  // they all interpret chrome:// URLs internally even when launched from
  // the shell.
  return openInBrowser(browser, 'chrome://extensions');
}

ipcMain.handle('chrome:detect', async () => {
  const browser = await preferredChromium();
  const dir = chromeExtensionDir();
  return {
    chromium: browser,                  // { name, path } or null
    extensionBundled: fs.existsSync(path.join(dir, 'manifest.json')),
    extensionPath: dir,
    extension: chromeExtensionStatus()  // { seen, bundled, outdated }
  };
});

ipcMain.handle('chrome:show-folder', () => showChromeExtensionFolder());

ipcMain.handle('chrome:open-extensions', () => openChromeExtensions());

ipcMain.handle('firefox:install-extension', async () => {
  const ff = findFirefox();
  if (!ff) return { ok: false, error: 'No Firefox-family browser found' };

  const xpi = firefoxExtensionXpi();
  if (!fs.existsSync(xpi)) {
    return { ok: false, error: 'Extension XPI not bundled. Run extension/build.sh.' };
  }

  // The browser sees the .xpi extension and shows its install confirmation
  // dialog.
  if (!IS_LINUX) return openInBrowser(ff, xpi);

  // Ubuntu's Firefox is a snap, confined to non-hidden files under $HOME: it
  // can't read /opt, where the .xpi sits. Hand it a copy in Downloads instead.
  try {
    const copy = path.join(app.getPath('downloads'), 'meetloaf-firefox-extension.xpi');
    fs.copyFileSync(xpi, copy);
    return openInBrowser(ff, copy);
  } catch (err) {
    return { ok: false, error: `Could not stage the extension: ${err.message}` };
  }
});

function normalizeMeetUrl(raw) {
  const stripped = stripExtensionStamp(raw).replace(/^meet:\/\//, '').replace(/^\/+/, '');
  if (stripped.startsWith('http://') || stripped.startsWith('https://')) return stripped;
  if (stripped.startsWith('meet.google.com')) return 'https://' + stripped;
  return 'https://meet.google.com/' + stripped;
}

function isInActiveMeeting() {
  if (!mainWindow) return false;
  try {
    const u = new URL(mainWindow.webContents.getURL());
    return u.hostname === 'meet.google.com' && MEETING_CODE_RE.test(u.pathname);
  } catch {
    return false;
  }
}

async function handleDeepLink(rawUrl) {
  const target = normalizeMeetUrl(rawUrl);

  // No live window yet — cold start (the meet:// launch reaches us before
  // whenReady builds the window) or a relaunch after quit. Stash the target
  // and make sure a window gets built; createWindow() consumes pendingDeepLink
  // as its initial page. Previously this returned early and the link was
  // silently dropped, so the app opened on the Meet home page.
  if (!mainWindow || mainWindow.isDestroyed()) {
    pendingDeepLink = target;
    if (app.isReady()) createWindow();
    return;
  }

  if (isInActiveMeeting()) {
    const { response } = await dialog.showMessageBox(mainWindow, {
      type: 'question',
      buttons: ['Join new meeting', 'Stay in current', 'Cancel'],
      defaultId: 1,
      cancelId: 2,
      message: "You're already in a meeting.",
      detail: `Open ${target}?`
    });
    if (response !== 0) return;
  }

  mainWindow.loadURL(target);
  mainWindow.show();
  mainWindow.focus();
}

function createWindow() {
  // Idempotent: if a window already exists (e.g. a deep link arrives while
  // we're running), surface it and honor any pending deep link rather than
  // spawning a second window.
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (pendingDeepLink) {
      mainWindow.loadURL(pendingDeepLink);
      pendingDeepLink = null;
    }
    mainWindow.show();
    mainWindow.focus();
    return;
  }

  mainWindow = new BrowserWindow({
    // Size from config; position too when a screen is configured, so the
    // window appears there rather than opening somewhere and jumping.
    ...mainWindowInitialBounds(),
    // The inset traffic-light look is macOS-only. Elsewhere, hiding the
    // title bar removes the close/minimise/maximise buttons entirely, so
    // keep the native frame and tuck the menu bar behind Alt.
    ...(IS_MAC
      ? {
          titleBarStyle: 'hiddenInset',
          // Push traffic lights down so they sit vertically inside Meet's header
          // bar (where the hamburger / Meet logo live) instead of floating above
          // it. y=22 lines them up with the natural center of Meet's top bar.
          trafficLightPosition: { x: 18, y: 22 }
        }
      : { autoHideMenuBar: true }),
    icon: IS_MAC ? undefined : path.join(__dirname, 'icon.png'),
    backgroundColor: mainWindowBackground(),
    alwaysOnTop: !!config.window?.alwaysOnTop,
    webPreferences: {
      preload: path.join(__dirname, 'main-preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false
    }
  });

  // After placement: full screen takes over the screen the window is on.
  if (config.window?.startFullScreen) mainWindow.setFullScreen(true);

  mainWindow.webContents.setUserAgent(USER_AGENT);
  // Open straight to a deep-linked meeting if one was queued before the
  // window existed; otherwise the Meet home page.
  //
  // Not before the dark-mode override has been acknowledged, though. The
  // override only becomes part of the session's state once the renderer has
  // confirmed it, and a navigation that commits first takes the window back
  // to light: the signed-in Meet home page is served by Meet's service worker
  // and commits within a few milliseconds, which beats the round trip. The
  // wait is bounded so a wedged renderer can't hold the window blank.
  const initialUrl = pendingDeepLink || MEET_URL;
  pendingDeepLink = null;
  Promise.race([applyMeetTheme(), new Promise((resolve) => setTimeout(resolve, 1000))])
    .then(() => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.loadURL(initialUrl);
    });

  // Track whether the user is in a meeting (URL matches xxx-yyyy-zzz pattern).
  // Always-on-top is gated on this so it only activates during calls,
  // not on the lobby. Both `did-navigate` (full page loads) and
  // `did-navigate-in-page` (Meet's SPA route changes) are needed.
  mainWindow.webContents.on('did-navigate', checkMeetingState);
  mainWindow.webContents.on('did-navigate-in-page', checkMeetingState);
  // A crashed/killed renderer means the call is over even though no navigation
  // happened — without this the "leave" event would never fire.
  mainWindow.webContents.on('render-process-gone', () => {
    cancelInstantCopy('renderer gone');
    commitPhase('away', 'renderer-gone');
  });
  // A renderer crash closes the DevTools session and its dark-mode override
  // with it. Put it back as the replacement renderer starts its first load.
  mainWindow.webContents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && meetDarkWanted() && !mainWindow.webContents.debugger.isAttached()) applyMeetTheme();
  });
  // Belt and braces: re-assert the override on every main-frame commit. It's
  // one round trip and a no-op when the session already carries it.
  mainWindow.webContents.on('did-navigate', () => {
    if (meetDarkWanted()) applyMeetTheme();
  });
  // The override lives in the debugger session, so it goes when the session
  // does — a renderer swap Chromium couldn't carry it across, DevTools being
  // opened on the window, a wake from a long sleep. Short of a navigation
  // nothing above would notice, and the page would sit there in light.
  // Deferred so that DevTools, if that's what took the session, has settled;
  // if it still holds the window the re-attach fails and is logged, no worse.
  mainWindow.webContents.debugger.on('detach', (_e, reason) => {
    if (!meetDarkWanted() || Date.now() < meetThemeDetachingUntil) return;
    console.log(`[meetloaf] dark theme session detached (${reason}), re-applying`);
    setTimeout(() => applyMeetTheme(), 1000);
  });
  startPhasePoll();

  // Inject a thin draggable strip across the top of every Meet page so the
  // user can grab the window. Without this, Meet's content extends edge-to-edge
  // under our traffic lights and captures pointer events that would otherwise
  // hit the OS-reserved drag region. The strip is transparent and sized to
  // match the traffic-light row, so it overlaps with very little Meet UI.
  const DRAG_REGION_CSS = `
    /* Thin draggable strip across the very top of the window. */
    html::before {
      content: '';
      display: block;
      position: fixed;
      top: 0;
      left: 0;
      right: 0;
      height: 28px;
      -webkit-app-region: drag;
      z-index: 2147483647;
    }
    /* Push Meet's top header right so the hamburger / logo don't sit
       under the traffic lights. 76px clears the close/min/max trio
       plus a small gap. */
    header[role="banner"],
    body > header,
    body header[class],
    [role="banner"] {
      padding-left: 76px !important;
      box-sizing: border-box !important;
    }
  `;
  mainWindow.webContents.on('dom-ready', () => {
    // Only needed under the hidden macOS title bar; with a native frame the
    // strip would just eat clicks on Meet's header.
    if (IS_MAC) mainWindow.webContents.insertCSS(DRAG_REGION_CSS).catch(() => {});
    syncPresentTabToPage();
    mainWindow.webContents.executeJavaScript(MEET_INJECTION).catch(() => {});
    if (IS_WAYLAND) mainWindow.webContents.executeJavaScript(WAYLAND_SHARE_INJECTION).catch(() => {});
  });

  mainWindow.on('close', (e) => {
    if (app.isQuitting) return;
    // Hiding is only safe when something can bring the window back: the Dock
    // on macOS, the tray icon elsewhere. Without a tray on Windows/Linux a
    // hidden window is unreachable, so treat close as quit instead. (On
    // macOS the Dock is only hidden while a tray exists — see applyDockPrefs.)
    if (!IS_MAC && !tray) {
      app.isQuitting = true;
      app.quit();
      return;
    }
    e.preventDefault();
    mainWindow.hide();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
    // Nothing is feeding the viewer any more; an orphaned black window would
    // just be confusing.
  });

  mainWindow.webContents.on('did-create-window', (win, details) => {
    if ((details.url || '').startsWith('https://accounts.google.com')) return;
    adoptPresentationWindow(win);
  });

  mainWindow.webContents.setWindowOpenHandler(({ url, frameName }) => {
    // Our own presentation viewer, opened by the injected script. Named so we
    // can tell it apart from Meet's own transient about:blank popups below.
    // Google auth popups stay in-app.
    if (url.startsWith('https://accounts.google.com')) {
      return { action: 'allow' };
    }
    // Windows Meet opens programmatically (e.g. Picture-in-Picture, transient
    // popups) arrive with about:blank / blob: / data: URLs. Let them open
    // in-app — handing these to shell.openExternal throws "No application
    // found to open URL" (macOS has no handler for about:blank).
    if (!/^https?:\/\//i.test(url)) {
      // A presentation window with a configured screen or size: keep it
      // hidden until adoptPresentationWindow() has placed it, so it doesn't
      // open at Meet's position and then jump. The bounds go in here too when
      // they don't depend on Meet's size, which spares a resize as well;
      // these override the features string Meet passed to window.open.
      if (expectingPresentationWindow()) {
        const placement = presentationPlacement();
        const display = placement.display ||
          screen.getDisplayMatching(mainWindow && !mainWindow.isDestroyed() ? mainWindow.getBounds() : { x: 0, y: 0, width: 1, height: 1 });
        const bounds = presentationBoundsOn(display, placement, null);
        return { action: 'allow', overrideBrowserWindowOptions: { show: false, ...(bounds || {}) } };
      }
      return { action: 'allow' };
    }
    // Real external links go to the user's browser.
    shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });

}

// Resolves true if a matching control was found and clicked.
function clickByAriaLabel(patternSource) {
  if (!mainWindow || mainWindow.isDestroyed()) return Promise.resolve(false);
  const js = `
    (() => {
      const re = new RegExp(${JSON.stringify(patternSource)}, 'i');
      const els = document.querySelectorAll('[role="button"][aria-label], button[aria-label]');
      for (const el of els) {
        if (re.test(el.getAttribute('aria-label') || '')) {
          el.click();
          return true;
        }
      }
      return false;
    })();
  `;
  return mainWindow.webContents.executeJavaScript(js).then((ok) => ok === true, () => false);
}

// Cmd+W: hang up if connected. Outside a call there's no "Leave call" button —
// the pre-join screen and the "You left the meeting" screen have none — so
// Cmd+W did nothing and you were stuck there with no way back but the mouse.
// Fall back to the Meet home page whenever we're still on a meeting URL.
async function leaveMeeting() {
  if (await clickByAriaLabel('leave call')) return;
  if (!isInActiveMeeting()) return;
  mainWindow.loadURL(MEET_URL);
}

// Starts sharing your screen: clicks Meet's own Share screen button, which then
// opens the usual picker (MeetLoaf's on Windows/X11, the portal on Wayland).
// Run as a user gesture: Chromium only lets getDisplayMedia() start from one,
// and a hotkey fired from outside the window isn't. Matches the button by
// label or by its icon, the same way the Present-a-tab popover finds it.
function shareScreen() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const js = `
    (() => {
      const btn = document.querySelector('button[aria-label="Share screen" i]')
        || Array.from(document.querySelectorAll('button i.google-symbols'))
          .find((i) => i.textContent.trim() === 'computer_arrow_up')?.closest('button');
      if (!btn) return false;
      btn.click();
      return true;
    })();
  `;
  mainWindow.webContents.executeJavaScript(js, true)
    .then((ok) => { if (!ok) console.log('[meetloaf] share: no Share screen button (not in a call?)'); })
    .catch(() => {});
}

function parseRepoSlug() {
  const url = pkg.repository?.url || '';
  const m = url.match(/github\.com[:/]([^/]+)\/([^/.]+?)(?:\.git)?$/);
  if (!m) return null;
  const slug = `${m[1]}/${m[2]}`;
  if (/\bOWNER\b/i.test(slug) || /\bREPO\b/i.test(slug)) return null;
  return slug;
}

function versionIsNewer(latest, current) {
  const pa = latest.split('.').map((n) => parseInt(n, 10) || 0);
  const pb = current.split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const a = pa[i] || 0;
    const b = pb[i] || 0;
    if (a !== b) return a > b;
  }
  return false;
}

let lastUpdateCheckAt = 0;
const UPDATE_CHECK_MIN_INTERVAL_MS = 6 * 60 * 60 * 1000;

// ─── Auto-update (Windows and Linux AppImage) ──────────────────────────────
//
// electron-updater downloads the new installer and runs it. On Linux that only
// applies to the AppImage ($APPIMAGE is set by its runtime), which updates by
// swapping its own file; the .deb is owned by apt/dpkg, so it keeps the
// notify-and-open-the-page path rather than escalating to root behind the
// user's back. Not macOS, and that isn't an oversight: on macOS electron-updater drives Squirrel.Mac, which
// verifies the downloaded app's code signature before applying it. MeetLoaf is
// ad-hoc signed (no Apple Developer ID), so that check fails and there is no
// flag to skip it — the verification is precisely what stops an update being
// swapped in transit. macOS therefore keeps the notify-and-open-the-page path
// below until a Developer ID exists, at which point this becomes a two-line
// change: drop the IS_WIN gate and add "zip" to mac.target.
//
// Requires the repo to be public, or the metadata request 404s exactly like
// the GitHub API path did.
let autoUpdater = null;
let updateDownloaded = false;

function initAutoUpdater() {
  // Unpackaged runs have no app-update.yml, and electron-updater throws rather
  // than degrading, so `npm start` would break.
  if (!(IS_WIN || (IS_LINUX && process.env.APPIMAGE)) || !app.isPackaged) return;
  try {
    ({ autoUpdater } = require('electron-updater'));
  } catch (err) {
    console.warn(`electron-updater unavailable: ${err.message}`);
    return;
  }
  // Ask before spending someone's bandwidth on a ~100MB installer.
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on('update-available', async (info) => {
    const { response } = await dialog.showMessageBox(updateParent(), {
      type: 'info',
      message: `MeetLoaf ${info.version} is available.`,
      detail: `You have ${app.getVersion()}. Download it now?`,
      buttons: ['Download', 'Later'],
      defaultId: 0,
      cancelId: 1
    });
    if (response === 0) autoUpdater.downloadUpdate().catch((err) => {
      console.error(`Update download failed: ${err.message}`);
    });
  });

  autoUpdater.on('update-downloaded', async (info) => {
    updateDownloaded = true;
    const { response } = await dialog.showMessageBox(updateParent(), {
      type: 'info',
      message: `MeetLoaf ${info.version} is ready to install.`,
      detail: 'Installing restarts the app. It will also install by itself next time you quit.',
      buttons: ['Restart now', 'Later'],
      defaultId: 0,
      cancelId: 1
    });
    if (response !== 0) return;
    // quitAndInstall spawns the installer and quits. The before-quit handler
    // may hold the quit briefly to flush a Home Assistant "leave" — that's
    // fine, the installer waits for the process to exit either way.
    app.isQuitting = true;
    autoUpdater.quitAndInstall();
  });

  autoUpdater.on('error', (err) => {
    console.error(`Auto-update error: ${err && err.message}`);
  });
}

// Where update prompts attach. A check started from Settings puts its dialogs
// over Settings rather than over a main window that may be sitting behind it;
// background checks go back to the main window.
let updateDialogParent = null;

function updateParent() {
  return updateDialogParent && !updateDialogParent.isDestroyed() ? updateDialogParent : mainWindow;
}

// Every check resolves to a plain result so Settings can show it inline:
// { status: 'latest' | 'available' | 'error' | 'unconfigured', current, latest?, error? }.
// Manual checks from a menu also want to hear "you're up to date" or an error
// as a dialog; background ones, and Settings (`inline`), stay quiet about those.
// An available update always prompts, since that's where the Download button is.
function reportLatest(current, { manual, inline }) {
  if (manual && !inline) {
    dialog.showMessageBox(updateParent(), {
      type: 'info',
      message: `You're on the latest version (${current}).`
    });
  }
  return { status: 'latest', current };
}

function reportError(current, err, { manual, inline }) {
  const message = err && err.message ? err.message : String(err);
  if (manual && !inline) {
    dialog.showMessageBox(updateParent(), {
      type: 'warning',
      message: 'Could not check for updates.',
      detail: message
    });
  }
  return { status: 'error', current, error: message };
}

async function checkForUpdatesWin(opts) {
  const current = app.getVersion();
  if (updateDownloaded) {
    // Already fetched and waiting; re-running the check would find nothing new.
    autoUpdater.emit('update-downloaded', { version: 'the downloaded update' });
    return { status: 'available', current };
  }
  try {
    // 'update-available' has already prompted by the time this resolves.
    const result = await autoUpdater.checkForUpdates();
    const latest = result && result.updateInfo && result.updateInfo.version;
    if (latest && versionIsNewer(latest, current)) return { status: 'available', current, latest };
    return reportLatest(current, opts);
  } catch (err) {
    console.error(`Update check failed: ${err && err.message}`);
    return reportError(current, err, opts);
  }
}

async function checkForUpdates({ manual = false, inline = false, parent = null } = {}) {
  if (!manual && Date.now() - lastUpdateCheckAt < UPDATE_CHECK_MIN_INTERVAL_MS) return null;
  updateDialogParent = parent;
  lastUpdateCheckAt = Date.now();
  const opts = { manual, inline };
  return autoUpdater ? checkForUpdatesWin(opts) : checkForUpdatesViaReleasePage(opts);
}

// macOS (and any unpackaged run): compare tags and offer to open the release
// page. No download, no install — see the note above.
async function checkForUpdatesViaReleasePage(opts) {
  const current = app.getVersion();

  const slug = parseRepoSlug();
  if (!slug) {
    if (opts.manual && !opts.inline) {
      dialog.showMessageBox(updateParent(), {
        type: 'info',
        message: 'Update checks are not configured.',
        detail: 'Set "repository.url" in package.json to a real GitHub repo.'
      });
    }
    return { status: 'unconfigured', current };
  }

  try {
    const res = await fetch(`https://api.github.com/repos/${slug}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'MeetLoaf' }
    });
    if (!res.ok) throw new Error(`GitHub API ${res.status}`);
    const release = await res.json();
    const latest = String(release.tag_name || '').replace(/^v/, '');

    if (!latest || !versionIsNewer(latest, current)) return reportLatest(current, opts);

    // Not awaited: Settings should say "available" now, not after the user
    // gets round to answering the dialog.
    dialog.showMessageBox(updateParent(), {
      type: 'info',
      message: `MeetLoaf ${latest} is available.`,
      detail: `You have ${current}. Open the release page to download?`,
      buttons: ['Download', 'Later'],
      defaultId: 0,
      cancelId: 1
    }).then(({ response }) => {
      if (response === 0) shell.openExternal(release.html_url);
    });
    return { status: 'available', current, latest };
  } catch (err) {
    return reportError(current, err, opts);
  }
}

ipcMain.handle('app:version', () => app.getVersion());
ipcMain.handle('update:check', () => checkForUpdates({ manual: true, inline: true, parent: settingsWindow }));

function toggleMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isVisible() && mainWindow.isFocused()) {
    mainWindow.hide();
  } else {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
}

function buildTrayMenu() {
  return Menu.buildFromTemplate([
    { label: 'Show / Hide MeetLoaf', click: () => toggleMainWindow() },
    ...(presentTabEnabled() ? [{ label: 'Present a Browser Tab…', click: () => presentInBrowser() }] : []),
    { type: 'separator' },
    { label: 'Settings…', click: () => openSettingsWindow() },
    { label: 'Check for Updates…', click: () => checkForUpdates({ manual: true }) },
    { type: 'separator' },
    { label: 'Quit MeetLoaf', click: () => { app.isQuitting = true; app.quit(); } }
  ]);
}


function createTray() {
  // macOS wants a monochrome "Template" image it can tint for the menu bar.
  // The Windows notification area has no tinting, and a black glyph vanishes
  // on the dark taskbar, so use the full-colour app icon there.
  const iconPath = path.join(__dirname, IS_MAC ? 'trayTemplate.png' : 'tray.png');
  if (!fs.existsSync(iconPath)) {
    console.warn('Tray icon missing — run npm run icon to build it');
    return;
  }
  const image = nativeImage.createFromPath(iconPath);
  if (IS_MAC) image.setTemplateImage(true); // macOS auto-tints for menu bar appearance
  tray = new Tray(image);
  tray.setToolTip('MeetLoaf');
  // Left-click toggles the window; right-click (and ctrl-click) opens the menu.
  tray.on('click', () => toggleMainWindow());
  // Linux tray icons are StatusNotifierItems: the desktop draws the menu, so
  // popUpContextMenu is a no-op there and the menu has to be attached up
  // front. GNOME (AppIndicator) opens it on any click; that's fine, as the
  // first item is Show / Hide.
  if (IS_LINUX) tray.setContextMenu(buildTrayMenu());
  else tray.on('right-click', () => tray.popUpContextMenu(buildTrayMenu()));
}

function openWelcomeWindow() {
  if (welcomeWindow && !welcomeWindow.isDestroyed()) {
    welcomeWindow.show();
    welcomeWindow.focus();
    return;
  }
  welcomeWindow = new BrowserWindow({
    width: 640,
    height: 540,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    transparent: true,
    frame: false,
    backgroundColor: '#00000000',
    title: 'Welcome to MeetLoaf',
    webPreferences: {
      preload: path.join(__dirname, 'welcome', 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false
    }
  });
  welcomeWindow.setMenuBarVisibility(false);
  welcomeWindow.webContents.session.clearCache();
  welcomeWindow.loadFile(path.join(__dirname, 'welcome', 'index.html'));
  welcomeWindow.on('closed', () => { welcomeWindow = null; });
}

ipcMain.on('welcome:show', () => openWelcomeWindow());

// ─── macOS screen-share plumbing ───────────────────────────────────────────
// Electron's own `useSystemPicker` path (lib/browser/api/session.ts) shows
// ScreenCaptureKit's picker by answering with a fake window source whose id
// is `window:<kMacOsNativePickerId = -4>:<unique negative n>`. It never adds
// audio, so we produce the same source ourselves and attach audio to it.
// Re-check session.ts on Electron upgrades in case the magic id changes.
let macPickerWindowId = -1;
function nextMacSystemPickerSource() {
  return { id: `window:-4:${macPickerWindowId--}`, name: '' };
}

function macSystemPickerAvailable() {
  try {
    return process._linkedBinding('electron_browser_desktop_capturer').isDisplayMediaSystemPickerAvailable();
  } catch {
    return parseInt(os.release(), 10) >= 24; // Darwin 24 = macOS 15
  }
}

// System audio on macOS comes from a CoreAudio process tap, which needs
// macOS 14.2 (Darwin 23.2) — Electron has no fallback below that, and a
// failed audio device fails the whole getDisplayMedia() call. The
// 'loopbackWithoutChrome' device (what Chrome uses for restrictOwnAudio)
// excludes MeetLoaf's own output, so the call's audio isn't fed back to
// the other participants as an echo.
const MAC_SYSTEM_AUDIO = IS_MAC && (() => {
  const [major, minor] = os.release().split('.').map((n) => parseInt(n, 10));
  return major > 23 || (major === 23 && minor >= 2);
})();

// ─── Screen-share source picker (Windows / Linux) ──────────────────────────
// macOS delegates this to ScreenCaptureKit's native picker. Everywhere else
// getDisplayMedia() lands in our handler with no UI, so we show a small modal
// listing screens and windows. Resolves { id, audio } or null on cancel.
let pickerWindow = null;
let pickerResolve = null;

function pickDisplaySource(sources) {
  // A second share request while the picker is open replaces the first.
  if (pickerResolve) { pickerResolve(null); pickerResolve = null; }
  if (pickerWindow && !pickerWindow.isDestroyed()) pickerWindow.close();

  const payload = {
    systemAudio: IS_WIN,
    sources: sources.map((s) => ({
      id: s.id,
      name: s.name,
      kind: s.id.startsWith('screen:') ? 'screen' : 'window',
      thumbnail: s.thumbnail.isEmpty() ? '' : s.thumbnail.toDataURL(),
      icon: s.appIcon && !s.appIcon.isEmpty() ? s.appIcon.toDataURL() : ''
    }))
  };

  return new Promise((resolve) => {
    pickerResolve = resolve;
    pickerWindow = new BrowserWindow({
      width: 760,
      height: 560,
      parent: mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined,
      modal: !!(mainWindow && !mainWindow.isDestroyed()),
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      title: 'Share your screen',
      autoHideMenuBar: true,
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#1e1e1e' : '#f5f5f7',
      webPreferences: {
        preload: path.join(__dirname, 'picker', 'preload.js'),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false
      }
    });
    pickerWindow.setMenuBarVisibility(false);
    pickerWindow.loadFile(path.join(__dirname, 'picker', 'index.html'));
    pickerWindow.webContents.once('did-finish-load', () => {
      if (pickerWindow && !pickerWindow.isDestroyed()) {
        pickerWindow.webContents.send('picker:sources', payload);
      }
    });
    pickerWindow.on('closed', () => {
      pickerWindow = null;
      // Closed without choosing = cancel.
      if (pickerResolve === resolve) { pickerResolve = null; resolve(null); }
    });
  });
}

ipcMain.on('picker:choose', (_e, choice) => {
  const resolve = pickerResolve;
  pickerResolve = null;
  if (resolve) {
    resolve(choice && typeof choice.id === 'string'
      ? { id: choice.id, audio: choice.audio === true }
      : null);
  }
  if (pickerWindow && !pickerWindow.isDestroyed()) pickerWindow.close();
});

// ─── Permissions ───────────────────────────────────────────────────────────
//
// What the OS will tell us is uneven, and the panel is honest about that rather
// than inventing certainty:
//
//   camera / microphone  readable on macOS and Windows; promptable on macOS
//                        only, and only while the status is not-determined —
//                        once denied the OS never asks again and Settings is
//                        the only route.
//   screen               readable on macOS. Windows always reports granted
//                        because it has no such permission, so the row is
//                        dropped there rather than shown as a permanent tick.
//   local network        macOS 15+ gates LAN access and Electron exposes no way
//                        to read or request it. The only available signal is
//                        whether a LAN connection actually succeeds, so this row
//                        is probed rather than queried. It is the permission
//                        that silently broke Home Assistant webhooks for six
//                        days, which is why it is worth surfacing imperfectly.
const SETTINGS_PANES = {
  darwin: {
    camera: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Camera',
    microphone: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
    screen: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
    localNetwork: 'x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork'
  },
  win32: {
    camera: 'ms-settings:privacy-webcam',
    microphone: 'ms-settings:privacy-microphone'
  }
};

function settingsPane(id) {
  return (SETTINGS_PANES[process.platform] || {})[id] || null;
}

function mediaStatus(type) {
  try {
    return systemPreferences.getMediaAccessStatus(type);
  } catch {
    // Linux, or an Electron that doesn't implement it for this type.
    return 'unknown';
  }
}

function permissionRows() {
  const rows = [
    { id: 'camera', label: 'Camera', detail: 'Needed for video in meetings.', status: mediaStatus('camera') },
    { id: 'microphone', label: 'Microphone', detail: 'Needed to be heard in meetings.', status: mediaStatus('microphone') }
  ];

  if (IS_MAC) {
    rows.push({ id: 'screen', label: 'Screen Recording', detail: 'Needed to share your screen.', status: mediaStatus('screen') });
    rows.push({
      id: 'localNetwork',
      label: 'Local Network',
      detail: 'Needed to reach Home Assistant on your network.',
      status: 'untested',
      testable: true
    });
  }

  return rows.map((r) => ({
    ...r,
    // askForMediaAccess only prompts from not-determined, and only on macOS.
    canPrompt: IS_MAC && r.status === 'not-determined' && (r.id === 'camera' || r.id === 'microphone'),
    pane: !!settingsPane(r.id)
  }));
}

ipcMain.handle('permissions:get', () => ({ platform: process.platform, rows: permissionRows() }));

ipcMain.handle('permissions:request', async (_e, id) => {
  if (!IS_MAC || (id !== 'camera' && id !== 'microphone')) {
    return { ok: false, error: 'This permission can only be changed in system settings' };
  }
  try {
    const granted = await systemPreferences.askForMediaAccess(id);
    return { ok: granted, status: mediaStatus(id) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('permissions:open-settings', async (_e, id) => {
  const pane = settingsPane(id);
  if (!pane) return { ok: false, error: 'No settings pane for this permission on this platform' };
  try {
    await shell.openExternal(pane);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// Probes the configured Home Assistant base URL with a plain GET of the root,
// so it can't trigger an automation the way firing a webhook would.
ipcMain.handle('permissions:test-local-network', async () => {
  const ha = haConfig();
  if (!ha.baseUrl) {
    return { ok: false, status: 'unconfigured', error: 'Set a Home Assistant base URL first (Home Assistant tab)' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    // net.fetch, matching haSend. Probing with the global fetch would report
    // "blocked" on a machine where Home Assistant works perfectly, because only
    // the Chromium stack holds the local-network grant.
    await net.fetch(ha.baseUrl, { method: 'GET', signal: controller.signal });
    return { ok: true, status: 'granted', detail: `Reached ${haRedact(ha.baseUrl)}` };
  } catch (err) {
    return { ok: false, status: 'blocked', error: describeFetchError(err, 5000) };
  } finally {
    clearTimeout(timer);
  }
});

// Config-location management
ipcMain.handle('config-path:get', () => ({
  current: USER_CONFIG,
  default: DEFAULT_CONFIG_PATH,
  isDefault: USER_CONFIG === DEFAULT_CONFIG_PATH
}));

function removeOldConfig(oldPath) {
  if (!oldPath || oldPath === USER_CONFIG) return;
  try {
    if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
  } catch (err) {
    console.warn('Could not delete old config at', oldPath, '-', err.message);
  }
}

ipcMain.handle('config-path:choose', async () => {
  const parent = settingsWindow && !settingsWindow.isDestroyed() ? settingsWindow : mainWindow;
  const result = await dialog.showOpenDialog(parent, {
    properties: ['openDirectory', 'createDirectory'],
    title: 'Choose where to store MeetLoaf config',
    buttonLabel: 'Use this folder',
    defaultPath: path.dirname(USER_CONFIG)
  });
  if (result.canceled || !result.filePaths.length) return { ok: false, canceled: true };

  const dir = result.filePaths[0];
  const target = path.join(dir, 'config.json');
  // Refuse a no-op (picking the folder you're already in).
  if (target === USER_CONFIG) return { ok: true, path: target };

  const oldPath = USER_CONFIG;

  if (fs.existsSync(target)) {
    const choice = await dialog.showMessageBox(parent, {
      type: 'question',
      buttons: ['Use existing', 'Replace with current', 'Cancel'],
      defaultId: 0,
      cancelId: 2,
      message: 'A config.json already exists in that folder.',
      detail: 'Load the existing settings, or overwrite that file with your current settings?'
    });
    if (choice.response === 2) return { ok: false, canceled: true };
    if (choice.response === 1) {
      fs.writeFileSync(target, JSON.stringify(config, null, 2) + '\n', 'utf8');
    }
    // response === 0: keep existing as-is
  } else {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(target, JSON.stringify(config, null, 2) + '\n', 'utf8');
  }

  USER_CONFIG = target;
  CONFIG_DIR = dir;
  writePointer(target);
  // Move semantics: drop the old file once the new one is safely in place.
  removeOldConfig(oldPath);
  loadConfig();
  applyWindowPrefs();
  registerShortcuts();

  return { ok: true, path: target };
});

ipcMain.handle('config-path:reset', async () => {
  if (USER_CONFIG === DEFAULT_CONFIG_PATH) return { ok: true, path: USER_CONFIG };
  const oldPath = USER_CONFIG;
  fs.mkdirSync(DEFAULT_CONFIG_DIR, { recursive: true });
  if (fs.existsSync(oldPath)) {
    fs.copyFileSync(oldPath, DEFAULT_CONFIG_PATH);
  }
  USER_CONFIG = DEFAULT_CONFIG_PATH;
  CONFIG_DIR = DEFAULT_CONFIG_DIR;
  writePointer(USER_CONFIG);
  removeOldConfig(oldPath);
  loadConfig();
  return { ok: true, path: USER_CONFIG };
});
ipcMain.on('welcome:dismiss', () => {
  // Persist that the user has seen the tour. Direct write rather than
  // saveConfig() to avoid re-firing applyWindowPrefs / registerShortcuts
  // for an unrelated change.
  config.welcomeSeen = true;
  try {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
    fs.writeFileSync(USER_CONFIG, JSON.stringify(config, null, 2) + '\n', 'utf8');
  } catch (err) {
    console.error('Failed to save welcomeSeen:', err.message);
  }
  if (welcomeWindow && !welcomeWindow.isDestroyed()) welcomeWindow.close();
});

function openSettingsWindow() {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.show();
    settingsWindow.focus();
    return;
  }

  settingsWindow = new BrowserWindow({
    width: 620,
    height: 540, // fixed; panel scrolls internally if a tab overflows
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    title: 'MeetLoaf Settings',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1e1e1e' : '#f5f5f7',
    webPreferences: {
      preload: path.join(__dirname, 'settings', 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false
    }
  });

  // Hide the default menu bar visual noise on the settings window
  settingsWindow.setMenuBarVisibility(false);
  // Clear any cached CSS/JS so iterations during dev are picked up.
  settingsWindow.webContents.session.clearCache();
  // If main is currently floating, make sure settings floats higher.
  if (config.window?.alwaysOnTop) {
    settingsWindow.setAlwaysOnTop(true, 'floating', 2);
  }
  settingsWindow.loadFile(path.join(__dirname, 'settings', 'index.html'));

  settingsWindow.on('closed', () => {
    settingsWindow = null;
    // Always re-register shortcuts when settings closes — covers the case
    // where the user closed mid-recording without saving.
    recordingShortcut = false;
    registerShortcuts();
  });
}

// IPC: settings window <-> main process
ipcMain.handle('config:get', () => {
  return JSON.parse(JSON.stringify(config));
});

// Connected displays, for the Screens tab. The main process decides what a
// display is called; the renderer only draws the list.
ipcMain.handle('screens:list', () => listDisplays());

ipcMain.handle('config:save', (_e, next) => {
  if (!next || typeof next !== 'object') return { ok: false, error: 'Invalid config' };
  const result = saveConfig(next);
  if (result.ok) {
    registerShortcuts();
    // The View menu's "Present a Browser Tab…" follows the setting.
    buildMenu();
    syncPresentTabToPage();
  }
  return result;
});

// While the recorder input is focused, unregister all shortcuts so
// the user can re-bind keys that are currently in use without those keys
// being swallowed by the existing binding. The `recordingShortcut` flag
// also short-circuits the local before-input-event handler so local
// shortcuts don't fire while the user is typing one in the recorder.
ipcMain.on('recording:start', () => {
  recordingShortcut = true;
  globalShortcut.unregisterAll();
});

ipcMain.on('recording:stop', () => {
  recordingShortcut = false;
  registerShortcuts();
});

// Auto-resize the settings window to fit its content. Renderer measures
// document scroll height after layout (and on every layout change) and sends
// it here. We clamp to a sane range to avoid runaway sizes.
ipcMain.on('settings:resize', (_e, height) => {
  if (!settingsWindow || settingsWindow.isDestroyed()) return;
  const h = Math.max(200, Math.min(1200, Math.ceil(Number(height) || 0)));
  if (h <= 0) return;
  const [w] = settingsWindow.getContentSize();
  settingsWindow.setContentSize(w, h);
});

function buildMenu() {
  const template = [
    {
      label: app.name,
      submenu: [
        { role: 'about' },
        { label: 'Check for Updates\u2026', click: () => checkForUpdates({ manual: true }) },
        { type: 'separator' },
        { label: 'Settings\u2026', accelerator: 'CmdOrCtrl+,', click: () => openSettingsWindow() },
        { type: 'separator' },
        // Hide / Hide Others / Show All are macOS app-menu conventions with
        // no Windows or Linux equivalent.
        ...(IS_MAC
          ? [{ role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }]
          : []),
        { role: 'quit' }
      ]
    },
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { label: 'Pop Out / Re-dock Presentation', click: () => togglePresentationWindow() },
        // For windows dragged elsewhere, or a screen that came back.
        { label: 'Move Windows to Their Screens', visible: screensConfigured(), click: () => applyScreenPrefs() },
        { label: 'Present a Browser Tab\u2026', visible: presentTabEnabled(), click: () => presentInBrowser() },
        { type: 'separator' },
        { role: 'togglefullscreen' }
      ]
    },
    { role: 'windowMenu' }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// Local (app-focused) shortcuts: accelerator -> handler. Populated by
// registerShortcuts() and consumed by the before-input-event listener
// attached to every MeetLoaf webContents.
const localShortcutMap = new Map();
let recordingShortcut = false;

// Map e.code (DOM physical key) to the same accelerator key tokens the
// settings recorder produces, so the strings match exactly.
const INPUT_CODE_TO_KEY = (() => {
  const m = {};
  for (let c = 65; c <= 90; c++) m[`Key${String.fromCharCode(c)}`] = String.fromCharCode(c);
  for (let d = 0; d <= 9; d++) m[`Digit${d}`] = String(d);
  for (let f = 1; f <= 24; f++) m[`F${f}`] = `F${f}`;
  Object.assign(m, {
    // Electron accelerators take the literal character for punctuation keys,
    // not the DOM event.code name. Registering "Backquote" throws outright, so
    // every punctuation binding silently failed at startup — visible only as a
    // console warning nobody sees unless they run the app from a terminal.
    Backquote: '`', Minus: '-', Equal: '=',
    BracketLeft: '[', BracketRight: ']',
    Backslash: '\\', Semicolon: ';', Quote: "'",
    Comma: ',', Period: '.', Slash: '/',
    Space: 'Space', Enter: 'Enter', Tab: 'Tab',
    ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
    Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown',
    Insert: 'Insert', Delete: 'Delete'
  });
  return m;
})();

function accelFromInput(input) {
  const mods = input.modifiers || [];
  const parts = [];
  // `meta` is ⌘ on macOS but the Windows/Super key elsewhere.
  if (mods.includes('meta')) parts.push(IS_MAC ? 'Cmd' : 'Super');
  if (mods.includes('control')) parts.push('Ctrl');
  if (mods.includes('alt')) parts.push('Alt');
  if (mods.includes('shift')) parts.push('Shift');
  const key = INPUT_CODE_TO_KEY[input.code];
  if (!key) return null;
  parts.push(key);
  return parts.join('+');
}

function attachLocalShortcuts(webContents) {
  webContents.on('before-input-event', (event, input) => {
    if (recordingShortcut) return;
    if (input.type !== 'keyDown') return;
    const accel = accelFromInput(input);
    if (!accel) return;
    const action = localShortcutMap.get(accel);
    if (!action) return;
    event.preventDefault();
    action();
  });
}

function registerShortcuts() {
  globalShortcut.unregisterAll();
  localShortcutMap.clear();
  const s = config.shortcuts || {};

  const bind = (entry, fn) => {
    const accel = normalizeAccelerator(entry?.accelerator);
    if (!accel) return;
    if (entry.global) {
      try {
        const ok = globalShortcut.register(accel, fn);
        if (!ok) console.warn(`Shortcut unavailable: ${accel}`);
      } catch (err) {
        console.warn(`Failed to register ${accel}: ${err.message}`);
      }
    } else {
      // Last write wins if two local shortcuts share an accelerator —
      // same constraint applies to global ones via the OS.
      localShortcutMap.set(accel, fn);
    }
  };

  for (const [name, fn] of Object.entries(SHORTCUT_ACTIONS)) {
    // Switched off in Settings: don't hold on to its key either.
    if (name === 'presentTab' && !presentTabEnabled()) continue;
    bind(s[name], fn);
  }
}

// Keyed by config.shortcuts name. Also reachable as `meetloaf --shortcut=<name>`
// (see second-instance), which is how hotkeys work where globalShortcut can't:
// on GNOME 50 Wayland the GlobalShortcuts portal rejects Electron's bind
// (electron/electron#51875), so the desktop's own custom shortcuts run the
// command instead.
const SHORTCUT_ACTIONS = {
  mute: () => clickByAriaLabel('turn (on|off) microphone'),
  camera: () => clickByAriaLabel('turn (on|off) camera'),
  hand: () => clickByAriaLabel('(raise|lower) hand'),
  toggleWindow: () => toggleMainWindow(),
  newMeeting: () => startInstantMeeting(),
  presentation: () => togglePresentationWindow(),
  presentTab: () => presentInBrowser(),
  share: () => shareScreen(),
  leave: () => leaveMeeting()
};

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    // A hotkey fired from outside: act without raising the window, or muting
    // from another app would yank focus into the meeting.
    const shortcutArg = argv.find((a) => a.startsWith('--shortcut='));
    if (shortcutArg) {
      const action = SHORTCUT_ACTIONS[shortcutArg.slice('--shortcut='.length)];
      if (action) action();
      return;
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
    const deepLink = argv.find((a) => a.startsWith('meet://'));
    if (deepLink) {
      noteExtensionStamp(deepLink);
      handleDeepLink(deepLink);
    }
  });

  // On Windows the registration is a command line. Under `npm start` the
  // executable is the stock electron.exe, which needs the app path passed
  // explicitly or a clicked meet:// link launches an empty Electron.
  if (!IS_MAC && process.defaultApp && process.argv.length >= 2) {
    app.setAsDefaultProtocolClient('meet', process.execPath, [path.resolve(process.argv[1])]);
  } else {
    app.setAsDefaultProtocolClient('meet');
  }

  app.on('open-url', (event, url) => {
    event.preventDefault();
    noteExtensionStamp(url);
    // If we're already running, route it now. If the URL is what launched us
    // (open-url fires before whenReady), just queue it: the startup path opens
    // pendingDeepLink after loadConfig + createWindow. Calling handleDeepLink
    // during the 'ready' emit would run before createWindow and get dropped.
    if (app.isReady()) handleDeepLink(url);
    else pendingDeepLink = normalizeMeetUrl(url);
  });

  // Local shortcuts are routed through each window's webContents. Attaching
  // before any window is created ensures we catch all of them — main,
  // settings, welcome, and any auth popups Google opens.
  app.on('web-contents-created', (_e, wc) => attachLocalShortcuts(wc));

  app.whenReady().then(() => {
    loadConfig();

    // Start as a regular app, unless the Dock icon is configured away — that
    // case is left to applyDockPrefs() below, once the tray exists to bring
    // the window back. Not just an optimisation: dock.show() flips the
    // activation policy asynchronously, so a show() followed by hide() in the
    // same tick ends with the icon showing.
    if (IS_MAC && !config.window?.hideDock) {
      // setActivationPolicy alone doesn't surface the Dock icon — dock.show()
      // is what physically does it.
      app.setActivationPolicy('regular');
      if (app.dock && typeof app.dock.show === 'function') app.dock.show();
      lastAppliedDockHidden = false;
    }

    // Passkey requests have no UI in Electron on macOS/Linux and would hang
    // Google sign-in; this makes them fail at once instead. Windows is left
    // alone: Chromium hands WebAuthn to Windows Hello there, which has its
    // own UI. See passkey-preload.js.
    if (process.platform === 'darwin' || process.platform === 'linux') {
      session.defaultSession.registerPreloadScript({
        type: 'frame',
        filePath: path.join(__dirname, 'passkey-preload.js'),
      });
    }

    session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
      const allowed = ['media', 'mediaKeySystem', 'notifications', 'display-capture', 'picture-in-picture'];
      callback(allowed.includes(permission));
    });

    // Screen sharing: Meet calls getDisplayMedia(); without a registered
    // handler Electron returns no sources and Meet shows "Something went
    // wrong". On macOS 15+ source selection goes to ScreenCaptureKit's
    // native picker; on older macOS we take the primary display.
    //
    // We don't pass Electron's `useSystemPicker: true` for that: its wrapper
    // answers with `{ video }` only, so a shared screen never carried audio.
    // Instead we hand back the same magic "native picker" source ourselves
    // and add system audio alongside it.
    //
    // Windows and Linux on X11 have no system picker, so there the handler is
    // always what runs — and blindly taking sources[0] would share the primary
    // display without asking. Show our own picker instead.
    session.defaultSession.setDisplayMediaRequestHandler(async (req, callback) => {
      try {
        if (IS_MAC) {
          const audio = req.audioRequested && MAC_SYSTEM_AUDIO ? { audio: 'loopbackWithoutChrome' } : {};
          if (macSystemPickerAvailable()) {
            return callback({ video: nextMacSystemPickerSource(), ...audio });
          }
          const screens = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
          return callback(screens.length ? { video: screens[0], ...audio } : {});
        }
        // On Wayland, sources are placeholders until capture starts, and
        // rendering thumbnails for them opens the xdg-desktop-portal dialog
        // just to grab a frame — then gives up after a few seconds and closes
        // it, and capture opens a second one. Nothing shows thumbnails there,
        // so don't ask for them.
        const sources = await desktopCapturer.getSources({
          types: ['screen', 'window'],
          thumbnailSize: IS_WAYLAND ? { width: 0, height: 0 } : { width: 320, height: 180 },
          fetchWindowIcons: !IS_WAYLAND
        });
        if (!sources.length) return callback({});
        // On Wayland the portal dialog opens when capture starts, after this
        // callback, and is the only picker; WAYLAND_SHARE_INJECTION holds the
        // stream back from Meet until the user has chosen there.
        if (IS_WAYLAND) return callback({ video: sources[0] });
        const choice = await pickDisplaySource(sources);
        if (!choice) return callback({});
        const video = sources.find((s) => s.id === choice.id);
        if (!video) return callback({});
        // 'loopback' (system audio) is only implemented on Windows.
        callback(IS_WIN && choice.audio ? { video, audio: 'loopback' } : { video });
      } catch (err) {
        console.error('display-media handler error:', err.message);
        callback({});
      }
    });

    // Windows/Linux deliver the deep link as a launch argument rather than
    // via open-url, so capture it before createWindow() opens the window.
    if (!pendingDeepLink) {
      const argvDeepLink = process.argv.find((a) => a.startsWith('meet://'));
      if (argvDeepLink) {
        noteExtensionStamp(argvDeepLink);
        pendingDeepLink = normalizeMeetUrl(argvDeepLink);
      }
    }

    // OS light/dark switches reach the page live, no reload.
    nativeTheme.on('updated', () => applyMeetTheme());
    // A configured screen that shows up after launch (docking a laptop) gets
    // its windows; Settings sees the new list either way.
    screen.on('display-added', (e, d) => onDisplaysChanged(e, d, true));
    screen.on('display-removed', (e, d) => onDisplaysChanged(e, d, false));
    // Coming back from a long sleep the page has been seen in light, with no
    // navigation and no theme change to hook. Whatever Chromium lost along
    // the way, re-sending the override is one round trip and a no-op when
    // nothing was. The delay lets the renderer and displays come back first;
    // a display returning later gets its own re-apply below.
    // Twice: once when the renderer is back, once more when the displays
    // are — a DisplayLink screen in particular returns well after the wake.
    const reapplyMeetThemeLater = (reason) => () => {
      for (const delay of [MEET_THEME_RESUME_MS, MEET_THEME_RESUME_LATE_MS]) {
        setTimeout(() => {
          if (!meetDarkWanted()) return;
          console.log(`[meetloaf] dark theme re-applied after ${reason}`);
          applyMeetTheme({ fresh: true });
        }, delay);
      }
    };
    powerMonitor.on('resume', reapplyMeetThemeLater('resume'));
    powerMonitor.on('unlock-screen', reapplyMeetThemeLater('unlock'));
    screen.on('display-added', reapplyMeetThemeLater('display added'));

    buildMenu();
    createWindow();
    applyWindowPrefs();
    createTray();
    applyDockPrefs();
    registerShortcuts();

    // First-launch onboarding tour. Migrated configs are flagged
    // welcomeSeen=true in loadConfig() so existing users don't see it.
    if (!config.welcomeSeen) {
      // Small delay so main window is settled visually before the tour pops.
      setTimeout(openWelcomeWindow, 600);
    }

    initAutoUpdater();
    setTimeout(() => checkForUpdates(), 5000);
  });

  // Quitting mid-call is a "leave" — but the default quit tears the process
  // down long before an HTTP request lands, so hold the quit just long enough
  // to flush it. Guarded by haQuitFlushed since our own app.quit() re-enters.
  let haQuitFlushed = false;
  app.on('before-quit', (event) => {
    app.isQuitting = true;
    if (haQuitFlushed) return;
    haQuitFlushed = true;
    if (!haPresent || !haConfig().enabled) return;

    event.preventDefault();
    commitPhase('away', 'quit');
    const finish = () => app.quit();
    Promise.race([
      haPending,
      new Promise((resolve) => setTimeout(resolve, 2500))
    ]).then(finish, finish);
  });

  app.on('will-quit', () => globalShortcut.unregisterAll());

  app.on('activate', () => {
    if (mainWindow) mainWindow.show();
    else if (app.isReady()) createWindow();
  });

  app.on('window-all-closed', () => {
    // Keep running in background on macOS
  });
}

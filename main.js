const { app, BrowserWindow, ipcMain, screen } = require('electron');
const path = require('node:path');
const fs = require('node:fs');

// Usage data is read from credentials already present on this machine, so the
// renderer never needs a Node integration surface beyond this IPC bridge.
const { refreshAll, providers, configPath } = require('./usage-service');
const { listSessionFiles } = require('./codex-files');
const { listQoderSegmentFiles, startOfLocalMonth } = require('./qoder-logs');
// Five months of token history for the logo panel; aggregated in its own module
// because it reads three unrelated local stores.
const { readTokenHistory } = require('./token-history');

// Keep every runtime artifact next to the source instead of in %APPDATA%.
//
// The path MUST be stable across runs. Electron keeps its single-instance lock
// (SingletonLock) inside the userData directory, so a per-run directory would
// give every launch its own lock namespace and silently disable the
// single-instance guard. That mistake produced three stacked notches.
const userDataDir = path.join(__dirname, '.cache', 'userdata');
try {
  fs.mkdirSync(userDataDir, { recursive: true });
  app.setPath('userData', userDataDir);
} catch (error) {
  console.error('[TokenWidget] userData redirect failed:', error.message);
}

// Keep the widget reliable on machines or remote sessions without a usable GPU.
app.disableHardwareAcceleration();
// Cursor persists its session in a SQLite database, read through node:sqlite.
// Only the sqlite flag is passed here. A previous revision also capped the V8
// heap (--max-old-space-size=128 --max-semi-space-size=2), but that cap applies
// to EVERY process (main + renderer + GPU). Measured data on this machine:
// ~967MB of Codex transcripts, a 31MB cc-switch db. A quota refresh overlapping
// a five-month history scan spiked past 128MB and Chromium OOM-killed the
// renderer (render-process-gone reason "killed", see .cache/stderr.log), which
// is exactly the "double-click refresh then the UI dies" report. Defaults apply.
app.commandLine.appendSwitch('js-flags', '--experimental-sqlite');

// Only one widget may run at a time. Without this, repeated launches stack
// transparent windows on top of each other and the user sees several notches.
//
// Instance state is written to .cache/instance.log because external process
// enumeration is not dependable from every shell on this machine; the app
// itself is the most trustworthy witness of how many instances are alive.
const instanceLog = path.join(__dirname, '.cache', 'instance.log');
// The log was append-only and grew forever. Keeping a bounded tail is enough: it
// only ever gets read to explain a launch that misbehaved just now.
const INSTANCE_LOG_LIMIT = 64 * 1024;

// Crash/exit forensics: the previous launch vanished on a logo double-click
// WITHOUT any error (no exception, no render-process-gone, no
// window-all-closed in the logs) — the process was simply gone on the next
// poll, and run-err.log even ended with "^C". Until the trigger is identified,
// every lifecycle edge is logged synchronously so the next disappearance
// leaves a trail saying which path it took.
process.on('uncaughtException', (error) => {
  try {
    fs.appendFileSync(instanceLog,
      `${new Date().toISOString()} pid=${process.pid} UNCAUGHT ${error?.stack || error}\n`);
  } catch { /* logging must never throw */ }
});
process.on('unhandledRejection', (reason) => {
  try {
    fs.appendFileSync(instanceLog,
      `${new Date().toISOString()} pid=${process.pid} UNHANDLED-REJECTION ${reason?.stack || reason}\n`);
  } catch { /* logging must never throw */ }
});

function logInstanceSync(event) {
  const line = `${new Date().toISOString()} pid=${process.pid} ${event}\n`;
  try { fs.appendFileSync(instanceLog, line); } catch { /* best effort */ }
  console.log(`[TokenWidget] ${line.trim()}`);
}

// Hover/lifecycle tracing is opt-in. The original investigation is complete, and
// keeping every renderer console line and pointer transition in a hot append-only
// file only adds disk I/O and an ever-growing log. Set TOKEN_WIDGET_TRACE=1 when
// diagnosing a new renderer/window issue.
// The 2026-09-30 drag-growth hunt is done (root cause: getBounds() fed back into
// setBounds creep — see the drag handler), so tracing is env-gated again.
const hoverTraceEnabled = process.env.TOKEN_WIDGET_TRACE === '1';
const hoverTracePath = path.join(__dirname, '.cache', 'hover-trace.log');
const HOVER_TRACE_LIMIT = 256 * 1024;
function traceHover(event) {
  if (!hoverTraceEnabled) return;
  const line = `${new Date().toISOString()} pid=${process.pid} ${event}\n`;
  try {
    const stat = fs.statSync(hoverTracePath);
    if (stat.size > HOVER_TRACE_LIMIT) fs.writeFileSync(hoverTracePath, line);
    else fs.appendFileSync(hoverTracePath, line);
  } catch {
    try { fs.appendFileSync(hoverTracePath, line); } catch { /* best effort */ }
  }
}

function logInstance(event) {
  const line = `${new Date().toISOString()} pid=${process.pid} ${event}\n`;
  // 异步写：启动路径不被磁盘 IO 阻塞；修剪限频，每 20 条检查一次
  logInstance.count = (logInstance.count || 0) + 1;
  if (logInstance.count % 20 === 1) {
    fs.stat(instanceLog, (err, stat) => {
      if (err || stat.size <= INSTANCE_LOG_LIMIT) return;
      fs.readFile(instanceLog, 'utf8', (readErr, kept) => {
        if (readErr) return;
        fs.writeFile(instanceLog, kept.slice(-INSTANCE_LOG_LIMIT / 2), () => {});
      });
    });
  }
  fs.appendFile(instanceLog, line, () => {});
  console.log(`[TokenWidget] ${line.trim()}`);
}

// A stale LevelDB LOCK left behind by a force-killed process can make Chromium
// abort profile initialisation, which killed startup before any window existed.
// Clearing the transient cache subdirectories up front removes that failure
// mode while leaving the stable lock namespace intact. Best-effort only: a
// directory still held by a dying process is skipped.
function clearTransientProfileCaches() {
  for (const name of ['Cache', 'Code Cache', 'GPUCache', 'DawnGraphiteCache', 'DawnWebGPUCache']) {
    try {
      fs.rmSync(path.join(userDataDir, name), { recursive: true, force: true, maxRetries: 1 });
    } catch (error) {
      // Held by a process that is still shutting down; harmless to skip.
    }
  }
}

// `app.quit()` is asynchronous: the module keeps evaluating and
// `whenReady()` still resolves, so a rejected second launch would flash a
// window of its own before dying. Record the verdict and let every later
// startup step bail out on it.
let isPrimaryInstance = false;

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  logInstance('REJECTED (another instance holds the lock) -> exiting');
  app.quit();
} else {
  isPrimaryInstance = true;
  // Only the process that owns the stable userData lock may clear Chromium's
  // transient caches. A duplicate launch must not delete files still in use by
  // the live widget before it exits on the single-instance guard.
  clearTransientProfileCaches();
  if (!hoverTraceEnabled) {
    // Drop the old investigation log once, on the primary startup. Subsequent
    // launches do not recreate it unless tracing is explicitly requested.
    try { fs.unlinkSync(hoverTracePath); } catch { /* absent or locked */ }
  }
  logInstance('ACQUIRED single-instance lock');
  app.on('second-instance', () => {
    logInstance('second-instance signal received (duplicate launch blocked)');
    if (!widgetWindow || widgetWindow.isDestroyed()) return;
    placeOnTopEdge();
    widgetWindow.showInactive();
  });
}

let widgetWindow;
// Native cursor polling is the reliable Windows hit-test for this window. The
// renderer's `mousemove` can stop arriving once setIgnoreMouseEvents(true) is
// active, so renderer-side hit testing alone cannot re-enter the rail reliably.
let nativeMouseHitTimer = null;
let nativeMouseInteractive = null;
let panelOpen = false;
let collapsed = false;
let dragActive = false;
// Horizontal rail under the top taskbar, centred on the screen (the vertical
// rail rotated 90° clockwise: logo at the right end, cells running leftwards,
// panels opening downward).
// Width AUTO-FITS the content: the renderer measures the rail after each render
// and sends window:set-width; this default only applies before the first
// measurement lands.
const WIDGET_WIDTH_DEFAULT = 416;
const WIDGET_WIDTH_MIN = 160;
const WIDGET_WIDTH_MAX = 2400;
let widgetWidth = WIDGET_WIDTH_DEFAULT;
// The rail is 34px tall (80% of the previous 42px dock). The window carries
// room below it for the hover panels to open into — Chromium cannot paint
// outside the window, so the whole provider tip (top 39px + scaled card) has
// to fit inside or it gets clipped. The previous 140px quiet window and 82px
// card scale to 112 / ~66, leaving a similar slack under the clip line. The
// band below the rail is transparent and click-through, so the extra height
// costs nothing.
const RAIL_THICKNESS = 34;
const PANEL_DROP = RAIL_THICKNESS + 5;
const WIDGET_HEIGHT_QUIET = 112;
// How often the rail re-asserts itself above the taskbar (see app.whenReady).
const TOPMOST_REASSERT_MS = 1200;
// Token panel height when it opens downward under the rail.
const WIDGET_HEIGHT_PANEL = 344;
// Collapsed mode: the whole widget shrinks to a 100x10 frosted capsule under
// the taskbar. The window itself is the hit target; one click expands it back.
const COLLAPSED_WIDTH = 100;
const COLLAPSED_HEIGHT = 10;
// Lift the rail off the work-area top (the taskbar's bottom edge) by one DIP.
const RAIL_TOP_LIFT = 1;

// Cached so a drag never has to query the display on each move. `edgeY` is the
// window's top edge when it hangs under the taskbar; `metrics.y` is where it
// sits for the current height, so both heights of the rail are one lookup.
let metrics = { x: 0, y: 0, width: widgetWidth, height: WIDGET_HEIGHT_QUIET, edgeY: 0 };

// The rail is draggable, so the left edge is only where it starts. Remembering
// the position keeps it where it was left, and keeps it there when a display
// changes underneath it.
const positionPath = path.join(__dirname, '.cache', 'position.json');
let savedX = null;

// ------------------------------------------------------------------- theme
// 深/浅主题：写在 .cache/theme.json（与 position.json 同级、同"记得上次"的
// 语义）。只有 dark / light 两态——没有"跟随系统"第三态，双击在两态间切，
// 系统主题变化不该把用户已选的外观改回去。
const themePath = path.join(__dirname, '.cache', 'theme.json');
const THEME_VALUES = new Set(['dark', 'light']);

function normalizeTheme(value) {
  const text = String(value || '').trim().toLowerCase();
  return THEME_VALUES.has(text) ? text : 'dark';
}

function readTheme() {
  try {
    return normalizeTheme(JSON.parse(fs.readFileSync(themePath, 'utf8')).theme);
  } catch {
    // First run, or a stale/corrupt file: dark, which is the historical look.
    return 'dark';
  }
}

let theme = 'dark';

function saveTheme(next) {
  theme = normalizeTheme(next);
  try {
    fs.mkdirSync(path.dirname(themePath), { recursive: true });
    fs.writeFileSync(themePath, JSON.stringify({ theme }), 'utf8');
  } catch {
    // Best effort; the toggle still applies to this session.
  }
  return theme;
}

// The rail is horizontal now, so the drag axis is X and a stored Y from the
// vertical layout means nothing. Bump the version and read X only.
const POSITION_VERSION = 3;

function loadSavedX() {
  try {
    const saved = JSON.parse(fs.readFileSync(positionPath, 'utf8'));
    if (saved?.v !== POSITION_VERSION) return;
    const value = Number(saved.x);
    if (Number.isFinite(value)) savedX = value;
  } catch (error) {
    // First run, or a stale file: the left-anchored default applies.
  }
}

function saveX(x) {
  savedX = x;
  try {
    fs.mkdirSync(path.dirname(positionPath), { recursive: true });
    fs.writeFileSync(positionPath, JSON.stringify({ x, v: POSITION_VERSION }), 'utf8');
  } catch (error) {
    // Best effort; the position simply is not remembered on the next launch.
  }
}

// The same bounds the drag handler uses, so a restored position lands inside the
// work area even when the display it was saved on is gone.
function clampX(x) {
  return Math.max(
    metrics.x + 8,
    Math.min(metrics.x + metrics.width - widgetWidth - 8, Math.round(x))
  );
}

function refreshMetrics() {
  const display = widgetWindow
    ? screen.getDisplayMatching(widgetWindow.getBounds())
    : screen.getPrimaryDisplay();
  // x spans the work area, so the drag clamp keeps the rail clear of a taskbar
  // docked to the left or right.
  metrics.x = display.workArea.x;
  metrics.width = display.workArea.width;
  // y is the top of the WORK AREA (the strip under a top-docked taskbar) minus
  // one DIP. A bottom-docked taskbar leaves the work-area top at the screen top;
  // clamping to bounds.y keeps the lift from pushing the window off-screen.
  const edgeY = Math.max(display.bounds.y, display.workArea.y - RAIL_TOP_LIFT);
  metrics.edgeY = edgeY;
  // y derived from a cached edgeY: when the token panel opens or closes the height
  // changes and the rail stays pinned to the same top edge.
  metrics.y = edgeY;
  return display;
}

// Horizontal centre of the work area, clamped so a window wider than the screen
// still starts at the left edge instead of running off it.
function centeredX(display, width) {
  const centered = Math.round(display.workArea.x + (display.workArea.width - width) / 2);
  const max = display.workArea.x + Math.max(0, display.workArea.width - width);
  return Math.max(display.workArea.x, Math.min(centered, max));
}

// Centered horizontally and hanging under the top taskbar. The rail's width
// auto-fits, so the centre is recomputed on every width change; a dragged X
// (savedX) still wins, so the user can move it off-centre.
function placeOnTopEdge() {
  if (!widgetWindow) return;
  const display = refreshMetrics();
  if (collapsed) {
    widgetWindow.setBounds({
      x: centeredX(display, COLLAPSED_WIDTH),
      y: metrics.y,
      width: COLLAPSED_WIDTH,
      height: COLLAPSED_HEIGHT
    }, false);
    return;
  }
  const left = savedX === null ? centeredX(display, widgetWidth) : clampX(savedX);
  widgetWindow.setPosition(left, metrics.y, false);
}

function createWindow() {
  if (!isPrimaryInstance) return;
  widgetWindow = new BrowserWindow({
    width: widgetWidth,
    height: WIDGET_HEIGHT_QUIET,
    // Width auto-fits the rail content (window:set-width); the lower bound is
    // only there to let collapsed mode shrink below the normal auto-fit width.
    minWidth: Math.min(WIDGET_WIDTH_MIN, COLLAPSED_WIDTH),
    maxWidth: WIDGET_WIDTH_MAX,
    // The window grows downward for the token panel and shrinks to the
    // collapsed strip; both ends need headroom.
    minHeight: Math.min(WIDGET_HEIGHT_QUIET, COLLAPSED_HEIGHT),
    maxHeight: WIDGET_HEIGHT_PANEL,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    show: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  // The rail hangs just below the taskbar but must stay above ordinary windows,
  // including fullscreen apps; 'screen-saver' is the topmost level Electron
  // exposes for that.
  widgetWindow.setAlwaysOnTop(true, 'screen-saver');
  widgetWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  widgetWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  logInstance(`window created (live windows now ${BrowserWindow.getAllWindows().length})`);

  // Both signals are bound because a transparent window does not reliably emit
  // ready-to-show, but the bar must be placed and shown once only — two reveals
  // wrote two positions and two identical lines into the instance log.
  let revealed = false;
  const reveal = () => {
    if (revealed || !widgetWindow || widgetWindow.isDestroyed()) return;
    revealed = true;
    placeOnTopEdge();
    // showInactive keeps focus elsewhere; the window must still accept mouse input.
    widgetWindow.showInactive();
    updateNativeMouseHitTest(true);
    logInstance(`window shown at ${JSON.stringify(widgetWindow.getBounds())}`
      + ` (live windows=${BrowserWindow.getAllWindows().length})`);
  };
  widgetWindow.once('ready-to-show', reveal);
  widgetWindow.webContents.once('did-finish-load', reveal);

  // A frameless always-on-top widget offers the user no way to recover it, so a
  // crashed renderer is reloaded instead of leaving a transparent rectangle where
  // the bar used to be.
  let reloads = 0;
  widgetWindow.webContents.on('render-process-gone', (_event, details) => {
    traceHover(`render-process-gone reason=${details.reason} exitCode=${details.exitCode}`);
    console.error('[TokenWidget] renderer exited:', details.reason);
    if (details.reason === 'clean-exit') return;
    if (!widgetWindow || widgetWindow.isDestroyed()) return;
    if (reloads >= 3) {
      console.error('[TokenWidget] renderer keeps crashing; not retrying');
      return;
    }
    reloads += 1;
    revealed = false;
    widgetWindow.webContents.reload();
  });
  widgetWindow.webContents.on('console-message', (_event, level, message) => {
    if (hoverTraceEnabled) {
      try {
        fs.appendFileSync(hoverTracePath,
          `${new Date().toISOString()} pid=${process.pid} [renderer:${level}] ${message}\n`);
      } catch { /* best effort */ }
    }
    console.log(`[renderer] ${message}`);
  });
  widgetWindow.webContents.on('did-fail-load', (_event, code, desc) => {
    traceHover(`did-fail-load code=${code} desc=${desc}`);
  });
  widgetWindow.on('unresponsive', () => traceHover('window unresponsive'));
  widgetWindow.on('responsive', () => traceHover('window responsive'));
  widgetWindow.on('move', () => {
    try {
      const b = widgetWindow.getBounds();
      traceHover(`window move bounds=${JSON.stringify(b)}`);
    } catch { /* destroyed */ }
  });
  widgetWindow.on('resize', () => {
    try {
      const b = widgetWindow.getBounds();
      traceHover(`window resize bounds=${JSON.stringify(b)}`);
    } catch { /* destroyed */ }
  });

  widgetWindow.on('closed', () => {
    if (nativeMouseHitTimer) {
      clearInterval(nativeMouseHitTimer);
      nativeMouseHitTimer = null;
    }
    panelOpen = false;
    dragActive = false;
    nativeMouseInteractive = null;
    logInstanceSync(`window closed (live windows now ${BrowserWindow.getAllWindows().length})`);
    widgetWindow = null;
  });
  widgetWindow.on('close', (event) => {
    // Log only; do not prevent — the point is to see this line in the log
    // if a double-click is somehow closing the window.
    logInstanceSync('window close-event fired');
  });
  app.on('before-quit', () => logInstanceSync('app before-quit'));
  app.on('will-quit', () => logInstanceSync('app will-quit'));
  app.on('window-all-closed', () => logInstanceSync('app window-all-closed'));
}

// Every channel below is meant to be driven only by this window's own renderer.
// Checking the sender costs one comparison and stops any other frame from moving
// the window, resizing it, or quitting the app.
function fromWidget(event) {
  return Boolean(widgetWindow) && !widgetWindow.isDestroyed()
    && event.sender === widgetWindow.webContents;
}

// The BrowserWindow is taller than the visible rail so the tip/token panel can
// paint below it. `setIgnoreMouseEvents` applies to the whole native window,
// so decide from the actual cursor position instead of trusting a possibly stale
// renderer event. This also makes the rail re-enterable after Windows has started
// forwarding mouse moves from a click-through window.
function cursorOverInteractiveRegion() {
  if (!widgetWindow || widgetWindow.isDestroyed()) return false;
  const bounds = widgetWindow.getBounds();
  const cursor = screen.getCursorScreenPoint();
  const localX = cursor.x - bounds.x;
  const localY = cursor.y - bounds.y;
  const inside = localX >= 0 && localX < bounds.width
    && localY >= 0 && localY < bounds.height;
  if (!inside) return false;

  // The rail is the TOPMOST 45 CSS px. Include the visual transform of .bar
  // so the hit area matches what the user sees.
  if (localY < RAIL_THICKNESS) return true;

  // The token history panel is deliberately interactive for its date cells. It
  // opens below the rail: top 52px, left/right 12px.
  if (panelOpen) {
    return localX >= 12 && localX < bounds.width - 12
      && localY >= PANEL_DROP && localY < bounds.height - 12;
  }
  return false;
}

function updateNativeMouseHitTest(force = false) {
  if (!widgetWindow || widgetWindow.isDestroyed()) return;
  const next = dragActive || cursorOverInteractiveRegion();
  if (!force && next === nativeMouseInteractive) return;
  nativeMouseInteractive = next;
  try {
    widgetWindow.setIgnoreMouseEvents(!next, { forward: true });
    traceHover(`native-interactive ${next} cursor=${JSON.stringify(screen.getCursorScreenPoint())}`);
  } catch (error) {
    traceHover(`native-interactive failed: ${error.message}`);
  }
}

// The logo panel reads the aggregated history rather than the live quotas. The
// scan is cached inside the module, because it walks five months of sessions.
// readTokenHistory already caches the result, but NOT the in-flight scan: two
// overlapping invocations (boot prefetch + logo hover, or double refresh)
// would each walk ~967MB of transcripts. Coalesce onto one promise.
let tokensInFlight = null;
ipcMain.handle('usage:tokens', (event) => {
  if (!fromWidget(event)) return null;
  if (!tokensInFlight) {
    tokensInFlight = (async () => {
      try {
        return await readTokenHistory();
      } finally {
        tokensInFlight = null;
      }
    })();
  }
  return tokensInFlight;
});

// Live-change fingerprint (cheap watch behind the logo-spin rule below).
// stat-only, no parsing: the 20 newest session files are re-stat'ed fresh
// (the list itself may come from the 30s cache, staleness only delays
// detection), plus the three database files the readers consume. A few ms.
async function usageFingerprint() {
  const os = require('node:os');
  const home = os.homedir();
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const parts = [];
  try {
    const newest = listSessionFiles().slice()
      .sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, 20);
    for (const entry of newest) {
      try {
        const stat = fs.statSync(entry.file);
        parts.push(`${stat.size}:${Math.round(stat.mtimeMs)}`);
      } catch {
        parts.push(`${entry.size}:${Math.round(entry.mtimeMs)}`);
      }
    }
  } catch {
    parts.push('no-codex');
  }
  for (const file of [
    path.join(home, '.cc-switch', 'cc-switch.db'),
    path.join(localAppData, 'Zed', 'threads', 'threads.db'),
    path.join(appData, 'Cursor', 'User', 'globalStorage', 'state.vscdb'),
    path.join(process.env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'opencode', 'opencode.db')
  ]) {
    try {
      const stat = fs.statSync(file);
      parts.push(`${stat.size}:${Math.round(stat.mtimeMs)}`);
    } catch {
      parts.push('0:0');
    }
  }
  try {
    const newestQoder = (await listQoderSegmentFiles(startOfLocalMonth()))
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, 20);
    for (const entry of newestQoder) {
      parts.push(`${entry.size}:${Math.round(entry.mtimeMs)}`);
    }
    if (!newestQoder.length) parts.push('no-qoder');
  } catch {
    parts.push('no-qoder');
  }
  // Cursor agent 会话（~/.cursor/acp-sessions/<id>/store.db）：CLI/agent 下
  // 每轮对话都写这里，而桌面端 vscdb 在纯 CLI 机器上根本不存在。
  // 只取 5 个最新的，会话目录很小。
  try {
    const acpRoot = path.join(home, '.cursor', 'acp-sessions');
    const candidates = [];
    let sinceYield = 0;
    for (const session of fs.readdirSync(acpRoot, { withFileTypes: true })) {
      if (!session.isDirectory()) continue;
      const dir = path.join(acpRoot, session.name);
      for (const name of ['store.db', 'meta.json']) {
        try {
          const stat = fs.statSync(path.join(dir, name));
          candidates.push({ file: path.join(dir, name), mtimeMs: stat.mtimeMs });
        } catch { /* gone */ }
      }
      if (++sinceYield >= 64) {
        sinceYield = 0;
        await new Promise((resolve) => setImmediate(resolve));
      }
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const entry of candidates.slice(0, 5)) {
      try {
        const stat = fs.statSync(entry.file);
        parts.push(`${stat.size}:${Math.round(stat.mtimeMs)}`);
      } catch {
        parts.push('0:0');
      }
    }
  } catch {
    parts.push('no-acp');
  }
  return parts.join('|');
}

ipcMain.handle('usage:fingerprint', (event) => (
  fromWidget(event) ? usageFingerprint() : null
));

// Same single-flight treatment: the renderer coalesces rapid clicks, but the
// 5-minute timer, a manual refresh, and a history scan can still arrive here
// together. Without this, two refreshAll() passes run concurrently in the
// main process and the heap spikes.
let usageInFlight = null;
ipcMain.handle('usage:refresh', async (event, options) => {
  if (!fromWidget(event)) return null;
  if (!usageInFlight) {
    usageInFlight = (async () => {
      try {
        return await refreshAll({ force: Boolean(options?.force) });
      } catch (error) {
        console.error('[TokenWidget] refresh failed:', error.message);
        return {
          updatedAt: new Date().toISOString(),
          providers: providers.map((provider) => ({
            ...provider,
            remaining: null,
            connected: false,
            detail: error.message,
            error: error.message,
            resetLabel: '读取失败'
          }))
        };
      } finally {
        usageInFlight = null;
      }
    })();
  }
  return usageInFlight;
});

// ---------------------------------------------------------------- autostart
//
// Windows stores this under HKCU\...\CurrentVersion\Run, so no elevation is
// needed and the entry can be toggled at any time.
//
// Dev and packaged builds need different arguments: a packaged build is already
// an executable, whereas `electron.exe .` needs the project directory passed as
// its first argument. Electron only auto-appends the exe path, so in dev the
// cwd alone would launch a blank Electron with no app. The app path is
// therefore supplied explicitly.
function autostartArgs() {
  return app.isPackaged
    ? ['--in-process-gpu', '--disable-gpu', '--disable-features=CalculateNativeWinOcclusion']
    : [
        path.resolve(__dirname),
        '--in-process-gpu',
        '--disable-gpu',
        '--disable-features=CalculateNativeWinOcclusion'
      ];
}

function autostartOptions(openAtLogin) {
  const options = { openAtLogin, path: process.execPath, args: autostartArgs() };
  // Only meaningful on macOS; harmless to set elsewhere.
  if (process.platform === 'darwin') options.openAsHidden = true;
  return options;
}

function readAutostartEnabled() {
  try {
    return app.getLoginItemSettings({ path: process.execPath, args: autostartArgs() }).openAtLogin;
  } catch (error) {
    console.error('[TokenWidget] read autostart failed:', error.message);
    return false;
  }
}

function setAutostart(enabled) {
  try {
    app.setLoginItemSettings(autostartOptions(Boolean(enabled)));
    const actual = readAutostartEnabled();
    logInstance(`autostart ${actual ? 'ENABLED' : 'DISABLED'}`);
    return { ok: actual === Boolean(enabled), enabled: actual };
  } catch (error) {
    console.error('[TokenWidget] set autostart failed:', error.message);
    return { ok: false, enabled: readAutostartEnabled(), error: error.message };
  }
}

ipcMain.handle('app:info', (event) => {
  if (!fromWidget(event)) return null;
  return {
    configPath,
    autostart: readAutostartEnabled(),
    // Sent with the info payload so the renderer can paint the first frame in
    // the stored theme instead of flashing dark before the toggle is read.
    theme,
    // A renderer reload while collapsed must come back as the capsule, not as
    // a full rail clipped to the 100x10 window.
    collapsed,
    // The renderer draws one ring per provider from these definitions, so adding
    // a source stays a one-file change instead of a second hardcoded list in
    // app.js. `stat` marks a text-only cell (今日用量: no ring).
    providers: providers.map(({ id, name, accent, accentLight, unit, stat }) => ({
      id, name, accent, accentLight, unit, stat: Boolean(stat)
    })),
    dataSources: {
      cursor: '本机 Cursor 凭据 + 官方 DashboardService',
      chatgpt: '本机 Codex CLI 会话配额记录',
      deepseek: '官方 REST API（API Key）',
      'qoder-today': '与热力图同一账本的当日合计',
      kiro: '本机 Kiro CLI / IDE 登录态 + GetUsageLimits'
    }
  };
});

ipcMain.handle('app:get-autostart', (event) => (fromWidget(event) ? readAutostartEnabled() : false));
ipcMain.handle('app:set-autostart', (event, enabled) => (
  fromWidget(event) ? setAutostart(enabled) : { ok: false, enabled: false }
));

// Theme toggle from the renderer (double-click on the logo). The handler
// returns the stored value, so the renderer applies exactly what was persisted
// rather than trusting its own guess.
ipcMain.handle('app:set-theme', (event, next) => (
  fromWidget(event) ? saveTheme(next) : theme
));

// Live work-area-top anchor + live X clamp for drag: cached metrics go stale on
// any width change, so drag re-derives everything from the live window.
function liveEdgeY() {
  const display = screen.getDisplayMatching(widgetWindow.getBounds());
  return Math.max(display.bounds.y, Math.round(display.workArea.y - RAIL_TOP_LIFT));
}
function clampXLive(x) {
  const display = screen.getDisplayMatching(widgetWindow.getBounds());
  return Math.max(display.workArea.x + 4,
    Math.min(Math.round(x), display.workArea.x + display.workArea.width - widgetWidth - 4));
}

// Horizontal drag. The renderer sends the absolute cursor X (already throttled to
// one update per frame); the window offset is derived from where the drag started,
// so no cumulative rounding drift accumulates and no display lookup is needed.
let dragOrigin = null;

ipcMain.on('window:drag-start', (event) => {
  if (!fromWidget(event)) return;
  // The collapsed strip is a single click target, never a drag handle.
  if (collapsed) return;
  dragActive = true;
  updateNativeMouseHitTest(true);
  const [x] = widgetWindow.getPosition();
  dragOrigin = { pointerX: null, windowX: x };
});

ipcMain.on('window:drag-move', (event, pointerX) => {
  if (!fromWidget(event) || !dragOrigin || typeof pointerX !== 'number') return;
  if (dragOrigin.pointerX === null) {
    dragOrigin.pointerX = pointerX;
    traceHover(`drag-start pointerX=${pointerX} bounds=${JSON.stringify(widgetWindow.getBounds())}`);
    return;
  }
  const nextX = dragOrigin.windowX + (pointerX - dragOrigin.pointerX);
  try {
    // LIVE anchor, never cached metrics: metrics.x goes stale the moment the
    // width changes (token panel, Windows clamping) and a stale x mid-drag
    // flings the rail off the screen edge ("dragged then covered"). Same lesson
    // as window:set-panel below.
    const x = clampXLive(nextX);
    // Size pinned to the values WE asked for, never to getBounds(): on this
    // Windows getBounds reports the size after its own rounding, so feeding it
    // straight back into setBounds creeps 1~2px per frame — the traced drag
    // went 369x137 -> 1068x1093 while the button was held. setBounds with an
    // explicit size makes the creep impossible by construction.
    widgetWindow.setBounds({
      x,
      y: liveEdgeY(),
      width: widgetWidth,
      height: panelOpen ? WIDGET_HEIGHT_PANEL : WIDGET_HEIGHT_QUIET
    }, false);
    traceHover(`drag-move x=${x} bounds=${JSON.stringify(widgetWindow.getBounds())}`);
  } catch (error) {
    widgetWindow.setPosition(clampX(nextX), metrics.y, false);
  }
});

ipcMain.on('window:drag-end', (event, moved) => {
  if (!fromWidget(event)) return;
  dragActive = false;
  dragOrigin = null;
  if (!widgetWindow || widgetWindow.isDestroyed()) return;
  // Re-anchor before persisting: a drag that ran across a width change ends with
  // the rail off the edge — pin it back first, and snap the size in the same call
  // (a drag may have crept it).
  try {
    widgetWindow.setBounds({
      x: clampXLive(widgetWindow.getBounds().x),
      y: liveEdgeY(),
      width: widgetWidth,
      height: panelOpen ? WIDGET_HEIGHT_PANEL : WIDGET_HEIGHT_QUIET
    }, false);
  } catch { /* keep position */ }
  // Only a real drag pins the X. A plain click must not leave centred mode:
  // it would otherwise save the current centre as a fixed position and stop
  // re-centring when the auto-fit width changes.
  if (moved) saveX(widgetWindow.getPosition()[0]);
  updateNativeMouseHitTest(true);
  traceHover(`drag-end bounds=${JSON.stringify(widgetWindow.getBounds())}`);
});

// Because the window is taller than the rail, the transparent area below the bar
// must not swallow clicks meant for whatever is behind it. Native cursor polling
// above owns the actual setIgnoreMouseEvents state; renderer requests are kept
// only as diagnostics so a stale DOM event cannot reopen the whole window.
ipcMain.on('window:set-interactive', (event, interactive) => {
  if (!fromWidget(event)) return;
  // Keep the renderer request for diagnostics, but let the native cursor polling
  // above decide the actual window state. A stale renderer event must not turn
  // a transparent region back into a click target.
  traceHover(`renderer-interactive-request ${interactive}`);
  updateNativeMouseHitTest(true);
});

// The token panel opens DOWNWARD under the rail, so only the height changes while
// it is open. The rail is pinned to the TOP edge, and setBounds keeps the top-left
// corner, which is exactly the behaviour wanted here: growing downward leaves the
// rail where it is.
//
// The anchor is recomputed from the LIVE display + LIVE window each time, never
// from cached metrics: refreshMetrics()/metrics.edgeY go stale the moment Windows
// clamps the size or the DPI rounding shifts a pixel, and a stale anchor once
// flung the shrunk window off the screen entirely, which is the "hover and the
// widget vanishes" report.
ipcMain.on('window:set-panel', (event, open) => {
  if (!fromWidget(event)) return;
  // A collapsed strip has no room for the tip/panel; the expand restores the
  // quiet height. Pending hide timers from the renderer must not resize it.
  if (collapsed) return;
  // Two states: true/'tokens' takes the tall panel window, anything else drops
  // back to the quiet height. The provider tip ('tip') needs NO resize — the
  // quiet height already fits its card under the rail — so it is a no-op here by
  // design.
  const next = open === true || open === 'tokens' ? WIDGET_HEIGHT_PANEL : WIDGET_HEIGHT_QUIET;
  panelOpen = next === WIDGET_HEIGHT_PANEL;
  traceHover(`set-panel open=${open} next=${next} metrics=${JSON.stringify({ x: metrics.x, y: metrics.y, edgeY: metrics.edgeY })}`);
  const height = panelOpen ? WIDGET_HEIGHT_PANEL : WIDGET_HEIGHT_QUIET;
  if (next === widgetWindow.getBounds().height) {
    updateNativeMouseHitTest(true);
    return;
  }
  try {
    const display = screen.getDisplayMatching(widgetWindow.getBounds());
    // Never let the window leave the screen, even if the numbers disagree.
    const x = Math.max(display.bounds.x,
      Math.min(widgetWindow.getBounds().x, display.bounds.x + display.bounds.width - widgetWidth));
    metrics.x = x;
    metrics.y = liveEdgeY();
    // Keep the user's horizontal position: only the height changes here. The old
    // code re-anchored horizontally on every open/close, so dragging the rail to
    // the right and then hovering yanked it back to the left edge.
    widgetWindow.setBounds({ x, y: metrics.y, width: widgetWidth, height }, false);
  } catch (error) {
    traceHover(`set-panel fallback: ${error.message}`);
    widgetWindow.setBounds({ x: widgetWindow.getBounds().x, y: metrics.y, width: widgetWidth, height }, false);
  }
  updateNativeMouseHitTest(true);
  traceHover(`set-panel applied bounds=${JSON.stringify(widgetWindow.getBounds())}`);
});

// Recentring means forgetting the saved offset, not just re-running the layout.
// Auto-fit width: the renderer measures the horizontal rail after each render
// and asks for exactly that width. A centred widget is re-centred as the width
// changes; a dragged one keeps its X, clamped inside the work area. <2px
// changes are ignored.
ipcMain.on('window:set-width', (event, width) => {
  if (!fromWidget(event) || !widgetWindow || widgetWindow.isDestroyed()) return;
  const next = Math.max(WIDGET_WIDTH_MIN,
    Math.min(WIDGET_WIDTH_MAX, Math.round(Number(width) || 0)));
  if (!next) return;
  if (collapsed) {
    // Remember the fitted rail width for the expand, but leave the strip alone.
    widgetWidth = next;
    return;
  }
  const bounds = widgetWindow.getBounds();
  if (Math.abs(next - bounds.width) < 2) return;
  widgetWidth = next;
  metrics.width = next;
  try {
    const display = screen.getDisplayMatching(widgetWindow.getBounds());
    const left = savedX === null
      ? centeredX(display, next)
      : Math.max(display.workArea.x,
        Math.min(bounds.x, display.workArea.x + display.workArea.width - next));
    metrics.x = left;
    widgetWindow.setBounds({
      x: left,
      y: liveEdgeY(),
      width: next,
      height: panelOpen ? WIDGET_HEIGHT_PANEL : WIDGET_HEIGHT_QUIET
    }, false);
    traceHover(`set-width applied width=${next} left=${left}`);
  } catch (error) {
    traceHover(`set-width fallback: ${error.message}`);
  }
});

// Collapse/expand. Collapsed is a transparent strip under the taskbar; the
// renderer hides the rail and turns the whole window into the expand target.
ipcMain.on('window:set-collapsed', (event, next) => {
  if (!fromWidget(event) || !widgetWindow || widgetWindow.isDestroyed()) return;
  const want = Boolean(next);
  if (want === collapsed) return;
  collapsed = want;
  // The panel cannot survive either transition: collapsing has no room for it,
  // and expanding must start at the quiet rail height.
  panelOpen = false;
  const display = refreshMetrics();
  const width = collapsed ? COLLAPSED_WIDTH : widgetWidth;
  const x = collapsed || savedX === null ? centeredX(display, width) : clampX(savedX);
  const height = collapsed ? COLLAPSED_HEIGHT : WIDGET_HEIGHT_QUIET;
  try {
    widgetWindow.setBounds({ x, y: metrics.y, width, height }, false);
  } catch (error) {
    traceHover(`set-collapsed failed: ${error.message}`);
  }
  updateNativeMouseHitTest(true);
  traceHover(`set-collapsed ${collapsed} bounds=${JSON.stringify(widgetWindow.getBounds())}`);
});

ipcMain.on('window:reset-position', (event) => {
  if (!fromWidget(event)) return;
  savedX = null;
  try { fs.unlinkSync(positionPath); } catch { /* nothing saved yet */ }
  placeOnTopEdge();
});
ipcMain.on('app:quit', (event) => {
  if (!fromWidget(event)) return;
  logInstanceSync('app:quit IPC received — quitting on renderer request');
  app.quit();
});

app.whenReady().then(() => {
  if (!isPrimaryInstance) return;
  loadSavedX();
  theme = readTheme();
  createWindow();
  nativeMouseHitTimer = setInterval(() => updateNativeMouseHitTest(), 50);
  if (nativeMouseHitTimer.unref) nativeMouseHitTimer.unref();
  // Windows re-raises shell surfaces and fullscreen windows, which can park the
  // rail underneath them no matter which always-on-top level it asks for.
  // Re-asserting topmost on a slow timer is the only reliable way to win that
  // race: one SetWindowPos per tick, no redraw, no CPU.
  const topmostTimer = setInterval(() => {
    if (widgetWindow && !widgetWindow.isDestroyed()) {
      widgetWindow.setAlwaysOnTop(true, 'screen-saver');
    }
  }, TOPMOST_REASSERT_MS);
  if (topmostTimer.unref) topmostTimer.unref();
  screen.on('display-metrics-changed', placeOnTopEdge);
  screen.on('display-added', placeOnTopEdge);
  screen.on('display-removed', placeOnTopEdge);
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

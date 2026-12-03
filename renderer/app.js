// Ring geometry (34px rail: 22px ring, 2.4px stroke).
// The SVG box must be at least 2 * (RADIUS + STROKE / 2) so the
// stroke is never clipped by the viewBox.
const RADIUS = 9.2;
const STROKE = 2.4;
const BOX = 22;
const CENTER = BOX / 2;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

const notch = document.getElementById('notch');
const meters = document.getElementById('meters');
const bridge = document.getElementById('bridge');
const logo = document.getElementById('logo');
const tip = document.getElementById('tip');
const tipDot = document.getElementById('tip-dot');
const tipName = document.getElementById('tip-name');
const tipValue = document.getElementById('tip-value');
const tipDetail = document.getElementById('tip-detail');
const tipCache = document.getElementById('tip-cache');
const tokens = document.getElementById('tokens');
const tokensTotal = document.getElementById('tokens-total');
const tokensApprox = document.getElementById('tokens-approx');
const tokensMonths = document.getElementById('tokens-months');
const tokensGrid = document.getElementById('tokens-grid');
const tokensNote = document.getElementById('tokens-note');
const tokensDow = document.getElementById('tokens-dow');
const tokensLegend = document.getElementById('tokens-legend');

// 点桥：logo 与第一格之间的三点跑马灯（大→小），纯装饰。
const BRIDGE_DOTS = 3;
if (bridge) {
  for (let index = 0; index < BRIDGE_DOTS; index += 1) {
    bridge.append(document.createElement('i'));
  }
}

let dragging = false;
let moved = false;
// Collapsed = the window is a transparent strip under the taskbar; the rail is
// hidden and the next click anywhere on that strip expands it again.
let collapsed = false;
let refreshLock = false;
let pendingRefresh = false;
let latest = null;
// Which ring the pointer is on right now, so a refresh can redraw its tip in
// place instead of dropping it, and a window resize can re-clamp that tip.
let hoveredId = null;
let hoveredNode = null;
let tokenHistory = null;
let prevHistoryTotal = null;
let tokensOpen = false;
let tokensHideTimer = 0;
let tokensResizeTimer = 0;
let tipResizeTimer = 0;
let tokensDirty = true;
let historyTimer = 0;

// The provider identities come from the main process, so adding a source means
// editing usage-service.js alone. Until that round trip lands the meters are
// simply absent — a few milliseconds, and the bar keeps its shape either way.
function placeholderData(providers) {
  return {
    updatedAt: new Date().toISOString(),
    providers: providers.map((provider) => ({
      ...provider,
      remaining: null,
      detail: '读取中',
      resetLabel: '连接中',
      connected: false
    }))
  };
}

function log(...args) {
  console.log('[app]', ...args);
}

// Status lines are log-only: the bar has no text row, and the tip layer belongs
// to the provider under the pointer.
function setStatus(text) {
  log('status:', text);
}

// Each ring keeps its own identity color so the providers are instantly
// distinguishable. Only a genuinely low remaining ratio overrides it.
// Usage-only providers (remaining null) keep their accent:
// no ratio means no warning. Offline stays gray.
function ringColor(remaining, accent, connected = true) {
  if (!connected) return 'rgba(255,255,255,0.2)';
  if (remaining === null || remaining === undefined) return accent;
  if (remaining < 15) return '#ff6b6b';
  return accent;
}

// Edge Dock 单元格：图标在环心（字母 mark，无图标资源时的 fallback），
// 数值在环下。severity 由剩余量决定：<15 危急红，<30 低值橙，未知灰。
function valueSeverity(connected, remaining) {
  if (!connected) return 'unknown';
  if (remaining === null || remaining === undefined) return '';
  if (remaining < 15) return 'critical';
  if (remaining < 30) return 'low';
  return '';
}

// 环心图标：官方 logo（currentColor 取环色）。
// cursor/deepseek 取自 token-monitor 的 assets/icons（与对方同套）；
// chatgpt 即 OpenAI knot，取自 Simple Icons。
// 两个 Cursor 共用 Cursor logo，靠配色区分（lime vs purple）+ tip 名称。
const MARK_ICONS = {
  cursor: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M22.106 5.68L12.5.135a.998.998 0 00-.998 0L1.893 5.68a.84.84 0 00-.419.726v11.186c0 .3.16.577.42.727l9.607 5.547a.999.999 0 00.998 0l9.608-5.547a.84.84 0 00.42-.727V6.407a.84.84 0 00-.42-.726zm-.603 1.176L12.228 22.92c-.063.108-.228.064-.228-.061V12.34a.59.59 0 00-.295-.51l-9.11-5.26c-.107-.062-.063-.228.062-.228h18.55c.264 0 .428.286.296.514z"/></svg>',
  'cursor-api': '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M22.106 5.68L12.5.135a.998.998 0 00-.998 0L1.893 5.68a.84.84 0 00-.419.726v11.186c0 .3.16.577.42.727l9.607 5.547a.999.999 0 00.998 0l9.608-5.547a.84.84 0 00.42-.727V6.407a.84.84 0 00-.42-.726zm-.603 1.176L12.228 22.92c-.063.108-.228.064-.228-.061V12.34a.59.59 0 00-.295-.51l-9.11-5.26c-.107-.062-.063-.228.062-.228h18.55c.264 0 .428.286.296.514z"/></svg>',
  deepseek: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M23.748 4.482c-.254-.124-.364.113-.512.234-.051.039-.094.09-.137.136-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.156-.708-.311-.955-.65-.172-.241-.219-.51-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.093.172.187.129.323-.082.28-.18.552-.266.833-.055.179-.137.217-.329.14a5.526 5.526 0 01-1.736-1.18c-.857-.828-1.631-1.742-2.597-2.458a11.365 11.365 0 00-.689-.471c-.985-.957.13-1.743.388-1.836.27-.098.093-.432-.779-.428-.872.004-1.67.295-2.687.684a3.055 3.055 0 01-.465.137 9.597 9.597 0 00-2.883-.102c-1.885.21-3.39 1.102-4.497 2.623C.082 8.606-.231 10.684.152 12.85c.403 2.284 1.569 4.175 3.36 5.653 1.858 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.133-.284 4.994-1.86.47.234.962.327 1.78.397.63.059 1.236-.03 1.705-.128.735-.156.684-.837.419-.961-2.155-1.004-1.682-.595-2.113-.926 1.096-1.296 2.746-2.642 3.392-7.003.05-.347.007-.565 0-.845-.004-.17.035-.237.23-.256a4.173 4.173 0 001.545-.475c1.396-.763 1.96-2.015 2.093-3.517.02-.23-.004-.467-.247-.588zM11.581 18c-2.089-1.642-3.102-2.183-3.52-2.16-.392.024-.321.471-.235.763.09.288.207.486.371.739.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.167-1.361-.802-2.5-1.86-3.301-3.307-.774-1.393-1.224-2.887-1.298-4.482-.02-.386.093-.522.477-.592a4.696 4.696 0 011.529-.039c2.132.312 3.946 1.265 5.468 2.774.868.86 1.525 1.887 2.202 2.891.72 1.066 1.494 2.082 2.48 2.914.348.292.625.514.891.677-.802.09-2.14.11-3.054-.614zm1-6.44a.306.306 0 01.415-.287.302.302 0 01.2.288.306.306 0 01-.31.307.303.303 0 01-.304-.308zm3.11 1.596c-.2.081-.399.151-.59.16a1.245 1.245 0 01-.798-.254c-.274-.23-.47-.358-.552-.758a1.73 1.73 0 01.016-.588c.07-.327-.008-.537-.239-.727-.187-.156-.426-.199-.688-.199a.559.559 0 01-.254-.078c-.11-.054-.2-.19-.114-.358.028-.054.16-.186.192-.21.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.391.451.462.576.685.914.176.265.336.537.445.848.067.195-.019.354-.25.452z"/></svg>',
  // Trae 积分环的"币"形图标。
  'trae-credits': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><ellipse cx="12" cy="6.4" rx="7" ry="2.7"/><path d="M5 6.4v5c0 1.5 3.1 2.7 7 2.7s7-1.2 7-2.7v-5"/><path d="M5 11.4v5c0 1.5 3.1 2.7 7 2.7s7-1.2 7-2.7v-5"/></svg>',
  // 官方标是紫底白幽灵。环内只用幽灵剪影，眼睛用 evenodd 挖空，颜色跟环走。
  kiro: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path fill-rule="evenodd" d="M4.594 6.677C6.67-2.226 18.746-2.211 21.16 6.632c.353 1.297 1.725 7.582-1.673 13.747-1.545 2.797-5.841 5.49-6.99 1.883C8.6 25.477 3.315 24.1 5.789 18.609l-.318.143c-3.57 1.305-3.863-1.208-3.173-2.513.45-.84.727-1.335.937-1.897.353-.975.458-1.568.593-2.498.27-1.837.277-3.607.765-5.167zm8.37.01a.92.92 0 00-.81.428c-.217.323-.33.825-.33 1.462 0 .705.15 1.89 1.14 1.89h.008c.757 0 1.214-.705 1.214-1.89 0-.622-.127-1.125-.367-1.455a1.014 1.014 0 00-.855-.435zm4.08 0a.92.92 0 00-.81.428c-.217.323-.33.825-.33 1.462 0 .705.15 1.89 1.14 1.89h.008c.757 0 1.215-.705 1.215-1.89 0-.622-.128-1.125-.368-1.455a1.014 1.014 0 00-.855-.435z"/></svg>',
  // 今日用量不是服务商，是统计格：时钟（今天）而非品牌标。
  'qoder-today': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5.2l3.4 2"/></svg>',
};
// 环心字母：同一家族用不同字母区分（Cursor C / Cursor API A）。
const MARK_LETTERS = { cursor: 'C', 'cursor-api': 'A', deepseek: 'D', 'qoder-today': 'T', kiro: 'K' };
function markInner(provider) {
  if (MARK_ICONS[provider.id]) return MARK_ICONS[provider.id];
  return escapeAttr(MARK_LETTERS[provider.id]
    || (provider.name || '?').slice(0, 1).toUpperCase());
}
function markLetter(provider) {
  return MARK_LETTERS[provider.id] || (provider.name || '?').slice(0, 1).toUpperCase();
}

function escapeAttr(value) {
  return String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// One node set is built per provider list; every later refresh only writes
// attributes onto those same nodes. Rebuilding the markup instead costs two
// visible things: a fresh element renders straight at its final dash offset, so
// the 0.65s progress transition never runs, and a node under the pointer is
// removed without ever firing mouseleave, so its tip vanishes until the next
// mouse move happens to cross the ring again.
const meterNodes = new Map();

// Built empty on purpose: starting from a full dash offset is what lets the first
// real value animate in from zero instead of appearing fully drawn.
function meterMarkup(provider) {
  // stat 格（今日用量）：无环，只有标题 + 数值。
  if (provider.stat) {
    return `
      <div class="meter is-stat is-offline" data-provider="${escapeAttr(provider.id)}" data-running="no">
        <span class="meter-caption">${escapeAttr(provider.name)}</span>
        <span class="value" data-severity="unknown">--</span>
      </div>
    `;
  }
  return `
    <div class="meter is-offline" data-provider="${escapeAttr(provider.id)}" data-running="no">
      <div class="ring">
        <span class="ring-glow" aria-hidden="true"></span>
        <svg viewBox="0 0 ${BOX} ${BOX}" aria-hidden="true">
          <circle class="track" cx="${CENTER}" cy="${CENTER}" r="${RADIUS}" />
          <circle class="progress" cx="${CENTER}" cy="${CENTER}" r="${RADIUS}" stroke-dasharray="${CIRCUMFERENCE}" stroke-dashoffset="${CIRCUMFERENCE}" />
        </svg>
        <span class="mark" aria-hidden="true">${markInner(provider)}</span>
      </div>
      <span class="value" data-severity="unknown">--</span>
    </div>
  `;
}

function applyMeter(entry, provider) {
  // connected 由主进程定（无 ratio 的用量格也可以在线）。
  const connected = Boolean(provider.connected);
  const remainingExact = typeof provider.remaining === 'number' ? provider.remaining : null;
  // 文字用取整后的百分比。弧长用原始值，避免 96.7% 先被收成 97%。
  const remaining = remainingExact === null ? null : Math.round(remainingExact);
  // Both themes' colours go in as variables and the stylesheet picks one, so a
  // theme switch repaints the rings without a data round trip. The warning
  // override stays a literal (it is theme-independent red).
  const color = ringColor(remaining, provider.accent, connected);
  const colorLight = ringColor(remaining, provider.accentLight || provider.accent, connected);

  // Percentage providers show remaining% below the ring; balance providers the
  // amount; the today cell its own M reading.
  const isCurrency = provider.unit === 'currency';
  const balance = provider.meta?.balance;
  const month = provider.meta?.month;
  const today = provider.meta?.today;
  const credit = creditAmount(provider);
  const glyph = !connected ? '--'
    : provider.unit === 'tokens-today' ? formatMillions(today)
    : provider.unit === 'tokens' && Number.isFinite(month) ? formatRailTokens(month)
    : isCurrency && Number.isFinite(balance) ? String(Math.floor(balance))
    : provider.unit === 'credits' ? creditGlyph(credit)
    : `${remaining}%`;
  const share = remaining === null ? '' : `${remaining}%`;

  // Screen readers get the whole story; sighted users get the tip layer, which
  // is why this string is text and not a native title tooltip.
  const label = connected
    ? `${provider.name} · ${provider.unit === 'tokens-today' ? `今日 ${formatScaled(today || 0)}`
      : provider.unit === 'tokens' ? `本月 ${formatScaled(month || 0)}`
      : provider.unit === 'credits' ? `${creditText(provider, credit)}（${share}）`
      : `剩余 ${share}`}${provider.detail ? ` — ${provider.detail}` : ''}`
    : `${provider.name} · ${provider.resetLabel || '未连接'}${provider.detail ? ` — ${provider.detail}` : ''}`;

  entry.node.style.setProperty('--accent', color);
  entry.node.style.setProperty('--accent-light', colorLight);
  entry.node.style.setProperty('--ring-color', color);
  entry.node.style.setProperty('--ring-color-light', colorLight);
  // logo 恒定色，不随剩余度变（低量红环只染环，不染标）。
  // 中性标（Cursor / 今日）写 var(--mark-neutral) 而不是写死白色：
  // 内联值优先级高于样式表，只有留一个变量引用，浅色主题才翻得过来。
  entry.node.style.setProperty('--mark-color',
    provider.id === 'cursor' || provider.id === 'qoder-today'
      ? 'var(--mark-neutral)'
      : provider.accent);
  entry.node.style.setProperty('--mark-color-light',
    provider.id === 'cursor' || provider.id === 'qoder-today'
      ? 'var(--mark-neutral)'
      : (provider.accentLight || provider.accent));
  entry.node.classList.toggle('is-offline', !connected);
  entry.node.setAttribute('aria-label', label);
  entry.node.dataset.status = connected ? 'ok' : 'error';
  // stat 格没有 progress 节点；No ratio draws a full ring instead of an empty one.
  if (entry.progress) {
    const ratio = remainingExact === null ? 100 : Math.max(0, Math.min(100, remainingExact));
    entry.progress.setAttribute('stroke-dashoffset',
      String(CIRCUMFERENCE * (1 - ratio / 100)));
  }
  entry.value.textContent = glyph;
  entry.value.dataset.severity = valueSeverity(connected, remaining);
}

// Left of the today cell: fold the whole rail into a transparent strip under
// the taskbar. buildMeters recreates it on every provider render, so its click
// handler is attached there rather than at module scope.
const COLLAPSE_BUTTON = `
  <button class="collapse" id="collapse" type="button" aria-label="收起工具" title="收起">
    <svg viewBox="0 0 10 6" aria-hidden="true">
      <path d="M1 5 5 1 9 5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  </button>`;

function buildMeters(providers) {
  meters.innerHTML = providers.map(meterMarkup).join('') + COLLAPSE_BUTTON;
  meters.querySelector('#collapse')?.addEventListener('click', (event) => {
    event.stopPropagation();
    collapseWidget();
  });
  meterNodes.clear();
  meters.querySelectorAll('.meter').forEach((node) => {
    const entry = {
      node,
      progress: node.querySelector('.progress'),
      value: node.querySelector('.value')
    };
    meterNodes.set(node.dataset.provider, entry);
    node.addEventListener('click', (event) => {
      event.stopPropagation();
      const provider = latest?.providers.find((item) => item.id === node.dataset.provider);
      log('meter click:', node.dataset.provider, 'connected=', provider?.connected);
      refresh('manual');
    });
    node.addEventListener('mouseenter', () => {
      hoveredId = node.dataset.provider;
      hoveredNode = node;
      node.classList.add('is-focused');
      const provider = latest?.providers.find((item) => item.id === hoveredId);
      if (provider) showProviderTip(provider, node);
    });
    node.addEventListener('mouseleave', () => {
      if (hoveredId === node.dataset.provider) {
        hoveredId = null;
        hoveredNode = null;
      }
      node.classList.remove('is-focused');
      hideTip();
    });
  });
}

// The tip is one reusable card: content is written with textContent (provider
// strings come from the local adapters, so they never need to be parsed as HTML)
// and the position is recomputed on every open, since the rings move when the
// window is dragged or the bar is retuned.
//
// No resize needed: the quiet window height carries room below the rail for the
// card, and its width is the rail's own width, which the card cannot exceed
// (Chromium cannot paint outside its window). Tip open/close is pure DOM +
// opacity — the window never moves, so cell hover cannot bounce the rail.
function fillTip(provider, node) {
  const connected = Boolean(provider.connected);
  const remaining = typeof provider.remaining === 'number' ? Math.round(provider.remaining) : null;
  const accent = ringColor(remaining, provider.accent, connected);
  // 浅色主题下 tip 的圆点/数值也要用压暗色，与环一致。
  const accentLight = ringColor(remaining, provider.accentLight || provider.accent, connected);
  const name = provider.name;
  const credit = creditAmount(provider);
  const value = !connected ? (provider.resetLabel || '未连接')
    : provider.unit === 'tokens-today' ? `今日 ${formatMillions(provider.meta?.today ?? 0)}`
    : provider.unit === 'credits' ? creditText(provider, credit)
    : `剩余 ${remaining}%`;
  // The percent lead only means something with a real ring behind it: a failed
  // read has remaining=null, and "0% · 未配置令牌" would read as an empty wallet.
  const detail = provider.unit === 'credits' && connected
    ? `${remaining ?? 0}%${provider.detail ? ` · ${provider.detail}` : ''}`
    : (provider.detail || '');
  const cache = '';

  // 同内容时只跳过 DOM 写（去抖动/闪烁源），但仍要重新定位：卡片高度
  // 随缓存行出现/消失而变，窗口也会被 fitWidth 改宽，跳过定位就会让
  // 卡片越出窗口下沿被裁掉（Chromium 不能画到窗外）。
  const unchanged = tip.classList.contains('is-open')
    && tipName.textContent === name
    && tipValue.textContent === value
    && tipDetail.textContent === detail
    && tipCache.textContent === cache;
  // Both themes' colours are written as variables; the stylesheet picks one, so
  // a theme switch needs no redraw. Nothing here overrides the dark theme's look.
  tip.style.setProperty('--tip-accent-dark', accent);
  tip.style.setProperty('--tip-accent-light', accentLight);
  if (!unchanged) {
    tipDot.style.background = 'var(--tip-accent)';
    tipDot.style.boxShadow = '0 0 6px var(--tip-accent)';
    tipName.textContent = name;
    tipValue.textContent = value;
    tipValue.style.color = connected ? 'var(--tip-accent)' : 'var(--muted)';
    tipDetail.textContent = detail;
    tipCache.textContent = cache;
    tip.classList.add('is-open');
    tip.setAttribute('aria-hidden', 'false');
    // No setPanel('tip'): the quiet width already fits the card (see above).
  }

  positionTip(node);
}

// The card must be laid out (is-open) before measuring: offsetWidth is 0 while
// hidden. Centre it on the cell, pull it back inside the window at the ends,
// then slide the caret to wherever the cell ended up.
function positionTip(node) {
  const box = node.getBoundingClientRect();
  const anchor = box.left + box.width / 2;
  const half = tip.offsetWidth / 2;
  const left = Math.min(Math.max(anchor, half + 6), window.innerWidth - half - 6);
  tip.style.left = `${left}px`;
  tip.style.setProperty('--caret-x', `${anchor - left + half}px`);
}

// Opening the tip from a hover also has to close the logo panel: both hang in the
// strip left of the bar and only one can be on screen. hideTokens() shrinks the
// window on a 220ms timer, so the tip's own widen request must come after —
// otherwise the pending shrink fires into the open tip and collapses the window
// from under it.
function showProviderTip(provider, node) {
  // Logo -> ring is a real panel-state transition, not a ring-to-ring slide.
  // hideTokens() normally schedules a 220ms shrink. If the pointer reaches a
  // ring during that delay, cancel the timer AND immediately tell main to clear
  // panelOpen; otherwise the old wide logo panel remains a native hit target
  // behind the provider tip and transparent space can still eat clicks.
  const panelWasOpen = tokensOpen || Boolean(tokensResizeTimer);
  hideTokens();
  window.clearTimeout(tokensResizeTimer);
  tokensResizeTimer = 0;
  if (panelWasOpen) {
    window.tokenWidget.setPanel(false);
    window.requestAnimationFrame(() => setPointerOnBar(lastPointerY <= barBottom));
  }
  // Cancel a pending tip shrink from a ring-to-ring slide: the window is
  // already wide (or widening) and must not narrow between two adjacent hovers.
  window.clearTimeout(tipResizeTimer);
  tipResizeTimer = 0;
  fillTip(provider, node);
}

function hideTip() {
  if (!tip.classList.contains('is-open')) return;
  tip.classList.remove('is-open');
  tip.setAttribute('aria-hidden', 'true');
  // 卡片隐藏后 offsetWidth 失效，resize 里的重定位必须停手。
  hoveredNode = null;
  // No setPanel(false): the tip never resized the window, so there is nothing
  // to give back. (The token panel owns its own shrink timer in hideTokens.)
}

// Fold the rail away: main.js shrinks the window to a transparent strip under
// the taskbar, and the next click anywhere on the notch expands it again.
function collapseWidget() {
  if (collapsed) return;
  hideTip();
  hideTokens();
  collapsed = true;
  document.body.classList.add('is-collapsed');
  window.tokenWidget?.setCollapsed?.(true);
}

function expandWidget() {
  if (!collapsed) return;
  collapsed = false;
  document.body.classList.remove('is-collapsed');
  window.tokenWidget?.setCollapsed?.(false);
  // The window is back at its fitted width; re-measure after the resize lands.
  window.requestAnimationFrame(() => {
    syncSilhouette();
    fitWidth();
  });
}

// Silhouette: a dark pill hanging from the window's top edge. That edge is
// flush with the display; at both ends the body flows back into it through
// concave shoulders, so the rail reads as growing out of the screen instead of
// floating next to it. Geometry ported from token-monitor's Edge Dock
// railCommands and rotated 90° for the horizontal rail: `shoulder` runs along
// the rail, `spread` reaches across it, and the desktop-side corners are
// cubics. The concave shoulders are what give the ends their inverted radius.
const RAIL_W = 34;
const RAIL_SHOULDER = 15;
const RAIL_RADIUS = 9;
// Cubic control distance that best approximates a quarter circle.
const RAIL_ARC = 0.448;

function railPaths(length) {
  const w = length;
  const h = RAIL_W;
  const s = Math.max(0, Math.min(RAIL_SHOULDER, h / 2));
  const spread = Math.min(h * 0.53, h - RAIL_RADIUS);
  const r = Math.max(0, Math.min(RAIL_RADIUS, (w - 2 * s) / 2, h - spread));
  const n = (v) => Math.round(v * 100) / 100;
  // Drawn clockwise from the top-left screen-edge point. The closing segment
  // is the top edge itself.
  const body = [
    'M0 0',
    `C${n(s * 0.76)} 0 ${n(s)} ${n(h * 0.25)} ${n(s)} ${n(spread)}`,
    `L${n(s)} ${n(h - r)}`,
    `C${n(s)} ${n(h - r * RAIL_ARC)} ${n(s + r * RAIL_ARC)} ${n(h)} ${n(s + r)} ${n(h)}`,
    `L${n(w - s - r)} ${n(h)}`,
    `C${n(w - s - r * RAIL_ARC)} ${n(h)} ${n(w - s)} ${n(h - r * RAIL_ARC)} ${n(w - s)} ${n(h - r)}`,
    `L${n(w - s)} ${n(spread)}`,
    `C${n(w - s)} ${n(h * 0.25)} ${n(w - s * 0.76)} 0 ${n(w)} 0`
  ].join(' ');
  // `open` drops the top segment: that edge sits on the display and must never
  // be stroked.
  return { open: body, closed: `${body} Z` };
}

const shapeSvg = document.querySelector('.shape');
const shapeFill = document.getElementById('barFill');
const shapeEdge = document.getElementById('barEdge');
let shapedWidth = 0;
function syncSilhouette() {
  syncSilhouetteTo(Math.round(window.innerWidth));
}

// ------------------------------------------------------------------- theme
// 两态（dark/light），存在主进程 .cache/theme.json。首帧前先应用，避免
// 启动时闪一下深色；双击 logo 在两态间切。
let theme = 'dark';

function applyTheme(next) {
  theme = next === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = theme;
}

async function toggleTheme() {
  // 先本地切换（零延迟），再用主进程回传的值校准——它是真正落盘的那个。
  applyTheme(theme === 'light' ? 'dark' : 'light');
  const stored = await window.tokenWidget?.setTheme?.(theme);
  if (stored) applyTheme(stored);
  log('theme ->', theme);
}

// 单击刷新、双击切主题：click 的 detail>=2 只用来**吞掉**第二下（否则会连刷
// 两次），真正的切主题交给原生 dblclick —— 合成点击不带 click-count 时
// detail 恒为 1，只有 dblclick 是可靠信号。
const DBL_CLICK_MS = 240;
let logoClickTimer = 0;

// ----------------------------------------------------------- token history
// The logo panel shows the last five months from token-history.js. Everything is
// rendered from textContent-free markup built here, so the two places a value can
// come from (the totals and the per-day cell) stay in one function.

function localDayKey(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// Levels are cut on the data's own quantiles rather than on the peak: usage is
// long-tailed, so a peak-relative split puts almost every day in the first step
// and the grid reads as one flat colour. Quantiles give each step real work to do,
// which is also how the familiar contribution grids are coloured.
function intensityScale(days) {
  const values = days.map((day) => day.tokens).filter((value) => value > 0).sort((a, b) => a - b);
  if (values.length === 0) return () => 0;
  const quantile = (q) => values[Math.min(values.length - 1, Math.floor(q * values.length))];
  const cuts = [quantile(0.3), quantile(0.6), quantile(0.85)];
  return (value) => {
    if (!value || value <= 0) return 0;
    if (value <= cuts[0]) return 1;
    if (value <= cuts[1]) return 2;
    if (value <= cuts[2]) return 3;
    return 4;
  };
}

// Chinese scale, matching how the sibling TokenLab formats its approximate unit.
function formatScaled(value) {
  if (!Number.isFinite(value) || value < 0) return '—';
  if (value === 0) return '0';
  return value >= 1e8 ? `${(value / 1e8).toFixed(1)}亿` : `${(value / 1e4).toFixed(1)}万`;
}

// Rail compact: ring values must fit ~46px, so万级 drops the decimal
// （"4747万" 5 字 vs "4746.7万" 6 字）. Tip/detail keep full precision.
function formatRailTokens(value) {
  if (!Number.isFinite(value) || value < 0) return '—';
  if (value === 0) return '0';
  if (value >= 1e8) return `${(value / 1e8).toFixed(1)}亿`;
  if (value >= 1e6) return `${Math.round(value / 1e4)}万`;
  if (value >= 1e4) return `${(value / 1e4).toFixed(1)}万`;
  return String(Math.round(value));
}

// M-scale for the today cell: "87.6M" (millions, the wording the reference rail
// uses for its token readouts).
function formatMillions(value) {
  if (!Number.isFinite(value) || value < 0) return '—';
  if (value === 0) return '0';
  if (value >= 1e8) return `${(value / 1e6).toFixed(1)}M`;
  if (value >= 1e6) return `${(value / 1e6).toFixed(1)}M`;
  if (value >= 1e4) return `${(value / 1e3).toFixed(1)}K`;
  return String(Math.round(value));
}

// Credit rings: the glyph and tip show the API's remaining amount. The
// denominator is the configured constant where one exists (Trae).
function creditAmount(provider) {
  const credits = provider.meta?.credits;
  const configuredTotal = Number.isFinite(provider.creditTotal) ? provider.creditTotal : null;
  return {
    remaining: Number.isFinite(credits?.remaining) ? credits.remaining : null,
    total: configuredTotal ?? (Number.isFinite(credits?.total) ? credits.total : null),
    unlimited: Boolean(credits?.unlimited)
  };
}

function formatCredit(value) {
  if (!Number.isFinite(value)) return '—';
  return Math.round(value).toLocaleString('zh-CN');
}

function creditGlyph(credit) {
  if (credit.unlimited) return '∞';
  return Number.isFinite(credit.remaining) ? formatRailTokens(credit.remaining) : '—';
}

function creditText(provider, credit) {
  if (credit.unlimited) return '不限量积分';
  const left = Number.isFinite(credit.remaining) ? credit.remaining : 0;
  const total = Number.isFinite(credit.total) ? credit.total : 0;
  return `剩余 ${formatCredit(left)} / ${formatCredit(total)} 积分`;
}

function sourceNote() {
  const sources = tokenHistory?.sources;
  if (!sources) return '';
  // 来源行只放总量；命中率移到各环 hover tip。
  const part = (name, entry) => {
    if (entry == null) return '';
    const tokens = typeof entry === 'object' ? entry.tokens : entry;
    return `${name} ${formatScaled(tokens)}`;
  };
  const bits = [
    part('cc-switch', sources.ccSwitch),
    part('Codex', sources.codex),
    part('Opencode', sources.opencode),
    part('Zed', sources.zed),
    part('Qoder', sources.qoder),
    part('Cursor', sources.cursor)
  ].filter(Boolean);
  const note = `来源 ${bits.join(' · ')}`;
  return tokenHistory.inexact ? `${note} · 含近似` : note;
}

function renderTokens(data) {
  tokenHistory = data;
  tokensDirty = true;
  // Rebuilding 124 cells is only worth doing when the panel can actually be seen.
  if (tokensOpen) drawTokens();
}

function drawTokens() {
  tokensDirty = false;
  const data = tokenHistory;
  if (!data) return;
  if (tokensTotal) tokensTotal.textContent = String(data.total);
  if (tokensApprox) tokensApprox.textContent = `≈ ${formatScaled(data.total)} tokens`;
  // Day-of-week labels are sparse on purpose: with 9px rows, seven labels would
  // be noise. The week runs Monday-first, so the last row is Sunday.
  tokensDow.innerHTML = ['周一', '', '周三', '', '周五', '', '周日']
    .map((label) => `<span>${label}</span>`).join('');
  tokensLegend.innerHTML = `<span>少</span>${[0, 1, 2, 3, 4]
    .map((level) => `<i data-level="${level}"></i>`).join('')}<span>多</span>`;

  const byDate = new Map(data.days.map((day) => [day.date, day]));
  const start = new Date(`${data.from}T00:00:00`);
  const end = new Date(`${data.to}T00:00:00`);
  // Monday-first, like every other contribution grid.
  const lead = (start.getDay() + 6) % 7;

  const cells = [];
  const labels = new Map();
  const levelOf = intensityScale(data.days);
  for (let index = 0; index < lead; index += 1) cells.push('<i data-empty="1"></i>');

  let dayIndex = 0;
  for (const cursor = new Date(start); cursor <= end; cursor.setDate(cursor.getDate() + 1)) {
    const key = localDayKey(cursor);
    const cell = byDate.get(key);
    const value = typeof cell === 'number' ? cell : (cell?.tokens || 0);
    const column = Math.floor((lead + dayIndex) / 7);
    // A partial first month gets no label when it would sit right next to the
    // next month's, which is what makes the label row unreadable otherwise.
    const daysLeftInMonth = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 0).getDate() - cursor.getDate() + 1;
    const isFirst = dayIndex === 0;
    if ((isFirst && daysLeftInMonth >= 20) || (!isFirst && cursor.getDate() === 1)) {
      // Bare month numbers: the row sits directly above a grid of days, so the
      // 月 suffix only adds width.
      labels.set(column, `${cursor.getMonth() + 1}`);
    }
    const inexactAttr = cell && cell.inexact ? ' data-inexact="1"' : '';
    cells.push(`<i data-date="${key}" data-tokens="${value}" data-level="${levelOf(value)}"${inexactAttr}></i>`);
    dayIndex += 1;
  }
  tokensGrid.innerHTML = cells.join('');

  const columnCount = Math.ceil((lead + dayIndex) / 7);
  const slots = [];
  for (let column = 0; column < columnCount; column += 1) {
    slots.push(`<span>${labels.get(column) || ''}</span>`);
  }
  tokensMonths.innerHTML = slots.join('');

  // 格子等分铺满整行：实测 plot 可用宽，除去列间隙后均分，正方形格。
  // 面板 opacity:0 但仍参与布局，clientWidth 有效。
  lastColumnCount = columnCount;
  fitTokCells();

  tokensNote.textContent = sourceNote();
}

// 格子等分铺满整行：列数已知，实测 plot 可用宽后均分，正方形格。
// showTokens 里 setPanel(true) 只是发 IPC，窗口实际变宽（260→390）发生在
// 之后——同步量到的是窄窗口。所以测量只记变量，真正的填充靠 resize 事件
// （窗口变宽后触发）修正；面板 opacity:0 但仍参与布局，clientWidth 有效。
let lastColumnCount = 0;
function fitTokCells() {
  const card = document.getElementById('tokens-card');
  const plotWidth = tokensGrid.parentElement?.clientWidth || 0;
  if (!card || plotWidth <= 0 || !lastColumnCount) return;
  const gap = 2;
  const size = Math.max(5, Math.min(13, (plotWidth - gap * (lastColumnCount - 1)) / lastColumnCount));
  card.style.setProperty('--tok-cell', `${size.toFixed(2)}px`);
}

let tokResizeFrame = 0;
window.addEventListener('resize', () => {
  // 剪影跟着窗口走（1:1 像素，绝不拉伸）。
  syncSilhouette();
  if (tokensOpen) {
    if (!tokResizeFrame) {
      tokResizeFrame = window.requestAnimationFrame(() => {
        tokResizeFrame = 0;
        fitTokCells();
      });
    }
  }
  // 窗口被 fitWidth 改宽/面板开合时，open 的 tip 会越出两侧被裁，重新贴回。
  if (tip.classList.contains('is-open') && hoveredNode) positionTip(hoveredNode);
});

async function loadTokenHistory() {
  try {
    const data = await window.tokenWidget.getTokenHistory();
    // 历史总量变了 = 真有 token 消耗：转一下 logo（面板关着也转）。
    if (data && prevHistoryTotal !== null && data.total !== prevHistoryTotal) {
      log(`history total changed ${prevHistoryTotal} -> ${data.total}`);
      pulseLogo();
    }
    if (data) prevHistoryTotal = data.total;
    renderTokens(data);
  } catch (error) {
    tokensNote.textContent = '用量读取失败';
    console.error(error);
  }
}

function showTokens() {
  if (tokensOpen) {
    cancelTokensHide();
    return;
  }
  log('tokens show');
  hideTip();
  tokensOpen = true;
  // A hide may be mid-shrinking (fade-out + pending set-panel(false)): cancel
  // the shrink, otherwise the window collapses under the reopened panel and the
  // deferred re-measure/setPointerOnBar from that timer fires into the open
  // state and can click-through a visible panel.
  window.clearTimeout(tokensResizeTimer);
  tokensResizeTimer = 0;
  // Grow the window before the panel paints; the short surface would clip the
  // panel's bottom for a frame otherwise.
  window.tokenWidget.setPanel(true);
  // The window only grew downward off the top edge, so the rail has not moved:
  // the cached bar bottom is still correct and the hit test needs no re-measure.
  if (tokensDirty) drawTokens();
  tokens.classList.add('is-open');
  tokens.setAttribute('aria-hidden', 'false');
  if (!tokenHistory) loadTokenHistory();
}

function hideTokens() {
  if (!tokensOpen) return;
  log('tokens hide start');
  tokensOpen = false;
  tokens.classList.remove('is-open');
  tokens.setAttribute('aria-hidden', 'true');
  cancelTokensHide();
  // Shrink only once the fade-out has finished, so the panel is not cut off
  // mid-transition. Interactivity is handed back in the SAME timer: while the
  // window is still tall, setIgnoreMouseEvents(true) would make Chromium stop
  // hearing mousemove entirely (no further moves, no document mouseleave), and
  // the widget would strand itself in a wide click-through window that looks
  // dead while the process is alive. The old code did exactly that on every
  // hover-leave. Keep accepting events until the window is narrow again, then
  // re-measure (the bar moved when the window shrank) and hand back control.
  window.clearTimeout(tokensResizeTimer);
  tokensResizeTimer = window.setTimeout(() => {
    tokensResizeTimer = 0;
    log('tokens shrink: setPanel(false)');
    window.tokenWidget.setPanel(false);
    // barBottom 不随窗口高度变化（上缘固定），无需重新测量
    window.requestAnimationFrame(() => {
      // barBottom doesn't change when the panel resizes — top edge stays pinned
      setPointerOnBar(lastPointerY <= barBottom);
    });
  }, 220);
}

function cancelTokensHide() {
  window.clearTimeout(tokensHideTimer);
  tokensHideTimer = 0;
}

function scheduleTokensHide() {
  if (!tokensOpen || tokensHideTimer) return;
  // A short grace period is what lets the pointer travel from the logo down into
  // the panel without the panel closing under it.
  tokensHideTimer = window.setTimeout(() => {
    tokensHideTimer = 0;
    hideTokens();
  }, 160);
}

// Hovering a day replaces the source breakdown with that day's reading, which is
// why the note line is the grid's output rather than a separate tooltip layer.
tokensGrid.addEventListener('mouseover', (event) => {
  const cell = event.target instanceof Element ? event.target.closest('i[data-date]') : null;
  if (!cell) return;
  const value = Number(cell.dataset.tokens) || 0;
  const [, month, day] = cell.dataset.date.split('-');
  tokensNote.innerHTML = `<b>${month}/${day}</b> · ${formatScaled(value)} tokens`;
});

tokensGrid.addEventListener('mouseleave', () => {
  tokensNote.textContent = sourceNote();
});

// The panel lives inside the bar's element, and while it is open the window keeps
// accepting mouse events — so its own clicks and drags have to be stopped here,
// or they would reach the bar and trigger a refresh or a drag.
tokens.addEventListener('click', (event) => event.stopPropagation());
tokens.addEventListener('pointerdown', (event) => event.stopPropagation());

function render(data) {
  latest = data;
  // Rebuild only when the provider set itself changed. On a normal refresh the
  // rings keep their nodes, which is what gives .progress a previous dash offset
  // to animate from.
  const order = data.providers.map((provider) => provider.id).join(',');
  if (meters.dataset.order !== order) {
    buildMeters(data.providers);
    meters.dataset.order = order;
  }
  for (const provider of data.providers) {
    const entry = meterNodes.get(provider.id);
    if (entry) applyMeter(entry, provider);
  }
  // A hovered ring keeps its card through a refresh, now carrying fresh numbers.
  const hoveredNode = hoveredId ? meterNodes.get(hoveredId) : null;
  const hoveredProvider = hoveredNode
    ? data.providers.find((provider) => provider.id === hoveredId)
    : null;
  if (hoveredNode && hoveredProvider) fillTip(hoveredProvider, hoveredNode.node);
  else hideTip();

  const time = new Date(data.updatedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  const online = data.providers.filter((provider) => provider.connected).length;
  const pending = data.providers.filter((provider) => !provider.connected && provider.remaining === null);
  // Distinguish "read succeeded but has no ratio" from "read failed".
  if (online === 0 && pending.length === data.providers.length) {
    setStatus(`需配置凭据 · ${time}`);
  } else {
    setStatus(`${online}/${data.providers.length} 已连接 · ${time}`);
  }
  // provider 数量变化会改变 rail 高度，每次 render 后重新适配窗口。
  fitWidth();
}

async function refresh(reason = 'timer') {
  // Promise-held lock, not a timer: a refresh is disk+network bound and its
  // duration is unbounded (cold start walks ~967MB of transcripts; warm run
  // is instant). The old code released the lock on a fixed 700ms timer, so a
  // second click landing after the timer but before the first IPC round trip
  // returned fired a second usage:refresh while the first — plus the deferred
  // 5-month history scan — was still running. A click during a run now
  // coalesces into exactly one follow-up instead of stacking concurrent scans.
  if (refreshLock) {
    pendingRefresh = true;
    return;
  }
  refreshLock = true;
  // Logo-spin rule: manual/boot spin up front. Watch + timer are silent
  // passes that spin only if the numbers actually moved (see changed below) —
  // the fingerprint also fires on housekeeping writes (cc-switch.db touches
  // itself every few minutes), so a watch hit is not proof of token movement.
  const wantSpin = reason === 'manual' || reason === 'boot';
  if (wantSpin) notch.classList.add('is-refreshing');
  try {
    const data = await window.tokenWidget.refreshUsage({ force: reason === 'manual' });
    log('refresh result:', JSON.stringify(data.providers.map((p) => ({ id: p.id, remaining: p.remaining, label: p.resetLabel }))));
    const changed = !latest || signatureOf(data) !== signatureOf(latest);
    render(data);
    if (changed && !wantSpin) pulseLogo();
    // Fire and forget, and deliberately late: the five-month scan walks hundreds
    // of session files in the main process, and running it in the same breath as
    // a quota refresh stacks a long synchronous pass on top of the network calls.
    scheduleHistoryLoad(HISTORY_DELAY_MS);
  } catch (error) {
    setStatus('刷新失败 · 请稍后重试');
    console.error(error);
  } finally {
    if (wantSpin) {
      window.setTimeout(() => {
        notch.classList.remove('is-refreshing');
      }, 700);
    }
    refreshLock = false;
    if (pendingRefresh) {
      pendingRefresh = false;
      refresh('manual');
    }
  }
}

// Provider signature: what counts as "tokens moved" for the spin rule.
function signatureOf(data) {
  if (!data?.providers) return '';
  return data.providers
    .map((p) => `${p.id}:${p.remaining}:${p.detail}:${p.resetLabel}`)
    .join('|');
}

// A spin outside a refresh (timer/history detected movement). Never steals
// the class from an active refresh — its own timer owns the removal.
let pulseTimer = 0;
function pulseLogo(duration = 1200) {
  notch.classList.add('is-refreshing');
  window.clearTimeout(pulseTimer);
  pulseTimer = window.setTimeout(() => {
    if (!refreshLock) notch.classList.remove('is-refreshing');
  }, duration);
}

// 10s 指纹观察：stat 指纹变了说明本地会话/库有写入，大概率是 token 在动，
// 触发一次 refresh（60s 冷却，防高频网络轮询打爆 Cursor/DeepSeek 接口）。
// token-monitor 靠 tokscale 的累计吞吐计数器做真 tok/s；我们没有那种计数器，
// 用"文件变动→刷新→签名比对→转 logo"达到同样的"动了就转"效果。
const WATCH_MS = 10 * 1000;
const WATCH_COOLDOWN_MS = 60 * 1000;
let lastFingerprint = null;
let lastWatchRefresh = 0;
async function watchTick() {
  try {
    if (!window.tokenWidget?.getFingerprint) return;
    const fp = await window.tokenWidget.getFingerprint();
    if (!fp) return;
    if (lastFingerprint && fp !== lastFingerprint
        && Date.now() - lastWatchRefresh > WATCH_COOLDOWN_MS) {
      lastWatchRefresh = Date.now();
      log('watch: session store changed');
      refresh('watch');
    }
    lastFingerprint = fp;
  } catch {
    // Next tick retries; a failed fingerprint must never break the widget.
  }
}
window.setInterval(watchTick, WATCH_MS);

// Drag on the notch body must not swallow clicks on the rings. The notch hangs
// from the top edge, so dragging moves it horizontally along the screen.
// pointermove fires far faster than the compositor can reposition a native window,
// so moves are coalesced into one animation frame to avoid saturating the main
// process (which is what made dragging feel laggy).
let pendingX = null;
let dragFrame = 0;
let dragLastX = 0;

function flushDrag() {
  dragFrame = 0;
  if (pendingX === null) return;
  const nextX = pendingX;
  pendingX = null;
  window.tokenWidget.dragMove(nextX);
}

// Only the visible rail owns drag/refresh gestures. The window is taller than the
// rail so tip/token panels can paint below it, but that transparent space must
// never become a large invisible click target.
function isRailHit(event) {
  return event.clientY <= barBottom + 0.5;
}

notch.addEventListener('pointerdown', (event) => {
  // Collapsed: the strip is a pure click target, not a drag handle.
  if (collapsed) return;
  const target = event.target instanceof Element ? event.target : null;
  // The logo and the cells own their click/dblclick semantics (logo: double
  // toggles the theme). They must also be exempt from pointer capture: capturing
  // retargets the follow-up pointerup to `notch`, so the browser computes the
  // click target as the common ancestor — the logo's handlers would never run and
  // the rail's refresh path would swallow every double-click.
  if (target && target.closest('.meter, #logo, #collapse')) return;
  if (!isRailHit(event)) return;
  dragging = true;
  moved = false;
  dragLastX = event.screenX;
  window.tokenWidget.dragStart();
  // Capture so the drag keeps tracking even when the cursor outruns the window.
  if (notch.setPointerCapture && event.pointerId !== undefined) {
    try { notch.setPointerCapture(event.pointerId); } catch { /* ignore */ }
  }
});

notch.addEventListener('pointermove', (event) => {
  if (!dragging) return;
  if (event.screenX === dragLastX) return;
  moved = true;
  pendingX = event.screenX;
  if (!dragFrame) dragFrame = window.requestAnimationFrame(flushDrag);
});

function endDrag() {
  if (!dragging) return;
  dragging = false;
  if (dragFrame) {
    window.cancelAnimationFrame(dragFrame);
    flushDrag();
  }
  window.tokenWidget.dragEnd(moved);
}

notch.addEventListener('pointerup', endDrag);
notch.addEventListener('pointercancel', endDrag);

// 轨道主体（logo 以外）：单击/双击都只刷新。双击的第二下按 detail>=2 吞掉，
// 免得连刷两次——切主题是 logo 独占的语义，两边不共享。
notch.addEventListener('click', (event) => {
  // The transparent collapsed strip is one big expand button.
  if (collapsed) {
    expandWidget();
    return;
  }
  // A click on the transparent room left of the rail must never refresh the
  // widget. This is also a second line of defence if Windows keeps the native
  // window interactive for one event after the pointer leaves the rail.
  if (!isRailHit(event)) return;
  // The logo owns its own click/dblclick semantics; never let it fall through.
  if (event.target instanceof Element && event.target.closest('#logo')) return;
  if (event.detail >= 2) return;
  if (moved) {
    moved = false;
    return;
  }
  refresh('manual');
});

// 轨道主体双击 = 刷新一次（上面的 click 会吞掉 detail>=2，这里补上）。
notch.addEventListener('dblclick', (event) => {
  if (collapsed) {
    expandWidget();
    return;
  }
  if (!isRailHit(event)) return;
  if (event.target instanceof Element && event.target.closest('#logo')) return;
  if (moved) {
    moved = false;
    return;
  }
  refresh('manual');
});

// logo：单击刷新（延后一拍），双击切主题（dblclick 是可靠信号，合成点击不带
// click-count 时 detail 恒为 1）。
logo.addEventListener('click', (event) => {
  event.stopPropagation();
  if (event.detail >= 2) return;
  window.clearTimeout(logoClickTimer);
  logoClickTimer = window.setTimeout(() => {
    logoClickTimer = 0;
    refresh('manual');
  }, DBL_CLICK_MS);
});

logo.addEventListener('dblclick', (event) => {
  event.stopPropagation();
  window.clearTimeout(logoClickTimer);
  logoClickTimer = 0;
  toggleTheme();
});

// The window is taller than the rail so the hover panels have room below it.
// The rail is the window's first band: this reads the rail's bottom edge off the
// layout instead of assuming a thickness, which keeps the hit test correct if the
// rail's height ever changes.
const BAR_THICKNESS = 34;
const bar = notch.querySelector('.bar');
let barBottom = BAR_THICKNESS;

function measureBar() {
  const box = bar?.getBoundingClientRect();
  // Before the first layout there is nothing to measure; the design thickness is
  // the correct fallback because the rail is fixed at 34px by CSS.
  if (box && box.height > 0) barBottom = box.bottom;
}
measureBar();

// The global mousemove handler normally turns click-through back on as soon as
// the pointer drops below the rail. This explicit boundary closes the
// small event-ordering gap while moving from a ring into the tip's transparent
// area: once the pointer has actually left the rail, the native window must be
// click-through immediately, not one frame later.
bar?.addEventListener('mouseleave', () => {
  if (!dragging && !tokensOpen) setPointerOnBar(false);
});

// 宽度自适应：只量内容（meters 实宽，CSS 里 flex:0 0 auto 保证它不被窗口拉伸）
// + logo + 首尾玻璃余量。不能量 .bar：它铺满窗口，量容器等于把上一次的结果再加
// 一次，窗口会无限变宽。<2px 不发送，避免 resize 循环。
// RAIL_BG_EXTRA = 轨道左端（末位 provider 之前）的纯玻璃长度，含 14px 肩宽；
// 要加长左侧背景就改这一个数。
const RAIL_BG_EXTRA = 32;
let fittedWidth = 0;
function fitWidth() {
  // While collapsed the bar is display:none, so measuring it would store a
  // bogus (minimum) width for the expand. Keep the last full width instead.
  if (collapsed) return;
  if (!bar || !meters || !window.tokenWidget?.setWidth) return;
  // 右侧留白由 CSS 拥有：padding-right 加上 logo 的 margin-right 就是 logo
  // 右边那段玻璃。这里读 CSS 而不是硬编码常量，改 CSS 时不会对不上。
  const tail = (parseFloat(window.getComputedStyle(bar).paddingRight) || 0)
    + (parseFloat(window.getComputedStyle(logo).marginRight) || 0);
  // 点桥在 meters 与 logo 之间，占的也是一段实宽；漏掉它窗口会窄约 29px，
  // 内容就会压到胶囊左端的圆弧外。
  const bridgeWidth = bridge
    ? bridge.offsetWidth
      + (parseFloat(window.getComputedStyle(bridge).marginLeft) || 0)
      + (parseFloat(window.getComputedStyle(bridge).marginRight) || 0)
    : 0;
  const need = Math.ceil(meters.offsetWidth + bridgeWidth + (logo.offsetWidth || 0)
    + RAIL_BG_EXTRA + tail);
  if (Math.abs(need - fittedWidth) < 2) return;
  fittedWidth = need;
  log(`fit-width -> ${need} (win=${window.innerWidth}x${window.innerHeight})`);
  window.tokenWidget.setWidth(need);
  // 剪影立刻按目标宽度重画，不等窗口往返（避免一帧的错位）。
  syncSilhouetteTo(need);
}

// 剪影直接按给定宽度重画（不用等 resize 事件）；填充与描边两条 <use> 共用
// 同一组路径，改 d 就够了。
function syncSilhouetteTo(width) {
  if (!shapeSvg || !shapeFill || !shapeEdge) return;
  if (!width || Math.abs(width - shapedWidth) < 2) return;
  shapedWidth = width;
  const paths = railPaths(width);
  shapeSvg.setAttribute('viewBox', `0 0 ${width} ${RAIL_W}`);
  shapeFill.setAttribute('d', paths.closed);
  shapeEdge.setAttribute('d', paths.open);
}

let pointerOnBar = true;
let lastPointerY = 0;

function setPointerOnBar(next) {
  if (next === pointerOnBar) return;
  log(`interactive -> ${next} (y=${lastPointerY} barBottom=${barBottom} tokensOpen=${tokensOpen})`);
  pointerOnBar = next;
  window.tokenWidget.setInteractive(next);
}

const LOG_EVERY_MOUSEMOVE = false; // 置 true 可看每帧 hit-test（刷屏，仅调试用）
window.addEventListener('mousemove', (event) => {
  lastPointerY = event.clientY;
  // Hit-testing through closest() rather than getBoundingClientRect(): measuring
  // two boxes on every mouse move forced a layout each frame and made hovering
  // feel sticky.
  const target = event.target instanceof Element ? event.target : null;
  const overBar = event.clientY <= barBottom + 0.5;
  const overTokens = tokensOpen && Boolean(target && target.closest('#tokens'));
  if (LOG_EVERY_MOUSEMOVE) log('move', `y=${event.clientY} overBar=${overBar} overTokens=${overTokens} tokensOpen=${tokensOpen}`);
  // While dragging the window must stay interactive: dropping click-through
  // mid-drag (pointer captured but clientY off the rail) freezes the drag and
  // strands the window wherever it stopped.
  if (dragging) {
    setPointerOnBar(true);
    return;
  }
  // While the panel is open the window keeps accepting mouse events. Turning
  // While the panel is open the window keeps accepting mouse events. Turning
  // click-through back on the moment the pointer left the panel meant the
  // renderer stopped hearing about the pointer at all, so the panel never got
  // the event that closes it.
  setPointerOnBar(overBar || tokensOpen);

  // Hovering the logo opens the panel. Moving down into the panel keeps it open;
  // leaving both closes it after the grace period in scheduleTokensHide().
  if (target && target.closest('#logo')) {
    cancelTokensHide();
    showTokens();
    return;
  }
  if (overTokens) {
    cancelTokensHide();
    return;
  }
  scheduleTokensHide();
});

document.addEventListener('mouseleave', () => {
  if (dragging) return;
  setPointerOnBar(false);
  hideTokens();
});

// Deferring the scan keeps startup light; the panel still loads immediately if
// the pointer reaches the logo before the timer fires, because showTokens() calls
// loadTokenHistory() directly.
const HISTORY_DELAY_MS = 4000;

function scheduleHistoryLoad(delay) {
  window.clearTimeout(historyTimer);
  historyTimer = window.setTimeout(() => {
    historyTimer = 0;
    loadTokenHistory();
  }, delay);
}

// Provider identities come from the main process before the first paint, so the
// rings appear with their real names and accents instead of a hardcoded copy.
async function boot() {
  try {
    const info = await window.tokenWidget.getInfo();
    // 主题必须在第一帧 render 之前落定，否则会闪一下深色。
    if (info?.theme) applyTheme(info.theme);
    // A renderer reload while collapsed starts expanded in the renderer but the
    // window is already the 100x10 strip; restore the matching DOM state.
    if (info?.collapsed) {
      collapsed = true;
      document.body.classList.add('is-collapsed');
    }
    if (info?.providers?.length) render(placeholderData(info.providers));
  } catch (error) {
    console.error('[app] provider list unavailable:', error);
  }
  refresh('boot');
}

log('renderer booted');
syncSilhouette();
boot();
// Keep the rings fresh without user interaction.
window.setInterval(refresh, 5 * 60 * 1000);

// popup.js — popup UI controller

const $ = id => document.getElementById(id);

let breakTimerInterval = null;

// ─── Load state and populate UI ───────────────────────────────────────────────

async function loadAll() {
  const [stateData, settingsData, logData] = await Promise.all([
    storageGet('local', 'state'),
    storageGet('sync',  'settings'),
    storageGet('local', 'log')
  ]);

  const state    = stateData    || {};
  const settings = Object.assign({
    enabled: false, doLike: true, doRetweet: false,
    minLikes: 3, minRTs: 0, keywords: [], blacklistKeywords: [],
    hourlyMin: 15, hourlyMax: 40
  }, settingsData || {});
  const log = logData || [];

  // Check if X.com tab is open
  const xTabs = await getXTabs();
  if (xTabs.length === 0) {
    $('noTabWarn').style.display = 'block';
  }

  // Main toggle
  $('mainToggle').checked = settings.enabled && state.running;

  // Status dot + sub-label
  updateStatusUI(state, settings);

  // Stats
  $('statToday').textContent = state.dailyActions  || 0;
  $('statHour').textContent  = state.hourlyActions || 0;
  $('statLimit').textContent = state.dailyLimit    || '—';

  // Action toggles
  $('doLike').checked    = settings.doLike;
  $('doRetweet').checked = settings.doRetweet;

  // Sliders
  setSlider('hourlyMin',  'valHourlyMin',  settings.hourlyMin);
  setSlider('hourlyMax',  'valHourlyMax',  settings.hourlyMax);
  setSlider('minLikes',   'valMinLikes',   settings.minLikes);

  // Text inputs
  $('keywords').value          = (settings.keywords          || []).join(', ');
  $('blacklistKeywords').value = (settings.blacklistKeywords || []).join(', ');

  // Blacklist count
  $('blCount').textContent = (state.blacklist || []).length;

  // Break banner
  if (state.onBreak && state.breakUntil && Date.now() < state.breakUntil) {
    showBreakBanner(state.breakUntil);
  }

  // Log
  renderLog(log);
}

function updateStatusUI(state, settings) {
  const dot = $('statusDot');
  const sub = $('toggleSub');

  if (!settings.enabled || !state.running) {
    dot.className = 'status-dot';
    sub.textContent = 'Stopped';
  } else if (state.onBreak && state.breakUntil && Date.now() < state.breakUntil) {
    dot.className = 'status-dot break';
    sub.textContent = 'On break';
  } else {
    dot.className = 'status-dot running';
    const h = new Date().getHours();
    sub.textContent = (h >= 0 && h < 7) ? 'Night pause' : 'Running';
  }
}

function setSlider(sliderId, valId, value) {
  const el = $(sliderId);
  el.value = value;
  $(valId).textContent = value;
  el.addEventListener('input', () => { $(valId).textContent = el.value; });
}

function showBreakBanner(breakUntil) {
  const banner = $('breakBanner');
  banner.style.display = 'block';

  function tick() {
    const remaining = Math.max(0, breakUntil - Date.now());
    if (remaining === 0) {
      banner.style.display = 'none';
      clearInterval(breakTimerInterval);
      return;
    }
    const m = Math.floor(remaining / 60000);
    const s = Math.floor((remaining % 60000) / 1000);
    $('breakTimer').textContent = m > 0 ? `${m}m ${s}s` : `${s}s`;
  }

  tick();
  breakTimerInterval = setInterval(tick, 1000);
}

// ─── Log renderer ─────────────────────────────────────────────────────────────

function renderLog(log) {
  const list = $('logList');
  if (!log || log.length === 0) {
    list.innerHTML = '<div class="log-empty" id="logEmpty">No actions yet</div>';
    return;
  }

  const rows = log.slice(0, 20).map(entry => {
    const badgeClass = entry.action === 'like' ? 'like' : 'retweet';
    const badgeText  = entry.action === 'like' ? '♥ Like' : '↺ RT';
    const user       = entry.userId ? `@${entry.userId}` : `#${(entry.tweetId || '').slice(-6)}`;
    const time       = formatTime(entry.time);
    return `
      <div class="log-entry">
        <span class="log-badge ${badgeClass}">${badgeText}</span>
        <span class="log-user">${escHtml(user)}</span>
        <span class="log-time">${time}</span>
      </div>`;
  }).join('');

  list.innerHTML = rows;
}

function formatTime(ts) {
  if (!ts) return '—';
  const diff = Date.now() - ts;
  if (diff < 60000)     return `${Math.floor(diff / 1000)}s ago`;
  if (diff < 3600000)   return `${Math.floor(diff / 60000)}m ago`;
  if (diff < 86400000)  return `${Math.floor(diff / 3600000)}h ago`;
  return new Date(ts).toLocaleDateString();
}

function escHtml(s) {
  return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}

// ─── Save settings ────────────────────────────────────────────────────────────

async function saveSettings() {
  const hourlyMin = parseInt($('hourlyMin').value, 10);
  const hourlyMax = Math.max(parseInt($('hourlyMax').value, 10), hourlyMin + 1);

  const settings = {
    enabled:          $('mainToggle').checked,
    doLike:           $('doLike').checked,
    doRetweet:        $('doRetweet').checked,
    minLikes:         parseInt($('minLikes').value, 10),
    minRTs:           0,
    hourlyMin,
    hourlyMax,
    keywords:         parseKeywords($('keywords').value),
    blacklistKeywords:parseKeywords($('blacklistKeywords').value)
  };

  await chrome.runtime.sendMessage({ type: 'SAVE_SETTINGS', settings });

  const btn = $('saveBtn');
  btn.textContent = 'Saved ✓';
  setTimeout(() => { btn.textContent = 'Save settings'; }, 1500);
}

function parseKeywords(raw) {
  return raw.split(',')
    .map(s => s.trim().toLowerCase())
    .filter(s => s.length > 0);
}

// ─── Main toggle ──────────────────────────────────────────────────────────────

async function onMainToggle(enabled) {
  // Also save enabled state to settings
  const settingsData = await storageGet('sync', 'settings');
  const settings = Object.assign({
    enabled: false, doLike: true, doRetweet: false,
    minLikes: 3, minRTs: 0, keywords: [], blacklistKeywords: [],
    hourlyMin: 15, hourlyMax: 40
  }, settingsData || {}, { enabled });

  await Promise.all([
    chrome.runtime.sendMessage({ type: 'SAVE_SETTINGS', settings }),
    chrome.runtime.sendMessage({ type: 'SET_RUNNING', running: enabled })
  ]);

  const sub = $('toggleSub');
  const dot = $('statusDot');
  if (enabled) {
    dot.className = 'status-dot running';
    sub.textContent = 'Running';
  } else {
    dot.className = 'status-dot';
    sub.textContent = 'Stopped';
  }
}

// ─── Storage helpers ──────────────────────────────────────────────────────────

function storageGet(area, key) {
  return new Promise(resolve => {
    chrome.storage[area].get(key, d => resolve(d[key] || null));
  });
}

function getXTabs() {
  return new Promise(resolve =>
    chrome.tabs.query({ url: ['https://x.com/*', 'https://twitter.com/*'] }, resolve)
  );
}

// ─── Event wiring ─────────────────────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', async () => {
  await loadAll();

  $('mainToggle').addEventListener('change', e => onMainToggle(e.target.checked));
  $('saveBtn').addEventListener('click', saveSettings);

  $('clearLogBtn').addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ type: 'CLEAR_LOG' });
    renderLog([]);
  });

  $('clearBl').addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ type: 'CLEAR_BLACKLIST' });
    $('blCount').textContent = '0';
  });

  // Live-sync stats while popup is open
  setInterval(async () => {
    const state = await storageGet('local', 'state');
    if (!state) return;
    $('statToday').textContent = state.dailyActions  || 0;
    $('statHour').textContent  = state.hourlyActions || 0;
    $('blCount').textContent   = (state.blacklist || []).length;

    if (state.onBreak && state.breakUntil && Date.now() < state.breakUntil && !breakTimerInterval) {
      showBreakBanner(state.breakUntil);
    }
  }, 3000);
});

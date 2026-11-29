// popup.js — popup UI controller

const $ = id => document.getElementById(id);

let breakTimerInterval = null;
let selectedTweetAge   = 0; // 0=all, 8, 12, 24

// ─── Load all state and populate UI ──────────────────────────────────────────

async function loadAll() {
  const [stateData, settingsData, logData] = await Promise.all([
    storageGet('local', 'state'),
    storageGet('sync',  'settings'),
    storageGet('local', 'log')
  ]);

  const state = stateData || {};
  const settings = Object.assign({
    enabled: false, doLike: true, doRetweet: false,
    minLikes: 3, minRTs: 0, tweetAgeWindow: 0,
    keywords: [], blacklistKeywords: [],
    hourlyMin: 15, hourlyMax: 40
  }, settingsData || {});
  const log = logData || [];

  // No X.com tab open
  const xTabs = await getXTabs();
  $('noTabWarn').style.display = xTabs.length === 0 ? 'block' : 'none';

  // Main toggle
  $('mainToggle').checked = !!(settings.enabled && state.running);

  // Status UI
  updateStatusUI(state, settings);

  // Stats
  $('statToday').textContent = state.dailyActions  || 0;
  $('statHour').textContent  = state.hourlyActions || 0;
  $('statLimit').textContent = state.dailyLimit    || '—';

  // Warm-up badge: show if automation is less than 3 days old
  if (state.firstRunTime) {
    const ageDays = (Date.now() - state.firstRunTime) / 86400000;
    if (ageDays < 3) {
      const badge = $('warmupBadge');
      badge.style.display = 'inline-block';
      badge.title = `Day ${Math.floor(ageDays) + 1}/3 warm-up — limits reduced to ${
        ageDays < 1 ? '40%' : ageDays < 2 ? '65%' : '85%'
      } of normal`;
    }
  }

  // Tweet age filter
  initTweetAgeFilter(settings.tweetAgeWindow || 0);

  // Action toggles
  $('doLike').checked    = settings.doLike;
  $('doRetweet').checked = settings.doRetweet;

  // Rate sliders
  setSlider('hourlyMin', 'valHourlyMin', settings.hourlyMin);
  setSlider('hourlyMax', 'valHourlyMax', settings.hourlyMax);
  setSlider('minLikes',  'valMinLikes',  settings.minLikes);

  // Keyword inputs
  $('keywords').value          = (settings.keywords          || []).join(', ');
  $('blacklistKeywords').value = (settings.blacklistKeywords || []).join(', ');

  // Blacklist count
  $('blCount').textContent = (state.blacklist || []).length;

  // Break banner
  if (state.onBreak && state.breakUntil && Date.now() < state.breakUntil) {
    showBreakBanner(state.breakUntil);
  }

  renderLog(log);
}

// ─── Status UI ────────────────────────────────────────────────────────────────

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

// ─── Tweet age filter — segmented control ─────────────────────────────────────

function initTweetAgeFilter(currentVal) {
  selectedTweetAge = typeof currentVal === 'number' ? currentVal : 0;

  document.querySelectorAll('.seg-btn').forEach(btn => {
    const val = parseInt(btn.dataset.val, 10);
    btn.classList.toggle('active', val === selectedTweetAge);

    btn.addEventListener('click', () => {
      selectedTweetAge = val;
      document.querySelectorAll('.seg-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
    });
  });
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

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
      breakTimerInterval = null;
      return;
    }
    const m = Math.floor(remaining / 60000);
    const s = Math.floor((remaining % 60000) / 1000);
    $('breakTimer').textContent = m > 0 ? `${m}m ${s}s` : `${s}s`;
  }

  tick();
  if (breakTimerInterval) clearInterval(breakTimerInterval);
  breakTimerInterval = setInterval(tick, 1000);
}

// ─── Log renderer ─────────────────────────────────────────────────────────────

function renderLog(log) {
  const list = $('logList');
  if (!log || log.length === 0) {
    list.innerHTML = '<div class="log-empty">No actions yet</div>';
    return;
  }

  list.innerHTML = log.slice(0, 20).map(entry => {
    const cls  = entry.action === 'like' ? 'like' : 'retweet';
    const lbl  = entry.action === 'like' ? '♥ Like' : '↺ RT';
    const user = entry.userId ? `@${entry.userId}` : `#${(entry.tweetId || '').slice(-6)}`;
    return `
      <div class="log-entry">
        <span class="log-badge ${cls}">${lbl}</span>
        <span class="log-user">${escHtml(user)}</span>
        <span class="log-time">${formatTime(entry.time)}</span>
      </div>`;
  }).join('');
}

function formatTime(ts) {
  if (!ts) return '—';
  const d = Date.now() - ts;
  if (d < 60000)   return `${Math.floor(d / 1000)}s ago`;
  if (d < 3600000) return `${Math.floor(d / 60000)}m ago`;
  if (d < 86400e3) return `${Math.floor(d / 3600000)}h ago`;
  return new Date(ts).toLocaleDateString();
}

function escHtml(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function parseKeywords(raw) {
  return raw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
}

// ─── Save settings ────────────────────────────────────────────────────────────

async function saveSettings() {
  const hourlyMin = parseInt($('hourlyMin').value, 10);
  const hourlyMax = Math.max(parseInt($('hourlyMax').value, 10), hourlyMin + 1);

  const settings = {
    enabled:           $('mainToggle').checked,
    doLike:            $('doLike').checked,
    doRetweet:         $('doRetweet').checked,
    minLikes:          parseInt($('minLikes').value, 10),
    minRTs:            0,
    tweetAgeWindow:    selectedTweetAge,
    hourlyMin,
    hourlyMax,
    keywords:          parseKeywords($('keywords').value),
    blacklistKeywords: parseKeywords($('blacklistKeywords').value)
  };

  await chrome.runtime.sendMessage({ type: 'SAVE_SETTINGS', settings });

  const btn = $('saveBtn');
  btn.textContent = 'Saved ✓';
  setTimeout(() => { btn.textContent = 'Save settings'; }, 1500);
}

// ─── Main toggle ──────────────────────────────────────────────────────────────

async function onMainToggle(enabled) {
  const settingsData = await storageGet('sync', 'settings');
  const settings = Object.assign({
    enabled: false, doLike: true, doRetweet: false,
    minLikes: 3, minRTs: 0, tweetAgeWindow: 0,
    keywords: [], blacklistKeywords: [],
    hourlyMin: 15, hourlyMax: 40
  }, settingsData || {}, { enabled });

  await Promise.all([
    chrome.runtime.sendMessage({ type: 'SAVE_SETTINGS', settings }),
    chrome.runtime.sendMessage({ type: 'SET_RUNNING',   running: enabled })
  ]);

  const dot = $('statusDot');
  const sub = $('toggleSub');
  if (enabled) {
    dot.className   = 'status-dot running';
    sub.textContent = 'Running';
  } else {
    dot.className   = 'status-dot';
    sub.textContent = 'Stopped';
  }
}

// ─── Storage ──────────────────────────────────────────────────────────────────

function storageGet(area, key) {
  return new Promise(resolve =>
    chrome.storage[area].get(key, d => resolve(d[key] || null))
  );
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

  // Live stats refresh while popup is open
  setInterval(async () => {
    const state = await storageGet('local', 'state');
    if (!state) return;

    $('statToday').textContent = state.dailyActions  || 0;
    $('statHour').textContent  = state.hourlyActions || 0;
    $('blCount').textContent   = (state.blacklist || []).length;

    if (state.onBreak && state.breakUntil && Date.now() < state.breakUntil && !breakTimerInterval) {
      showBreakBanner(state.breakUntil);
    } else if (!state.onBreak && $('breakBanner').style.display !== 'none') {
      $('breakBanner').style.display = 'none';
      if (breakTimerInterval) { clearInterval(breakTimerInterval); breakTimerInterval = null; }
    }
  }, 3000);
});

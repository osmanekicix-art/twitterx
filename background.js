// background.js — MV3 service worker: state machine, rate limiting, scheduler

const DEFAULT_SETTINGS = {
  enabled:          false,
  doLike:           true,
  doRetweet:        false,
  minLikes:         3,
  minRTs:           0,
  keywords:         [],
  blacklistKeywords:[],
  hourlyMin:        15,
  hourlyMax:        40
};

// ─── RNG (duplicated from utils.js — service worker has no content script scope) ───

function gaussianRandom(mean, stdDev) {
  let u, v;
  do { u = Math.random(); } while (u === 0);
  do { v = Math.random(); } while (v === 0);
  return mean + stdDev * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function clampedGaussian(mean, stdDev, min, max) {
  let val, tries = 0;
  do { val = gaussianRandom(mean, stdDev); tries++; }
  while ((val < min || val > max) && tries < 50);
  return Math.max(min, Math.min(max, val));
}

function randomInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

// ─── Storage helpers ────────────────────────────────────────────────────────────

function getState() {
  return new Promise(resolve =>
    chrome.storage.local.get('state', d => resolve(d.state || {}))
  );
}

function setState(updates) {
  return new Promise(resolve =>
    chrome.storage.local.get('state', d => {
      const next = Object.assign({}, d.state || {}, updates);
      chrome.storage.local.set({ state: next }, resolve);
    })
  );
}

function getSettings() {
  return new Promise(resolve =>
    chrome.storage.sync.get('settings', d =>
      resolve(Object.assign({}, DEFAULT_SETTINGS, d.settings || {}))
    )
  );
}

function appendLog(entry) {
  return new Promise(resolve =>
    chrome.storage.local.get('log', d => {
      const log = d.log || [];
      log.unshift({ ...entry, time: Date.now() });
      if (log.length > 100) log.length = 100;
      chrome.storage.local.set({ log }, resolve);
    })
  );
}

// ─── Limit generation ───────────────────────────────────────────────────────────

function generateDailyLimit(hourlyMin, hourlyMax) {
  const mean = ((hourlyMin + hourlyMax) / 2) * 8;
  return Math.round(clampedGaussian(mean, mean * 0.2, 100, 300));
}

function generateHourlyLimit(hourlyMin, hourlyMax) {
  const mean = (hourlyMin + hourlyMax) / 2;
  const std  = (hourlyMax - hourlyMin) / 4;
  return Math.round(clampedGaussian(mean, std, hourlyMin, hourlyMax));
}

function generateSessionDuration() {
  // 2–4 hours, gaussian centered at 3h
  return Math.round(
    clampedGaussian(3 * 3600000, 30 * 60000, 2 * 3600000, 4 * 3600000)
  );
}

function todayStr() {
  return new Date().toISOString().slice(0, 10);
}

// ─── Reset checks ───────────────────────────────────────────────────────────────

async function checkDailyReset() {
  const [state, settings] = await Promise.all([getState(), getSettings()]);
  if (state.lastResetDate === todayStr()) return;
  await setState({
    dailyActions:   0,
    dailyLimit:     generateDailyLimit(settings.hourlyMin, settings.hourlyMax),
    lastResetDate:  todayStr(),
    hourlyActions:  0,
    hourlyLimit:    generateHourlyLimit(settings.hourlyMin, settings.hourlyMax),
    lastHourReset:  Date.now()
  });
}

async function checkHourlyReset() {
  const [state, settings] = await Promise.all([getState(), getSettings()]);
  const now = Date.now();
  if (state.lastHourReset && now - state.lastHourReset < 3600000) return;
  await setState({
    hourlyActions: 0,
    hourlyLimit:   generateHourlyLimit(settings.hourlyMin, settings.hourlyMax),
    lastHourReset: now
  });
}

// ─── Rate limit gate ─────────────────────────────────────────────────────────────

async function isActionAllowed() {
  await checkDailyReset();
  await checkHourlyReset();

  const state = await getState();
  const now   = Date.now();

  // Night hours
  const hour = new Date().getHours();
  if (hour >= 0 && hour < 7) {
    return { allowed: false, reason: 'night', waitMs: 60000 };
  }

  // Active break
  if (state.onBreak) {
    if (state.breakUntil && now < state.breakUntil) {
      return { allowed: false, reason: 'break', waitMs: state.breakUntil - now };
    }
    // Break expired
    await setState({ onBreak: false, breakUntil: null });
  }

  // Session expiry
  if (state.sessionStart && state.sessionDuration) {
    if (now - state.sessionStart >= state.sessionDuration) {
      await setState({ running: false });
      await broadcastToXTabs({ type: 'STOP' });
      return { allowed: false, reason: 'session_end', waitMs: 3600000 };
    }
  }

  // Daily cap
  if ((state.dailyActions || 0) >= (state.dailyLimit || 150)) {
    return { allowed: false, reason: 'daily_limit', waitMs: 3600000 };
  }

  // Hourly cap
  if ((state.hourlyActions || 0) >= (state.hourlyLimit || 25)) {
    const wait = Math.max(0, 3600000 - (now - (state.lastHourReset || 0)));
    return { allowed: false, reason: 'hourly_limit', waitMs: wait };
  }

  // Minimum gap between actions: 45s + gaussian jitter (45–90s)
  const minGap = Math.round(clampedGaussian(60000, 12000, 45000, 90000));
  if (state.lastActionTime && now - state.lastActionTime < minGap) {
    return {
      allowed: false,
      reason:  'min_gap',
      waitMs:  minGap - (now - state.lastActionTime)
    };
  }

  return { allowed: true };
}

// ─── Record action ────────────────────────────────────────────────────────────────

async function recordAction(action, tweetId, userId) {
  const state = await getState();
  const now   = Date.now();

  const consecutive = (state.consecutiveActions || 0) + 1;

  const updates = {
    dailyActions:        (state.dailyActions  || 0) + 1,
    hourlyActions:       (state.hourlyActions || 0) + 1,
    consecutiveActions:  consecutive,
    lastActionTime:      now
  };

  // Break threshold: every 20–30 consecutive actions, take 5–15 min break
  const breakAt = Math.round(clampedGaussian(25, 3, 20, 30));
  if (consecutive >= breakAt) {
    const breakMs = Math.round(clampedGaussian(10 * 60000, 2 * 60000, 5 * 60000, 15 * 60000));
    updates.onBreak           = true;
    updates.breakUntil        = now + breakMs;
    updates.consecutiveActions = 0;
  }

  // Add to blacklist so we don't re-interact with the same account
  if (userId) {
    const bl = state.blacklist || [];
    if (!bl.includes(userId)) {
      bl.push(userId);
      if (bl.length > 10000) bl.splice(0, bl.length - 10000);
      updates.blacklist = bl;
    }
  }

  await setState(updates);
  await appendLog({ action, tweetId, userId });
}

// ─── Tab messaging ────────────────────────────────────────────────────────────────

async function broadcastToXTabs(message) {
  const tabs = await new Promise(resolve =>
    chrome.tabs.query({ url: ['https://x.com/*', 'https://twitter.com/*'] }, resolve)
  );
  for (const tab of tabs) {
    chrome.tabs.sendMessage(tab.id, message).catch(() => {});
  }
}

// ─── Message router ───────────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    switch (msg.type) {

      case 'REQUEST_ACTION': {
        const result = await isActionAllowed();
        sendResponse(result);
        break;
      }

      case 'ACTION_DONE': {
        await recordAction(msg.action, msg.tweetId, msg.userId);
        sendResponse({ ok: true });
        break;
      }

      case 'GET_STATE': {
        const [state, settings] = await Promise.all([getState(), getSettings()]);
        sendResponse({ state, settings });
        break;
      }

      case 'SET_RUNNING': {
        if (msg.running) {
          const settings = await getSettings();
          await checkDailyReset();
          const state = await getState();
          await setState({
            running:         true,
            sessionStart:    Date.now(),
            sessionDuration: generateSessionDuration(),
            // Ensure limits exist
            dailyLimit:  state.dailyLimit  || generateDailyLimit(settings.hourlyMin, settings.hourlyMax),
            hourlyLimit: state.hourlyLimit || generateHourlyLimit(settings.hourlyMin, settings.hourlyMax)
          });
          await broadcastToXTabs({ type: 'START' });
        } else {
          await setState({ running: false });
          await broadcastToXTabs({ type: 'STOP' });
        }
        sendResponse({ ok: true });
        break;
      }

      case 'SAVE_SETTINGS': {
        await new Promise(resolve =>
          chrome.storage.sync.set({ settings: msg.settings }, resolve)
        );
        sendResponse({ ok: true });
        break;
      }

      case 'CLEAR_LOG': {
        await new Promise(resolve =>
          chrome.storage.local.set({ log: [] }, resolve)
        );
        sendResponse({ ok: true });
        break;
      }

      case 'CLEAR_BLACKLIST': {
        await setState({ blacklist: [] });
        sendResponse({ ok: true });
        break;
      }

      default:
        sendResponse({ ok: false, error: 'unknown_type' });
    }
  })();
  return true; // keep message channel open for async response
});

// ─── Alarms ───────────────────────────────────────────────────────────────────────

chrome.alarms.create('hourly-reset', { periodInMinutes: 60 });
chrome.alarms.create('daily-reset',  { periodInMinutes: 1440 });

chrome.alarms.onAlarm.addListener(async alarm => {
  if (alarm.name === 'hourly-reset') await checkHourlyReset();
  if (alarm.name === 'daily-reset')  await checkDailyReset();
});

// Resume state after service worker restart
chrome.runtime.onStartup.addListener(async () => {
  await checkDailyReset();
  const state = await getState();
  if (state.running) {
    // Restart session clock — user was running before browser restart
    await setState({
      sessionStart:    Date.now(),
      sessionDuration: generateSessionDuration()
    });
  }
});

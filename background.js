// background.js — MV3 service worker: state machine, rate limiting, scheduler

const DEFAULT_SETTINGS = {
  enabled:           false,
  doLike:            true,
  doRetweet:         false,
  minLikes:          3,
  minRTs:            0,
  tweetAgeWindow:    0,       // hours: 0=off, 8, 12, 24
  keywords:          [],
  blacklistKeywords: [],
  hourlyMin:         15,
  hourlyMax:         40
};

// ─── RNG ─────────────────────────────────────────────────────────────────────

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

// ─── Storage helpers ──────────────────────────────────────────────────────────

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

// ─── Warm-up: ramp limits over first 3 days to avoid sudden activity spikes ──

function automationAgeDays(state) {
  if (!state.firstRunTime) return 999; // unknown — treat as established
  return (Date.now() - state.firstRunTime) / 86400000;
}

function warmupFactor(state) {
  const age = automationAgeDays(state);
  if (age < 1)  return 0.40;
  if (age < 2)  return 0.65;
  if (age < 3)  return 0.85;
  return 1.0;
}

// ─── Limit generation ─────────────────────────────────────────────────────────

function generateDailyLimit(hourlyMin, hourlyMax, state) {
  const mean  = ((hourlyMin + hourlyMax) / 2) * 8;
  const raw   = Math.round(clampedGaussian(mean, mean * 0.2, 100, 300));
  return Math.max(20, Math.round(raw * warmupFactor(state || {})));
}

function generateHourlyLimit(hourlyMin, hourlyMax, state) {
  const mean  = (hourlyMin + hourlyMax) / 2;
  const std   = (hourlyMax - hourlyMin) / 4;
  const raw   = Math.round(clampedGaussian(mean, std, hourlyMin, hourlyMax));
  return Math.max(3, Math.round(raw * warmupFactor(state || {})));
}

function generateSessionDuration() {
  // 2–4 hours gaussian centered at 3h
  return Math.round(
    clampedGaussian(3 * 3600000, 30 * 60000, 2 * 3600000, 4 * 3600000)
  );
}

function todayStr() {
  return new Date().toISOString().slice(0, 10);
}

// ─── Reset checks ─────────────────────────────────────────────────────────────

async function checkDailyReset() {
  const [state, settings] = await Promise.all([getState(), getSettings()]);
  if (state.lastResetDate === todayStr()) return;
  await setState({
    dailyActions:   0,
    dailyLimit:     generateDailyLimit(settings.hourlyMin, settings.hourlyMax, state),
    lastResetDate:  todayStr(),
    hourlyActions:  0,
    hourlyLimit:    generateHourlyLimit(settings.hourlyMin, settings.hourlyMax, state),
    lastHourReset:  Date.now(),
    recentActionTimes: [] // reset burst window on day boundary
  });
}

async function checkHourlyReset() {
  const [state, settings] = await Promise.all([getState(), getSettings()]);
  const now = Date.now();
  if (state.lastHourReset && now - state.lastHourReset < 3600000) return;
  await setState({
    hourlyActions: 0,
    hourlyLimit:   generateHourlyLimit(settings.hourlyMin, settings.hourlyMax, state),
    lastHourReset: now
  });
}

// ─── Rate limit gate ──────────────────────────────────────────────────────────

async function isActionAllowed() {
  await checkDailyReset();
  await checkHourlyReset();

  const state = await getState();
  const now   = Date.now();

  // Night hours (00:00–07:00 local time)
  const hour = new Date().getHours();
  if (hour >= 0 && hour < 7) {
    const nextMorning = new Date();
    nextMorning.setHours(7, 0, 0, 0);
    if (nextMorning <= now) nextMorning.setDate(nextMorning.getDate() + 1);
    return { allowed: false, reason: 'night', waitMs: nextMorning - now };
  }

  // Active break
  if (state.onBreak) {
    if (state.breakUntil && now < state.breakUntil) {
      return { allowed: false, reason: 'break', waitMs: state.breakUntil - now };
    }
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

  // Burst guard: max 3 actions per 5-minute window
  const recentTimes = (state.recentActionTimes || []).filter(t => now - t < 300000);
  if (recentTimes.length >= 3) {
    const oldest  = Math.min(...recentTimes);
    const waitMs  = (300000 - (now - oldest)) + randomInt(10000, 25000);
    return { allowed: false, reason: 'burst_guard', waitMs };
  }

  // Minimum gap between consecutive actions: gaussian 45–90s
  const minGap = Math.round(clampedGaussian(60000, 12000, 45000, 90000));
  if (state.lastActionTime && now - state.lastActionTime < minGap) {
    return {
      allowed: false,
      reason:  'min_gap',
      waitMs:  minGap - (now - state.lastActionTime)
    };
  }

  // Pace guard: if >75% of daily limit used, enforce 1.5× longer minimum gap
  const dailyPct = (state.dailyActions || 0) / (state.dailyLimit || 150);
  if (dailyPct > 0.75) {
    const pacedGap = Math.round(minGap * 1.5);
    if (state.lastActionTime && now - state.lastActionTime < pacedGap) {
      return {
        allowed: false,
        reason:  'pace_guard',
        waitMs:  pacedGap - (now - state.lastActionTime)
      };
    }
  }

  return { allowed: true };
}

// ─── Record action ────────────────────────────────────────────────────────────

async function recordAction(action, tweetId, userId) {
  const state = await getState();
  const now   = Date.now();

  const consecutive = (state.consecutiveActions || 0) + 1;

  // Keep burst window (last 5 minutes)
  const recentActionTimes = [
    ...((state.recentActionTimes || []).filter(t => now - t < 300000)),
    now
  ];

  const updates = {
    dailyActions:        (state.dailyActions  || 0) + 1,
    hourlyActions:       (state.hourlyActions || 0) + 1,
    consecutiveActions:  consecutive,
    lastActionTime:      now,
    recentActionTimes
  };

  // Break threshold: every 20–30 consecutive actions, force 5–15 min break
  const breakAt = Math.round(clampedGaussian(25, 3, 20, 30));
  if (consecutive >= breakAt) {
    const breakMs = Math.round(
      clampedGaussian(10 * 60000, 2 * 60000, 5 * 60000, 15 * 60000)
    );
    updates.onBreak            = true;
    updates.breakUntil         = now + breakMs;
    updates.consecutiveActions = 0;
  }

  // Blacklist — don't re-interact with same account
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

// ─── Tab messaging ────────────────────────────────────────────────────────────

async function broadcastToXTabs(message) {
  const tabs = await new Promise(resolve =>
    chrome.tabs.query({ url: ['https://x.com/*', 'https://twitter.com/*'] }, resolve)
  );
  for (const tab of tabs) {
    chrome.tabs.sendMessage(tab.id, message).catch(() => {});
  }
}

// ─── Message router ───────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    switch (msg.type) {

      case 'REQUEST_ACTION': {
        sendResponse(await isActionAllowed());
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
          const now   = Date.now();
          await setState({
            running:          true,
            sessionStart:     now,
            sessionDuration:  generateSessionDuration(),
            firstRunTime:     state.firstRunTime || now, // track when automation first started
            dailyLimit:       state.dailyLimit  || generateDailyLimit(settings.hourlyMin, settings.hourlyMax, state),
            hourlyLimit:      state.hourlyLimit || generateHourlyLimit(settings.hourlyMin, settings.hourlyMax, state)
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

      // X rate limit detected in DOM — force immediate break
      case 'FORCE_BREAK': {
        const duration = msg.duration || 1800000; // default 30 min
        await setState({
          onBreak:               true,
          breakUntil:            Date.now() + duration,
          consecutiveActions:    0
        });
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
  return true;
});

// ─── Alarms ───────────────────────────────────────────────────────────────────

chrome.alarms.create('hourly-reset', { periodInMinutes: 60 });
chrome.alarms.create('daily-reset',  { periodInMinutes: 1440 });

chrome.alarms.onAlarm.addListener(async alarm => {
  if (alarm.name === 'hourly-reset') await checkHourlyReset();
  if (alarm.name === 'daily-reset')  await checkDailyReset();
});

// Restore session on browser restart
chrome.runtime.onStartup.addListener(async () => {
  await checkDailyReset();
  const state = await getState();
  if (state.running) {
    await setState({
      sessionStart:    Date.now(),
      sessionDuration: generateSessionDuration()
    });
  }
});

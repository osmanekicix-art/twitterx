// content.js — keyboard-driven automation (J = next tweet, L = like)

let running    = false;
let loopActive = false;

// Tab visibility — pause when tab is hidden
let tabVisible = !document.hidden;
document.addEventListener('visibilitychange', () => { tabVisible = !document.hidden; });

// ─── Keyboard event dispatch ──────────────────────────────────────────────────

async function pressKey(key) {
  const props = {
    key,
    code:     'Key' + key.toUpperCase(),
    keyCode:  key.charCodeAt(0),
    which:    key.charCodeAt(0),
    bubbles:  true,
    cancelable: true
  };
  // Fire on document — X.com listens there for shortcuts
  document.dispatchEvent(new KeyboardEvent('keydown',  props));
  await sleep(randomInt(30, 80));
  document.dispatchEvent(new KeyboardEvent('keypress', props));
  await sleep(randomInt(20, 50));
  document.dispatchEvent(new KeyboardEvent('keyup',    props));
}

// ─── Find currently focused tweet after J navigation ─────────────────────────

function getFocusedTweet() {
  // Walk up from activeElement to find the tweet article
  let el = document.activeElement;
  while (el && el !== document.body) {
    if (el.matches && el.matches('article[data-testid="tweet"]')) return el;
    el = el.parentElement;
  }
  // Fallback: CSS :focus-within
  return document.querySelector('article[data-testid="tweet"]:focus-within') || null;
}

// ─── Filter — same logic as before, applied to focused tweet ─────────────────

function shouldLike(tweet, settings, blacklist) {
  if (!tweet) return true; // tweet not found — attempt anyway

  if (isAlreadyLiked(tweet)) return false;

  // Tweet age filter
  if (!isTweetWithinWindow(tweet, settings.tweetAgeWindow || 0)) return false;

  // Metric thresholds
  if (parseLikeCount(tweet) < (settings.minLikes || 0)) return false;

  // Blacklisted account
  const userId = extractUserId(tweet);
  if (userId && blacklist && blacklist.includes(userId)) return false;

  // Keyword whitelist
  const kws = settings.keywords || [];
  if (kws.length > 0) {
    const text = getTweetText(tweet);
    if (!kws.some(kw => kw && text.includes(kw.toLowerCase()))) return false;
  }

  // Keyword blacklist
  const bkws = settings.blacklistKeywords || [];
  if (bkws.length > 0) {
    const text = getTweetText(tweet);
    if (bkws.some(kw => kw && text.includes(kw.toLowerCase()))) return false;
  }

  return true;
}

// ─── Main loop ────────────────────────────────────────────────────────────────

async function runLoop() {
  loopActive = true;

  while (true) {

    if (!running) { await sleep(2000); continue; }
    if (!tabVisible) { await sleep(5000); continue; }
    if (isNightTime()) { await sleep(60000); continue; }

    // X rate limit toast detected — force 30 min break
    if (detectXRateLimit()) {
      try { await chrome.runtime.sendMessage({ type: 'FORCE_BREAK', duration: 1800000 }); } catch (e) {}
      await sleep(1800000);
      continue;
    }

    // Ask background for permission (rate limiting enforced there)
    let perm = null;
    try { perm = await chrome.runtime.sendMessage({ type: 'REQUEST_ACTION' }); }
    catch (e) { await sleep(5000); continue; }

    if (!perm || !perm.allowed) {
      await sleep(perm?.waitMs ? Math.min(perm.waitMs + randomInt(2000, 8000), 120000) : 15000);
      continue;
    }

    // Get settings + state
    let sr = null;
    try { sr = await chrome.runtime.sendMessage({ type: 'GET_STATE' }); }
    catch (e) { await sleep(5000); continue; }
    if (!sr?.settings?.enabled) { running = false; continue; }

    const { settings, state } = sr;

    // ── Navigate to next tweet ──────────────────────────────────────────────
    await pressKey('j');

    // Reading pause — wait as if actually reading the tweet
    await sleep(clampedGaussian(1800, 500, 900, 3500));

    // Find the now-focused tweet for filtering
    const tweet = getFocusedTweet();

    // Apply filters
    if (!shouldLike(tweet, settings, state.blacklist || [])) {
      // Skip this tweet — occasionally press J again to keep scrolling
      await sleep(clampedGaussian(1200, 400, 600, 2500));
      continue;
    }

    // Skip rate: 18% of eligible tweets get passed on (natural browsing)
    if (Math.random() < 0.18) {
      await sleep(clampedGaussian(1200, 300, 600, 2500));
      continue;
    }

    // ── Like with L key ─────────────────────────────────────────────────────
    if (settings.doLike) {
      await pressKey('l');
      await sleep(randomInt(400, 1200));
    }

    // Report to background (updates counters, blacklist, log)
    const tweetId = tweet ? extractTweetId(tweet) : null;
    const userId  = tweet ? extractUserId(tweet)  : null;
    try {
      await chrome.runtime.sendMessage({
        type: 'ACTION_DONE', action: 'like', tweetId, userId
      });
    } catch (e) { /* service worker restart — not fatal */ }

    // Inter-action delay (background enforces 45–90s minimum on its side)
    await sleep(clampedGaussian(5000, 2500, 2000, 12000));
  }
}

// ─── Lifecycle ────────────────────────────────────────────────────────────────

function start() {
  running = true;
  if (!loopActive) runLoop();
}

function stop() {
  running = false;
}

chrome.runtime.onMessage.addListener(msg => {
  if (msg.type === 'START') start();
  if (msg.type === 'STOP')  stop();
});

(async () => {
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'GET_STATE' });
    if (resp?.state?.running && resp?.settings?.enabled) start();
    else if (!loopActive) runLoop();
  } catch (e) {
    if (!loopActive) runLoop();
  }
})();

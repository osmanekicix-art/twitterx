// content.js — DOM interaction engine (runs after utils.js)

const processed = new Set();
let queue       = [];
let running     = false;
let loopActive  = false;
let observer    = null;

// Tab visibility — real users don't interact when tab is hidden
let tabVisible = !document.hidden;
document.addEventListener('visibilitychange', () => {
  tabVisible = !document.hidden;
});

// ─── Queue management ─────────────────────────────────────────────────────────

function enqueue(article) {
  const id = extractTweetId(article);
  if (!id || processed.has(id) || queue.some(t => t.id === id)) return;
  queue.push({ el: article, id });
}

function setupObserver() {
  if (observer) return;
  observer = new MutationObserver(mutations => {
    if (!running) return;
    for (const m of mutations) {
      for (const node of m.addedNodes) {
        if (node.nodeType !== 1) continue;
        if (node.matches && node.matches('article[data-testid="tweet"]')) enqueue(node);
        if (node.querySelectorAll) {
          node.querySelectorAll('article[data-testid="tweet"]').forEach(enqueue);
        }
      }
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
}

function scanExisting() {
  document.querySelectorAll('article[data-testid="tweet"]').forEach(enqueue);
}

// ─── Filter logic ─────────────────────────────────────────────────────────────

function shouldProcess(article, settings, blacklist) {
  if (!document.contains(article)) return false;

  // At least one action possible
  const canLike = settings.doLike    && !isAlreadyLiked(article);
  const canRT   = settings.doRetweet && !isAlreadyRetweeted(article);
  if (!canLike && !canRT) return false;

  // Tweet age filter — only interact with tweets within selected time window
  if (!isTweetWithinWindow(article, settings.tweetAgeWindow || 0)) return false;

  // Metric thresholds
  if (parseLikeCount(article) < (settings.minLikes || 0)) return false;
  if (parseRTCount(article)   < (settings.minRTs   || 0)) return false;

  // Blacklisted accounts
  const userId = extractUserId(article);
  if (userId && blacklist && blacklist.includes(userId)) return false;

  // Keyword whitelist
  const kws = settings.keywords || [];
  if (kws.length > 0) {
    const text = getTweetText(article);
    if (!kws.some(kw => kw && text.includes(kw.toLowerCase()))) return false;
  }

  // Keyword blacklist
  const bkws = settings.blacklistKeywords || [];
  if (bkws.length > 0) {
    const text = getTweetText(article);
    if (bkws.some(kw => kw && text.includes(kw.toLowerCase()))) return false;
  }

  return true;
}

// ─── Action executors ─────────────────────────────────────────────────────────

async function executeLike(article) {
  const btn = article.querySelector('[data-testid="like"]');
  if (!btn) return false;

  await scrollIntoView(article);
  await sleep(clampedGaussian(600, 200, 300, 1500));

  const ok = await simulateClick(btn);
  if (!ok) return false;

  // Verify DOM state within 2.5s
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    if (article.querySelector('[data-testid="unlike"]')) return true;
    await sleep(200);
  }
  return false;
}

async function executeRetweet(article) {
  const btn = article.querySelector('[data-testid="retweet"]');
  if (!btn) return false;

  await scrollIntoView(article);
  await sleep(clampedGaussian(500, 200, 300, 1200));

  await simulateClick(btn);

  // Wait for repost dropdown to appear
  const dropDeadline = Date.now() + 3500;
  let confirmBtn = null;
  while (Date.now() < dropDeadline) {
    confirmBtn = document.querySelector('[data-testid="retweetConfirm"]');
    if (confirmBtn) break;
    await sleep(150);
  }
  if (!confirmBtn) return false;

  await sleep(clampedGaussian(500, 150, 300, 900));
  await simulateClick(confirmBtn);

  // Verify
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    if (article.querySelector('[data-testid="unretweet"]')) return true;
    await sleep(200);
  }
  return false;
}

// Simulates reading the tweet after interacting — pause + slight scroll movement
async function postActionReadingPause(article) {
  // 1–3s pause as if reading the tweet that was just liked
  await sleep(clampedGaussian(2000, 600, 1000, 3500));
  // Occasionally scroll slightly (reading comments)
  if (Math.random() < 0.4) {
    const scrollAmt = randomInt(30, 120);
    window.scrollTo(0, window.scrollY + scrollAmt);
    await sleep(randomInt(300, 800));
  }
}

// Random idle scroll while waiting for queue
async function idleScroll() {
  if (Math.random() > 0.4) return;
  const direction = Math.random() < 0.6 ? 1 : -1;
  const amount    = randomInt(80, 450) * direction;
  const steps     = randomInt(6, 14);
  const startY    = window.scrollY;

  for (let i = 1; i <= steps; i++) {
    const t    = i / steps;
    const ease = t < 0.5 ? 2 * t * t : -1 + (4 - 2 * t) * t;
    window.scrollTo(0, startY + amount * ease);
    await new Promise(r => requestAnimationFrame(r));
    await sleep(randomInt(15, 35));
  }
  // Pause as if reading
  await sleep(randomInt(500, 2000));
}

// ─── Main processing loop ─────────────────────────────────────────────────────

async function runLoop() {
  loopActive = true;

  while (true) {

    // Paused or stopped
    if (!running) {
      await sleep(2000);
      continue;
    }

    // Tab hidden — real users don't click on background tabs
    if (!tabVisible) {
      await sleep(5000);
      continue;
    }

    // Night time pause
    if (isNightTime()) {
      await sleep(60000);
      continue;
    }

    // X rate limit detected — force 30-min break immediately
    if (detectXRateLimit()) {
      try {
        await chrome.runtime.sendMessage({ type: 'FORCE_BREAK', duration: 1800000 });
      } catch (e) { /* silent */ }
      await sleep(1800000);
      continue;
    }

    // Queue empty — idle scroll and re-scan
    if (queue.length === 0) {
      await idleScroll();
      await sleep(3000);
      scanExisting();
      continue;
    }

    // Ask background permission (rate limiting enforced there)
    let permResp = null;
    try {
      permResp = await chrome.runtime.sendMessage({ type: 'REQUEST_ACTION' });
    } catch (e) {
      await sleep(5000);
      continue;
    }

    if (!permResp || !permResp.allowed) {
      const wait = permResp?.waitMs
        ? Math.min(permResp.waitMs + randomInt(2000, 8000), 120000)
        : 15000;
      // While waiting, do idle scrolling so the page doesn't sit frozen
      await idleScroll();
      await sleep(wait);
      continue;
    }

    // Get current settings and state
    let stateResp = null;
    try {
      stateResp = await chrome.runtime.sendMessage({ type: 'GET_STATE' });
    } catch (e) {
      await sleep(5000);
      continue;
    }
    if (!stateResp) { await sleep(5000); continue; }

    const { settings, state } = stateResp;

    if (!settings.enabled) {
      running = false;
      continue;
    }

    // Find next eligible tweet
    let target = null;
    while (queue.length > 0) {
      const candidate = queue.shift();
      if (processed.has(candidate.id)) continue;
      if (!document.contains(candidate.el)) { processed.add(candidate.id); continue; }
      if (shouldProcess(candidate.el, settings, state.blacklist || [])) {
        target = candidate;
        break;
      }
      processed.add(candidate.id);
    }

    if (!target) {
      await sleep(2000);
      continue;
    }

    processed.add(target.id);

    // Skip rate — 18% of the time, pass on an eligible tweet like a real user
    // who scrolls past without interacting
    if (Math.random() < 0.18) {
      await sleep(clampedGaussian(1500, 500, 800, 3000));
      continue;
    }

    // Choose action
    let action = null;
    if (settings.doLike && !isAlreadyLiked(target.el))            action = 'like';
    else if (settings.doRetweet && !isAlreadyRetweeted(target.el)) action = 'retweet';

    if (!action) continue;

    // Execute
    let success = false;
    try {
      if (action === 'like')    success = await executeLike(target.el);
      if (action === 'retweet') success = await executeRetweet(target.el);
    } catch (e) {
      // silent — DOM may have shifted
    }

    if (success) {
      // Post-action reading simulation
      await postActionReadingPause(target.el);

      // Report to background
      const userId = extractUserId(target.el);
      try {
        await chrome.runtime.sendMessage({
          type: 'ACTION_DONE',
          action,
          tweetId: target.id,
          userId
        });
      } catch (e) { /* service worker restart — not fatal */ }
    }

    // Inter-action jitter (actual minimum enforced server-side at 45–90s)
    await sleep(clampedGaussian(5000, 2500, 2000, 12000));
  }
}

// ─── Lifecycle ────────────────────────────────────────────────────────────────

function start() {
  running = true;
  setupObserver();
  scanExisting();
  if (!loopActive) runLoop();
}

function stop() {
  running = false;
  if (observer) { observer.disconnect(); observer = null; }
  queue = [];
}

chrome.runtime.onMessage.addListener(msg => {
  if (msg.type === 'START') start();
  if (msg.type === 'STOP')  stop();
});

// Auto-start if was running when page loaded
(async () => {
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'GET_STATE' });
    if (resp && resp.state && resp.state.running && resp.settings && resp.settings.enabled) {
      start();
    } else {
      if (!loopActive) runLoop();
    }
  } catch (e) {
    if (!loopActive) runLoop();
  }
})();

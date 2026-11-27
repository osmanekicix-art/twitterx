// content.js — DOM interaction engine (runs after utils.js)

const processed = new Set(); // tweet IDs fully handled this session
let queue       = [];        // { el: HTMLElement, id: string }
let running     = false;
let loopActive  = false;
let observer    = null;

// ─── Queue management ──────────────────────────────────────────────────────────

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
        if (node.matches && node.matches('article[data-testid="tweet"]')) {
          enqueue(node);
        }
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

// ─── Filter logic ──────────────────────────────────────────────────────────────

function shouldProcess(article, settings, blacklist) {
  if (!document.contains(article)) return false;

  // Check at least one action is possible
  const canLike = settings.doLike    && !isAlreadyLiked(article);
  const canRT   = settings.doRetweet && !isAlreadyRetweeted(article);
  if (!canLike && !canRT) return false;

  // Metric thresholds
  if (parseLikeCount(article) < (settings.minLikes || 0)) return false;
  if (parseRTCount(article)   < (settings.minRTs   || 0)) return false;

  // Blacklisted accounts
  const userId = extractUserId(article);
  if (userId && blacklist && blacklist.includes(userId)) return false;

  // Keyword whitelist — if set, tweet must contain at least one
  const kws = settings.keywords || [];
  if (kws.length > 0) {
    const text = getTweetText(article);
    if (!kws.some(kw => kw && text.includes(kw.toLowerCase()))) return false;
  }

  // Keyword blacklist — skip if tweet contains any
  const bkws = settings.blacklistKeywords || [];
  if (bkws.length > 0) {
    const text = getTweetText(article);
    if (bkws.some(kw => kw && text.includes(kw.toLowerCase()))) return false;
  }

  return true;
}

// ─── Action executors ──────────────────────────────────────────────────────────

async function executeLike(article) {
  const btn = article.querySelector('[data-testid="like"]');
  if (!btn) return false;

  await scrollIntoView(article);
  await sleep(clampedGaussian(600, 200, 300, 1500));

  const ok = await simulateClick(btn);
  if (!ok) return false;

  // Verify DOM update within 2.5s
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

  // Wait for repost dropdown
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

// ─── Random idle scroll (makes session look natural) ──────────────────────────

async function idleScroll() {
  if (Math.random() > 0.3) return;
  const direction = Math.random() < 0.5 ? 1 : -1;
  const amount    = randomInt(80, 400) * direction;
  const steps     = randomInt(6, 14);
  const startY    = window.scrollY;

  for (let i = 1; i <= steps; i++) {
    const t    = i / steps;
    const ease = t < 0.5 ? 2 * t * t : -1 + (4 - 2 * t) * t;
    window.scrollTo(0, startY + amount * ease);
    await new Promise(r => requestAnimationFrame(r));
    await sleep(randomInt(15, 35));
  }
}

// ─── Main processing loop ──────────────────────────────────────────────────────

async function runLoop() {
  loopActive = true;

  while (true) {
    if (!running) {
      await sleep(2000);
      continue;
    }

    // Night time pause
    if (isNightTime()) {
      await sleep(60000);
      continue;
    }

    // Occasional idle scroll while waiting for queue
    if (queue.length === 0) {
      await idleScroll();
      await sleep(3000);
      scanExisting(); // re-scan for new tweets loaded on scroll
      continue;
    }

    // Ask background permission
    let permResp = null;
    try {
      permResp = await chrome.runtime.sendMessage({ type: 'REQUEST_ACTION' });
    } catch (e) {
      await sleep(5000);
      continue;
    }

    if (!permResp || !permResp.allowed) {
      const wait = permResp?.waitMs
        ? Math.min(permResp.waitMs + randomInt(0, 5000), 120000)
        : 15000;
      await sleep(wait);
      continue;
    }

    // Get current settings + blacklist from background state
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

    // Find next eligible tweet in queue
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

    // Choose action — like has priority; RT only if like disabled
    let action = null;
    if (settings.doLike && !isAlreadyLiked(target.el))           action = 'like';
    else if (settings.doRetweet && !isAlreadyRetweeted(target.el)) action = 'retweet';

    if (!action) continue;

    // Execute
    let success = false;
    try {
      if (action === 'like')     success = await executeLike(target.el);
      if (action === 'retweet')  success = await executeRetweet(target.el);
    } catch (e) {
      // silent — DOM may have changed
    }

    if (success) {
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

    // Inter-action delay: gaussian 2–12s (actual minimum enforced at 45–90s by background)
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

// Listen for START/STOP from background
chrome.runtime.onMessage.addListener(msg => {
  if (msg.type === 'START') start();
  if (msg.type === 'STOP')  stop();
});

// Auto-start if was already running when page loaded
(async () => {
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'GET_STATE' });
    if (resp && resp.state && resp.state.running && resp.settings && resp.settings.enabled) {
      start();
    } else {
      // Still start loop in background — it will wait until running=true
      if (!loopActive) runLoop();
    }
  } catch (e) {
    if (!loopActive) runLoop();
  }
})();

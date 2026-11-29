// utils.js — content script utility library (injected before content.js)

// ─── RNG ─────────────────────────────────────────────────────────────────────

function gaussianRandom(mean, stdDev) {
  let u, v;
  do { u = Math.random(); } while (u === 0);
  do { v = Math.random(); } while (v === 0);
  return mean + stdDev * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function clampedGaussian(mean, stdDev, min, max) {
  let val;
  let tries = 0;
  do {
    val = gaussianRandom(mean, stdDev);
    tries++;
  } while ((val < min || val > max) && tries < 50);
  return Math.max(min, Math.min(max, val));
}

function randomInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, Math.max(0, Math.round(ms))));
}

function isNightTime() {
  const h = new Date().getHours();
  return h >= 0 && h < 7;
}

// ─── Bezier mouse paths ───────────────────────────────────────────────────────

function bezierPoint(t, p0, p1, p2, p3) {
  const mt = 1 - t;
  return mt * mt * mt * p0
    + 3 * mt * mt * t * p1
    + 3 * mt * t  * t * p2
    + t  * t  * t * p3;
}

// Persistent cursor position — carries over between actions so mouse doesn't
// teleport to a random location before every click
// var so they live on the content script global (accessible across injections)
var _curX = null;
var _curY = null;

function generateMousePath(sx, sy, ex, ey) {
  const steps = randomInt(12, 22);
  // Slightly randomized control points give natural arc shape
  const cp1x = sx + (ex - sx) * 0.3 + randomInt(-70, 70);
  const cp1y = sy + (ey - sy) * 0.3 + randomInt(-70, 70);
  const cp2x = sx + (ex - sx) * 0.7 + randomInt(-70, 70);
  const cp2y = sy + (ey - sy) * 0.7 + randomInt(-70, 70);

  const path = [];
  for (let i = 0; i <= steps; i++) {
    const t  = i / steps;
    const jx = (i > 0 && i < steps) ? gaussianRandom(0, 1.2) : 0;
    const jy = (i > 0 && i < steps) ? gaussianRandom(0, 1.2) : 0;
    path.push({
      x: Math.round(bezierPoint(t, sx, cp1x, cp2x, ex) + jx),
      y: Math.round(bezierPoint(t, sy, cp1y, cp2y, ey) + jy)
    });
  }
  return path;
}

async function simulateMousePath(path) {
  for (const pt of path) {
    document.dispatchEvent(new PointerEvent('pointermove', {
      bubbles: true, cancelable: true,
      clientX: pt.x, clientY: pt.y,
      pointerType: 'mouse', isPrimary: true, pointerId: 1
    }));
    document.dispatchEvent(new MouseEvent('mousemove', {
      bubbles: true, cancelable: true,
      clientX: pt.x, clientY: pt.y
    }));
    await new Promise(r => requestAnimationFrame(r));
    await sleep(randomInt(8, 20));
  }
}

// Full click simulation with persistent cursor position
async function simulateClick(element) {
  const rect = element.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return false;

  const tx = Math.round(rect.left + rect.width  * (0.25 + Math.random() * 0.5));
  const ty = Math.round(rect.top  + rect.height * (0.25 + Math.random() * 0.5));

  // Start from last known cursor position (persisted), not a random jump
  const sx = (_curX !== null)
    ? Math.round(_curX + randomInt(-40, 40))
    : randomInt(100, window.innerWidth  - 100);
  const sy = (_curY !== null)
    ? Math.round(_curY + randomInt(-30, 30))
    : randomInt(100, window.innerHeight - 100);

  const path = generateMousePath(sx, sy, tx, ty);
  await simulateMousePath(path);

  // Update persistent cursor
  _curX = tx;
  _curY = ty;

  // Hover enter events
  for (const type of ['pointerover', 'mouseover', 'pointerenter', 'mouseenter']) {
    const isPtr = type.startsWith('pointer');
    const bubs  = !type.includes('enter');
    element.dispatchEvent(new (isPtr ? PointerEvent : MouseEvent)(type, {
      bubbles: bubs, cancelable: true,
      clientX: tx, clientY: ty,
      pointerType: 'mouse', isPrimary: true, pointerId: 1
    }));
  }

  await new Promise(r => requestAnimationFrame(r));
  await sleep(randomInt(60, 180));

  // Press
  for (const type of ['pointerdown', 'mousedown']) {
    element.dispatchEvent(new (type === 'pointerdown' ? PointerEvent : MouseEvent)(type, {
      bubbles: true, cancelable: true,
      clientX: tx, clientY: ty,
      button: 0, buttons: 1,
      pointerType: 'mouse', isPrimary: true, pointerId: 1
    }));
  }

  await sleep(randomInt(45, 130));

  // Release
  for (const type of ['pointerup', 'mouseup']) {
    element.dispatchEvent(new (type === 'pointerup' ? PointerEvent : MouseEvent)(type, {
      bubbles: true, cancelable: true,
      clientX: tx, clientY: ty,
      button: 0, buttons: 0,
      pointerType: 'mouse', isPrimary: true, pointerId: 1
    }));
  }

  element.dispatchEvent(new MouseEvent('click', {
    bubbles: true, cancelable: true,
    clientX: tx, clientY: ty,
    button: 0, buttons: 0
  }));

  return true;
}

// Smooth scroll with ease-in-out + optional overshoot correction
async function scrollIntoView(element) {
  const rect  = element.getBoundingClientRect();
  const viewH = window.innerHeight;

  if (rect.top >= 80 && rect.bottom <= viewH - 80) return;

  const targetY = window.scrollY + rect.top - viewH * 0.35;
  const startY  = window.scrollY;
  const delta   = targetY - startY;
  const steps   = randomInt(10, 18);

  for (let i = 1; i <= steps; i++) {
    const t    = i / steps;
    const ease = t < 0.5 ? 2 * t * t : -1 + (4 - 2 * t) * t;
    window.scrollTo(0, Math.round(startY + delta * ease));
    await new Promise(r => requestAnimationFrame(r));
    await sleep(randomInt(10, 28));
  }

  if (Math.random() < 0.35) {
    await sleep(randomInt(80, 180));
    window.scrollTo(0, window.scrollY + randomInt(-20, 20));
  }
}

// ─── Tweet DOM helpers ────────────────────────────────────────────────────────

function extractTweetId(article) {
  const a = article.querySelector('a[href*="/status/"]');
  if (!a) return null;
  const m = a.href.match(/\/status\/(\d+)/);
  return m ? m[1] : null;
}

function extractUserId(article) {
  const links = article.querySelectorAll('a[role="link"]');
  for (const a of links) {
    const m = a.href.match(/(?:x|twitter)\.com\/([A-Za-z0-9_]+)(?:\/|$)/);
    if (m && m[1] !== 'i') return m[1].toLowerCase();
  }
  return null;
}

function parseLikeCount(article) {
  const btn = article.querySelector('[data-testid="like"],[data-testid="unlike"]');
  if (!btn) return 0;
  const m = (btn.getAttribute('aria-label') || '').match(/([\d,]+)/);
  return m ? parseInt(m[1].replace(/,/g, ''), 10) : 0;
}

function parseRTCount(article) {
  const btn = article.querySelector('[data-testid="retweet"],[data-testid="unretweet"]');
  if (!btn) return 0;
  const m = (btn.getAttribute('aria-label') || '').match(/([\d,]+)/);
  return m ? parseInt(m[1].replace(/,/g, ''), 10) : 0;
}

function getTweetText(article) {
  const el = article.querySelector('[data-testid="tweetText"]');
  return el ? el.textContent.toLowerCase() : '';
}

function isAlreadyLiked(article) {
  return !!article.querySelector('[data-testid="unlike"]');
}

function isAlreadyRetweeted(article) {
  return !!article.querySelector('[data-testid="unretweet"]');
}

// ─── Tweet age filtering ──────────────────────────────────────────────────────

// Extracts tweet post timestamp from X's <time datetime="..."> element
function extractTweetTimestamp(article) {
  const timeEl = article.querySelector('time[datetime]');
  if (!timeEl) return null;
  const ts = Date.parse(timeEl.getAttribute('datetime'));
  return isNaN(ts) ? null : ts;
}

// Returns true if tweet is within the given hour window (0 = no filter)
function isTweetWithinWindow(article, windowHours) {
  if (!windowHours || windowHours <= 0) return true;
  const ts = extractTweetTimestamp(article);
  if (ts === null) return true; // timestamp unreadable — allow rather than wrongly block
  return (Date.now() - ts) <= windowHours * 3600000;
}

// ─── X rate limit detection ───────────────────────────────────────────────────

// Scans DOM for X's rate limit / error toasts so we can pause immediately
const _RATE_LIMIT_KEYWORDS = [
  'rate limit', 'like limit', 'repost limit',
  'too many requests', 'slow down',
  'try again later', 'try again in a few'
];

function detectXRateLimit() {
  const selectors = [
    '[data-testid="toast"]',
    '[role="alert"]',
    '[data-testid="notification"]'
  ];
  for (const sel of selectors) {
    for (const el of document.querySelectorAll(sel)) {
      const text = el.textContent.toLowerCase();
      if (_RATE_LIMIT_KEYWORDS.some(k => text.includes(k))) return true;
    }
  }
  return false;
}

// server/middleware/bot-blocker.js
// ============================================================================
// BOT BLOCKER MIDDLEWARE
// ============================================================================
//
// Blocks known web crawlers and bots from accessing the API
// robots.txt is just a suggestion - this actively rejects bot requests
//
// ============================================================================

// Known bot user agent patterns (case-insensitive matching)
const BOT_PATTERNS = [
  // Search engine crawlers
  /googlebot/i,
  /bingbot/i,
  /slurp/i,           // Yahoo
  /duckduckbot/i,
  /baiduspider/i,
  /yandexbot/i,
  /sogou/i,
  /exabot/i,
  /facebot/i,
  /ia_archiver/i,     // Alexa

  // Social media bots
  /facebookexternalhit/i,
  /twitterbot/i,
  /linkedinbot/i,
  /pinterest/i,
  /whatsapp/i,
  /telegrambot/i,
  /slackbot/i,
  /discordbot/i,

  // SEO/Analytics bots
  /ahrefsbot/i,
  /semrushbot/i,
  /mj12bot/i,         // Majestic
  /dotbot/i,          // Moz
  /petalbot/i,        // Huawei
  /rogerbot/i,        // Moz
  /screaming frog/i,
  /seokicks/i,
  /blexbot/i,

  // AI crawlers
  /gptbot/i,          // OpenAI
  /ccbot/i,           // Common Crawl
  /anthropic-ai/i,
  /claude-web/i,
  /perplexitybot/i,
  /cohere-ai/i,
  /bytespider/i,      // TikTok/ByteDance

  // Generic bot patterns
  /bot\b/i,
  /crawler/i,
  /spider/i,
  /scraper/i,
  /headless/i,
  /phantom/i,
  /selenium/i,
  /puppeteer/i,
  /playwright/i,

  // Vulnerability scanners
  /nmap/i,
  /nikto/i,
  /sqlmap/i,
  /nessus/i,
  /openvas/i,
  /acunetix/i,
  /burpsuite/i,

  // Misc crawlers
  /curl\//i,          // curl command line (suspicious if hitting API)
  /wget\//i,
  /python-requests/i,
  /axios\//i,         // Could be legitimate, but suspicious without proper UA
  /go-http-client/i,
  /java\//i,
  /libwww/i,
  /httpunit/i,
  /nutch/i,
  /biglotron/i,
  /teoma/i,
  /convera/i,
  /gigablast/i,
];

// Paths that bots commonly probe
const SUSPICIOUS_PATHS = [
  '/.well-known/',
  '/.env',
  '/wp-admin',
  '/wp-login',
  '/xmlrpc.php',
  '/admin',
  '/phpmyadmin',
  '/.git',
  '/config',
  '/backup',
  '/debug',
  '/test',
];

/**
 * Check if user agent matches known bot patterns
 */
function isBot(userAgent) {
  if (!userAgent) return true; // No UA = suspicious
  return BOT_PATTERNS.some(pattern => pattern.test(userAgent));
}

/**
 * Check if path is commonly probed by bots
 */
function isSuspiciousPath(path) {
  const lowerPath = path.toLowerCase();
  return SUSPICIOUS_PATHS.some(p => lowerPath.startsWith(p));
}

/**
 * Bot blocker middleware
 * Blocks requests from known bots and suspicious patterns
 */
export function botBlocker(req, res, next) {
  const userAgent = req.get('user-agent') || '';
  const path = req.path;

  // Allow robots.txt (so bots know they're not welcome)
  if (path === '/robots.txt') {
    return next();
  }

  // Allow health checks
  // 2026-08-06: added /healthz and /ready — both are registered health probes
  // (server/bootstrap/health.js) but were missing from this allowlist, so any
  // non-browser prober (Go-http-client, empty UA) got 403 instead of health
  // status. Verified live: GET /healthz with a Go UA returned 403.
  if (path === '/health' || path === '/api/health' || path === '/healthz' || path === '/ready') {
    return next();
  }

  // Publish may check the root without a browser user agent. Serve the
  // readiness result through the gateway's normal security middleware.
  if (path === '/' && (req.method === 'GET' || req.method === 'HEAD') && isBot(userAgent)) {
    res.locals.rootReadinessProbe = true;
    return next();
  }

  // 2026-05-23: Allow public legal pages. Privacy policy and terms must be
  // probeable by any user agent — regulators, OAuth provider review tooling
  // (Uber), search engines that respect robots.txt but still verify the page
  // exists, and uptime monitors. Same exception class as /robots.txt.
  if (path === '/privacy' || path === '/policy' || path === '/auth/terms') {
    return next();
  }

  // 2026-04-09: Allow Replit internal proxy probes (preview pane reachability checks)
  // Replit probes /__repl* paths with no/internal User-Agent to decide if the app is reachable.
  // Blocking these causes the preview pane to show "We couldn't reach this app."
  if (path.startsWith('/__repl')) {
    return next();
  }

  // 2026-02-15: Allow hooks (Siri Shortcuts, Android Automations)
  // These endpoints are explicitly public and designed for automated clients.
  // Siri sends a valid UA (Shortcuts/x.x) but other automation tools may not.
  if (path.startsWith('/api/hooks/') || path.startsWith('/api/hooks')) {
    return next();
  }

  // 2026-04-14: Allow Claude Memory API (internal Claude Code / agent use)
  // Called by memory-keeper agent and CLI tools — no browser UA expected.
  if (path.startsWith('/api/memory')) {
    return next();
  }

  // Block suspicious paths immediately
  if (isSuspiciousPath(path)) {
    console.log(`[AUTH] Blocked suspicious path: ${path} from ${req.ip}`);
    return res.status(404).send('Not Found');
  }

  // Block known bots
  if (isBot(userAgent)) {
    console.log(`[AUTH] Blocked bot: "${userAgent.substring(0, 50)}..." from ${req.ip} on ${path}`);
    return res.status(403).json({
      error: 'Access denied',
      message: 'Automated access is not permitted'
    });
  }

  next();
}

/**
 * Lightweight version - only blocks API routes, allows static assets
 */
export function apiOnlyBotBlocker(req, res, next) {
  // Only check /api routes
  if (!req.path.startsWith('/api')) {
    return next();
  }

  const userAgent = req.get('user-agent') || '';

  if (isBot(userAgent)) {
    console.log(`[AUTH] Blocked bot on API: "${userAgent.substring(0, 50)}..." from ${req.ip}`);
    return res.status(403).json({
      error: 'Access denied',
      message: 'Automated access to API is not permitted'
    });
  }

  next();
}

export default { botBlocker, apiOnlyBotBlocker };

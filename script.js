// SpendSense — Unified Frontend Script
// Uses window.SpendSenseAPI with credentials: 'include' for Sanctum cookie-based auth

let API_BASE_URL = ''; // configured via API.init() from <meta name="api-base-url">
const API = {
  // Initialize with base URL from meta tag
  init(baseUrl) {
    let resolved = String(baseUrl || '').replace(/\/+$/, '');
    // If the page is hosted on a Cloudflare Pages preview deployment (e.g. *.spendsensehq.pages.dev)
    // while the meta tag points to the production Pages host (https://spendsensehq.pages.dev),
    // route to the same preview origin so requests use this deployment's proxy worker directly
    // and maintain same-origin cookie context.
    if (typeof window !== 'undefined' && window.location && window.location.hostname) {
      const hostname = window.location.hostname.toLowerCase();
      if (hostname.endsWith('.spendsensehq.pages.dev') && resolved === 'https://spendsensehq.pages.dev') {
        resolved = window.location.origin;
      }
    }
    API_BASE_URL = resolved;
  },

  _csrfPromise: null,
  _csrfFailure: null,
  _backendWarmupPromise: null,
  _backendWarmupTimeoutMs: 70000,
  _backendWarmupDelaysMs: [1000, 2000, 4000, 6000, 8000, 10000, 10000, 10000, 10000],

  isRenderHibernateRateLimited(response) {
    if (!response || !response.headers || typeof response.headers.get !== 'function') return false;
    if (response.status !== 429) return false;
    const renderRouting = (response.headers.get('x-render-routing') || '').toLowerCase();
    return renderRouting === 'hibernate-rate-limited';
  },

  isBackendStartupResponse(response) {
    if (!response || !response.headers || typeof response.headers.get !== 'function') return false;
    if (response.headers.get('cf-mitigated') === 'challenge') return false;
    if (this.isRenderHibernateRateLimited(response)) return true;
    if (response.status === 429) return false;
    const status = response.status;
    if (status >= 500) return true;
    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    return response.ok && contentType.includes('text/html');
  },

  async fetchStartupRequest(url, options, timeoutMs = 65000) {
    if (typeof AbortController === 'undefined') return fetch(url, options);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } finally {
      clearTimeout(timeout);
    }
  },

  async waitForBackend() {
    if (this._backendWarmupPromise) return this._backendWarmupPromise;

    this._backendWarmupPromise = (async () => {
      const startedAt = Date.now();
      let attempt = 0;
      let ready = false;
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('spendsense:api-warming'));
      }

      try {
        while (Date.now() - startedAt < this._backendWarmupTimeoutMs) {
          try {
            // Render Free services can sleep while idle. This safe, read-only
            // probe wakes the API and treats a JSON 401 as healthy/unauthed.
            const response = await this.fetchStartupRequest(`${API_BASE_URL}/api/user`, {
              method: 'GET',
              credentials: 'include',
              cache: 'no-store',
              headers: { Accept: 'application/json' },
            }, 12000);
            if (!this.isBackendStartupResponse(response)) {
              if (response.status >= 500) continue;
              ready = response.status !== 429
                && !(response.headers && response.headers.get('cf-mitigated') === 'challenge');
              break;
            }

            // If Render edge returned hibernate-rate-limited, check for Retry-After
            // and back off safely with conservative jitter without hammering the edge.
            if (this.isRenderHibernateRateLimited(response)) {
              let backoffDelay = 5000 + Math.floor(Math.random() * 2000);
              const retryAfterHeader = response.headers.get('retry-after');
              if (retryAfterHeader) {
                const parsedSec = parseInt(retryAfterHeader, 10);
                if (!isNaN(parsedSec) && parsedSec > 0) {
                  backoffDelay = Math.max(backoffDelay, parsedSec * 1000);
                }
              }
              const remaining = this._backendWarmupTimeoutMs - (Date.now() - startedAt);
              if (remaining <= 0) break;
              await new Promise((resolve) => setTimeout(resolve, Math.min(backoffDelay, remaining)));
              continue;
            }
          } catch (_) {
            // Retry transient network failures while the service starts.
          }

          const baseDelay = this._backendWarmupDelaysMs[Math.min(attempt, this._backendWarmupDelaysMs.length - 1)];
          // Add 10-25% jitter to prevent thundering herds on concurrent probes
          const jitter = Math.floor(baseDelay * 0.2 * Math.random());
          const delay = baseDelay + jitter;
          attempt += 1;
          const remaining = this._backendWarmupTimeoutMs - (Date.now() - startedAt);
          if (remaining <= 0) break;
          await new Promise((resolve) => setTimeout(resolve, Math.min(delay, remaining)));
        }
      } finally {
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent(ready ? 'spendsense:api-ready' : 'spendsense:api-warmup-failed'));
        }
      }
      return ready;
    })().finally(() => {
      this._backendWarmupPromise = null;
    });

    return this._backendWarmupPromise;
  },

  async fetchRead(url, options) {
    let response;
    let fetchError = null;
    try {
      response = await this.fetchStartupRequest(url, options);
      if (!this.isBackendStartupResponse(response)) return response;
    } catch (error) {
      fetchError = error;
    }

    if (await this.waitForBackend()) {
      return this.fetchStartupRequest(url, options);
    }
    if (fetchError) throw fetchError;
    return response;
  },

  // Fetch CSRF cookie from Laravel Sanctum (deduplicated across concurrent calls)
  async fetchXSRFToken() {
    if (this._csrfPromise) return this._csrfPromise;
    this._csrfFailure = null;
    this._csrfPromise = (async () => {
      try {
        const res = await this.fetchRead(`${API_BASE_URL}/sanctum/csrf-cookie`, {
          credentials: 'include',
          cache: 'no-store',
        });
        if (!res.ok) {
          this._csrfFailure = { response: res };
          return null;
        }
        const token = this.getCsrfToken();
        if (token === null) this._csrfFailure = { response: res };
        return token;
      } catch (e) {
        this._csrfFailure = { error: e };
        return null;
      } finally {
        this._csrfPromise = null;
      }
    })();
    return this._csrfPromise;
  },

  csrfFailureResult() {
    const response = this._csrfFailure && this._csrfFailure.response ? this._csrfFailure.response : null;
    const headers = response && response.headers;
    const verificationRequired = !!(headers && typeof headers.get === 'function'
      && (headers.get('cf-mitigated') === 'challenge'
        || (headers.get('content-type') || '').toLowerCase().includes('text/html')));
    const message = verificationRequired
      ? 'This request needs browser verification. Complete it, then try again.'
      : 'The service is still starting or temporarily unavailable. Please wait a moment and try again.';
    return {
      response,
      status: response ? response.status : 0,
      data: { message, csrfSetupFailed: true, verificationRequired },
      csrfSetupFailed: true,
      verificationUrl: verificationRequired ? this.getCsrfVerificationUrl() : null,
    };
  },

  getCsrfVerificationUrl() {
    const origin = typeof window !== 'undefined' && window.location
      ? window.location.origin
      : API_BASE_URL;
    return `${origin}/sanctum/csrf-cookie`;
  },

  // Generate a random, backend-valid Idempotency-Key (UUIDv4 or fallback)
  generateIdempotencyKey() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      const v = c === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  },

  // Generate a privacy-safe client correlation ID (X-Request-Id) for diagnostics (OBS-01)
  generateRequestId() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return 'req_' + crypto.randomUUID().replace(/-/g, '').slice(0, 16);
    }
    return 'req_' + Math.random().toString(36).slice(2, 18);
  },

  lastRequestId: null,

  // Check if an endpoint requires/enforces idempotency on creation mutations
  isIdempotentEndpoint(method, endpoint) {
    if (method !== 'POST') return false;
    const clean = String(endpoint || '').split('?')[0].replace(/\/+$/, '');
    return /^\/(expenses|incomes|budgets|savings-goals(\/[0-9]+\/(contributions|corrections))?|recurring-incomes(\/[0-9]+\/occurrences\/[0-9]+\/receive)?|recurring-expenses(\/[0-9]+\/occurrences\/[0-9]+\/pay)?|net-worth(\/[0-9]+\/valuations)?|subscriptions)$/.test(clean);
  },

  // Core fetch helper: sends JSON with credentials (Sanctum cookie-based auth)
  // Automatically fetches and sends XSRF-TOKEN for state-changing requests.
  async api(method, endpoint, body = null, csrfToken = null, isRetry = false, extraHeaders = {}) {
    const url = `${API_BASE_URL}/api${endpoint}`;
    const headers = { 'Content-Type': 'application/json', ...(extraHeaders || {}) };

    // Auto-attach Idempotency-Key for endpoints that enforce it if not already provided
    if (this.isIdempotentEndpoint(method, endpoint)) {
      if (!headers['Idempotency-Key']) {
        headers['Idempotency-Key'] = this.generateIdempotencyKey();
      }
    }

    // Attach correlation request ID for safe diagnostics (OBS-01)
    if (!headers['X-Request-Id']) {
      headers['X-Request-Id'] = this.generateRequestId();
    }
    this.lastRequestId = headers['X-Request-Id'];

    // Add XSRF-TOKEN header if provided (required for POST/PUT/DELETE on stateful routes)
    if (csrfToken !== null) {
      headers['X-XSRF-TOKEN'] = csrfToken;
    }
    const options = {
      method,
      credentials: 'include', // send Sanctum session cookie
      headers,
    };
    if (method === 'GET') options.cache = 'no-store';
    if (body !== null) {
      options.body = JSON.stringify(body);
    }
    const response = method === 'GET'
      ? await this.fetchRead(url, options)
      : await fetch(url, options);

    if (response && response.headers && typeof response.headers.get === 'function') {
      const serverId = response.headers.get('x-request-id');
      if (serverId) this.lastRequestId = serverId;
    }

    // A stale XSRF-TOKEN (e.g. after the session rotates on login) returns 419.
    // Refresh the token once and retry the request before surfacing the error.
    // Note: headers (including any Idempotency-Key) are preserved across the retry.
    if (response.status === 419 && !isRetry) {
      const freshToken = await this.fetchXSRFToken();
      if (freshToken === null) return this.csrfFailureResult();
      return this.api(method, endpoint, body, freshToken, true, headers);
    }

    let data;
    try {
      if (typeof response.text === 'function') {
        const text = await response.text();
        try {
          data = JSON.parse(text);
        } catch (_) {
          const contentType = (response.headers && typeof response.headers.get === 'function' ? response.headers.get('content-type') : '') || '';
          const isHtml = contentType.includes('text/html') || /<!DOCTYPE html|<html|cf-mitigated|just a moment/i.test(text);
          data = { message: response.statusText, isHtml, rawPreview: text.slice(0, 200) };
        }
      } else if (typeof response.json === 'function') {
        data = await response.json();
      } else {
        data = { message: response.statusText };
      }
    } catch (e) {
      data = { message: response.statusText };
    }
    // Handle common error codes client-side
    if (response.status === 419) {
      data = { message: 'CSRF token mismatch. Please log in again.' };
    }
    if (response.status === 401) {
      if (endpoint !== '/login' && endpoint !== '/register') {
        data = { message: 'Session expired. Please log in again.', expired: true };
        window.dispatchEvent(new CustomEvent('spendsense:session-expired'));
      }
    }
    return { response, data, status: response.status };
  },

  // Shortcuts for common operations.
  // State-changing requests automatically include the current XSRF-TOKEN so
  // Sanctum's CSRF protection accepts them on stateful routes.
  async post(endpoint, body, extraHeaders = {}) {
    const csrfToken = await this.ensureCsrfToken();
    if (csrfToken === null) return this.csrfFailureResult();
    return this.api('POST', endpoint, body, csrfToken, false, extraHeaders);
  },
  get(endpoint, extraHeaders = {}) {
    return this.api('GET', endpoint, null, null, false, extraHeaders);
  },
  async put(endpoint, body, extraHeaders = {}) {
    const csrfToken = await this.ensureCsrfToken();
    if (csrfToken === null) return this.csrfFailureResult();
    return this.api('PUT', endpoint, body, csrfToken, false, extraHeaders);
  },
  async delete(endpoint, extraHeaders = {}) {
    const csrfToken = await this.ensureCsrfToken();
    if (csrfToken === null) return this.csrfFailureResult();
    return this.api('DELETE', endpoint, null, csrfToken, false, extraHeaders);
  },

  // Multipart form post helper for file uploads (CSV import).
  // Automatically attaches CSRF token without forcing Content-Type: application/json.
  async postForm(endpoint, formData, isRetry = false, extraHeaders = {}) {
    const url = `${API_BASE_URL}/api${endpoint}`;
    const csrfToken = await this.ensureCsrfToken();
    if (csrfToken === null) return this.csrfFailureResult();
    const headers = { Accept: 'application/json', ...(extraHeaders || {}) };
    if (!headers['X-Request-Id']) {
      headers['X-Request-Id'] = this.generateRequestId();
    }
    this.lastRequestId = headers['X-Request-Id'];
    if (csrfToken) {
      headers['X-XSRF-TOKEN'] = csrfToken;
    }
    const response = await fetch(url, {
      method: 'POST',
      credentials: 'include',
      headers,
      body: formData,
    });

    if (response.status === 419 && !isRetry) {
      await this.fetchXSRFToken();
      return this.postForm(endpoint, formData, true, extraHeaders);
    }

    let data;
    try {
      if (typeof response.text === 'function') {
        const text = await response.text();
        try {
          data = JSON.parse(text);
        } catch (_) {
          const contentType = (response.headers && typeof response.headers.get === 'function' ? response.headers.get('content-type') : '') || '';
          const isHtml = contentType.includes('text/html') || /<!DOCTYPE html|<html|cf-mitigated|just a moment/i.test(text);
          data = { message: response.statusText, isHtml, rawPreview: text.slice(0, 200) };
        }
      } else if (typeof response.json === 'function') {
        data = await response.json();
      } else {
        data = { message: response.statusText };
      }
    } catch (e) {
      data = { message: response.statusText };
    }

    if (response.status === 401) {
      data = { message: 'Session expired. Please log in again.', expired: true };
      window.dispatchEvent(new CustomEvent('spendsense:session-expired'));
    }

    return { response, data, status: response.status };
  },

  // Authenticated file download helper (CSV exports, reports, backups).
  // Automatically attaches credentials and initiates client-side blob download
  // without page redirects or exposing tokens in URL queries.
  async downloadFile(endpoint, fallbackFilename = 'export.csv') {
    const url = `${API_BASE_URL}/api${endpoint}`;
    const reqId = this.generateRequestId();
    this.lastRequestId = reqId;
    const response = await this.fetchRead(url, {
      method: 'GET',
      credentials: 'include',
      cache: 'no-store',
      headers: {
        Accept: 'text/csv, application/json, text/plain, */*',
        'X-Request-Id': reqId,
      },
    });

    if (response.status === 401) {
      window.dispatchEvent(new CustomEvent('spendsense:session-expired'));
      throw new Error('Session expired. Please log in again.');
    }

    if (!response.ok) {
      let errMsg = 'Download failed.';
      try {
        const json = await response.json();
        if (json && json.message) errMsg = json.message;
      } catch (_) {}
      throw new Error(errMsg);
    }

    const blob = await response.blob();
    const disposition = response.headers.get('content-disposition');
    let filename = fallbackFilename;
    if (disposition && disposition.includes('filename=')) {
      const match = disposition.match(/filename[^;=\n]*=((['"]).*?\2|[^;\n]*)/);
      if (match && match[1]) {
        filename = match[1].replace(/['"]/g, '').trim();
      }
    }

    if (typeof window !== 'undefined' && window.URL && document && typeof document.createElement === 'function') {
      const blobUrl = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => window.URL.revokeObjectURL(blobUrl), 1000);
    }

    return { success: true, filename };
  },

  // Read the current XSRF-TOKEN cookie value (set by Laravel on stateful responses).
  getCsrfToken() {
    const match = document.cookie.match(/(?:^|;\s*)XSRF-TOKEN=([^;]+)/);
    return match ? decodeURIComponent(match[1]) : null;
  },

  // Make sure an XSRF-TOKEN cookie exists before a state-changing request.
  async ensureCsrfToken(force = false) {
    if (!force) {
      const existing = this.getCsrfToken();
      if (existing !== null) return existing;
    }
    return await this.fetchXSRFToken();
  },

  // Authentication helpers
  async login(email, password) {
    const { response, data, status } = await this.post('/login', { email, password });
    if (status === 200) {
      if (data && data.user) {
        this.setUser(data.user);
      }
      return { success: true, user: data.user, message: data.message };
    }
    const needsVerification = (data && data.verificationRequired) || this.isVerificationResponse(response, data);
    return {
      success: false,
      message: this.formatAuthError(status, data, 'Invalid email or password.', response),
      verificationUrl: needsVerification ? this.getCsrfVerificationUrl() : null,
    };
  },

  async logout() {
    const { status } = await this.post('/logout');
    this.setUser(null);
    return { success: status === 200 };
  },

  // Register new user
  async register(name, email, password) {
    const { response, data, status } = await this.post('/register', { name, email, password, password_confirmation: password });
    if (status === 201) {
      return { success: true, user: data.user, message: data.message };
    }
    const needsVerification = (data && data.verificationRequired) || this.isVerificationResponse(response, data);
    return {
      success: false,
      message: this.formatAuthError(status, data, 'Registration failed. Please check your inputs.', response),
      verificationUrl: needsVerification ? this.getCsrfVerificationUrl() : null,
    };
  },

  isVerificationResponse(response, data) {
    const headers = response && response.headers;
    if (!headers || typeof headers.get !== 'function') return !!(data && data.isHtml);
    return headers.get('cf-mitigated') === 'challenge'
      || (headers.get('content-type') || '').toLowerCase().includes('text/html');
  },

  formatAuthError(status, data, defaultMsg, response) {
    if (data && data.csrfSetupFailed) {
      return data.message || 'The security token was unavailable. Please try again.';
    }

    // 1. Detect Cloudflare Edge Challenges or HTML challenge responses
    const isCfMitigated = response && response.headers && typeof response.headers.get === 'function' && response.headers.get('cf-mitigated') === 'challenge';
    const isHtml = (data && data.isHtml) || (response && response.headers && typeof response.headers.get === 'function' && (response.headers.get('content-type') || '').includes('text/html'));

    if (isCfMitigated || isHtml) {
      return 'Service is temporarily verifying connections. Please try again in a moment.';
    }

    if (this.isRenderHibernateRateLimited(response)) {
      const retryAfter = response && response.headers && typeof response.headers.get === 'function' ? response.headers.get('retry-after') : null;
      if (retryAfter) {
        return `The service is waking up after inactivity. Please wait ${retryAfter} seconds and try again.`;
      }
      return 'The service is still starting up after inactivity. Please wait a moment and try again.';
    }

    if (status === 401) {
      return (data && data.message && !/login failed/i.test(data.message)) ? data.message : 'Invalid email or password.';
    }
    if (status === 422) {
      if (data && data.errors) {
        const firstKey = Object.keys(data.errors)[0];
        if (firstKey && data.errors[firstKey] && data.errors[firstKey][0]) {
          return data.errors[firstKey][0];
        }
      }
      return (data && data.message) ? data.message : 'Validation failed. Please verify your details.';
    }
    if (status === 429) {
      const retryAfter = response && response.headers && typeof response.headers.get === 'function' ? response.headers.get('retry-after') : null;
      if (retryAfter) {
        return `Too many login attempts. Please wait ${retryAfter} seconds and try again.`;
      }
      if (data && data.message && /too many attempts/i.test(data.message)) {
        return 'Too many login attempts. Please wait a moment and try again.';
      }
      return 'Too many requests. Please wait a moment and try again.';
    }
    if (status === 419) {
      return 'Your session has expired. Please refresh the page and try again.';
    }
    if (status === 502 || status === 503 || status === 504) {
      return 'Service is temporarily unavailable. Please try again shortly.';
    }
    if (status >= 500) {
      return 'Server error. Our team has been notified. Please try again later.';
    }
    return (data && data.message) ? data.message : (defaultMsg || 'An error occurred. Please try again.');
  },

  // Session user known to this page (set on login/register; the shell shows it).
  user: null,

  setUser(user) {
    API.user = user;
    window.dispatchEvent(new CustomEvent('spendsense:auth-change'));
    return user;
  },

  _sessionUserPromise: null,

  // Load the authenticated user from the existing session cookie. This is
  // intentionally a plain GET: the account menu and Settings page need a
  // best-effort identity hydration without turning an expired session into a
  // global session-expired event on pages that may already be showing fallback
  // content. Concurrent callers share one request.
  async loadSessionUser({ force = false } = {}) {
    if (!force && this.user) return this.user;
    if (this._sessionUserPromise) return this._sessionUserPromise;

    this._sessionUserPromise = (async () => {
      try {
        const response = await this.fetchRead(`${API_BASE_URL}/api/user`, {
          method: 'GET',
          credentials: 'include',
          cache: 'no-store',
          headers: { Accept: 'application/json' },
        });

        if (!response.ok) return null;

        const data = await response.json();
        const user = data && data.user ? data.user : data;
        if (user && user.id != null) return this.setUser(user);
        return null;
      } catch (e) {
        return null;
      } finally {
        this._sessionUserPromise = null;
      }
    })();

    return this._sessionUserPromise;
  },

  // Check if user has a session in memory (persistent across API calls on this page)
  isAuthenticated() {
    return !!API.user;
  },

  getUser() {
    return API.user || null;
  },

  // Formatting helpers shared with SpendSenseSettings (theme.js)
  formatMoney(value, options) {
    if (window.SpendSenseSettings) return window.SpendSenseSettings.formatMoney(value, options);
    return String(value);
  },

  formatDate(value) {
    if (window.SpendSenseSettings) return window.SpendSenseSettings.formatDate(value);
    return String(value || '');
  },

  // Login/logout helpers for other modules
  loginWithAPI(email, password) { return this.login(email, password); },
  logoutWithAPI() { return this.logout(); },
};

// ---- CSRF management ----

// Fetch the XSRF-TOKEN cookie from the /sanctum/csrf-cookie endpoint.
// Delegates directly to API.fetchXSRFToken() which hits the correct Sanctum path.
async function fetchXSRFToken() {
  return await API.fetchXSRFToken();
}

// --- UI Initialization ---

document.addEventListener('DOMContentLoaded', () => {
  // Read API base URL from meta tag
  const metaBase = document.querySelector('meta[name="api-base-url"]');
  if (metaBase) API.init(metaBase.content);

  // Hydrate the authenticated identity for the shared account control. The
  // call is best-effort and shows neutral fallbacks when no session/user data
  // is available.
  if (document.querySelector('.topbar')) {
    API.loadSessionUser();
  }

  // --- Landing page navigation toggle (small screens) ---
  const navToggle = document.querySelector('.nav-toggle');
  const navLinks = document.querySelector('[data-nav-links]');
  if (navToggle && navLinks) {
    const closeNav = () => {
      navLinks.classList.remove('open');
      navToggle.setAttribute('aria-expanded', 'false');
    };

    navToggle.addEventListener('click', (event) => {
      event.stopPropagation();
      const isOpen = navLinks.classList.toggle('open');
      navToggle.setAttribute('aria-expanded', String(isOpen));
    });

    navLinks.addEventListener('click', (event) => {
      if (event.target.tagName === 'A') {
        closeNav();
      }
    });

    document.addEventListener('click', (event) => {
      if (navLinks.classList.contains('open') && !navToggle.contains(event.target) && !navLinks.contains(event.target)) {
        closeNav();
      }
    });

    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && navLinks.classList.contains('open')) {
        closeNav();
        navToggle.focus();
      }
    });
  }

  // --- Auth modal (landing page) ---
  const authModal = document.querySelector('#auth-modal');
  const authBackdrop = document.querySelector('.modal-backdrop');
  const authClose = document.querySelector('[data-auth-close]');
  const authTabs = document.querySelector('.auth-tabs');
  let lastFocusedTrigger = null;

  // Toggle between the login and register sections
  function switchAuthMode(isRegister) {
    const loginSection = document.querySelector('[data-login-section]');
    const registerSection = document.querySelector('[data-register-section]');
    const loginTab = document.querySelector('[data-auth-tab="login"]');
    const registerTab = document.querySelector('[data-auth-tab="register"]');
    if (!loginSection || !registerSection) return;
    loginSection.style.display = isRegister ? 'none' : 'block';
    registerSection.style.display = isRegister ? 'block' : 'none';
    if (loginTab) loginTab.setAttribute('aria-selected', String(!isRegister));
    if (registerTab) registerTab.setAttribute('aria-selected', String(isRegister));

    // Focus the first interactive input in the newly active section
    const activeSection = isRegister ? registerSection : loginSection;
    const firstInput = activeSection.querySelector('input:not([type="hidden"])');
    if (firstInput && authModal && !authModal.hasAttribute('aria-hidden')) {
      firstInput.focus();
    }
  }

  // Determine effective visibility of interactive modal controls
  function isModalElementVisible(el) {
    if (!el || el.disabled || el.hidden || el.getAttribute('aria-hidden') === 'true') {
      return false;
    }
    if (el.tabIndex < 0) {
      return false;
    }
    if (typeof el.checkVisibility === 'function') {
      if (!el.checkVisibility({ checkVisibilityCSS: true })) {
        return false;
      }
    }
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') {
      return false;
    }
    // Walk ancestors up to the modal container to ensure no enclosing section is hidden
    let curr = el.parentElement;
    while (curr && curr !== authModal && curr !== document.body) {
      if (curr.hidden || curr.getAttribute('aria-hidden') === 'true') {
        return false;
      }
      const parentStyle = window.getComputedStyle(curr);
      if (parentStyle.display === 'none' || parentStyle.visibility === 'hidden' || parentStyle.visibility === 'collapse') {
        return false;
      }
      curr = curr.parentElement;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      return false;
    }
    return true;
  }

  // Query only currently visible and interactive elements inside the modal for focus trapping
  function getModalFocusableElements() {
    if (!authModal) return [];
    const elements = Array.from(authModal.querySelectorAll(
      'button:not([disabled]), [href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    ));
    return elements.filter(isModalElementVisible);
  }

  // Show/hide auth modal with focus trap and trigger restoration
  function toggleAuthModal(show, triggerElement = null) {
    if (!authModal) return;
    if (show) {
      if (triggerElement) {
        lastFocusedTrigger = triggerElement;
      } else if (document.activeElement && document.activeElement !== document.body) {
        lastFocusedTrigger = document.activeElement;
      }
      authModal.removeAttribute('aria-hidden');
      const loginSection = document.querySelector('[data-login-section]');
      const registerSection = document.querySelector('[data-register-section]');
      const isRegister = registerSection && registerSection.style.display === 'block';
      const activeSection = isRegister ? registerSection : (loginSection || authModal);
      const focusTarget = activeSection.querySelector('input:not([type="hidden"])') || authModal.querySelector('button');
      if (focusTarget) {
        focusTarget.focus();
      }
    } else {
      authModal.setAttribute('aria-hidden', 'true');
      if (lastFocusedTrigger && typeof lastFocusedTrigger.focus === 'function' && document.body.contains(lastFocusedTrigger)) {
        lastFocusedTrigger.focus();
      } else {
        const fallback = document.querySelector('.landing-nav .brand') || document.querySelector('a, button');
        if (fallback) fallback.focus();
      }
    }
  }

  // Auth trigger buttons/links
  document.querySelectorAll('[data-auth-toggle]').forEach((trigger) => {
    trigger.addEventListener('click', (event) => {
      event.preventDefault();
      const target = trigger.dataset.authToggle;
      if (target === 'register') {
        switchAuthMode(true);
        toggleAuthModal(true, trigger);
      } else if (target === 'login') {
        switchAuthMode(false);
        toggleAuthModal(true, trigger);
      } else {
        toggleAuthModal(true, trigger);
      }
    });
  });

  if (authClose) {
    authClose.addEventListener('click', () => toggleAuthModal(false));
  }

  // Close on backdrop click
  if (authBackdrop) {
    authBackdrop.addEventListener('click', (event) => {
      if (event.target === authBackdrop) {
        toggleAuthModal(false);
      }
    });
  }

  // Tab switching
  if (authTabs) {
    authTabs.addEventListener('click', (event) => {
      const tabBtn = event.target.closest('[data-auth-tab]');
      const tab = tabBtn ? tabBtn.dataset.authTab : null;
      if (tab) switchAuthMode(tab === 'register');
    });
  }

  // --- Universal Accessible Modal Manager (Focus Trap & Restoration) ---
  let lastUniversalTrigger = null;

  document.addEventListener('click', (event) => {
    const trigger = event.target.closest('button, [role="button"], a[href]');
    if (trigger && !trigger.closest('.modal-backdrop:not([hidden]), .modal:not([hidden]), [role="dialog"]:not([hidden])')) {
      lastUniversalTrigger = trigger;
    }
  }, true);

  function getActiveModalElement() {
    if (authModal && !authModal.hasAttribute('aria-hidden') && authModal.style.display !== 'none' && window.getComputedStyle(authModal).display !== 'none') {
      return authModal.querySelector('.modal') || authModal;
    }
    const backdrops = Array.from(document.querySelectorAll('.modal-backdrop, .modal-overlay, [data-modal-backdrop]'));
    for (const b of backdrops) {
      if (b.closest('#auth-modal, .auth-modal')) continue;
      if (!b.hidden && b.style.display !== 'none' && window.getComputedStyle(b).display !== 'none') {
        return b.querySelector('.modal, [role="dialog"]') || b;
      }
    }
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"]:not(.modal)'));
    for (const d of dialogs) {
      if (d.closest('#auth-modal, .auth-modal')) continue;
      if (!d.hidden && d.style.display !== 'none' && window.getComputedStyle(d).display !== 'none') {
        return d;
      }
    }
    return null;
  }

  function getModalInteractiveElements(container) {
    if (!container) return [];
    return Array.from(container.querySelectorAll(
      'button:not([disabled]):not([hidden]), [href]:not([hidden]), input:not([disabled]):not([type="hidden"]):not([hidden]), select:not([disabled]):not([hidden]), textarea:not([disabled]):not([hidden]), [tabindex]:not([tabindex="-1"]):not([disabled]):not([hidden])'
    )).filter((el) => {
      if (el.tabIndex < 0 || el.disabled) return false;
      const s = window.getComputedStyle(el);
      if (s.display === 'none' || s.visibility === 'hidden') return false;
      return el.offsetWidth > 0 || el.offsetHeight > 0 || el.getClientRects().length > 0;
    });
  }

  // Keyboard accessibility: Escape to dismiss, Tab key trapping inside any active modal
  document.addEventListener('keydown', (event) => {
    const active = getActiveModalElement();
    if (!active) return;

    if (event.key === 'Escape') {
      event.preventDefault();
      if (authModal && !authModal.hasAttribute('aria-hidden')) {
        toggleAuthModal(false);
        return;
      }
      const closeBtn = active.querySelector(
        '.modal-close, [data-modal-close], [data-close-subscription-modal], [data-close-entry-modal], [data-close-valuation-modal], [data-close-history-modal], [data-close-recurring-modal], [data-close-pay-modal], [data-close-occurrences-modal], [data-close-goal-modal], [data-close-contrib-modal], [data-close-debt-modal], [data-close-repay-modal], [data-import-close]'
      );
      if (closeBtn) {
        closeBtn.click();
      } else {
        const backdrop = active.closest('.modal-backdrop') || active;
        backdrop.hidden = true;
      }
      if (lastUniversalTrigger && typeof lastUniversalTrigger.focus === 'function' && document.body.contains(lastUniversalTrigger)) {
        setTimeout(() => lastUniversalTrigger.focus(), 40);
      }
      return;
    }

    if (event.key === 'Tab') {
      const focusable = getModalInteractiveElements(active);
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];

      if (event.shiftKey) {
        if (document.activeElement === first || !active.contains(document.activeElement)) {
          event.preventDefault();
          last.focus();
        }
      } else {
        if (document.activeElement === last || !active.contains(document.activeElement)) {
          event.preventDefault();
          first.focus();
        }
      }
    }
  });

  // Focus restoration on any modal close button click
  document.addEventListener('click', (event) => {
    const closeBtn = event.target.closest(
      '.modal-close, [data-modal-close], [data-close-subscription-modal], [data-close-entry-modal], [data-close-valuation-modal], [data-close-history-modal], [data-close-recurring-modal], [data-close-pay-modal], [data-close-occurrences-modal], [data-close-goal-modal], [data-close-contrib-modal], [data-close-debt-modal], [data-close-repay-modal], [data-import-close]'
    );
    if (closeBtn && !closeBtn.matches('[data-auth-close]')) {
      if (lastUniversalTrigger && typeof lastUniversalTrigger.focus === 'function' && document.body.contains(lastUniversalTrigger)) {
        setTimeout(() => lastUniversalTrigger.focus(), 40);
      }
    }
  });

  // Auth form submission (one handler per form: login and register)
  document.querySelectorAll('[data-auth-form]').forEach((form) => {
    const message = form.querySelector('[data-auth-message]');

    // Clear validation error when user begins editing
    form.querySelectorAll('input').forEach((input) => {
      input.addEventListener('input', () => {
        if (message && message.classList.contains('error')) {
          message.textContent = '';
          message.classList.remove('error');
        }
      });
    });

    form.addEventListener('submit', async (event) => {
      // Authentication pages (login/signup/forgot-password) load their own auth.js,
      // which marks their form with data-auth-bound and owns the submission there.
      // Skipping it here prevents duplicate API requests per submit.
      if (form.dataset.authBound === '1') return;
      event.preventDefault();
      if (message) {
        message.textContent = '';
        message.classList.remove('error', 'success');
      }

      const isRegistration = form.querySelector('input[name="name"]') !== null;
      const nameInput = isRegistration ? form.querySelector('input[name="name"]') : null;
      const emailInput = form.querySelector('input[type="email"]');
      const passwordInput = form.querySelector('input[type="password"]');
      const name = nameInput ? nameInput.value.trim() : undefined;
      const email = emailInput ? emailInput.value.trim() : '';
      const password = passwordInput ? passwordInput.value : '';

      // Differentiate missing required fields from format validation
      if (!email || !password || (isRegistration && !name)) {
        if (message) {
          message.textContent = 'Please complete all required fields.';
          message.classList.add('error');
        }
        return;
      }

      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(email)) {
        if (message) {
          message.textContent = 'Please enter a valid email address.';
          message.classList.add('error');
        }
        return;
      }

      // Validate registration: password length & password confirmation match
      if (isRegistration) {
        if (password.length < 8) {
          if (message) {
            message.textContent = 'Password must be at least 8 characters.';
            message.classList.add('error');
          }
          return;
        }

        const pwConfirm = form.querySelector('input[name="password_confirmation"]');
        if (pwConfirm && pwConfirm.value !== password) {
          if (message) {
            message.textContent = 'Passwords do not match.';
            message.classList.add('error');
          }
          return;
        }
      }

      // Show loading on button
      const submitBtn = form.querySelector('button[type="submit"]');
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = isRegistration ? 'Creating...' : 'Logging in...';
      }

      let result;
      try {
        result = isRegistration
          ? await window.auth.register(name, email, password)
          : await window.auth.login(email, password);
      } catch (err) {
        const rawMsg = String(err && err.message ? err.message : '');
        let cleanMsg = 'Unable to reach the server. Please check your network connection or try again later.';
        if (!/failed to fetch|network|load failed/i.test(rawMsg) && rawMsg) {
          cleanMsg = rawMsg;
        }
        result = { success: false, message: cleanMsg };
      }

      // Re-enable button
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = isRegistration ? 'Create account' : 'Log in';
      }

      if (result.success) {
        if (message) {
          message.classList.add('success');
          message.textContent = result.message || 'Success!';
        }
        API.setUser(result.user);
        toggleAuthModal(false);
        if (isRegistration) setTimeout(() => switchAuthMode(false), 1200);
        const redirect = form.dataset.redirect;
        if (redirect) {
          setTimeout(() => {
            window.location.href = redirect;
          }, 900);
        }
      } else if (message) {
        message.classList.add('error');
        message.textContent = result.message || 'Invalid email or password.';
      }
    });
  });

  // Password toggle functionality
  document.querySelectorAll('[data-toggle-password]').forEach((toggle) => {
    toggle.addEventListener('click', () => {
      const input = toggle.parentElement.querySelector('input');
      if (!input) return;
      const isHidden = input.type === 'password';
      input.type = isHidden ? 'text' : 'password';
      toggle.textContent = isHidden ? 'Hide' : 'Show';
      toggle.setAttribute('aria-label', isHidden ? 'Hide password' : 'Show password');
    });
  });

  // Deep links: index.html#login / #register open the auth modal directly.
  if (authModal) {
    const hash = (window.location.hash || '').toLowerCase();
    if (hash === '#login' || hash === '#register') {
      switchAuthMode(hash === '#register');
      toggleAuthModal(true);
    }
  }

  // --- Dashboard stats refresh (landing + any page with the hooks) ---
  const refreshButton = document.querySelector('[data-refresh-stats]');
  if (refreshButton) {
    refreshButton.addEventListener('click', () => {
      refreshStats();
    });
  }
  if (API.isAuthenticated()) {
    refreshStats();
  }

  // Note: CSRF cookies are initialized lazily before state-changing mutations
  // (POST, PUT, DELETE) via ensureCsrfToken(), avoiding unneeded network calls
  // and spurious edge challenges during initial page load.
});

// Refresh any inline stat panels (safe no-op when the hooks are absent).
async function refreshStats() {
  try {
    const { data: budgetStatus, status } = await window.SpendSenseAPI.get('/analytics/budget-status');

    const budgetUsed = document.querySelector('[data-budget-used]');
    const budgetLimit = document.querySelector('[data-budget-limit]');
    if (budgetUsed && budgetLimit && status === 200 && budgetStatus.data) {
      const budgets = budgetStatus.data.budgets || [];
      if (budgets.length > 0) {
        budgetUsed.textContent = window.SpendSenseAPI.formatMoney(budgets[0].spent_amount || 0);
        budgetLimit.textContent = window.SpendSenseAPI.formatMoney(budgets[0].limit_amount || 0);
      }
    }
  } catch (e) {
    // These panels are optional; page-specific scripts handle their own errors.
  }
}

// --- Shared UI helpers (loading / empty / error states, toasts) ---
window.SpendSenseUI = {
  formatMoney(value, options) {
    return window.SpendSenseSettings.formatMoney(value, options);
  },

  formatDate(value) {
    return window.SpendSenseSettings.formatDate(value);
  },

  // renderState(container, 'loading' | 'empty' | 'error', { message, retry })
  renderState(container, type, options = {}) {
    if (!container) return;
    const state = document.createElement('div');
    state.className = `state ${type}`;

    const icons = {
      loading: '<span class="spinner" aria-hidden="true"></span>',
      empty:
        '<span class="state-ico"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 8l3-4h12l3 4v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M3 8h18"/><path d="M9 12h6"/></svg></span>',
      error:
        '<span class="state-ico"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 8v5"/><path d="M12 16.5v.01"/></svg></span>',
    };

    state.innerHTML = icons[type] || icons.empty;
    const text = document.createElement('p');
    text.textContent =
      options.message ||
      (type === 'loading' ? 'Loading…' : type === 'error' ? 'Could not load data.' : 'Nothing here yet.');
    state.appendChild(text);

    if (type === 'error' && typeof options.retry === 'function') {
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'btn secondary sm';
      retryBtn.textContent = 'Try again';
      retryBtn.addEventListener('click', options.retry);
      state.appendChild(retryBtn);
    }

    container.replaceChildren(state);
    return state;
  },

  showToast(message, type = 'info') {
    let stack = document.querySelector('.toast-stack');
    if (!stack) {
      stack = document.createElement('div');
      stack.className = 'toast-stack';
      document.body.appendChild(stack);
    }
    const toast = document.createElement('div');
    toast.className = `toast ${type}`;
    toast.textContent = message;
    stack.appendChild(toast);
    setTimeout(() => {
      toast.remove();
      if (!stack.childElementCount) stack.remove();
    }, 3200);
  },

  getFocusableElements(container) {
    if (!container) return [];
    return Array.from(container.querySelectorAll(
      'button:not([disabled]):not([hidden]), [href]:not([hidden]), input:not([disabled]):not([type="hidden"]):not([hidden]), select:not([disabled]):not([hidden]), textarea:not([disabled]):not([hidden]), [tabindex]:not([tabindex="-1"]):not([disabled]):not([hidden])'
    )).filter((el) => {
      if (el.tabIndex < 0 || el.disabled) return false;
      const s = typeof window !== 'undefined' && window.getComputedStyle ? window.getComputedStyle(el) : el.style;
      if (s && (s.display === 'none' || s.visibility === 'hidden')) return false;
      return true;
    });
  },

  trapFocus(container, event) {
    if (!container || !event || event.key !== 'Tab') return;
    const focusable = this.getFocusableElements(container);
    if (!focusable.length) {
      event.preventDefault();
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];

    if (event.shiftKey) {
      if (document.activeElement === first || !container.contains(document.activeElement)) {
        event.preventDefault();
        last.focus();
      }
    } else {
      if (document.activeElement === last || !container.contains(document.activeElement)) {
        event.preventDefault();
        first.focus();
      }
    }
  },
};

// Export for use by other modules
window.SpendSenseAPI = API;
window.auth = {
  login: API.login.bind(API),
  logout: API.logout.bind(API),
  register: API.register.bind(API),
  isAuthenticated: API.isAuthenticated.bind(API),
  getUser: API.getUser.bind(API),
};
window.refreshStats = refreshStats;

// Prevent interaction on disabled sidebar links
document.addEventListener('click', (event) => {
  const disabledLink = event.target.closest('.sidebar-link.is-disabled');
  if (disabledLink) {
    event.preventDefault();
    event.stopPropagation();
  }
});

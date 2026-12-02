'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function hashStr(input) {
  return crypto.createHash('sha256').update(String(input || ''), 'utf8').digest('hex');
}

function shortId(input) {
  return hashStr(input).slice(0, 8);
}

class GatewayLimiter {
  constructor(cfg) {
    this.cfg = cfg;
    this.tokens = new Set();
    this.rateWindows = new Map(); // tokenHash -> number[]
    this.registerDays = new Map(); // `${day}:${ipHash}` -> count
    this.budgetDay = todayUtc();
    this.budgetSpentUsd = 0;
    this.runtimePaused = false;
    this.maxTokens = Math.max(100, Number(cfg.maxTokens || 50_000));
    this._saveTimer = null;
    this._pruneTimer = setInterval(() => this._pruneRateWindows(), 60_000);
    this._pruneTimer.unref?.();
    this._loadTokens();
  }

  _pruneRateWindows() {
    const cutoff = Date.now() - 60_000;
    for (const [key, list] of this.rateWindows.entries()) {
      const fresh = list.filter((ts) => ts > cutoff);
      if (fresh.length === 0) {
        this.rateWindows.delete(key);
      } else if (fresh.length !== list.length) {
        this.rateWindows.set(key, fresh);
      }
    }
  }

  close() {
    if (this._pruneTimer) {
      clearInterval(this._pruneTimer);
      this._pruneTimer = null;
    }
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
      this._flushTokens();
    }
  }

  _loadTokens() {
    try {
      if (!fs.existsSync(this.cfg.tokensFile)) return;
      const parsed = JSON.parse(fs.readFileSync(this.cfg.tokensFile, 'utf8'));
      if (Array.isArray(parsed)) {
        for (const h of parsed) {
          if (typeof h === 'string' && h.length === 64) {
            this.tokens.add(h);
            if (this.tokens.size >= this.maxTokens) break;
          }
        }
      }
    } catch {
      // ignore corrupted token snapshot
    }
  }

  _flushTokens() {
    try {
      fs.mkdirSync(path.dirname(this.cfg.tokensFile), { recursive: true });
      const tmp = `${this.cfg.tokensFile}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify([...this.tokens], null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.cfg.tokensFile);
    } catch {
      // ignore write failures in ephemeral test runs
    }
  }

  _saveTokens() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this._flushTokens();
    }, 100);
    this._saveTimer.unref?.();
  }

  _rotateBudgetIfNewDay() {
    const today = todayUtc();
    if (this.budgetDay !== today) {
      this.budgetDay = today;
      this.budgetSpentUsd = 0;
      this.registerDays.clear();
    }
  }

  checkCloudAvailable() {
    this._rotateBudgetIfNewDay();
    if (this.runtimePaused) return { available: false, reason: 'paused_by_admin' };
    if (this.cfg.killSwitch) return { available: false, reason: 'kill_switch' };
    if (!this.cfg.dsApiKey) return { available: false, reason: 'upstream_not_configured' };
    if (this.budgetSpentUsd >= this.cfg.dailyBudgetUsd) {
      return { available: false, reason: 'daily_budget_exhausted' };
    }
    return { available: true, reason: 'ok' };
  }

  setCloudPaused(paused) {
    this.runtimePaused = Boolean(paused);
  }

  resetRuntime(nextCfg) {
    this.cfg = nextCfg;
    this.rateWindows.clear();
    this.runtimePaused = false;
    this._rotateBudgetIfNewDay();
  }

  recordSpend(promptTokens = 0, completionTokens = 0) {
    this._rotateBudgetIfNewDay();
    // Conservative DeepSeek-V3 pricing estimate per 1M tokens
    const usd = (promptTokens * 0.28 + completionTokens * 0.42) / 1_000_000;
    this.budgetSpentUsd += usd;
  }

  registerToken(clientIp, inviteCode = '') {
    this._rotateBudgetIfNewDay();
    if (this.cfg.inviteCode && inviteCode !== this.cfg.inviteCode) {
      return { ok: false, status: 403, error: 'invalid_invite_code' };
    }
    const dayKey = `${this.budgetDay}:${shortId(clientIp)}`;
    const count = this.registerDays.get(dayKey) || 0;
    if (count >= this.cfg.registerPerIpDay) {
      return { ok: false, status: 429, error: 'register_rate_limited' };
    }
    this.registerDays.set(dayKey, count + 1);

    const rawToken = `sbx_${crypto.randomBytes(24).toString('hex')}`;
    const tokenHash = hashStr(rawToken);
    if (this.tokens.size >= this.maxTokens) {
      const oldest = this.tokens.values().next().value;
      if (oldest !== undefined) this.tokens.delete(oldest);
    }
    this.tokens.add(tokenHash);
    this._saveTokens();

    return { ok: true, token: rawToken, clientId: tokenHash.slice(0, 8) };
  }

  authenticate(authHeader) {
    if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
      return { ok: false, status: 401, error: 'missing_bearer_token' };
    }
    const raw = authHeader.slice(7).trim();
    if (!raw) return { ok: false, status: 401, error: 'empty_bearer_token' };
    const tokenHash = hashStr(raw);
    if (!this.tokens.has(tokenHash)) {
      return { ok: false, status: 401, error: 'invalid_token' };
    }

    const now = Date.now();
    const cutoff = now - 60_000;
    const prev = this.rateWindows.get(tokenHash) || [];
    const recent = prev.filter((ts) => ts > cutoff);
    if (recent.length >= this.cfg.rateLimitPerMin) {
      this.rateWindows.set(tokenHash, recent);
      return { ok: false, status: 429, error: 'rate_limit_exceeded' };
    }
    recent.push(now);
    this.rateWindows.set(tokenHash, recent);
    return { ok: true, clientId: tokenHash.slice(0, 8) };
  }
}

function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

module.exports = { GatewayLimiter, hashStr, shortId, todayUtc };

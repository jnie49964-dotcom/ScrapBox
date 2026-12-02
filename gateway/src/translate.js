'use strict';

const LANG_LABEL = {
  'zh-CN': 'Simplified Chinese',
  en: 'concise, natural English gamer callouts',
  ru: 'natural Russian gamer callouts',
  ja: 'natural Japanese gamer callouts',
  ko: 'natural Korean gamer callouts',
};

const STYLE_PROMPTS = {
  tactical: 'Use concise tactical Rust game callouts: punchy, direct, and easy to read mid-fight.',
  casual: 'Use natural, relaxed conversational gamer chat tone among teammates.',
  literal: 'Provide a faithful, direct translation preserving the original phrasing and details.',
  polite: 'Use a friendly, diplomatic, and polite tone suitable for trading, alliances, or asking for help.',
};

function detectSourceLang(text) {
  const s = String(text || '');
  if (/[\u4e00-\u9fff]/.test(s)) return 'zh';
  if (/[\u0400-\u04ff]/.test(s)) return 'ru';
  if (/[a-zA-Z]/.test(s)) return 'en';
  return 'auto';
}

function extractProtectedEntities(text) {
  const matches = String(text || '').match(/\b[A-Z]\d{1,2}\b|\b\d+(?:k|m|x)?\b|https?:\/\/\S+/gi) || [];
  return Array.from(new Set(matches)).slice(0, 6);
}

function normalizeGlossary(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const src = String(item.src || '').replace(/[\r\n"]+/g, ' ').trim().slice(0, 24);
    const dst = String(item.dst || '').replace(/[\r\n"]+/g, ' ').trim().slice(0, 24);
    if (!src || !dst) continue;
    out.push({ src, dst });
    if (out.length >= 12) break;
  }
  return out;
}

function buildSystemPrompt(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const style = STYLE_PROMPTS[opts.style] ? opts.style : 'tactical';
  const rustSlang = opts.rustSlang !== false;
  const preserveEntities = opts.preserveEntities !== false;
  const concise = opts.concise !== false;
  const glossary = normalizeGlossary(opts.customGlossary);

  const lines = [
    'You are a translator for Rust (survival game) player chat.',
    STYLE_PROMPTS[style],
    concise
      ? 'Keep the output short and on a single clean line for fast in-game reading.'
      : 'Translate naturally without forcing brevity if extra clarity helps.',
    'Rules:',
    '- Output ONLY the final translation. No quotes, no explanations, no prefix.',
    '- If the input is pure symbols, emoji shortcodes, numbers, or unreadable noise, return it unchanged and NEVER copy or invent text from recent context.',
  ];

  if (preserveEntities) {
    lines.push('- Preserve grid coordinates (e.g. M14, AC12), numbers, URLs, placeholders ([#1]), and player names verbatim.');
    if (Array.isArray(opts.protectedPlayers)) {
      const players = opts.protectedPlayers
        .map((p) => String(p || '').replace(/[\r\n"]+/g, ' ').trim().slice(0, 32))
        .filter(Boolean)
        .slice(0, 8);
      if (players.length > 0) {
        lines.push(`- Keep active teammate names verbatim: ${players.join(', ')}.`);
      }
    }
  }
  if (rustSlang) {
    lines.push('- Keep accurate Rust game terminology (raid=抄家/炸家, TC=领地柜, Dome=大铁球, Arctic=极地, Ferry Terminal=轮渡码头, Abandoned Military Base=废弃军事基地, Giant Excavator=巨挖, compound=大墙外院(never 前哨站), Outpost=前哨站, foundy wipe=连地基拆平(never 擦图/清档), bed=床(never 睡袋), bag=睡袋, F1=按F1自杀回城(not grenade), incendiary=燃烧火箭弹, hemp=亚麻, dc=Discord, depo=存物资, upkeep=维护费, oil=油井, HV=高速火箭, grub=老六, juiced=肥, FOB=前线基地).');
    lines.push('- Correct common player typos (whit=with, halfd=half, juest=just, alied=allied, builidng=building, unkeep=upkeep, attasck/atack=attack heli).');
  }
  for (const { src, dst } of glossary) {
    lines.push(`- Always translate "${src}" as "${dst}".`);
  }
  if (Array.isArray(opts.context)) {
    const ctx = opts.context
      .slice(-2)
      .map((s) => String(s || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 80))
      .filter(Boolean);
    if (ctx.length > 0) {
      lines.push(`- Read-only recent chat context (ONLY for disambiguation; NEVER copy or repeat anything from it): ${ctx.join(' | ')}`);
    }
  }
  return lines.join('\n');
}

async function translateCloud({ text, targetLang = 'zh-CN', options = {} }, cfg, limiter) {
  const clean = String(text || '').trim();
  if (!clean) {
    return { ok: false, status: 400, error: 'empty_text' };
  }
  if (clean.length > 1000) {
    return { ok: false, status: 400, error: 'text_too_long' };
  }
  const normalizedTargetLang = String(targetLang || '').trim();
  if (!Object.prototype.hasOwnProperty.call(LANG_LABEL, normalizedTargetLang)) {
    return { ok: false, status: 400, error: 'unsupported_target_lang' };
  }
  const cloud = limiter.checkCloudAvailable();
  if (!cloud.available) {
    return { ok: false, status: 503, error: cloud.reason };
  }

  const opts = options && typeof options === 'object' ? options : {};
  const preserveEntities = opts.preserveEntities !== false;
  const rawTemp = Number(opts.temperature);
  const temperature = Number.isFinite(rawTemp) ? Math.min(0.7, Math.max(0.0, rawTemp)) : 0.1;

  const targetName = LANG_LABEL[normalizedTargetLang];
  const endpoint = `${cfg.dsBaseUrl}/chat/completions`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  const t0 = Date.now();

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      signal: ctrl.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.dsApiKey}`,
      },
      body: JSON.stringify({
        model: cfg.dsModel,
        temperature,
        max_tokens: 240,
        messages: [
          { role: 'system', content: buildSystemPrompt(opts) },
          { role: 'user', content: `Target: ${targetName}\nText: ${clean}` },
        ],
      }),
    });
    const latencyMs = Date.now() - t0;
    if (!res.ok) {
      return { ok: false, status: 502, error: `upstream_http_${res.status}` };
    }
    const parsed = await res.json();
    const usage = parsed.usage || {};
    limiter.recordSpend(Number(usage.prompt_tokens || 0), Number(usage.completion_tokens || 0));
    const translated = parsed.choices?.[0]?.message?.content?.trim() || '';
    if (!translated) {
      return { ok: false, status: 502, error: 'upstream_empty_output' };
    }
    return {
      ok: true,
      status: 200,
      data: {
        ok: true,
        sourceText: clean,
        translatedText: translated,
        sourceLang: detectSourceLang(clean),
        targetLang: normalizedTargetLang,
        route: 'cloud',
        latencyMs,
        pCloud: 1,
        fallbackUsed: false,
        protectedEntities: preserveEntities ? extractProtectedEntities(clean) : [],
      },
      usage,
    };
  } catch (err) {
    const isAbort = err?.name === 'AbortError';
    return {
      ok: false,
      status: isAbort ? 504 : 502,
      error: isAbort ? 'upstream_timeout' : 'upstream_error',
    };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { translateCloud, buildSystemPrompt, detectSourceLang, extractProtectedEntities };

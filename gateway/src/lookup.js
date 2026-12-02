'use strict';

class LruCache {
  constructor(max = 500, ttlMs = 10 * 60_000) {
    this.max = max;
    this.ttlMs = ttlMs;
    this.map = new Map();
  }

  get(key) {
    const entry = this.map.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.map.delete(key);
      return null;
    }
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  set(key, value) {
    if (this.map.has(key)) {
      this.map.delete(key);
    }
    this.map.set(key, { value, expiresAt: Date.now() + this.ttlMs });
    while (this.map.size > this.max) {
      const oldest = this.map.keys().next().value;
      this.map.delete(oldest);
    }
  }
}

const playerCache = new LruCache(500, 10 * 60_000);
const serverCache = new LruCache(300, 3 * 60_000);

function extractXmlTag(xml, tag) {
  const re = new RegExp(`<${tag}>(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([^<]*))</${tag}>`, 'i');
  const m = re.exec(xml);
  return (m?.[1] ?? m?.[2] ?? '').trim();
}

const MAX_UPSTREAM_BODY_BYTES = 4 * 1024 * 1024;

function isTimeoutError(err) {
  return err?.name === 'TimeoutError' || err?.name === 'AbortError' || err?.code === 'ABORT_ERR';
}

async function fetchWithTimeout(url, opts = {}, timeoutMs = 5500) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;
  return fetch(url, { ...opts, signal });
}

async function readResponseTextLimited(res, maxBytes = MAX_UPSTREAM_BODY_BYTES) {
  const contentLength = Number(res.headers?.get?.('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error('upstream_body_too_large');
  }
  if (!res.body || typeof res.body.getReader !== 'function') {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error('upstream_body_too_large');
    }
    return text;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error('upstream_body_too_large');
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock?.();
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readResponseJsonLimited(res, maxBytes = MAX_UPSTREAM_BODY_BYTES) {
  const text = await readResponseTextLimited(res, maxBytes);
  return JSON.parse(text);
}

async function fetchSteamXmlProfile(rawQuery) {
  const q = String(rawQuery || '').trim();
  const idMatch = q.match(/(?:steamcommunity\.com\/profiles\/|^)(7656\d{13})(?:[/?#]|$)/i);
  const vanityMatch = q.match(/steamcommunity\.com\/id\/([\w-]+)/i);

  let profileBase = '';
  if (idMatch) profileBase = `https://steamcommunity.com/profiles/${idMatch[1]}`;
  else if (vanityMatch) profileBase = `https://steamcommunity.com/id/${vanityMatch[1]}`;
  else return null;

  const res = await fetchWithTimeout(`${profileBase}/?xml=1`, {
    headers: { 'User-Agent': 'ScrapBox-Gateway/0.3' },
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw Object.assign(new Error(`steam_xml_http_${res.status}`), { upstreamStatus: res.status });
  }
  const xml = await readResponseTextLimited(res);
  const steamId = extractXmlTag(xml, 'steamID64');
  const name = extractXmlTag(xml, 'steamID');
  if (!steamId || !name) return null;

  const onlineRaw = extractXmlTag(xml, 'onlineState').toLowerCase();
  const status = onlineRaw === 'in-game' ? 'in_game' : onlineRaw === 'online' ? 'online' : 'offline';
  const privacyState = extractXmlTag(xml, 'privacyState').toLowerCase();
  const profilePrivate = privacyState !== 'public';
  const avatarUrl =
    extractXmlTag(xml, 'avatarFull') ||
    extractXmlTag(xml, 'avatarMedium') ||
    extractXmlTag(xml, 'avatarIcon');
  const vacBans = Number(extractXmlTag(xml, 'vacBanned') || '0') || 0;
  const tradeBanState = extractXmlTag(xml, 'tradeBanState');
  const isLimitedAccount = extractXmlTag(xml, 'isLimitedAccount') === '1';
  const location = extractXmlTag(xml, 'location') || undefined;
  const memberSince = extractXmlTag(xml, 'memberSince');
  let accountCreated;
  if (memberSince) {
    const d = new Date(memberSince);
    if (!Number.isNaN(d.getTime())) accountCreated = d.toISOString().slice(0, 10);
  }
  const h2w = Number.parseFloat(extractXmlTag(xml, 'hoursPlayed2Wk') || '');
  const hoursLast2Weeks = Number.isFinite(h2w) ? h2w : undefined;

  let hoursPlayed;
  if (!profilePrivate) {
    try {
      const gRes = await fetchWithTimeout(`https://steamcommunity.com/profiles/${steamId}/games/?tab=all&xml=1`, {
        headers: { 'User-Agent': 'ScrapBox-Gateway/0.2' },
      });
      if (gRes.ok) {
        const gXml = await readResponseTextLimited(gRes);
        const rustBlock = /<appID>\s*252490\s*<\/appID>[\s\S]*?<\/game>/i.exec(gXml);
        if (rustBlock) {
          const hrs = Number.parseFloat(extractXmlTag(rustBlock[0], 'hoursOnRecord').replace(/,/g, ''));
          if (Number.isFinite(hrs)) hoursPlayed = Math.round(hrs);
        }
      }
    } catch {
      // optional games list
    }
  }

  return {
    steamId,
    name,
    avatarTag: name.slice(0, 2).toUpperCase(),
    avatarUrl: avatarUrl || undefined,
    profileUrl: `https://steamcommunity.com/profiles/${steamId}`,
    status,
    lastSeen: extractXmlTag(xml, 'stateMessage') || (status === 'offline' ? '离线' : '在线'),
    profilePrivate,
    vacBans,
    tradeBanState: tradeBanState && tradeBanState !== 'None' ? tradeBanState : undefined,
    isLimitedAccount,
    location,
    accountCreated,
    hoursLast2Weeks,
    hoursPlayed: hoursPlayed ?? 0,
    statsUnavailable: hoursPlayed === undefined,
  };
}

function formatLastLogoff(unixSec) {
  const ts = Number(unixSec || 0);
  if (!Number.isFinite(ts) || ts <= 0) return null;
  const diff = Math.max(0, Math.floor(Date.now() / 1000 - ts));
  if (diff < 3600) return `${Math.max(1, Math.floor(diff / 60))} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  if (diff < 86400 * 30) return `${Math.floor(diff / 86400)} 天前`;
  return new Date(ts * 1000).toISOString().slice(0, 10);
}

async function enrichWithSteamWebApi(base, key) {
  if (!key || !base?.steamId) return base;
  const id = encodeURIComponent(base.steamId);
  const k = encodeURIComponent(key);

  const [sumRes, banRes, recRes, statRes] = await Promise.allSettled([
    fetchWithTimeout(`https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v2/?key=${k}&steamids=${id}`),
    fetchWithTimeout(`https://api.steampowered.com/ISteamUser/GetPlayerBans/v1/?key=${k}&steamids=${id}`),
    fetchWithTimeout(`https://api.steampowered.com/IPlayerService/GetRecentlyPlayedGames/v1/?key=${k}&steamid=${id}`),
    fetchWithTimeout(`https://api.steampowered.com/ISteamUserStats/GetUserStatsForGame/v2/?appid=252490&key=${k}&steamid=${id}`),
  ]);

  const out = { ...base };

  if (sumRes.status === 'fulfilled' && sumRes.value.ok) {
    const j = await readResponseJsonLimited(sumRes.value).catch(() => null);
    const p = j?.response?.players?.[0];
    if (p) {
      out.name = p.personaname || out.name;
      out.avatarUrl = p.avatarfull || out.avatarUrl;
      out.countryCode = p.loccountrycode || out.countryCode;
      if (p.timecreated) out.accountCreated = new Date(p.timecreated * 1000).toISOString().slice(0, 10);
      out.status = p.gameid === '252490' ? 'in_game' : p.personastate > 0 ? 'online' : 'offline';
      out.currentServer = p.gameserverip || out.currentServer;
      out.profilePrivate = p.communityvisibilitystate !== 3;
      if (out.status === 'offline') {
        const logoff = formatLastLogoff(p.lastlogoff);
        if (logoff) out.lastSeen = logoff;
        else if (/^offline$/i.test(String(out.lastSeen || '').trim())) out.lastSeen = '离线';
      } else if (out.status === 'in_game') {
        out.lastSeen = '正在游戏';
      } else {
        out.lastSeen = '当前在线';
      }
    }
  }

  if (banRes.status === 'fulfilled' && banRes.value.ok) {
    const j = await readResponseJsonLimited(banRes.value).catch(() => null);
    const b = j?.players?.[0];
    if (b) {
      out.vacBans = Number(b.NumberOfVACBans || 0);
      out.gameBans = Number(b.NumberOfGameBans || 0);
      out.daysSinceLastBan = (out.vacBans + out.gameBans) > 0 ? Number(b.DaysSinceLastBan || 0) : null;
    }
  }

  if (recRes.status === 'fulfilled' && recRes.value.ok) {
    const j = await readResponseJsonLimited(recRes.value).catch(() => null);
    const rust = j?.response?.games?.find((g) => g.appid === 252490);
    if (rust && typeof rust.playtime_2weeks === 'number') {
      out.hoursLast2Weeks = Math.round((rust.playtime_2weeks / 60) * 10) / 10;
    }
    if (rust && typeof rust.playtime_forever === 'number') {
      out.hoursPlayed = Math.round(rust.playtime_forever / 60);
    }
  }

  if (statRes.status === 'fulfilled' && statRes.value.ok) {
    const j = await readResponseJsonLimited(statRes.value).catch(() => null);
    const list = j?.playerstats?.stats;
    if (Array.isArray(list)) {
      const m = new Map(list.map((s) => [s.name, Number(s.value || 0)]));
      const kills = m.get('kill_player') || 0;
      const deaths = m.get('deaths') || 0;
      const headshots = m.get('headshot') || 0;
      const bulletsFired = m.get('bullet_fired') || 0;
      const bulletsHitPlayer = m.get('bullet_hit_player') || 0;
      const bulletsHitEntity = m.get('bullet_hit_entity') || 0;
      const bulletsHitBuilding = m.get('bullet_hit_building') || 0;
      const arrowsFired = m.get('arrow_fired') || m.get('arrows_shot') || 0;
      const arrowsHitPlayer = m.get('arrow_hit_player') || 0;
      const shotgunFired = m.get('shotgun_fired') || 0;
      const shotgunHitPlayer = m.get('shotgun_hit_player') || 0;
      const totalPlayerHits = bulletsHitPlayer + arrowsHitPlayer + shotgunHitPlayer;
      const overallAccuracyPct = bulletsFired > 0
        ? Math.min(100, Math.round(((bulletsHitPlayer + bulletsHitEntity) / bulletsFired) * 1000) / 10)
        : undefined;

      out.kills = kills;
      out.deaths = deaths;
      out.kdRatio = deaths > 0 ? Math.round((kills / deaths) * 100) / 100 : kills;
      out.headshotPct = totalPlayerHits > 0
        ? Math.min(100, Math.round((headshots / totalPlayerHits) * 1000) / 10)
        : 0;
      out.accuracyPct = bulletsFired > 0
        ? Math.min(100, Math.round((bulletsHitPlayer / bulletsFired) * 1000) / 10)
        : undefined;
      out.rocketsFired = m.get('rocket_fired') ?? undefined;
      out.c4Thrown = m.has('c4_thrown') ? m.get('c4_thrown') : undefined;
      out.revives = m.get('wounded_assisted') ?? undefined;
      out.suicides = m.get('death_suicide') ?? undefined;
      out.gather = {
        wood: m.get('harvested_wood') || m.get('harvest.wood') || 0,
        stone: m.get('harvested_stones') || m.get('harvest.stones') || 0,
        metal: m.get('acquired_metal.ore') || m.get('harvested_metal_ore') || m.get('harvest.metal_ore') || 0,
        sulfur: m.get('harvested_sulfur_ore') || m.get('harvest.sulfur_ore') || 0,
        scrap: m.get('acquired_scrap') || 0,
        lowGradeFuel: m.get('acquired_lowgradefuel') || 0,
        cloth: m.get('harvested_cloth') || m.get('harvest.cloth') || 0,
        leather: m.get('harvested_leather') || 0,
      };
      out.rustStats = {
        achievementsCount: Array.isArray(j.playerstats?.achievements) ? j.playerstats.achievements.length : 0,
        combat: {
          headshots,
          bulletsFired,
          bulletsHitPlayer,
          bulletsHitEntity,
          bulletsHitBuilding,
          overallAccuracyPct,
          arrowsFired,
          arrowsHitPlayer,
          shotgunFired,
          shotgunHitPlayer,
          meleeStrikes: m.get('melee_strikes') || 0,
          meleeThrown: m.get('melee_thrown') || 0,
          grenadesThrown: m.get('grenades_thrown') || 0,
          rocketsFired: m.get('rocket_fired') || 0,
          scientistsKilled: m.get('kill_scientist') || 0,
          wounded: m.get('wounded') || 0,
          woundedAssisted: m.get('wounded_assisted') || 0,
          woundedHealed: m.get('wounded_healed') || 0,
        },
        deaths: {
          total: deaths,
          suicide: m.get('death_suicide') || 0,
          fall: m.get('death_fall') || 0,
          selfInflicted: m.get('death_selfinflicted') || 0,
          entity: m.get('death_entity') || 0,
          bear: m.get('death_bear') || 0,
          wolf: m.get('death_wolf') || 0,
        },
        building: {
          placedBlocks: m.get('placed_blocks') || 0,
          upgradedBlocks: m.get('upgraded_blocks') || 0,
          wiresConnected: m.get('wires_connected') || 0,
          pipesConnected: m.get('pipes_connected') || 0,
          hosesConnected: m.get('hoses_connected') || 0,
          alarmsWired: m.get('tincanalarms_wired') || 0,
          blueprintsStudied: m.get('blueprint_studied') || 0,
          cupboardOpened: m.get('CUPBOARD_OPENED') || 0,
          inventoryOpened: m.get('INVENTORY_OPENED') || 0,
          craftingOpened: m.get('CRAFTING_OPENED') || 0,
          mapOpened: m.get('MAP_OPENED') || 0,
          itemDropped: m.get('item_drop') || 0,
        },
        farming: {
          treeHits: m.get('TREE_HIT') || 0,
          oreHits: m.get('ORE_HIT') || 0,
          barrelsDestroyed: m.get('destroyed_barrels') || 0,
          recycledCans: m.get('recycled_cans') || 0,
          foodPickedUp: m.get('pickup_category_food') || 0,
        },
        hunting: {
          bear: m.get('kill_bear') || 0,
          boar: m.get('kill_boar') || 0,
          wolf: m.get('kill_wolf') || 0,
          stag: m.get('kill_stag') || 0,
          chicken: m.get('kill_chicken') || 0,
        },
        exploration: {
          horseDistanceKm: Math.round(m.get('horse_distance_ridden_km') || 0),
          horseMounted: m.get('horse_mounted_count') || 0,
          cargoshipVisits: m.get('cargoship_bridge_visits') || 0,
          helipadLandings: m.get('helipad_landings') || 0,
          lootMainland: m.get('STAT_LOOT_MAINLAND') || 0,
          lootDeepsea: m.get('STAT_LOOT_DEEPSEA') || 0,
          deepseaWaterKm: Math.round(((m.get('distance_in_water_deepsea') || 0) / 1000) * 10) / 10,
          mainlandWaterKm: Math.round(((m.get('distance_in_water_mainland') || 0) / 1000) * 10) / 10,
          roadDurationSec: Math.round(m.get('topology_road_duration') || 0),
          coldSec: Math.round(m.get('cold_exposure_duration') || 0),
          hotSec: Math.round(m.get('hot_exposure_duration') || 0),
          comfortSec: Math.round(m.get('comfort_duration') || 0),
          radiationSec: Math.round(m.get('radiation_exposure_duration') || 0),
          speakingSec: Math.round(m.get('seconds_speaking') || 0),
          instrumentNotes: m.get('InstrumentNotesPlayed') || 0,
          caloriesConsumed: Math.round(m.get('calories_consumed') || 0),
          waterConsumed: Math.round(m.get('water_consumed') || 0),
        },
        rawStats: list
          .map((s) => ({ key: String(s.name), value: Number(s.value || 0) }))
          .sort((a, b) => a.key.localeCompare(b.key)),
      };
      out.statsUnavailable = false;
    }
  }

  return out;
}

async function lookupPlayer(query, cfg) {
  const q = String(query || '').trim();
  if (!q) return { ok: false, status: 400, error: 'missing_query' };

  const cacheKey = q.toLowerCase();
  const cached = playerCache.get(cacheKey);
  if (cached) return { ok: true, status: 200, data: cached };

  let resolved = q;
  // Support bare vanity name resolution when Steam Web API key is present
  if (!/7656\d{13}/.test(q) && !/steamcommunity\.com\//i.test(q) && cfg.steamWebApiKey) {
    try {
      const vr = await fetchWithTimeout(
        `https://api.steampowered.com/ISteamUser/ResolveVanityURL/v1/?key=${encodeURIComponent(cfg.steamWebApiKey)}&vanityurl=${encodeURIComponent(q)}`
      );
      if (vr.ok) {
        const vj = await readResponseJsonLimited(vr).catch(() => null);
        if (vj?.response?.success === 1 && vj.response.steamid) resolved = vj.response.steamid;
      }
    } catch {
      // ignore
    }
  }

  let base;
  try {
    base = await fetchSteamXmlProfile(resolved);
  } catch (err) {
    return {
      ok: false,
      status: isTimeoutError(err) ? 504 : 502,
      error: isTimeoutError(err) ? 'upstream_timeout' : 'steam_upstream_error',
    };
  }
  if (!base) {
    return { ok: false, status: 404, error: 'player_not_found' };
  }

  const enriched = await enrichWithSteamWebApi(
    {
      kdRatio: 0,
      kills: 0,
      deaths: 0,
      headshotPct: 0,
      wipeKills: 0,
      privacyProxied: true,
      ...base,
    },
    cfg.steamWebApiKey
  );

  playerCache.set(cacheKey, enriched);
  playerCache.set(enriched.steamId, enriched);
  return { ok: true, status: 200, data: enriched };
}

async function lookupServer(query, cfg) {
  const q = String(query || '').trim();
  const cacheKey = q.toLowerCase();
  const cached = serverCache.get(cacheKey);
  if (cached) return { ok: true, status: 200, data: cached };

  const url = new URL('https://api.battlemetrics.com/servers');
  url.searchParams.set('filter[game]', 'rust');
  if (q) url.searchParams.set('filter[search]', q);
  url.searchParams.set('page[size]', '12');

  const headers = { 'User-Agent': 'ScrapBox-Gateway/0.3' };
  if (cfg.battlemetricsToken) {
    headers.Authorization = `Bearer ${cfg.battlemetricsToken}`;
  }

  let parsed;
  try {
    const res = await fetchWithTimeout(url.toString(), { headers }, 6500);
    if (!res.ok) {
      return { ok: false, status: 502, error: `battlemetrics_http_${res.status}` };
    }
    parsed = await readResponseJsonLimited(res);
  } catch (err) {
    return {
      ok: false,
      status: isTimeoutError(err) ? 504 : 502,
      error: isTimeoutError(err) ? 'upstream_timeout' : 'battlemetrics_upstream_error',
    };
  }
  const list = Array.isArray(parsed?.data) ? parsed.data : [];
  const servers = list.map((item) => {
    const a = item.attributes || {};
    const d = a.details || {};
    const wipeIso = d.rust_last_wipe;
    const wipeAgeHours = wipeIso
      ? Math.max(0, Math.round((Date.now() - new Date(wipeIso).getTime()) / 3_600_000))
      : 0;
    return {
      id: `bm-${item.id}`,
      name: String(a.name || ''),
      ip: String(a.ip || ''),
      port: Number(a.port || 28015),
      players: Number(a.players || 0),
      maxPlayers: Number(a.maxPlayers || 0),
      queued: Number(d.rust_queued_players || 0),
      map: String(d.map || d.rust_type || 'Procedural Map'),
      wipeAgeHours,
      region: String(a.country || ''),
    };
  });

  serverCache.set(cacheKey, servers);
  return { ok: true, status: 200, data: servers };
}

module.exports = { lookupPlayer, lookupServer, LruCache };

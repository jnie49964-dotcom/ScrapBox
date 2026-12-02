/** Rust+ 页面专用深色工业风 SVG 插画贴图（零外部图片依赖） */

export function SkylineArt({ day }: { day: boolean }) {
  return (
    <svg class="art-bg art-skyline" viewBox="0 0 360 150" preserveAspectRatio="xMidYMax slice" aria-hidden="true">
      <defs>
        <radialGradient id="sb-sky-glow" cx="76%" cy="28%" r="48%">
          <stop offset="0%" stop-color={day ? 'rgba(234,181,96,0.22)' : 'rgba(126,169,224,0.2)'} />
          <stop offset="65%" stop-color={day ? 'rgba(232,116,59,0.06)' : 'rgba(126,169,224,0.05)'} />
          <stop offset="100%" stop-color="transparent" />
        </radialGradient>
        <linearGradient id="sb-ridge" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="rgba(255,255,255,0.055)" />
          <stop offset="100%" stop-color="rgba(255,255,255,0.01)" />
        </linearGradient>
      </defs>

      <rect width="360" height="150" fill="url(#sb-sky-glow)" class="art-glow-breathe" />

      {!day && (
        <g fill="rgba(218,232,255,0.42)">
          <circle cx="48" cy="28" r="1.2" class="art-star" style="--star-d:0s" />
          <circle cx="118" cy="19" r="1.0" class="art-star" style="--star-d:0.7s" />
          <circle cx="195" cy="34" r="1.3" class="art-star" style="--star-d:1.4s" />
          <circle cx="246" cy="22" r="1.0" class="art-star" style="--star-d:2.1s" />
          <circle cx="322" cy="40" r="1.2" class="art-star" style="--star-d:0.4s" />
        </g>
      )}

      {/* 远景山地与大铁球 / 雷达塔剪影 */}
      <path
        d="M0 124 L42 104 L94 116 L142 96 L192 112 L248 90 L306 108 L360 96 L360 150 L0 150 Z"
        fill="url(#sb-ridge)"
      />

      {/* 左侧信号哨塔 + 右侧大铁球剪影 */}
      <g stroke="rgba(255,255,255,0.09)" stroke-width="1.2" fill="none">
        <path d="M276 112 A24 24 0 0 1 324 112" />
        <path d="M286 112 L292 92 L308 92 L314 112" />
        <line x1="300" y1="88" x2="300" y2="75" />
        <circle
          cx="300"
          cy="73"
          r="6"
          class="art-sonar"
          stroke={day ? 'rgba(234,181,96,0.45)' : 'rgba(126,169,224,0.45)'}
        />
        <circle
          cx="300"
          cy="73"
          r="2.2"
          class="art-beacon"
          fill={day ? 'rgba(234,181,96,0.55)' : 'rgba(126,169,224,0.65)'}
          stroke="none"
        />
        <path d="M46 112 L52 80 L60 80 L66 112" />
        <rect x="49" y="74" width="14" height="6" rx="1" />
      </g>
    </svg>
  );
}

export function TopoMapArt() {
  return (
    <svg class="art-bg art-topo" viewBox="0 0 360 160" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
      <defs>
        <radialGradient id="sb-island-glow" cx="68%" cy="42%" r="55%">
          <stop offset="0%" stop-color="rgba(232,116,59,0.09)" />
          <stop offset="60%" stop-color="rgba(232,116,59,0.025)" />
          <stop offset="100%" stop-color="transparent" />
        </radialGradient>
        <radialGradient id="sb-topo-fade" cx="68%" cy="52%" r="52%">
          <stop offset="0%" stop-color="#ffffff" stop-opacity="1" />
          <stop offset="68%" stop-color="#ffffff" stop-opacity="0.55" />
          <stop offset="100%" stop-color="#ffffff" stop-opacity="0" />
        </radialGradient>
        <mask id="sb-topo-mask">
          <rect width="360" height="160" fill="url(#sb-topo-fade)" />
        </mask>
      </defs>

      <rect width="360" height="160" fill="url(#sb-island-glow)" />

      {/* 柔和渐变淡出的 Rust 岛屿等高线剪影（避开文字与排队徽章热区） */}
      <g mask="url(#sb-topo-mask)">
        <path
          d="M158 92 C164 60, 198 34, 240 36 C282 38, 320 62, 326 94 C330 124, 302 146, 256 146 C206 146, 152 126, 158 92 Z"
          fill="rgba(255,255,255,0.024)"
          stroke="rgba(255,255,255,0.06)"
          stroke-width="1"
        />
        <path
          d="M182 90 C188 68, 214 50, 244 52 C276 54, 302 72, 306 94 C308 114, 286 130, 252 130 C216 130, 178 114, 182 90 Z"
          fill="rgba(255,255,255,0.016)"
          stroke="rgba(255,255,255,0.05)"
          stroke-width="1"
        />
        <path
          d="M206 89 C210 75, 228 64, 248 66 C268 68, 284 79, 286 93 C288 106, 272 115, 250 115 C226 115, 203 104, 206 89 Z"
          fill="none"
          stroke="rgba(255,255,255,0.045)"
          stroke-width="1"
        />
        <path
          d="M226 89 C229 81, 239 76, 250 77 C261 78, 269 84, 270 91 C271 98, 262 103, 249 103 C236 103, 224 96, 226 89 Z"
          fill="none"
          class="art-core-pulse"
          stroke="rgba(232,116,59,0.28)"
          stroke-width="1.2"
        />
        <g transform="translate(248 90)">
          <g class="art-radar-sweep">
            <path d="M0 0 L48 -18 A52 52 0 0 1 50 14 Z" fill="rgba(232,116,59,0.16)" />
            <line x1="0" y1="0" x2="48" y2="-18" stroke="rgba(232,116,59,0.36)" stroke-width="1" />
          </g>
          <circle r="2.5" fill="rgba(232,116,59,0.55)" class="art-beacon" />
        </g>
      </g>

      {/* 极克制的地图校准十字标记 */}
      <g stroke="rgba(255,255,255,0.12)" stroke-width="1">
        <path d="M188 26v6m-3-3h6" class="art-star" style="--star-d:0.2s" />
        <path d="M334 128v6m-3-3h6" class="art-star" style="--star-d:1.1s" />
        <path d="M142 134v6m-3-3h6" class="art-star" style="--star-d:1.9s" />
      </g>
    </svg>
  );
}

export function PairingBannerArt() {
  return (
    <svg class="pair-intro-art" viewBox="0 0 180 84" fill="none" aria-hidden="true">
      {/* 左侧软件节点 */}
      <rect x="8" y="20" width="44" height="44" rx="11" fill="#242422" stroke="rgba(255,255,255,0.14)" />
      <image href="/logo.png" x="15" y="27" width="30" height="30" />

      {/* 中间信号连接弧（持续流动虚线 + 中心节点脉冲） */}
      <path d="M58 42 H122" class="art-dash-flow" stroke="rgba(232,116,59,0.65)" stroke-width="1.8" stroke-dasharray="5 5" />
      <circle cx="90" cy="42" r="10" class="art-beacon" fill="rgba(232,116,59,0.18)" stroke="rgba(232,116,59,0.55)" />
      <path d="M86 42h8m-3-3 3 3-3 3" stroke="#f29462" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />

      {/* 右侧 Rust+ 信号塔 / 岛屿 */}
      <rect x="128" y="20" width="44" height="44" rx="11" fill="#242422" stroke="rgba(255,255,255,0.14)" />
      <circle cx="150" cy="36" r="6" class="art-sonar" stroke="rgba(108,192,139,0.55)" stroke-width="1.2" />
      <circle cx="150" cy="36" r="3" fill="#6cc08b" class="art-beacon" />
      <path d="M144 52 L150 38 L156 52 M146 47h8" stroke="#b3b0a8" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
      <path d="M142 32a10 10 0 0 1 16 0" stroke="rgba(108,192,139,0.6)" stroke-width="1.5" stroke-linecap="round" />
    </svg>
  );
}

export function PairCardArt({ variant }: { variant: 'browser' | 'ingame' }) {
  if (variant === 'browser') {
    return (
      <div class="pair-art-strip is-browser" aria-hidden="true">
        <svg viewBox="0 0 280 68" fill="none">
          <rect x="8" y="10" width="118" height="48" rx="8" fill="#151514" stroke="rgba(255,255,255,0.1)" />
          <circle cx="20" cy="20" r="2.2" fill="#e97366" opacity="0.7" />
          <circle cx="28" cy="20" r="2.2" fill="#e5b15a" opacity="0.7" />
          <circle cx="36" cy="20" r="2.2" fill="#6cc08b" opacity="0.7" />
          <rect x="18" y="29" width="66" height="6" rx="3" fill="rgba(255,255,255,0.08)" />
          <rect x="18" y="40" width="46" height="9" rx="4.5" fill="rgba(232,116,59,0.28)" stroke="rgba(232,116,59,0.5)" />

          <path d="M134 34 H190" class="art-dash-flow" stroke="rgba(232,116,59,0.65)" stroke-width="1.6" stroke-dasharray="4 4" />
          <path d="M185 30l5 4-5 4" stroke="#f29462" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />

          <rect x="198" y="14" width="70" height="40" rx="8" fill="#242422" stroke="rgba(232,116,59,0.35)" />
          <image href="/logo.png" x="208" y="22" width="24" height="24" />
          <path d="M238 30h20M238 37h13" stroke="rgba(255,255,255,0.3)" stroke-width="2" stroke-linecap="round" />
        </svg>
      </div>
    );
  }

  return (
    <div class="pair-art-strip is-ingame" aria-hidden="true">
      <svg viewBox="0 0 280 68" fill="none">
        <rect x="8" y="12" width="112" height="44" rx="8" fill="#151514" stroke="rgba(255,255,255,0.1)" />
        <rect x="18" y="22" width="28" height="16" rx="4" fill="#242422" stroke="rgba(255,255,255,0.16)" />
        <text x="32" y="33" text-anchor="middle" fill="#b3b0a8" font-size="8.5" font-family="monospace">ESC</text>
        <path d="M52 30h8m-3-3 3 3-3 3" stroke="#8a877f" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" />
        <rect x="65" y="22" width="45" height="16" rx="4" fill="rgba(126,169,224,0.16)" stroke="rgba(126,169,224,0.4)" />
        <text x="87.5" y="33" text-anchor="middle" fill="#9bc2f2" font-size="8.5" font-family="sans-serif">Rust+</text>
        <rect x="18" y="43" width="92" height="4" rx="2" fill="rgba(255,255,255,0.06)" />

        <path d="M128 34 H186" class="art-dash-flow" stroke="rgba(126,169,224,0.65)" stroke-width="1.6" stroke-dasharray="4 4" />
        <circle cx="157" cy="34" r="3.2" fill="#7ea9e0" class="art-beacon" />

        <g transform="translate(226 34)">
          <circle r="22" fill="rgba(126,169,224,0.07)" stroke="rgba(126,169,224,0.22)" />
          <circle r="13" class="art-sonar" fill="rgba(126,169,224,0.12)" stroke="rgba(126,169,224,0.42)" />
          <circle r="4" fill="#6cc08b" class="art-beacon" />
        </g>
      </svg>
    </div>
  );
}

/** 玩家资料页 Hero 卡专用深色档案背景贴图 */
export function PlayerDossierArt() {
  return (
    <svg class="art-bg art-dossier" viewBox="0 0 720 120" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
      <defs>
        <radialGradient id="sb-dossier-glow" cx="8%" cy="50%" r="42%">
          <stop offset="0%" stop-color="rgba(232,116,59,0.13)" />
          <stop offset="65%" stop-color="rgba(232,116,59,0.03)" />
          <stop offset="100%" stop-color="transparent" />
        </radialGradient>
        <linearGradient id="sb-dossier-fade" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" stop-color="#ffffff" stop-opacity="0.15" />
          <stop offset="55%" stop-color="#ffffff" stop-opacity="0.35" />
          <stop offset="100%" stop-color="#ffffff" stop-opacity="0.85" />
        </linearGradient>
        <mask id="sb-dossier-mask">
          <rect width="720" height="120" fill="url(#sb-dossier-fade)" />
        </mask>
      </defs>

      <rect width="720" height="120" fill="url(#sb-dossier-glow)" class="art-glow-breathe" />

      <g mask="url(#sb-dossier-mask)">
        <g stroke="rgba(255,255,255,0.05)" stroke-width="1" fill="none">
          <path d="M470 18 H698 M495 42 H698 M520 66 H698 M548 90 H698" class="art-dash-flow" stroke-dasharray="3 7" />
          <circle cx="590" cy="60" r="46" stroke="rgba(255,255,255,0.04)" />
          <g transform="translate(590 60)">
            <circle r="28" class="art-reticle-spin" stroke="rgba(232,116,59,0.18)" stroke-dasharray="4 5" />
          </g>
        </g>
        <g stroke="rgba(255,255,255,0.11)" stroke-width="1.1">
          <path d="M686 14 h14 v14" fill="none" />
          <path d="M686 106 h14 v-14" fill="none" />
        </g>
      </g>
    </svg>
  );
}

import { compact } from '../format';
import type { PlayerStats } from '../types';

export interface SegmentItem {
  label: string;
  value: number;
  color: string;
  display?: string;
}

const LOG_CAP = (v: number, ceiling: number) => {
  if (!Number.isFinite(v) || v <= 0) return 0;
  return Math.min(100, Math.round((Math.log10(v + 1) / Math.log10(ceiling + 1)) * 100));
};

export function PlayerRadarChart({ p }: { p: PlayerStats }) {
  const rs = p.rustStats;

  const gunScore = Math.min(
    100,
    Math.round(((p.accuracyPct ?? 12) / 35) * 65 + Math.min(35, ((p.headshotPct || 0) / 35) * 35))
  );
  const killScore = Math.min(
    100,
    Math.round(LOG_CAP(p.kills, 15000) * 0.65 + Math.min(100, (p.kdRatio / 3.5) * 100) * 0.35)
  );
  const gatherTotal = p.gather
    ? p.gather.wood + p.gather.stone + p.gather.metal + (p.gather.sulfur || 0) + (p.gather.scrap || 0)
    : 0;
  const gatherScore = LOG_CAP(gatherTotal, 10_000_000);
  const buildTotal = rs
    ? rs.building.placedBlocks + rs.building.upgradedBlocks + rs.building.wiresConnected + rs.building.pipesConnected
    : 0;
  const buildScore = rs ? LOG_CAP(buildTotal, 120_000) : Math.min(100, Math.round(gatherScore * 0.7));
  const exploreRaw = rs
    ? rs.exploration.horseDistanceKm * 3 +
      rs.exploration.cargoshipVisits * 40 +
      rs.exploration.helipadLandings * 40 +
      rs.exploration.lootMainland * 2 +
      rs.exploration.lootDeepsea * 5
    : 0;
  const exploreScore = rs ? LOG_CAP(exploreRaw, 1500) : LOG_CAP(p.hoursPlayed, 4000);
  const expScore = Math.min(
    100,
    Math.round(LOG_CAP(p.hoursPlayed, 5000) * 0.7 + ((rs?.achievementsCount ?? 20) / 66) * 30)
  );

  const axes = [
    { label: '枪法精准', score: gunScore },
    { label: '实战击杀', score: killScore },
    { label: '资源采集', score: gatherScore },
    { label: '建造工业', score: buildScore },
    { label: '探索机动', score: exploreScore },
    { label: '资历时长', score: expScore },
  ];

  const cx = 110;
  const cy = 102;
  const radius = 66;
  const rings = [25, 50, 75, 100];

  const pt = (idx: number, pct: number): [number, number] => {
    const angle = (-90 + idx * 60) * (Math.PI / 180);
    const r = (Math.max(8, pct) / 100) * radius;
    return [cx + Math.cos(angle) * r, cy + Math.sin(angle) * r];
  };

  const polyPoints = axes.map((a, i) => pt(i, a.score).map((n) => n.toFixed(1)).join(',')).join(' ');
  const avgScore = Math.round(axes.reduce((s, a) => s + a.score, 0) / axes.length);

  return (
    <section class="card viz-card">
      <header class="card-head">
        <h3>综合战力雷达</h3>
        <span class="tag tag-ok mono-num">综合指数 {avgScore}</span>
      </header>
      <div class="radar-wrap">
        <svg viewBox="0 0 220 206" class="radar-svg" role="img" aria-label="Rust 综合能力六维雷达图">
          {rings.map((rPct) => {
            const rPoints = axes
              .map((_, i) => {
                const angle = (-90 + i * 60) * (Math.PI / 180);
                const r = (rPct / 100) * radius;
                return `${(cx + Math.cos(angle) * r).toFixed(1)},${(cy + Math.sin(angle) * r).toFixed(1)}`;
              })
              .join(' ');
            return (
              <polygon
                key={rPct}
                points={rPoints}
                fill="none"
                stroke={rPct === 100 ? 'rgba(255,255,255,0.14)' : 'rgba(255,255,255,0.06)'}
                stroke-width="1"
              />
            );
          })}

          {axes.map((_, i) => {
            const angle = (-90 + i * 60) * (Math.PI / 180);
            const x2 = cx + Math.cos(angle) * radius;
            const y2 = cy + Math.sin(angle) * radius;
            return (
              <line
                key={i}
                x1={cx}
                y1={cy}
                x2={x2.toFixed(1)}
                y2={y2.toFixed(1)}
                stroke="rgba(255,255,255,0.08)"
                stroke-width="1"
              />
            );
          })}

          <polygon
            points={polyPoints}
            fill="rgba(232, 116, 59, 0.24)"
            stroke="#e8743b"
            stroke-width="2"
            stroke-linejoin="round"
          />

          {axes.map((a, i) => {
            const [x, y] = pt(i, a.score);
            const angle = (-90 + i * 60) * (Math.PI / 180);
            const lx = cx + Math.cos(angle) * (radius + 20);
            const ly = cy + Math.sin(angle) * (radius + 18);
            const anchor = Math.abs(Math.cos(angle)) < 0.25 ? 'middle' : Math.cos(angle) > 0 ? 'start' : 'end';
            return (
              <g key={a.label}>
                <circle cx={x.toFixed(1)} cy={y.toFixed(1)} r="3.4" fill="#f29462" stroke="#1c1c1a" stroke-width="1.2" />
                <text x={lx.toFixed(1)} y={ly.toFixed(1)} text-anchor={anchor} dominant-baseline="middle" class="radar-axis-label">
                  {a.label}
                </text>
              </g>
            );
          })}
        </svg>
        <ul class="radar-legend">
          {axes.map((a) => (
            <li key={a.label}>
              <span>{a.label}</span>
              <span class="radar-mini-bar">
                <span style={`width:${a.score}%`} />
              </span>
              <b class="mono-num">{a.score}</b>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

function ArcGauge({ label, pct, color, sub }: { label: string; pct: number; color: string; sub?: string }) {
  const safe = Math.min(100, Math.max(0, Number.isFinite(pct) ? pct : 0));
  const r = 28;
  const c = 2 * Math.PI * r;
  const dash = (safe / 100) * c;
  return (
    <div class="gauge-item">
      <svg viewBox="0 0 72 72" class="gauge-svg" aria-hidden="true">
        <circle cx="36" cy="36" r={r} fill="none" stroke="rgba(255,255,255,0.08)" stroke-width="6" />
        <circle
          cx="36"
          cy="36"
          r={r}
          fill="none"
          stroke={color}
          stroke-width="6"
          stroke-linecap="round"
          stroke-dasharray={`${dash.toFixed(1)} ${c.toFixed(1)}`}
          transform="rotate(-90 36 36)"
        />
        <text x="36" y="38" text-anchor="middle" dominant-baseline="middle" class="gauge-val">
          {safe.toFixed(1)}%
        </text>
      </svg>
      <span class="gauge-label">{label}</span>
      {sub && <small class="gauge-sub">{sub}</small>}
    </div>
  );
}

export function CombatGaugesPanel({ p }: { p: PlayerStats }) {
  const rs = p.rustStats;
  const pAcc = p.accuracyPct ?? 0;
  const hs = p.headshotPct ?? 0;
  const oAcc = rs?.combat.overallAccuracyPct ?? pAcc;

  const bulletSegs: SegmentItem[] = rs
    ? [
        { label: '命中玩家', value: rs.combat.bulletsHitPlayer, color: '#e8743b' },
        { label: '命中实体', value: rs.combat.bulletsHitEntity, color: '#6cc08b' },
        { label: '命中建筑', value: rs.combat.bulletsHitBuilding, color: '#7ea9e0' },
      ]
    : [
        { label: '总击杀', value: p.kills, color: '#e8743b' },
        { label: '总死亡', value: p.deaths, color: '#7ea9e0' },
      ];

  return (
    <section class="card viz-card">
      <header class="card-head">
        <h3>射击精度与弹道去向</h3>
        <span class="muted mono-num">
          {rs ? `${compact(rs.combat.bulletsFired)} 发子弹` : `${compact(p.kills)} 杀`}
        </span>
      </header>
      <div class="gauge-row">
        <ArcGauge label="玩家命中率" pct={pAcc} color="#e8743b" sub={rs ? `${compact(rs.combat.bulletsHitPlayer)} 发` : undefined} />
        <ArcGauge label="爆头占比" pct={hs} color={hs >= 55 ? '#e97366' : '#e5b15a'} sub={rs ? `${compact(rs.combat.headshots)} 发` : undefined} />
        <ArcGauge label="综合命中率" pct={oAcc} color="#6cc08b" sub={rs ? '含NPC与实体' : undefined} />
      </div>
      <StackedBar title={rs ? '有效子弹命中分布' : '战绩生死比'} segments={bulletSegs} />
    </section>
  );
}

export function StackedBar({
  title,
  segments,
  unitSuffix = '',
}: {
  title: string;
  segments: SegmentItem[];
  unitSuffix?: string;
}) {
  const positive = segments.filter((s) => Number.isFinite(s.value) && s.value > 0);
  const total = positive.reduce((s, item) => s + item.value, 0);

  if (total <= 0) {
    return (
      <div class="stacked-wrap">
        <div class="stacked-head">
          <span>{title}</span>
          <small class="muted">暂无分布数据</small>
        </div>
        <div class="stacked-bar is-empty" />
      </div>
    );
  }

  return (
    <div class="stacked-wrap">
      <div class="stacked-head">
        <span>{title}</span>
        <small class="muted mono-num">
          总计 {compact(Math.round(total))}
          {unitSuffix}
        </small>
      </div>
      <div class="stacked-bar" role="img" aria-label={title}>
        {positive.map((s) => {
          const pct = (s.value / total) * 100;
          return (
            <span
              key={s.label}
              style={`width:${Math.max(1.5, pct).toFixed(2)}%;background:${s.color}`}
              title={`${s.label}: ${s.display ?? compact(Math.round(s.value))}${unitSuffix} (${pct.toFixed(1)}%)`}
            />
          );
        })}
      </div>
      <div class="stacked-legend">
        {positive.map((s) => {
          const pct = ((s.value / total) * 100).toFixed(1);
          return (
            <span key={s.label} class="legend-chip">
              <i style={`background:${s.color}`} />
              {s.label}
              <b class="mono-num">
                {s.display ?? compact(Math.round(s.value))}
                {unitSuffix} ({pct}%)
              </b>
            </span>
          );
        })}
      </div>
    </div>
  );
}

export function HuntingBarChart({
  hunting,
}: {
  hunting: { bear: number; boar: number; wolf: number; stag: number; chicken: number };
}) {
  const rows = [
    { label: '熊', value: hunting.bear, color: '#e8743b' },
    { label: '野猪', value: hunting.boar, color: '#e5b15a' },
    { label: '狼', value: hunting.wolf, color: '#7ea9e0' },
    { label: '鹿', value: hunting.stag, color: '#6cc08b' },
    { label: '鸡', value: hunting.chicken, color: '#b3b0a8' },
  ];
  const maxVal = Math.max(1, ...rows.map((r) => r.value));
  return (
    <div class="mini-bars">
      {rows.map((r) => (
        <div key={r.label} class="mini-bar-row">
          <span class="mini-bar-label">{r.label}</span>
          <span class="bar-track">
            <span style={`--w:${r.value > 0 ? Math.max(4, (r.value / maxVal) * 100) : 0}%;background:${r.color}`} />
          </span>
          <span class="bar-val">{r.value.toLocaleString()}</span>
        </div>
      ))}
    </div>
  );
}

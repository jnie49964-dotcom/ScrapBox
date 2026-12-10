import { useEffect, useRef } from 'preact/hooks';

export type ModelVendor = 'hunyuan' | 'google' | 'deepseek' | 'qwen' | 'scrapbox';

export interface VendorMeta {
  vendor: ModelVendor;
  brandCn: string;
  brandEn: string;
  archTag: string;
  accentHex: string;
}

/**
 * 根据模型 ID、名称与说明自动识别底层基座厂商，便于后续扩展其他模型自动匹配 3D 模型
 */
export function resolveModelVendor(item: {
  id?: string;
  name?: string;
  notes?: string;
  filename?: string;
}): VendorMeta {
  const hay = `${item.id || ''} ${item.name || ''} ${item.notes || ''} ${item.filename || ''}`.toLowerCase();

  if (/tg4b|gemma|google|gemini|v4|v5|v6|4b|28l/.test(hay)) {
    const is28l = /28l|half|1\.59g|1\.45g|lite\+/.test(hay);
    return {
      vendor: 'google',
      brandCn: 'Google',
      brandEn: 'GOOGLE GEMMA',
      archTag: is28l ? 'TranslateGemma · 28L' : 'TranslateGemma · 4B',
      accentHex: '#5ea1ff',
    };
  }
  if (/deepseek/.test(hay)) {
    return {
      vendor: 'deepseek',
      brandCn: 'DeepSeek',
      brandEn: 'DEEPSEEK CORE',
      archTag: 'DeepSeek Neural',
      accentHex: '#60a5fa',
    };
  }
  if (/qwen|通义|千问/.test(hay)) {
    return {
      vendor: 'qwen',
      brandCn: '通义千问',
      brandEn: 'QWEN CORE',
      archTag: 'Qwen Prism',
      accentHex: '#a78bfa',
    };
  }
  if (/hunyuan|混元|v3|1\.8b|lite/.test(hay)) {
    return {
      vendor: 'hunyuan',
      brandCn: '腾讯混元',
      brandEn: 'TENCENT HUNYUAN',
      archTag: 'Hunyuan-MT · 1.8B',
      accentHex: '#38bdf8',
    };
  }
  return {
    vendor: 'scrapbox',
    brandCn: 'ScrapBox',
    brandEn: 'SCRAPBOX CORE',
    archTag: 'Local GGUF',
    accentHex: '#e8743b',
  };
}

/**
 * 顶部主卡用的迷你厂商矢量徽章，与中部 3D 模型视觉呼应
 */
export function ModelVendorGlyph({ vendor, size = 22 }: { vendor: ModelVendor; size?: number }) {
  if (vendor === 'hunyuan') {
    return (
      <svg width={size} height={size} viewBox="0 0 28 28" fill="none" aria-hidden="true">
        <defs>
          <linearGradient id="hy-g1" x1="3" y1="3" x2="25" y2="25" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stop-color="#7dd3fc" />
            <stop offset="52%" stop-color="#3b82f6" />
            <stop offset="100%" stop-color="#1d4ed8" />
          </linearGradient>
          <linearGradient id="hy-g2" x1="25" y1="4" x2="4" y2="24" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stop-color="#bae6fd" />
            <stop offset="100%" stop-color="#2563eb" />
          </linearGradient>
        </defs>
        <path
          d="M14 3.2C8.1 3.2 3.4 7.8 3.4 13.7c0 3.7 1.9 7 4.9 8.9-1.2-2.6-.9-6 1.5-8.3 2.5-2.4 6.5-2.6 9.3-5.2 1.8-1.7 2.2-4.1 1.4-5.4-1.9-.3-4.2-.5-6.5-.5Z"
          fill="url(#hy-g1)"
        />
        <path
          d="M14 24.8c5.9 0 10.6-4.6 10.6-10.5 0-3.7-1.9-7-4.9-8.9 1.2 2.6.9 6-1.5 8.3-2.5 2.4-6.5 2.6-9.3 5.2-1.8 1.7-2.2 4.1-1.4 5.4 1.9.3 4.2.5 6.5.5Z"
          fill="url(#hy-g2)"
          opacity="0.92"
        />
        <circle cx="11.2" cy="9.4" r="1.55" fill="#e0f2fe" />
        <circle cx="16.8" cy="18.6" r="1.55" fill="#60a5fa" />
      </svg>
    );
  }

  if (vendor === 'google') {
    return (
      <svg width={size} height={size} viewBox="0 0 28 28" fill="none" aria-hidden="true">
        <defs>
          <linearGradient id="gg-star" x1="4" y1="4" x2="24" y2="24" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stop-color="#60a5fa" />
            <stop offset="35%" stop-color="#93c5fd" />
            <stop offset="70%" stop-color="#f87171" />
            <stop offset="100%" stop-color="#fbbf24" />
          </linearGradient>
        </defs>
        <circle cx="14" cy="14" r="11.2" stroke="rgba(96,165,250,0.34)" stroke-width="1.2" stroke-dasharray="5 3" />
        <path
          d="M14 3.5c.8 5.4 5.1 9.7 10.5 10.5-5.4.8-9.7 5.1-10.5 10.5-.8-5.4-5.1-9.7-10.5-10.5 5.4-.8 9.7-5.1 10.5-10.5Z"
          fill="url(#gg-star)"
        />
        <circle cx="14" cy="14" r="2.2" fill="#ffffff" opacity="0.92" />
      </svg>
    );
  }

  return (
    <svg width={size} height={size} viewBox="0 0 28 28" fill="none" aria-hidden="true">
      <polygon
        points="14,3 23.5,8.5 23.5,19.5 14,25 4.5,19.5 4.5,8.5"
        stroke="#f08752"
        stroke-width="1.8"
        fill="rgba(232,116,59,0.16)"
      />
      <circle cx="14" cy="14" r="3.4" fill="#f08752" />
    </svg>
  );
}

interface Vec3 {
  x: number;
  y: number;
  z: number;
}

interface RenderFace {
  z: number;
  pts: Array<[number, number]>;
  fill: string;
  stroke?: string;
  lineWidth?: number;
}

function rot3(p: Vec3, rx: number, ry: number, rz: number): Vec3 {
  // 绕 Y 轴
  const cy = Math.cos(ry);
  const sy = Math.sin(ry);
  const x1 = p.x * cy + p.z * sy;
  const z1 = -p.x * sy + p.z * cy;
  const y1 = p.y;

  // 绕 X 轴
  const cx = Math.cos(rx);
  const sx = Math.sin(rx);
  const y2 = y1 * cx - z1 * sx;
  const z2 = y1 * sx + z1 * cx;
  const x2 = x1;

  // 绕 Z 轴
  const cz = Math.cos(rz);
  const sz = Math.sin(rz);
  return {
    x: x2 * cz - y2 * sz,
    y: x2 * sz + y2 * cz,
    z: z2,
  };
}

function project(p: Vec3, cx: number, cy: number, fov: number, scale: number): [number, number, number] {
  const depth = fov / (fov + p.z + 3.4);
  return [cx + p.x * scale * depth, cy + p.y * scale * depth, depth];
}

function faceNormal(a: Vec3, b: Vec3, c: Vec3): Vec3 {
  const ux = b.x - a.x;
  const uy = b.y - a.y;
  const uz = b.z - a.z;
  const vx = c.x - a.x;
  const vy = c.y - a.y;
  const vz = c.z - a.z;
  const nx = uy * vz - uz * vy;
  const ny = uz * vx - ux * vz;
  const nz = ux * vy - uy * vx;
  const len = Math.hypot(nx, ny, nz) || 1;
  return { x: nx / len, y: ny / len, z: nz / len };
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function mixRgb(a: [number, number, number], b: [number, number, number], t: number): [number, number, number] {
  const k = clamp(t, 0, 1);
  return [
    Math.round(a[0] + (b[0] - a[0]) * k),
    Math.round(a[1] + (b[1] - a[1]) * k),
    Math.round(a[2] + (b[2] - a[2]) * k),
  ];
}

function shadeRgb(base: [number, number, number], light: number, spec: number, alpha = 1): string {
  const l = clamp(light, 0.24, 1.35);
  const s = clamp(spec, 0, 1);
  const r = clamp(Math.round(base[0] * l + 255 * s * 0.52), 0, 255);
  const g = clamp(Math.round(base[1] * l + 255 * s * 0.52), 0, 255);
  const b = clamp(Math.round(base[2] * l + 255 * s * 0.56), 0, 255);
  return `rgba(${r},${g},${b},${alpha.toFixed(3)})`;
}

// 预计算的轨道粒子种子，保证帧间绝对平滑无抖动
const PARTICLES = Array.from({ length: 22 }, (_, i) => {
  const a = (i / 22) * Math.PI * 2;
  const rad = 1.18 + ((i * 37) % 10) * 0.055;
  const elev = (((i * 29) % 11) - 5) * 0.14;
  const speed = 0.28 + ((i * 17) % 7) * 0.06;
  const size = 1.0 + ((i * 13) % 5) * 0.34;
  return { a, rad, elev, speed, size, phase: i * 1.13 };
});

interface ModelCoreStageProps {
  vendorMeta: VendorMeta;
  paramsLabel: string;
  isCurrent: boolean;
  isRunning: boolean;
  pageActive: boolean;
}

export function ModelCoreStage({
  vendorMeta,
  paramsLabel,
  isCurrent,
  isRunning,
  pageActive,
}: ModelCoreStageProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const hoverRef = useRef({ active: false, tx: 0, ty: 0, cx: 0, cy: 0, dragYaw: 0, dragging: false, lastX: 0 });
  const visibleRef = useRef(true);
  const resumeRafRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(
      (entries) => {
        const isVis = entries.some((e) => e.isIntersecting);
        visibleRef.current = isVis;
        if (isVis) resumeRafRef.current?.();
      },
      { threshold: 0.05 }
    );
    io.observe(wrap);
    return () => io.disconnect();
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let raf = 0;
    let disposed = false;
    let w = 320;
    let h = 160;
    let dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const startTs = performance.now();
    let lastDrawTs = 0;
    const reducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    const resize = () => {
      const rect = wrap.getBoundingClientRect();
      w = Math.max(200, Math.round(rect.width));
      h = Math.max(136, Math.round(rect.height));
      dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
    };

    resize();
    const ro =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            resize();
            if (reducedMotion && canAnimate()) {
              renderFrame(startTs);
            }
          })
        : null;
    ro?.observe(wrap);

    const lightDir = { x: -0.45, y: -0.58, z: -0.68 };
    const lightLen = Math.hypot(lightDir.x, lightDir.y, lightDir.z);
    lightDir.x /= lightLen;
    lightDir.y /= lightLen;
    lightDir.z /= lightLen;

    const drawFloorGrid = (cx: number, cy: number, t: number, rgbStr: string, energy: number) => {
      const baseY = h * 0.81;
      ctx.save();
      // 柔和全息底座椭圆投影
      const glow = ctx.createRadialGradient(cx, baseY, 4, cx, baseY, Math.min(w * 0.34, 118));
      glow.addColorStop(0, `rgba(${rgbStr}, ${(0.24 * energy).toFixed(3)})`);
      glow.addColorStop(0.55, `rgba(${rgbStr}, ${(0.07 * energy).toFixed(3)})`);
      glow.addColorStop(1, `rgba(${rgbStr}, 0)`);
      ctx.fillStyle = glow;
      ctx.beginPath();
      ctx.ellipse(cx, baseY, Math.min(w * 0.34, 118), 24, 0, 0, Math.PI * 2);
      ctx.fill();

      // 同心战术扫描底环
      for (let i = 0; i < 2; i++) {
        const rx = (i === 0 ? 44 : 76) + Math.sin(t * 1.4 + i) * 1.5;
        const ry = rx * 0.25;
        ctx.strokeStyle = `rgba(${rgbStr}, ${i === 0 ? 0.28 * energy : 0.12 * energy})`;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.ellipse(cx, baseY, rx, ry, 0, 0, Math.PI * 2);
        ctx.stroke();
      }

      // 细微透视地格线，融于暗色卡片背景
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.032)';
      ctx.lineWidth = 1;
      const horizonY = cy + 28;
      for (let i = -5; i <= 5; i++) {
        ctx.beginPath();
        ctx.moveTo(cx + i * 24, horizonY);
        ctx.lineTo(cx + i * 62, h + 6);
        ctx.stroke();
      }
      for (let r = 1; r <= 3; r++) {
        const y = horizonY + (h - horizonY) * (r / 3.2) * (r / 3.2);
        ctx.beginPath();
        ctx.moveTo(16, y);
        ctx.lineTo(w - 16, y);
        ctx.stroke();
      }
      ctx.restore();
    };

    /**
     * 渲染【腾讯混元】3D 双环交织莫比乌斯/太极丝带核心
     * 标志性结构：两条非对称互抱的 3D 雕塑流光月牙缎带（外圆内 S 旋）+ 双能量内核 + 精密倾斜星轨
     */
    const renderHunyuan = (cx: number, cy: number, t: number, rx: number, ry: number, scale: number, energy: number) => {
      const fov = 4.6;
      const faces: RenderFace[] = [];

      const cIce: [number, number, number] = [125, 226, 255];
      const cCyan: [number, number, number] = [56, 178, 255];
      const cBlue: [number, number, number] = [20, 102, 245];
      const cDeep: [number, number, number] = [14, 54, 162];

      // 构造混元标志性「外圆弧 + 内 S 形旋臂」单侧立体月牙缎带（两瓣呈中心 180° 对称互抱）
      const buildHunyuanLobe = (strand: 0 | 1) => {
        const segs = 44;
        const sign = strand === 0 ? 1 : -1;
        const outerPts: Vec3[] = [];
        const innerPts: Vec3[] = [];

        for (let i = 0; i <= segs; i++) {
          const s = i / segs; // 0 -> 1 沿月牙头到尾
          // 外缘：从 0.15π 扫到 1.28π 的饱满圆弧
          const aOut = -0.18 * Math.PI + s * 1.32 * Math.PI;
          const rOut = 0.92;
          let ox = Math.cos(aOut) * rOut * sign;
          let oy = Math.sin(aOut) * rOut * sign;

          // 内缘：沿太极 S 曲线在中心自然收窄形成混元流线
          const taper = Math.sin(s * Math.PI); // 两端尖、中段宽
          const ribbonW = 0.08 + 0.34 * Math.pow(taper, 0.72);
          const inward = rOut - ribbonW;
          const sWave = Math.sin(s * Math.PI * 2) * 0.16 * taper;
          let ix = (Math.cos(aOut) * inward + Math.sin(aOut) * sWave) * sign;
          let iy = (Math.sin(aOut) * inward - Math.cos(aOut) * sWave) * sign;

          // 3D 雕塑起伏与立体厚度（两条丝带沿 Z 轴交错悬浮）
          const zWave = Math.sin(s * Math.PI * 1.5 + t * 0.6) * 0.18 * sign;
          const zThick = (0.09 + 0.1 * taper) * (strand === 0 ? 1 : -1);

          outerPts.push(rot3({ x: ox, y: oy, z: zWave + zThick }, rx, ry, 0.12));
          innerPts.push(rot3({ x: ix, y: iy, z: zWave - zThick * 0.65 }, rx, ry, 0.12));
        }

        for (let i = 0; i < segs; i++) {
          const a = outerPts[i];
          const b = outerPts[i + 1];
          const c = innerPts[i + 1];
          const d = innerPts[i];
          const sMid = (i + 0.5) / segs;

          const n = faceNormal(a, b, c);
          const ndl = Math.abs(n.x * lightDir.x + n.y * lightDir.y + n.z * lightDir.z);
          const spec = Math.pow(clamp(Math.abs(n.z * 0.78 - n.y * 0.42), 0, 1), 5);
          const baseCol =
            strand === 0
              ? mixRgb(cIce, cBlue, sMid * 0.85)
              : mixRgb(cCyan, cDeep, sMid * 0.9);

          const pa = project(a, cx, cy, fov, scale);
          const pb = project(b, cx, cy, fov, scale);
          const pc = project(c, cx, cy, fov, scale);
          const pd = project(d, cx, cy, fov, scale);

          const fillCol = shadeRgb(baseCol, 0.48 + ndl * 0.86, spec * 0.88, 0.92);
          // 去除横向分片接缝线，仅用同色微描边消除抗锯齿缝隙，并单独勾勒丝滑外缘高光
          faces.push({
            z: (a.z + b.z + c.z + d.z) * 0.25,
            pts: [
              [pa[0], pa[1]],
              [pb[0], pb[1]],
              [pc[0], pc[1]],
              [pd[0], pd[1]],
            ],
            fill: fillCol,
            stroke: fillCol,
            lineWidth: 0.65,
          });
          faces.push({
            z: (a.z + b.z) * 0.5 - 0.015,
            pts: [
              [pa[0], pa[1]],
              [pb[0], pb[1]],
            ],
            fill: '',
            stroke: `rgba(195, 242, 255, ${(0.28 + spec * 0.52).toFixed(3)})`,
            lineWidth: 1.25,
          });
        }
      };

      buildHunyuanLobe(0);
      buildHunyuanLobe(1);

      // 中央交织细流线光带（强化莫比乌斯环视觉连续感）
      const flowSegs = 40;
      for (let i = 0; i < flowSegs; i++) {
        const u0 = (i / flowSegs) * Math.PI * 2;
        const u1 = ((i + 1) / flowSegs) * Math.PI * 2;
        const p0 = rot3(
          {
            x: Math.cos(u0) * 0.56,
            y: Math.sin(u0 * 2) * 0.28,
            z: Math.sin(u0) * 0.42,
          },
          rx,
          ry + t * 0.18,
          0.32
        );
        const p1 = rot3(
          {
            x: Math.cos(u1) * 0.56,
            y: Math.sin(u1 * 2) * 0.28,
            z: Math.sin(u1) * 0.42,
          },
          rx,
          ry + t * 0.18,
          0.32
        );
        const pr0 = project(p0, cx, cy, fov, scale);
        const pr1 = project(p1, cx, cy, fov, scale);
        const pulse = 0.5 + 0.5 * Math.sin(u0 * 2 - t * 2.6);
        faces.push({
          z: (p0.z + p1.z) * 0.5,
          pts: [
            [pr0[0], pr0[1]],
            [pr1[0], pr1[1]],
          ],
          fill: '',
          stroke: `rgba(165, 234, 255, ${(0.22 + pulse * 0.52 * energy).toFixed(3)})`,
          lineWidth: 1.5,
        });
      }

      // 外围精密倾斜全息轨道环
      const ringSegs = 48;
      for (let i = 0; i < ringSegs; i++) {
        const a0 = (i / ringSegs) * Math.PI * 2 + t * 0.35;
        const a1 = ((i + 1) / ringSegs) * Math.PI * 2 + t * 0.35;
        const p0 = rot3(
          { x: Math.cos(a0) * 1.26, y: Math.sin(a0) * 1.26 * 0.34, z: Math.sin(a0) * 1.26 * 0.94 },
          rx * 0.48 + 0.24,
          ry * 0.45,
          -0.26
        );
        const p1 = rot3(
          { x: Math.cos(a1) * 1.26, y: Math.sin(a1) * 1.26 * 0.34, z: Math.sin(a1) * 1.26 * 0.94 },
          rx * 0.48 + 0.24,
          ry * 0.45,
          -0.26
        );
        const pr0 = project(p0, cx, cy, fov, scale);
        const pr1 = project(p1, cx, cy, fov, scale);
        const pulse = 0.5 + 0.5 * Math.sin(a0 * 2 - t * 2.2);
        faces.push({
          z: (p0.z + p1.z) * 0.5,
          pts: [
            [pr0[0], pr0[1]],
            [pr1[0], pr1[1]],
          ],
          fill: '',
          stroke: `rgba(110, 205, 255, ${(0.09 + pulse * 0.34 * energy).toFixed(3)})`,
          lineWidth: i % 6 === 0 ? 1.8 : 1.0,
        });
      }

      // 按画家算法从远到近排序
      faces.sort((u, v) => v.z - u.z);

      // 中心双旋能量核（太极双鱼眼意象）
      const core1 = rot3({ x: -0.28, y: -0.24, z: 0.08 }, rx, ry, 0.12);
      const core2 = rot3({ x: 0.28, y: 0.24, z: -0.08 }, rx, ry, 0.12);
      const cores = [
        { p: core1, color: '140, 232, 255' },
        { p: core2, color: '59, 130, 246' },
      ];

      let coreDrawn = 0;
      const drawCore = (cItem: { p: Vec3; color: string }) => {
        const [px, py, dep] = project(cItem.p, cx, cy, fov, scale);
        const r = (8.8 + Math.sin(t * 2.6) * 1.1) * dep * energy;
        const grad = ctx.createRadialGradient(px, py, 1, px, py, r * 2.2);
        grad.addColorStop(0, `rgba(238, 251, 255, 0.96)`);
        grad.addColorStop(0.32, `rgba(${cItem.color}, 0.76)`);
        grad.addColorStop(1, `rgba(${cItem.color}, 0)`);
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(px, py, r * 2.2, 0, Math.PI * 2);
        ctx.fill();
      };

      for (const f of faces) {
        if (coreDrawn === 0 && f.z < 0.02) {
          cores.sort((a, b) => b.p.z - a.p.z).forEach(drawCore);
          coreDrawn = 1;
        }
        ctx.beginPath();
        ctx.moveTo(f.pts[0][0], f.pts[0][1]);
        for (let k = 1; k < f.pts.length; k++) ctx.lineTo(f.pts[k][0], f.pts[k][1]);
        if (f.pts.length > 2) {
          ctx.closePath();
          if (f.fill) {
            ctx.fillStyle = f.fill;
            ctx.fill();
          }
        }
        if (f.stroke) {
          ctx.strokeStyle = f.stroke;
          ctx.lineWidth = f.lineWidth ?? 1;
          ctx.stroke();
        }
      }
      if (!coreDrawn) cores.forEach(drawCore);
    };

    /**
     * 渲染【Google TranslateGemma / Gemini】3D 四芒星晶钻核心 + Google 四色精密陀螺仪环
     */
    const renderGoogle = (cx: number, cy: number, t: number, rx: number, ry: number, scale: number, energy: number) => {
      const fov = 4.6;
      const faces: RenderFace[] = [];

      // 1. 立体 3D Google Gemma/Gemini 四芒星晶钻（16 个精密切面）
      const tip = 1.06;
      const waist = 0.27;
      const thick = 0.34;
      const ring2D: Vec3[] = [
        { x: 0, y: -tip, z: 0 }, // 上尖
        { x: waist, y: -waist, z: 0 }, // 右上凹点
        { x: tip, y: 0, z: 0 }, // 右尖
        { x: waist, y: waist, z: 0 }, // 右下凹点
        { x: 0, y: tip, z: 0 }, // 下尖
        { x: -waist, y: waist, z: 0 }, // 左下凹点
        { x: -tip, y: 0, z: 0 }, // 左尖
        { x: -waist, y: -waist, z: 0 }, // 左上凹点
      ];
      const apexF: Vec3 = { x: 0, y: 0, z: thick };
      const apexB: Vec3 = { x: 0, y: 0, z: -thick };

      const rRing = ring2D.map((p) => rot3(p, rx, ry, 0));
      const rApexF = rot3(apexF, rx, ry, 0);
      const rApexB = rot3(apexB, rx, ry, 0);

      // Google 高级暗调四色棱镜光谱（蓝/青蓝/红/琥珀/翠绿柔和折射）
      const gColors: Array<[number, number, number]> = [
        [66, 133, 244], // Blue
        [108, 168, 255], // Sky Blue
        [234, 67, 53], // Red
        [251, 188, 5], // Amber Yellow
        [52, 168, 83], // Emerald Green
        [72, 191, 145], // Mint
        [66, 133, 244], // Blue
        [130, 177, 255], // Ice Blue
      ];

      for (let i = 0; i < 8; i++) {
        const p1 = rRing[i];
        const p2 = rRing[(i + 1) % 8];
        const baseCol = gColors[i];

        const addTri = (a: Vec3, b: Vec3, c: Vec3, back: boolean) => {
          const n = faceNormal(a, b, c);
          const ndl = Math.abs(n.x * lightDir.x + n.y * lightDir.y + n.z * lightDir.z);
          const spec = Math.pow(clamp(Math.abs(n.z * 0.82 - n.y * 0.4), 0, 1), 5);
          const pa = project(a, cx, cy, fov, scale);
          const pb = project(b, cx, cy, fov, scale);
          const pc = project(c, cx, cy, fov, scale);
          faces.push({
            z: (a.z + b.z + c.z) / 3,
            pts: [
              [pa[0], pa[1]],
              [pb[0], pb[1]],
              [pc[0], pc[1]],
            ],
            fill: shadeRgb(baseCol, (back ? 0.36 : 0.5) + ndl * 0.78, spec * 0.9, 0.84),
            stroke: `rgba(226, 238, 255, ${(0.22 + spec * 0.45).toFixed(3)})`,
            lineWidth: 0.85,
          });
        };

        addTri(rApexF, p1, p2, false);
        addTri(rApexB, p2, p1, true);
      }

      // 2. 外圈 Google 四色精密分弧陀螺仪环（对应 Google G 的 4 色弧段）
      const arcDefs: Array<{ start: number; end: number; rgb: string }> = [
        { start: -0.32, end: 1.08, rgb: '66, 133, 244' }, // Blue (右侧主弧)
        { start: 1.24, end: 2.38, rgb: '52, 168, 83' }, // Green (底弧)
        { start: 2.54, end: 3.68, rgb: '251, 188, 5' }, // Yellow (左弧)
        { start: 3.84, end: 5.55, rgb: '234, 67, 53' }, // Red (顶弧)
      ];
      const gimbalRx = rx * 0.45 + 0.58;
      const gimbalRy = -ry * 0.65 + t * 0.38;
      const gimbalR = 1.24;

      for (const arc of arcDefs) {
        const steps = 14;
        for (let s = 0; s < steps; s++) {
          const a0 = arc.start + ((arc.end - arc.start) * s) / steps;
          const a1 = arc.start + ((arc.end - arc.start) * (s + 1)) / steps;
          const p0 = rot3({ x: Math.cos(a0) * gimbalR, y: Math.sin(a0) * gimbalR, z: 0 }, gimbalRx, gimbalRy, 0.25);
          const p1 = rot3({ x: Math.cos(a1) * gimbalR, y: Math.sin(a1) * gimbalR, z: 0 }, gimbalRx, gimbalRy, 0.25);
          const pr0 = project(p0, cx, cy, fov, scale);
          const pr1 = project(p1, cx, cy, fov, scale);
          const depthAlpha = clamp(0.88 - (p0.z + 1.2) * 0.22, 0.22, 0.92);
          faces.push({
            z: (p0.z + p1.z) * 0.5,
            pts: [
              [pr0[0], pr0[1]],
              [pr1[0], pr1[1]],
            ],
            fill: '',
            stroke: `rgba(${arc.rgb}, ${(depthAlpha * energy).toFixed(3)})`,
            lineWidth: 2.3,
          });
        }
      }

      // 3. 辅助反旋细银轨道，增加精密仪器感
      const subSegs = 36;
      for (let i = 0; i < subSegs; i++) {
        if (i % 3 === 2) continue;
        const a0 = (i / subSegs) * Math.PI * 2 - t * 0.24;
        const a1 = ((i + 0.85) / subSegs) * Math.PI * 2 - t * 0.24;
        const p0 = rot3({ x: Math.cos(a0) * 1.38, y: 0, z: Math.sin(a0) * 1.38 }, rx * 0.3 - 0.38, ry * 0.35, 0.42);
        const p1 = rot3({ x: Math.cos(a1) * 1.38, y: 0, z: Math.sin(a1) * 1.38 }, rx * 0.3 - 0.38, ry * 0.35, 0.42);
        const pr0 = project(p0, cx, cy, fov, scale);
        const pr1 = project(p1, cx, cy, fov, scale);
        faces.push({
          z: (p0.z + p1.z) * 0.5,
          pts: [
            [pr0[0], pr0[1]],
            [pr1[0], pr1[1]],
          ],
          fill: '',
          stroke: `rgba(186, 214, 255, ${(0.18 * energy).toFixed(3)})`,
          lineWidth: 0.95,
        });
      }

      faces.sort((u, v) => v.z - u.z);
      for (const f of faces) {
        ctx.beginPath();
        ctx.moveTo(f.pts[0][0], f.pts[0][1]);
        for (let k = 1; k < f.pts.length; k++) ctx.lineTo(f.pts[k][0], f.pts[k][1]);
        if (f.pts.length > 2) {
          ctx.closePath();
          if (f.fill) {
            ctx.fillStyle = f.fill;
            ctx.fill();
          }
        }
        if (f.stroke) {
          ctx.strokeStyle = f.stroke;
          ctx.lineWidth = f.lineWidth ?? 1;
          ctx.lineCap = 'round';
          ctx.stroke();
        }
      }

      // 中心星核高光
      const centerGlow = ctx.createRadialGradient(cx, cy, 0.5, cx, cy, 18 * energy);
      centerGlow.addColorStop(0, 'rgba(255, 255, 255, 0.92)');
      centerGlow.addColorStop(0.38, 'rgba(130, 184, 255, 0.45)');
      centerGlow.addColorStop(1, 'rgba(66, 133, 244, 0)');
      ctx.fillStyle = centerGlow;
      ctx.beginPath();
      ctx.arc(cx, cy, 18 * energy, 0, Math.PI * 2);
      ctx.fill();
    };

    /**
     * 可扩展通用 3D 八面体棱镜核心（DeepSeek / Qwen / ScrapBox 未来模型自动兜底）
     */
    const renderPrismCore = (
      cx: number,
      cy: number,
      t: number,
      rx: number,
      ry: number,
      scale: number,
      baseRgb: [number, number, number],
      energy: number
    ) => {
      const fov = 4.6;
      const verts: Vec3[] = [
        { x: 0, y: -1.0, z: 0 },
        { x: 0.86, y: 0, z: 0 },
        { x: 0, y: 0, z: 0.86 },
        { x: -0.86, y: 0, z: 0 },
        { x: 0, y: 0, z: -0.86 },
        { x: 0, y: 1.0, z: 0 },
      ].map((v) => rot3(v, rx, ry, t * 0.12));

      const idx: Array<[number, number, number]> = [
        [0, 1, 2],
        [0, 2, 3],
        [0, 3, 4],
        [0, 4, 1],
        [5, 2, 1],
        [5, 3, 2],
        [5, 4, 3],
        [5, 1, 4],
      ];

      const faces: RenderFace[] = idx.map(([i0, i1, i2]) => {
        const a = verts[i0];
        const b = verts[i1];
        const c = verts[i2];
        const n = faceNormal(a, b, c);
        const ndl = Math.abs(n.x * lightDir.x + n.y * lightDir.y + n.z * lightDir.z);
        const spec = Math.pow(clamp(Math.abs(n.z), 0, 1), 4);
        const pa = project(a, cx, cy, fov, scale);
        const pb = project(b, cx, cy, fov, scale);
        const pc = project(c, cx, cy, fov, scale);
        return {
          z: (a.z + b.z + c.z) / 3,
          pts: [
            [pa[0], pa[1]],
            [pb[0], pb[1]],
            [pc[0], pc[1]],
          ],
          fill: shadeRgb(baseRgb, 0.4 + ndl * 0.85, spec * 0.8, 0.82),
          stroke: `rgba(255, 238, 220, ${(0.24 + spec * 0.35) * energy})`,
          lineWidth: 1,
        };
      });

      faces.sort((u, v) => v.z - u.z);
      for (const f of faces) {
        ctx.beginPath();
        ctx.moveTo(f.pts[0][0], f.pts[0][1]);
        ctx.lineTo(f.pts[1][0], f.pts[1][1]);
        ctx.lineTo(f.pts[2][0], f.pts[2][1]);
        ctx.closePath();
        ctx.fillStyle = f.fill;
        ctx.fill();
        if (f.stroke) {
          ctx.strokeStyle = f.stroke;
          ctx.lineWidth = f.lineWidth ?? 1;
          ctx.stroke();
        }
      }
    };

    const drawParticles = (cx: number, cy: number, t: number, scale: number, rgbStr: string, energy: number) => {
      const fov = 4.6;
      for (const pt of PARTICLES) {
        const ang = pt.a + t * pt.speed * (isRunning ? 1.45 : 0.9);
        const pos = {
          x: Math.cos(ang) * pt.rad,
          y: pt.elev + Math.sin(t * 1.1 + pt.phase) * 0.08,
          z: Math.sin(ang) * pt.rad,
        };
        const [px, py, dep] = project(pos, cx, cy, fov, scale);
        const alpha = clamp((0.25 + 0.55 * (0.5 + 0.5 * Math.sin(t * 2.2 + pt.phase))) * dep * energy, 0.08, 0.85);
        ctx.fillStyle = `rgba(${rgbStr}, ${alpha.toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(px, py, pt.size * dep, 0, Math.PI * 2);
        ctx.fill();
      }
    };

    const renderFrame = (now: number) => {
      const t = (now - startTs) * 0.001;
      const hover = hoverRef.current;
      hover.cx += (hover.tx - hover.cx) * 0.09;
      hover.cy += (hover.ty - hover.cy) * 0.09;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      const cx = w * 0.5;
      // 柔和零重力悬浮呼吸
      const floatY = Math.sin(t * 1.65) * 3.4;
      const cy = h * 0.45 + floatY;
      const scale = Math.min(w * 0.23, h * 0.43);

      const speedMult = isCurrent && isRunning ? 1.25 : 0.82;
      const energy = isCurrent && isRunning ? 1.18 : hover.active ? 1.08 : 0.9;

      const rx = 0.24 + Math.sin(t * 0.55) * 0.12 + hover.cy * 0.42;
      const ry = t * 0.52 * speedMult + hover.cx * 0.65 + hover.dragYaw;

      const vendorRgbStr =
        vendorMeta.vendor === 'hunyuan'
          ? '56, 189, 248'
          : vendorMeta.vendor === 'google'
            ? '96, 165, 250'
            : vendorMeta.vendor === 'qwen'
              ? '167, 139, 250'
              : '232, 116, 59';

      // 背景中心柔和氛围光晕
      const aura = ctx.createRadialGradient(cx, cy, 4, cx, cy, scale * 1.85);
      aura.addColorStop(0, `rgba(${vendorRgbStr}, ${(0.18 * energy).toFixed(3)})`);
      aura.addColorStop(0.55, `rgba(${vendorRgbStr}, ${(0.05 * energy).toFixed(3)})`);
      aura.addColorStop(1, `rgba(${vendorRgbStr}, 0)`);
      ctx.fillStyle = aura;
      ctx.fillRect(0, 0, w, h);

      drawFloorGrid(cx, h * 0.48, t, vendorRgbStr, energy);
      drawParticles(cx, cy, t, scale, vendorRgbStr, energy * 0.85);

      if (vendorMeta.vendor === 'hunyuan') {
        renderHunyuan(cx, cy, t, rx, ry, scale, energy);
      } else if (vendorMeta.vendor === 'google') {
        renderGoogle(cx, cy, t, rx, ry, scale, energy);
      } else {
        const rgb: [number, number, number] =
          vendorMeta.vendor === 'qwen'
            ? [167, 139, 250]
            : vendorMeta.vendor === 'deepseek'
              ? [96, 165, 250]
              : [232, 116, 59];
        renderPrismCore(cx, cy, t, rx, ry, scale, rgb, energy);
      }
    };

    const canAnimate = () => pageActive && !document.hidden && visibleRef.current;

    const tick = (now: number) => {
      if (disposed) return;
      if (!canAnimate()) {
        raf = 0;
        return;
      }
      raf = window.requestAnimationFrame(tick);

      const minIntervalMs = hoverRef.current.active || hoverRef.current.dragging ? 16 : 33;
      if (now - lastDrawTs < minIntervalMs) return;
      lastDrawTs = now;
      renderFrame(now);
    };

    const scheduleLoop = () => {
      if (disposed || !canAnimate()) return;
      if (reducedMotion) {
        renderFrame(startTs);
        return;
      }
      if (!raf) {
        lastDrawTs = 0;
        raf = window.requestAnimationFrame(tick);
      }
    };

    const onVisibility = () => {
      if (canAnimate()) {
        scheduleLoop();
      } else if (raf) {
        window.cancelAnimationFrame(raf);
        raf = 0;
      }
    };

    resumeRafRef.current = scheduleLoop;
    document.addEventListener('visibilitychange', onVisibility);
    scheduleLoop();

    return () => {
      disposed = true;
      resumeRafRef.current = null;
      if (raf) window.cancelAnimationFrame(raf);
      document.removeEventListener('visibilitychange', onVisibility);
      ro?.disconnect();
    };
  }, [vendorMeta.vendor, isCurrent, isRunning, pageActive]);

  const onPointerMove = (e: PointerEvent) => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const rect = wrap.getBoundingClientRect();
    const nx = ((e.clientX - rect.left) / rect.width - 0.5) * 2;
    const ny = ((e.clientY - rect.top) / rect.height - 0.5) * 2;
    hoverRef.current.active = true;
    hoverRef.current.tx = clamp(nx, -1, 1);
    hoverRef.current.ty = clamp(ny, -1, 1);
    if (hoverRef.current.dragging) {
      hoverRef.current.dragYaw += (e.clientX - hoverRef.current.lastX) * 0.015;
      hoverRef.current.lastX = e.clientX;
    }
  };

  const onPointerDown = (e: PointerEvent) => {
    hoverRef.current.dragging = true;
    hoverRef.current.lastX = e.clientX;
  };

  const onPointerUp = () => {
    hoverRef.current.dragging = false;
  };

  const onPointerLeave = () => {
    hoverRef.current.active = false;
    hoverRef.current.dragging = false;
    hoverRef.current.tx = 0;
    hoverRef.current.ty = 0;
  };

  return (
    <div
      ref={wrapRef}
      class={`mu-model-stage is-${vendorMeta.vendor} ${isCurrent && isRunning ? 'is-live' : ''}`}
      onPointerMove={onPointerMove}
      onPointerDown={onPointerDown}
      onPointerUp={onPointerUp}
      onPointerLeave={onPointerLeave}
      title="拖动可旋转"
    >
      <canvas ref={canvasRef} class="mu-stage-canvas" aria-hidden="true" />
      <div class="mu-stage-hud mu-stage-hud-tl">
        <span class="mu-stage-brand">
          <i class="mu-stage-dot" />
          {vendorMeta.brandCn}
        </span>
        <span class="mu-stage-sub mono-num">{vendorMeta.brandEn}</span>
      </div>
      <div class="mu-stage-hud mu-stage-hud-tr mono-num">
        <span>{paramsLabel}</span>
      </div>
      <div class="mu-stage-hud mu-stage-hud-bl mono-num">
        <span>{vendorMeta.archTag}</span>
      </div>
      <div class="mu-stage-hud mu-stage-hud-br">
        <span>{isCurrent && isRunning ? '运行中' : isCurrent ? '当前' : ''}</span>
      </div>
    </div>
  );
}

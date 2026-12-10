import { useCallback, useEffect, useState } from 'preact/hooks';
import type { I18nKey } from '../i18n';
import type { View } from '../types';
import { Icon } from './Icon';

interface OnboardingModalProps {
  open: boolean;
  t: (key: I18nKey, vars?: Record<string, string | number>) => string;
  onClose: () => void;
  onNavigate: (view: View) => void;
}

interface GuideStepDef {
  selector: string;
  placement: 'right' | 'bottom-left';
  pillRing?: boolean;
  view?: View;
  titleKey: I18nKey;
  descKey: I18nKey;
}

interface SpotlightBox {
  x: number;
  y: number;
  w: number;
  h: number;
  vw: number;
  vh: number;
}

const GUIDE_STEPS: GuideStepDef[] = [
  {
    selector: '[data-guide="env"]',
    placement: 'bottom-left',
    titleKey: 'guide.c1.title',
    descKey: 'guide.c1.desc',
  },
  {
    selector: '[data-guide="nav-models"]',
    placement: 'right',
    view: 'models',
    titleKey: 'guide.c2.title',
    descKey: 'guide.c2.desc',
  },
  {
    selector: '[data-guide="nav-rustplus"]',
    placement: 'right',
    view: 'rustplus',
    titleKey: 'guide.c3.title',
    descKey: 'guide.c3.desc',
  },
  {
    selector: '[data-guide="nav-translate"]',
    placement: 'right',
    view: 'translate',
    titleKey: 'guide.c4.title',
    descKey: 'guide.c4.desc',
  },
  {
    selector: '[data-guide="nav-bot"]',
    placement: 'right',
    view: 'bot',
    titleKey: 'guide.c5.title',
    descKey: 'guide.c5.desc',
  },
  {
    selector: '[data-guide="guide-trigger"]',
    placement: 'bottom-left',
    pillRing: true,
    titleKey: 'guide.c6.title',
    descKey: 'guide.c6.desc',
  },
];

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

/** 聚光灯圈选 + 箭头指示的极简新手操作引导 */
export function OnboardingModal({ open, t, onClose, onNavigate }: OnboardingModalProps) {
  const [step, setStep] = useState(0);
  const [box, setBox] = useState<SpotlightBox | null>(null);

  const cur = GUIDE_STEPS[step] || GUIDE_STEPS[0];

  const measureTarget = useCallback(() => {
    const el = document.querySelector(cur.selector) as HTMLElement | null;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    if (!el) {
      setBox(null);
      return;
    }
    const r = el.getBoundingClientRect();
    const pad = cur.pillRing ? 5 : 6;
    setBox({
      x: r.left - pad,
      y: r.top - pad,
      w: r.width + pad * 2,
      h: r.height + pad * 2,
      vw,
      vh,
    });
  }, [cur.selector, cur.pillRing]);

  // 每次打开引导重置回第一步
  useEffect(() => {
    if (open) setStep(0);
  }, [open]);

  // 切换步骤时同步切到对应功能页并重新测量高亮目标
  useEffect(() => {
    if (!open) return;
    if (cur.view) onNavigate(cur.view);
    const raf = window.requestAnimationFrame(measureTarget);
    const timer = window.setTimeout(measureTarget, 80);
    window.addEventListener('resize', measureTarget);
    return () => {
      window.cancelAnimationFrame(raf);
      window.clearTimeout(timer);
      window.removeEventListener('resize', measureTarget);
    };
  }, [open, step, cur.view, onNavigate, measureTarget]);

  // 键盘快捷：ESC 跳过，左右键/回车切步
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      } else if (e.key === 'ArrowRight' || e.key === 'Enter') {
        e.preventDefault();
        setStep((prev) => {
          if (prev >= GUIDE_STEPS.length - 1) {
            onClose();
            return prev;
          }
          return prev + 1;
        });
      } else if (e.key === 'ArrowLeft') {
        setStep((prev) => Math.max(0, prev - 1));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open || !box) return null;

  const isFirst = step === 0;
  const isLast = step === GUIDE_STEPS.length - 1;

  const cardW = 286;
  const cardH = 136;

  let cardX: number;
  let cardY: number;
  let startX: number;
  let startY: number;
  let endX: number;
  let endY: number;
  let ctrlX: number;
  let ctrlY: number;

  if (cur.placement === 'bottom-left') {
    cardX = clamp(box.x + box.w - cardW - 18, 16, box.vw - cardW - 16);
    cardY = clamp(box.y + box.h + 56, 16, box.vh - cardH - 16);
    startX = cardX + cardW - 42;
    startY = cardY - 6;
    endX = box.x + box.w / 2;
    endY = box.y + box.h + 9;
    ctrlX = Math.max(startX, endX) + 26;
    ctrlY = (startY + endY) / 2;
  } else {
    cardX = clamp(box.x + box.w + 68, 16, box.vw - cardW - 16);
    cardY = clamp(box.y + box.h / 2 - cardH / 2, 16, box.vh - cardH - 16);
    startX = cardX - 6;
    startY = cardY + cardH / 2;
    endX = box.x + box.w + 10;
    endY = box.y + box.h / 2;
    ctrlX = (startX + endX) / 2;
    ctrlY = Math.min(startY, endY) - 18;
  }

  const arrowPath = `M ${startX.toFixed(1)} ${startY.toFixed(1)} Q ${ctrlX.toFixed(1)} ${ctrlY.toFixed(1)} ${endX.toFixed(1)} ${endY.toFixed(1)}`;

  return (
    <div class="coach-layer" role="dialog" aria-modal="true" aria-label={t('tb.guideBtn')}>
      {/* 聚光灯高亮圈（超大暗幕外阴影实现镂空聚焦 + 平滑位移） */}
      <div
        class={`coach-ring ${cur.pillRing ? 'is-pill' : ''}`}
        style={`left:${box.x}px;top:${box.y}px;width:${box.w}px;height:${box.h}px;`}
        aria-hidden="true"
      />

      {/* 指向目标的弧形箭头 */}
      <svg
        class="coach-arrow-svg"
        width={box.vw}
        height={box.vh}
        viewBox={`0 0 ${box.vw} ${box.vh}`}
        aria-hidden="true"
      >
        <defs>
          <marker
            id="coach-arrowhead"
            markerWidth="9"
            markerHeight="9"
            refX="7"
            refY="4.5"
            orient="auto"
          >
            <path d="M1.5 1.5 L7.5 4.5 L1.5 7.5" fill="none" stroke="#f08752" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
          </marker>
        </defs>
        <path
          d={arrowPath}
          fill="none"
          stroke="#f08752"
          stroke-width="2.4"
          stroke-linecap="round"
          stroke-dasharray="5 4"
          marker-end="url(#coach-arrowhead)"
        />
      </svg>

      {/* 极简气泡提示卡 */}
      <div
        class="coach-tip"
        key={step}
        style={`left:${cardX}px;top:${cardY}px;width:${cardW}px;`}
      >
        <div class="coach-tip-top">
          <span class="coach-step-count mono-num">
            {step + 1} / {GUIDE_STEPS.length}
          </span>
          <button type="button" class="coach-skip" onClick={onClose}>
            {t('guide.skip')}
          </button>
        </div>

        <h3 class="coach-title">{t(cur.titleKey)}</h3>
        <p class="coach-desc">{t(cur.descKey)}</p>

        <div class="coach-foot">
          <div class="coach-dots" aria-hidden="true">
            {GUIDE_STEPS.map((_, idx) => (
              <span key={idx} class={`coach-dot ${idx === step ? 'is-active' : idx < step ? 'is-done' : ''}`} />
            ))}
          </div>
          <div class="coach-btns">
            {!isFirst && (
              <button
                type="button"
                class="btn btn-ghost coach-btn"
                onClick={() => setStep((prev) => Math.max(0, prev - 1))}
              >
                {t('guide.prev')}
              </button>
            )}
            {isLast ? (
              <button type="button" class="btn btn-primary coach-btn" onClick={onClose}>
                <Icon name="check" size={13} />
                <span>{t('guide.finish')}</span>
              </button>
            ) : (
              <button
                type="button"
                class="btn btn-primary coach-btn"
                onClick={() => setStep((prev) => Math.min(GUIDE_STEPS.length - 1, prev + 1))}
              >
                <span>{t('guide.next')}</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

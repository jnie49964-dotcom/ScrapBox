import { useEffect, useState } from 'preact/hooks';
import { APP_VERSION, desktopWindowAction, isFramelessDesktop, windowAction } from '../api';
import type { I18nKey } from '../i18n';
import type { LocalEngineStatus, RustPlusState } from '../types';
import { Icon } from './Icon';

interface TitleBarProps {
  engine: LocalEngineStatus | null;
  rustplus: RustPlusState;
  t: (key: I18nKey, vars?: Record<string, string | number>) => string;
  envMissing?: boolean;
  envBusy?: boolean;
  envPercent?: number;
  onOpenEnvSetup?: () => void;
  onOpenGuide?: () => void;
  onRequestClose?: () => void;
}

const RESIZE_DIRS = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'] as const;

/** 无边框桌面自定义标题栏与边缘缩放热区 */
export function TitleBar({
  engine,
  rustplus,
  t,
  envMissing = false,
  envBusy = false,
  envPercent = 0,
  onOpenEnvSetup,
  onOpenGuide,
  onRequestClose,
}: TitleBarProps) {
  const frameless = isFramelessDesktop();
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    if (!frameless) return;
    const onWinState = (ev: Event) => {
      const detail = (ev as CustomEvent<{ maximized?: boolean }>).detail;
      if (detail && typeof detail.maximized === 'boolean') {
        setMaximized(detail.maximized);
      }
    };
    window.addEventListener('scrapbox:window-state', onWinState);
    return () => window.removeEventListener('scrapbox:window-state', onWinState);
  }, [frameless]);

  if (!frameless) return null;

  const isActionButton = (target: EventTarget | null) =>
    target instanceof Element && Boolean(target.closest('.tb-btn, .tb-lang-switch, .tb-guide-btn'));

  const onBarMouseDown = (e: MouseEvent) => {
    if (e.button !== 0 || isActionButton(e.target)) return;
    desktopWindowAction('win:drag');
  };

  const onBarDoubleClick = (e: MouseEvent) => {
    if (isActionButton(e.target)) return;
    windowAction('toggle-max');
  };

  const statusTone = rustplus.connected
    ? 'is-ok'
    : engine?.running
      ? 'is-ok'
      : rustplus.connecting
        ? 'is-warn'
        : 'is-idle';

  const rawModelName = (engine?.modelName || '').trim();
  const modelShort = /v6\.0\s*lite\+/i.test(rawModelName) || /v6-half|28l/i.test(engine?.activeModelId || '')
    ? 'ScrapBox v6.0 Lite+'
    : /v6\.0\s*pro/i.test(rawModelName) || /v6-pro/i.test(engine?.activeModelId || '')
      ? 'ScrapBox v6.0 Pro'
      : engine?.modelFamily === 'translategemma' || /tg4b|4b/i.test(rawModelName)
        ? 'ScrapBox v2.0 Pro'
        : 'ScrapBox v1.0 Lite';

  const statusText = rustplus.connected
    ? t('tb.statusConnected', { server: rustplus.serverName || 'Rust+' })
    : engine?.running
      ? `${modelShort} · ${t('nav.running')}`
      : rustplus.connecting
        ? t('tb.statusConnecting')
        : engine?.installed
          ? `${modelShort} · ${t('nav.stopped')}`
          : t('tb.statusNoModel');

  return (
    <>
      <header class="titlebar" onMouseDown={onBarMouseDown} onDblClick={onBarDoubleClick}>
        <div class="tb-brand">
          <img src="/logo.png" alt="ScrapBox" class="tb-logo" />
          <span class="tb-name">ScrapBox</span>
          <span class="tb-ver">v{APP_VERSION}</span>
          <span class={`tb-pill ${statusTone}`} title={statusText}>
            <span class="tb-pill-dot" aria-hidden="true" />
            <span class="tb-pill-text">{statusText}</span>
          </span>
        </div>

        <div class="tb-drag" aria-hidden="true" />

        <div class="tb-controls">
          {onOpenGuide && (
            <button
              type="button"
              data-guide="guide-trigger"
              class="tb-guide-btn"
              aria-label={t('tb.guideTip')}
              title={t('tb.guideTip')}
              onClick={onOpenGuide}
            >
              <Icon name="help" size={13} />
              <span>{t('tb.guideBtn')}</span>
            </button>
          )}

          {onOpenEnvSetup && (
            <button
              type="button"
              data-guide="env"
              class={`tb-btn tb-env-btn ${envBusy ? 'is-busy' : envMissing ? 'is-warn' : ''}`}
              aria-label={t('tb.envTip')}
              title={
                envBusy
                  ? t('tb.envBusyTip', { percent: envPercent })
                  : envMissing
                    ? t('tb.envMissingTip')
                    : t('tb.envTip')
              }
              onClick={onOpenEnvSetup}
            >
              <Icon name="gear" size={15} class={envBusy ? 'is-spin-icon' : ''} />
              {(envMissing || envBusy) && <span class="tb-env-dot" aria-hidden="true" />}
            </button>
          )}
          <button
            type="button"
            class="tb-btn"
            aria-label={t('tb.minimize')}
            title={t('tb.minimize')}
            onClick={() => windowAction('minimize')}
          >
            <Icon name="minimize" size={14} />
          </button>
          <button
            type="button"
            class="tb-btn"
            aria-label={maximized ? t('tb.restore') : t('tb.maximize')}
            title={maximized ? t('tb.restore') : t('tb.maximize')}
            onClick={() => windowAction('toggle-max')}
          >
            <Icon name={maximized ? 'restore' : 'maximize'} size={13} />
          </button>
          <button
            type="button"
            class="tb-btn tb-close"
            aria-label={t('tb.close')}
            title={t('tb.close')}
            onClick={() => (onRequestClose ? onRequestClose() : windowAction('close'))}
          >
            <Icon name="close" size={14} />
          </button>
        </div>
      </header>

      {!maximized &&
        RESIZE_DIRS.map((dir) => (
          <div
            key={dir}
            class={`win-resize win-resize-${dir}`}
            aria-hidden="true"
            onMouseDown={(e) => {
              if (e.button === 0) desktopWindowAction(`win:resize:${dir}`);
            }}
          />
        ))}
    </>
  );
}

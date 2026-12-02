import { useEffect, useState } from 'preact/hooks';
import type { I18nKey } from '../i18n';
import { Icon } from './Icon';

interface CloseConfirmModalProps {
  open: boolean;
  t: (key: I18nKey, vars?: Record<string, string | number>) => string;
  onCancel: () => void;
  onConfirm: (action: 'tray' | 'exit', remember: boolean) => void;
}

/** 点击主窗口关闭按钮时的确认弹窗（支持最小化托盘 / 彻底退出与记住选择） */
export function CloseConfirmModal({ open, t, onCancel, onConfirm }: CloseConfirmModalProps) {
  const [choice, setChoice] = useState<'tray' | 'exit'>('tray');
  const [remember, setRemember] = useState(false);

  useEffect(() => {
    if (!open) return;
    setChoice('tray');
    setRemember(false);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onCancel]);

  if (!open) return null;

  return (
    <div class="env-backdrop" role="dialog" aria-modal="true" aria-label={t('close.title')} onClick={onCancel}>
      <div class="env-modal close-modal" onClick={(e) => e.stopPropagation()}>
        <header class="env-head">
          <div class="env-title-wrap">
            <span class="env-hero-icon">
              <Icon name="power" size={20} />
            </span>
            <div>
              <h2>{t('close.title')}</h2>
              <p class="muted">{t('close.subtitle')}</p>
            </div>
          </div>
          <button type="button" class="icon-btn" aria-label={t('close.cancel')} onClick={onCancel}>
            <Icon name="close" size={16} />
          </button>
        </header>

        <div class="close-options" role="radiogroup" aria-label={t('close.title')}>
          <button
            type="button"
            role="radio"
            aria-checked={choice === 'tray'}
            class={`close-opt-card ${choice === 'tray' ? 'is-selected' : ''}`}
            onClick={() => setChoice('tray')}
          >
            <span class="close-opt-icon">
              <Icon name="minimize" size={18} />
            </span>
            <span class="close-opt-copy">
              <b>{t('close.trayTitle')}</b>
              <small>{t('close.trayDesc')}</small>
            </span>
            <span class="close-opt-radio" aria-hidden="true">
              {choice === 'tray' && <Icon name="check" size={12} />}
            </span>
          </button>

          <button
            type="button"
            role="radio"
            aria-checked={choice === 'exit'}
            class={`close-opt-card is-danger ${choice === 'exit' ? 'is-selected' : ''}`}
            onClick={() => setChoice('exit')}
          >
            <span class="close-opt-icon">
              <Icon name="power" size={18} />
            </span>
            <span class="close-opt-copy">
              <b>{t('close.exitTitle')}</b>
              <small>{t('close.exitDesc')}</small>
            </span>
            <span class="close-opt-radio" aria-hidden="true">
              {choice === 'exit' && <Icon name="check" size={12} />}
            </span>
          </button>
        </div>

        <label class="close-remember">
          <input
            type="checkbox"
            checked={remember}
            onChange={(e) => setRemember((e.target as HTMLInputElement).checked)}
          />
          <span>{t('close.remember')}</span>
        </label>

        <footer class="env-foot">
          <span />
          <div class="env-foot-right">
            <button type="button" class="btn btn-ghost" onClick={onCancel}>
              {t('close.cancel')}
            </button>
            <button
              type="button"
              class={`btn ${choice === 'exit' ? 'btn-danger-solid' : 'btn-primary'}`}
              onClick={() => onConfirm(choice, remember)}
            >
              {t('close.confirm')}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}

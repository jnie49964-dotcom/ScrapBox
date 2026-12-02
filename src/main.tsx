import { render } from 'preact';
import { App } from './App';
import './styles.css';

// 全局轻量点击波纹反馈（仅对主要可交互按钮生效，动画结束自动销毁 DOM）
if (typeof document !== 'undefined') {
  const syncHiddenState = () => {
    document.documentElement.classList.toggle('is-hidden', document.hidden);
  };
  syncHiddenState();
  document.addEventListener('visibilitychange', syncHiddenState);

  document.addEventListener(
    'pointerdown',
    (ev) => {
      if (ev.button !== 0 || !(ev.target instanceof Element)) return;
      const host = ev.target.closest<HTMLElement>('.btn, .rail-btn, .chip, .tb-btn');
      if (!host || (host as HTMLButtonElement).disabled) return;
      const rect = host.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      const size = Math.max(rect.width, rect.height) * 1.45;
      const span = document.createElement('span');
      span.className = 'sb-ripple';
      span.style.width = `${size}px`;
      span.style.height = `${size}px`;
      span.style.left = `${ev.clientX - rect.left - size / 2}px`;
      span.style.top = `${ev.clientY - rect.top - size / 2}px`;
      host.appendChild(span);
      window.setTimeout(() => span.remove(), 560);
    },
    { passive: true }
  );
}

render(<App />, document.getElementById('app')!);

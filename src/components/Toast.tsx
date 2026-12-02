import type { ToastItem } from '../types';
import { Icon } from './Icon';

export function ToastStack({ items }: { items: ToastItem[] }) {
  return (
    <div class="toast-stack" role="status" aria-live="polite">
      {items.map((t) => (
        <div key={t.id} class={`toast toast-${t.kind}`}>
          <Icon name={t.kind === 'success' ? 'check' : t.kind === 'warn' ? 'alert' : 'info'} size={16} />
          <span>{t.message}</span>
        </div>
      ))}
    </div>
  );
}

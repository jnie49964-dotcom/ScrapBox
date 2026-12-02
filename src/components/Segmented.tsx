interface SegmentedProps<T extends string> {
  value: T;
  options: Array<{ value: T; label: string }>;
  onChange: (v: T) => void;
  label: string;
  size?: 'sm' | 'md';
  disabled?: boolean;
}

/** 分段控件：滑块随选中项平滑移动 */
export function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
  size = 'md',
  disabled = false,
}: SegmentedProps<T>) {
  const idx = Math.max(0, options.findIndex((o) => o.value === value));
  return (
    <div
      class={`seg seg-${size} ${disabled ? 'is-disabled' : ''}`}
      role="radiogroup"
      aria-label={label}
      aria-disabled={disabled}
      style={`--seg-n:${options.length};--seg-i:${idx}`}
    >
      <span class="seg-thumb" aria-hidden="true" />
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          disabled={disabled}
          aria-checked={o.value === value}
          class={`seg-item ${o.value === value ? 'is-active' : ''}`}
          onClick={() => {
            if (!disabled) onChange(o.value);
          }}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

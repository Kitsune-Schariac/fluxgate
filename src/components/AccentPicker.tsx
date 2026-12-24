import type { ThemeController } from '../hooks/useTheme';
import { ACCENT_PRESETS } from '../lib/accent';

/** 强调色四选一。色块挂着自己的 data-accent，颜色直接从 index.css 来 */
export function AccentPicker({ theme }: { theme: ThemeController }) {
  return (
    <div role="radiogroup" aria-label="强调色" className="flex items-center gap-1">
      {ACCENT_PRESETS.map((preset) => (
        <button
          key={preset.id}
          type="button"
          role="radio"
          aria-checked={theme.accent === preset.id}
          aria-label={preset.label}
          title={preset.label}
          data-accent={preset.id}
          className="swatch"
          onClick={() => {
            theme.setAccent(preset.id);
          }}
        />
      ))}
    </div>
  );
}

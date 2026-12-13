const STORAGE_KEY = 'erp_ui_zoom';

export const MIN_UI_ZOOM = 0.85;
export const MAX_UI_ZOOM = 1.25;
export const UI_ZOOM_STEP = 0.05;
export const DEFAULT_UI_ZOOM = 1.0;

export function clampUiZoom(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_UI_ZOOM;
  const rounded = Math.round(value / UI_ZOOM_STEP) * UI_ZOOM_STEP;
  return Math.min(MAX_UI_ZOOM, Math.max(MIN_UI_ZOOM, Math.round(rounded * 100) / 100));
}

export function getSavedUiZoom(): number {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_UI_ZOOM;
    return clampUiZoom(parseFloat(raw));
  } catch {
    return DEFAULT_UI_ZOOM;
  }
}

export function applyUiZoom(factor: number): number {
  const clamped = clampUiZoom(factor);
  try {
    localStorage.setItem(STORAGE_KEY, String(clamped));
  } catch {
    // Ignore storage errors
  }

  const electronApi = typeof window !== 'undefined' ? (window as any).electronAPI : null;
  if (electronApi?.setZoomFactor) {
    // Inside Electron, use native proportional zoom factor (keeps every section/layout aligned)
    if (typeof document !== 'undefined') {
      (document.documentElement.style as any).zoom = '';
    }
    void electronApi.setZoomFactor(clamped).catch(() => {});
  } else if (typeof document !== 'undefined') {
    // Browser fallback: CSS zoom scales sections & fonts proportionally together
    (document.documentElement.style as any).zoom = clamped === 1 ? '' : String(clamped);
  }

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('erp:ui-zoom-changed', { detail: clamped }));
  }

  return clamped;
}

export function initUiZoomAndShortcuts(): () => void {
  const initial = getSavedUiZoom();
  applyUiZoom(initial);

  const handleKeyDown = (e: KeyboardEvent) => {
    if (!e.ctrlKey || e.altKey || e.metaKey) return;
    if (e.key === '+' || e.key === '=') {
      e.preventDefault();
      applyUiZoom(getSavedUiZoom() + UI_ZOOM_STEP);
    } else if (e.key === '-' || e.key === '_') {
      e.preventDefault();
      applyUiZoom(getSavedUiZoom() - UI_ZOOM_STEP);
    } else if (e.key === '0') {
      e.preventDefault();
      applyUiZoom(DEFAULT_UI_ZOOM);
    }
  };

  window.addEventListener('keydown', handleKeyDown);
  return () => window.removeEventListener('keydown', handleKeyDown);
}

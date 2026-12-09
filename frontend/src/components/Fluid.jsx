import { useEffect, useId, useRef, useState } from 'react';
import './fluid.css';

// Fluid progress visuals — LiquidFill (round gauge), LiquidBar (horizontal)
// and AnimatedNumber (counter).
//
// Contract: these components only ever display the value they are given.
// The caller computes it from API data (e.g. accepted / ordered quantity);
// nothing here invents, randomises or rounds-up a value. When the value is
// unknown (null / NaN) the gauge stays empty and shows "—", never 0%.
//
// Motion: the fill level eases to each new value (CSS transition), the wave
// drifts slowly (CSS animation). Both are disabled for users who prefer
// reduced motion — the gauge then jumps straight to the exact level.

const TONES = { accent: 'var(--accent)', ok: 'var(--ok)', warning: 'var(--warning)', danger: 'var(--danger)', brand: 'var(--brand)' };

export function clampPct(v) {
  const n = Number(v);
  if (v === null || v === undefined || v === '' || !Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, n));
}

/** ratio → percentage (null when the denominator is 0 / missing). */
export function pctOf(part, whole) {
  const w = Number(whole);
  if (!Number.isFinite(w) || w <= 0) return null;
  return clampPct((Number(part || 0) / w) * 100);
}

export function usePrefersReducedMotion() {
  const query = '(prefers-reduced-motion: reduce)';
  const [reduced, setReduced] = useState(() => (typeof window !== 'undefined' && window.matchMedia ? window.matchMedia(query).matches : false));
  useEffect(() => {
    const m = window.matchMedia?.(query);
    if (!m) return undefined;
    const on = () => setReduced(m.matches);
    m.addEventListener?.('change', on);
    return () => m.removeEventListener?.('change', on);
  }, []);
  return reduced;
}

// Start at the empty level, then move to the real value on the next frame so
// the first render also "fills" (and later changes ease from the old level).
function useEasedLevel(pct, reduced) {
  const [shown, setShown] = useState(reduced ? pct : null);
  useEffect(() => {
    if (reduced) { setShown(pct); return undefined; }
    const raf = requestAnimationFrame(() => setShown(pct));
    return () => cancelAnimationFrame(raf);
  }, [pct, reduced]);
  return shown;
}

const fmtPct = (p, digits) => (p === null ? '—' : `${p.toFixed(p > 0 && p < 1 ? 1 : digits)}%`);

/**
 * Round liquid gauge.
 * value: 0–100 (or null). label: caption under the number. detail: small text
 * (e.g. "1,240 of 2,000 units"). tone: accent | ok | warning | danger | brand.
 */
export function LiquidFill({ value, label, detail, size = 128, tone = 'accent', digits = 0, title }) {
  const pct = clampPct(value);
  const reduced = usePrefersReducedMotion();
  const shown = useEasedLevel(pct, reduced);
  const clip = `lf-clip-${useId().replace(/:/g, '')}`;
  // viewBox 0..100. Liquid surface y: 104 (hidden below the rim) → −6 (crest above).
  const y = 104 - (shown ?? 0) * 1.1;
  const color = TONES[tone] || tone;
  return (
    <div className="lf" style={{ width: size }} title={title}>
      <svg
        className="lf-svg" width={size} height={size} viewBox="0 0 100 100"
        role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct ?? undefined}
        aria-valuetext={pct === null ? 'No data' : `${pct.toFixed(digits)} percent`} aria-label={label || 'Progress'}
      >
        <defs><clipPath id={clip}><circle cx="50" cy="50" r="46" /></clipPath></defs>
        <circle cx="50" cy="50" r="46" className="lf-bowl" />
        <g clipPath={`url(#${clip})`}>
          <g className="lf-level" style={{ transform: `translateY(${y}px)` }}>
            <path className="lf-wave back" style={{ fill: color }} d={WAVE} />
            <path className="lf-wave front" style={{ fill: color }} d={WAVE} />
          </g>
        </g>
        <circle cx="50" cy="50" r="48" className="lf-rim" style={{ stroke: color }} />
        <text x="50" y={detail || label ? 50 : 54} textAnchor="middle" className={`lf-num ${pct !== null && pct >= 55 ? 'on-liquid' : ''}`}>{fmtPct(pct, digits)}</text>
      </svg>
      {label && <div className="lf-label">{label}</div>}
      {detail && <div className="lf-detail">{detail}</div>}
    </div>
  );
}

// Two wave periods (0..200) so a −100 translate loops seamlessly; body reaches 120.
const WAVE = 'M0 0 Q12.5 -4 25 0 T50 0 T75 0 T100 0 T125 0 T150 0 T175 0 T200 0 V120 H0 Z';

/** Horizontal liquid bar for table rows and compact cards. */
export function LiquidBar({ value, label, tone = 'accent', showValue = true, digits = 0, height = 10 }) {
  const pct = clampPct(value);
  const reduced = usePrefersReducedMotion();
  const shown = useEasedLevel(pct, reduced);
  const color = TONES[tone] || tone;
  return (
    <div className="lb" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct ?? undefined} aria-label={label || 'Progress'}
      aria-valuetext={pct === null ? 'No data' : `${pct.toFixed(digits)} percent`}>
      <span className="lb-track" style={{ height }}>
        <span className={`lb-fill ${shown >= 100 ? 'full' : ''}`} style={{ width: `${shown ?? 0}%`, background: color }} />
      </span>
      {showValue && <span className="lb-val">{fmtPct(pct, digits)}</span>}
    </div>
  );
}

/**
 * Counts from the previously shown number to `value` (easeOutCubic). The final
 * frame is always exactly `value`. format: (n) => string.
 */
export function AnimatedNumber({ value, format = (n) => Math.round(n).toLocaleString('en-IN'), duration = 700 }) {
  const target = Number(value) || 0;
  const reduced = usePrefersReducedMotion();
  const [n, setN] = useState(reduced ? target : 0);
  const from = useRef(reduced ? target : 0);
  useEffect(() => {
    if (reduced || document.hidden) { from.current = target; setN(target); return undefined; }
    const start = performance.now();
    const a = from.current;
    let raf;
    const step = (t) => {
      const k = Math.min(1, (t - start) / duration);
      const v = k >= 1 ? target : a + (target - a) * (1 - (1 - k) ** 3);
      from.current = v;
      setN(v);
      if (k < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [target, reduced, duration]);
  return <span className="anum">{format(n)}</span>;
}

import { it, expect, describe, vi } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import { LiquidFill, LiquidBar, AnimatedNumber, clampPct, pctOf } from '../src/components/Fluid.jsx';

describe('fluid helpers', () => {
  it('pctOf is the exact ratio, clamped to 0–100', () => {
    expect(pctOf(25, 100)).toBe(25);
    expect(pctOf(1, 3)).toBeCloseTo(33.333, 2);
    expect(pctOf(150, 100)).toBe(100);
    expect(pctOf(0, 40)).toBe(0);
  });
  it('pctOf returns null (no data) when there is nothing to measure', () => {
    expect(pctOf(5, 0)).toBeNull();
    expect(pctOf(5, null)).toBeNull();
    expect(pctOf(5, undefined)).toBeNull();
  });
  it('clampPct rejects non-numbers instead of inventing 0', () => {
    expect(clampPct(null)).toBeNull();
    expect(clampPct('')).toBeNull();
    expect(clampPct('abc')).toBeNull();
    expect(clampPct(-4)).toBe(0);
    expect(clampPct('62.5')).toBe(62.5);
  });
});

describe('LiquidFill / LiquidBar', () => {
  it('shows the given value and exposes it to assistive tech', () => {
    render(<LiquidFill value={75} label="Goods received" />);
    const meter = screen.getByRole('meter', { name: 'Goods received' });
    expect(meter.getAttribute('aria-valuenow')).toBe('75');
    expect(screen.getByText('75%')).toBeTruthy();
  });
  it('shows an em dash, not 0%, when the value is unknown', () => {
    render(<LiquidFill value={null} label="Shipments delivered" />);
    expect(screen.getByText('—')).toBeTruthy();
    expect(screen.getByRole('meter').getAttribute('aria-valuetext')).toBe('No data');
  });
  it('LiquidBar renders the exact percentage', () => {
    render(<LiquidBar value={pctOf(1, 8)} digits={1} label="Share" />);
    expect(screen.getByText('12.5%')).toBeTruthy();
  });
});

describe('AnimatedNumber', () => {
  it('always lands exactly on the target value', async () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'] });
    render(<AnimatedNumber value={1234} duration={300} />);
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(screen.getByText('1,234')).toBeTruthy();
    vi.useRealTimers();
  });
});

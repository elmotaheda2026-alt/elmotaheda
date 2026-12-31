import { clsx, ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function formatWholeCurrency(amount: number, currency: string = 'جنيه'): string {
  const num = Number(amount || 0);
  const cur = currency || 'جنيه';
  if (Math.abs(num) < 0.0001 || Object.is(num, -0)) {
    return `0 ${cur}`;
  }
  const rounded = Math.round(num);
  const normalized = Object.is(rounded, -0) || rounded === 0 ? 0 : rounded;
  return `${new Intl.NumberFormat('en-US', {
    maximumFractionDigits: 0,
    minimumFractionDigits: 0,
  }).format(normalized)} ${cur}`;
}

export function formatExactCurrency(amount: number, currency: string = 'جنيه'): string {
  const num = Number(amount || 0);
  const cur = currency || 'جنيه';
  if (Math.abs(num) < 0.0001 || Object.is(num, -0)) {
    return `0 ${cur}`;
  }
  const rounded = Number(num.toFixed(2));
  const normalized = Object.is(rounded, -0) || rounded === 0 ? 0 : rounded;
  const hasDecimals = Math.abs(normalized - Math.trunc(normalized)) > 0.001;
  return `${new Intl.NumberFormat('en-US', {
    minimumFractionDigits: hasDecimals ? 2 : 0,
    maximumFractionDigits: 2,
  }).format(normalized)} ${cur}`;
}

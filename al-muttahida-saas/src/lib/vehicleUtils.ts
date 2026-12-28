import type { SaleItem } from '../types';
import { escapeHtml } from './htmlUtils';

export interface VehicleSpecEntry {
  key: 'chassisNumber' | 'motorNumber' | 'modelYear' | 'plateNumber' | 'vehicleNotes';
  label: string;
  value: string;
}

const clean = (v?: string | null): string => (typeof v === 'string' ? v.trim() : '');

/**
 * Returns ONLY the vehicle identifier fields that actually have a non-empty value.
 * Never returns empty placeholders, dashes, or zeros.
 */
export function getVehicleSpecEntries(item?: Partial<SaleItem> | null): VehicleSpecEntry[] {
  if (!item || !item.isVehicle) return [];
  const entries: VehicleSpecEntry[] = [];
  const chassis = clean(item.chassisNumber);
  const motor = clean(item.motorNumber);
  const model = clean(item.modelYear);
  const plate = clean(item.plateNumber);
  const notes = clean(item.vehicleNotes);

  if (chassis) entries.push({ key: 'chassisNumber', label: 'الشاسيه', value: chassis });
  if (motor) entries.push({ key: 'motorNumber', label: 'الموتور', value: motor });
  if (model) entries.push({ key: 'modelYear', label: 'الموديل', value: model });
  if (plate) entries.push({ key: 'plateNumber', label: 'اللوحة', value: plate });
  if (notes) entries.push({ key: 'vehicleNotes', label: 'ملاحظات', value: notes });

  return entries;
}

export function formatVehicleSpecsText(item?: Partial<SaleItem> | null, separator = ' | '): string {
  const entries = getVehicleSpecEntries(item);
  if (entries.length === 0) return '';
  return entries.map((e) => `${e.label}: ${e.value}`).join(separator);
}

/**
 * Returns an escaped HTML sub-line for print templates containing ONLY filled fields,
 * or an empty string if the item is not a vehicle or no vehicle fields were entered.
 */
export function formatVehicleSpecsHtml(item?: Partial<SaleItem> | null): string {
  const entries = getVehicleSpecEntries(item);
  if (entries.length === 0) return '';
  const parts = entries
    .map((e) => {
      const valHtml =
        e.key === 'chassisNumber' || e.key === 'motorNumber' || e.key === 'plateNumber'
          ? `<span dir="ltr" style="font-family:monospace;font-weight:700;">${escapeHtml(e.value)}</span>`
          : `<span style="font-weight:700;">${escapeHtml(e.value)}</span>`;
      return `<span>${escapeHtml(e.label)}: ${valHtml}</span>`;
    })
    .join(' <span style="color:#64748b;">•</span> ');
  return `<div style="font-size:11px;font-weight:600;color:#1e293b;margin-top:3px;line-height:1.5;">${parts}</div>`;
}

import React, { useEffect, useRef, useState } from 'react';
import { Calendar, ChevronDown, ChevronLeft, ChevronRight, ChevronUp } from 'lucide-react';

const ARABIC_MONTHS = [
  'يناير',
  'فبراير',
  'مارس',
  'أبريل',
  'مايو',
  'يونيو',
  'يوليو',
  'أغسطس',
  'سبتمبر',
  'أكتوبر',
  'نوفمبر',
  'ديسمبر',
];

const pad = (n: number) => String(n).padStart(2, '0');

const formatLocalDate = (d: Date) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

export interface MonthPickerPopoverProps {
  fromDate: string;
  toDate: string;
  onSelectRange: (from: string, to: string) => void;
  /** Optional: allow clearing the date filter ("الكل") */
  allowClear?: boolean;
  onClear?: () => void;
  /** Button label, defaults to "الفترة:" */
  label?: string;
  /** Optional extra classes on trigger button */
  className?: string;
  /** Popover alignment relative to trigger */
  align?: 'right' | 'left';
}

export default function MonthPickerPopover({
  fromDate,
  toDate,
  onSelectRange,
  allowClear = false,
  onClear,
  label = 'الفترة:',
  className = '',
  align = 'right',
}: MonthPickerPopoverProps) {
  const [open, setOpen] = useState(false);
  const [pickerYear, setPickerYear] = useState<number>(() => {
    const y = fromDate ? Number(fromDate.slice(0, 4)) : NaN;
    return Number.isFinite(y) && y > 1990 ? y : new Date().getFullYear();
  });
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const handleOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', handleOutside);
    window.addEventListener('keydown', handleEsc);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      window.removeEventListener('keydown', handleEsc);
    };
  }, [open]);

  const handleToggle = () => {
    if (!open) {
      const y = fromDate ? Number(fromDate.slice(0, 4)) : NaN;
      setPickerYear(Number.isFinite(y) && y > 1990 ? y : new Date().getFullYear());
    }
    setOpen((prev) => !prev);
  };

  const handleSelectMonth = (year: number, monthIndex: number) => {
    const first = new Date(year, monthIndex, 1);
    const last = new Date(year, monthIndex + 1, 0);
    onSelectRange(formatLocalDate(first), formatLocalDate(last));
    setOpen(false);
  };

  const handleSelectFullYear = (year: number) => {
    onSelectRange(`${year}-01-01`, `${year}-12-31`);
    setOpen(false);
  };

  const handleSelectCurrentMonth = () => {
    const now = new Date();
    handleSelectMonth(now.getFullYear(), now.getMonth());
  };

  const activeMonthIndex = (() => {
    if (!fromDate || !toDate) return -1;
    const startYear = Number(fromDate.slice(0, 4));
    const startMonth = Number(fromDate.slice(5, 7)) - 1;
    if (startYear !== pickerYear || startMonth < 0 || startMonth > 11) return -1;
    const expectedFrom = `${pickerYear}-${pad(startMonth + 1)}-01`;
    const lastDay = new Date(pickerYear, startMonth + 1, 0).getDate();
    const expectedTo = `${pickerYear}-${pad(startMonth + 1)}-${pad(lastDay)}`;
    return fromDate === expectedFrom && toDate === expectedTo ? startMonth : -1;
  })();

  const isFullYearActive =
    fromDate === `${pickerYear}-01-01` && toDate === `${pickerYear}-12-31`;

  return (
    <div ref={containerRef} className="relative shrink-0">
      <button
        type="button"
        onClick={handleToggle}
        title="اضغط لاختيار شهر أو سنة بسرعة"
        className={`flex items-center gap-1 text-xs font-bold px-2.5 h-8 rounded-lg border transition-colors cursor-pointer whitespace-nowrap ${
          open
            ? 'bg-blue-50 text-blue-700 border-blue-300 ring-2 ring-blue-100'
            : 'bg-white text-slate-600 border-slate-200 hover:bg-blue-50 hover:text-blue-700 hover:border-blue-200'
        } ${className}`}
      >
        <Calendar size={13} className="text-blue-600 shrink-0" />
        <span>{label}</span>
        {open ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
      </button>

      {open && (
        <div
          dir="rtl"
          className={`absolute ${align === 'left' ? 'left-0' : 'right-0'} top-full mt-2 z-50 w-72 rounded-2xl border border-slate-200 bg-white p-3 shadow-xl`}
        >
          {/* Year Switcher */}
          <div className="flex items-center justify-between pb-2.5 mb-2.5 border-b border-slate-100">
            <button
              type="button"
              onClick={() => setPickerYear((y) => y - 1)}
              className="w-7 h-7 rounded-lg hover:bg-slate-100 text-slate-600 flex items-center justify-center cursor-pointer"
              title="السنة السابقة"
            >
              <ChevronRight size={15} />
            </button>
            <span className="text-sm font-black text-slate-900 tabular-nums">{pickerYear}</span>
            <button
              type="button"
              onClick={() => setPickerYear((y) => y + 1)}
              className="w-7 h-7 rounded-lg hover:bg-slate-100 text-slate-600 flex items-center justify-center cursor-pointer"
              title="السنة التالية"
            >
              <ChevronLeft size={15} />
            </button>
          </div>

          {/* 3x4 Months Grid */}
          <div className="grid grid-cols-3 gap-1.5">
            {ARABIC_MONTHS.map((mName, idx) => {
              const isSelected = activeMonthIndex === idx;
              return (
                <button
                  key={mName}
                  type="button"
                  onClick={() => handleSelectMonth(pickerYear, idx)}
                  className={`py-2 px-1 rounded-xl text-xs font-bold transition-all cursor-pointer flex flex-col items-center justify-center ${
                    isSelected
                      ? 'bg-[#1e40af] text-white shadow-sm'
                      : 'bg-slate-50 text-slate-700 hover:bg-blue-50 hover:text-blue-700'
                  }`}
                >
                  <span>{mName}</span>
                  <span className={`text-[10px] tabular-nums ${isSelected ? 'text-blue-100' : 'text-slate-400'}`}>
                    {pad(idx + 1)}
                  </span>
                </button>
              );
            })}
          </div>

          {/* Quick Actions Footer */}
          <div className="mt-2.5 pt-2.5 border-t border-slate-100 flex items-center gap-1.5">
            <button
              type="button"
              onClick={handleSelectCurrentMonth}
              className="flex-1 py-1.5 px-2 rounded-lg bg-blue-50 text-blue-700 hover:bg-blue-100 text-[11px] font-bold transition-colors cursor-pointer whitespace-nowrap"
            >
              الشهر الحالي
            </button>
            <button
              type="button"
              onClick={() => handleSelectFullYear(pickerYear)}
              className={`flex-1 py-1.5 px-2 rounded-lg text-[11px] font-bold transition-colors cursor-pointer whitespace-nowrap ${
                isFullYearActive
                  ? 'bg-[#1e40af] text-white'
                  : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
              }`}
            >
              سنة {pickerYear} كاملة
            </button>
            {allowClear && (
              <button
                type="button"
                onClick={() => {
                  if (onClear) onClear();
                  else onSelectRange('', '');
                  setOpen(false);
                }}
                className="py-1.5 px-2.5 rounded-lg bg-rose-50 text-rose-700 hover:bg-rose-100 text-[11px] font-bold transition-colors cursor-pointer whitespace-nowrap"
              >
                الكل
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

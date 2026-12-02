export const toArabicNumerals = (n: number | string) => {
  return String(n).replace(/[0-9]/g, d => '٠١٢٣٤٥٦٧٨٩'[+d]);
};

export const formatCurrency = (value: number, currency = 'USD') => {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency,
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  }).format(value);
};

export const formatDate = (date: string | Date) => {
  return new Date(date).toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
};

/**
 * The single money formatter for the product (D-02).
 * Saudi Riyal is the default currency; Arabic keeps Latin digits for tables.
 * Absent values render an em dash — never a made-up number.
 */
export const formatSAR = (value: number | null | undefined, lang: 'en' | 'ar' = 'en'): string => {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return '—';
  const locale = lang === 'ar' ? 'ar-SA-u-nu-latn' : 'en-SA';
  return new Intl.NumberFormat(locale, {
    style: 'currency',
    currency: 'SAR',
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  }).format(Number(value));
};

export const formatCurrencyLocalized = (
  value: number | null | undefined,
  currency = 'SAR',
  lang: 'en' | 'ar' = 'en'
): string => {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return '—';
  const locale = lang === 'ar' ? 'ar-SA-u-nu-latn' : 'en-SA';
  return new Intl.NumberFormat(locale, {
    style: 'currency',
    currency,
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  }).format(Number(value));
};

/** Compact money for chart axes: 45000 -> "45K SAR". */
export const formatCompactMoney = (
  value: number | null | undefined,
  lang: 'en' | 'ar' = 'en',
  currency = 'SAR'
): string => {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return '—';
  const n = Number(value);
  const abs = Math.abs(n);
  const sign = n < 0 ? '-' : '';
  const short = abs >= 1_000_000 ? `${(abs / 1_000_000).toFixed(abs >= 10_000_000 ? 0 : 1)}M`
    : abs >= 1_000 ? `${(abs / 1_000).toFixed(abs >= 10_000 ? 0 : 1)}K`
    : String(Math.round(abs));
  return `${sign}${short} ${currency}`;
};

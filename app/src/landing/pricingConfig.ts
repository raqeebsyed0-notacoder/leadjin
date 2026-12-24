/**
 * Single price config for landing and app. No price may be hard-coded
 * elsewhere. Values are the landing ladder already published; changing a
 * price is a founder decision made here only. VAT is a fraction (0.15),
 * never a percent number (15) in API payloads.
 */
export const PRICING = {
  currency: 'SAR',
  vatRate: 0.15,
  plans: { free: 0, personal: 99, business: 249, agency: 599 },
  yearlyMonthly: { free: 0, personal: 82, business: 207, agency: 499 },
  enterpriseFromMonthly: 2500,
  selfHostPerSeatYear: 799,
  addOns: { extraInboxMonthly: 29, whatsappMonthly: 49 },
} as const;

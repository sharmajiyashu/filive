export const PRIMARY_SUPER_ADMIN_EMAIL = (
  process.env.SUPER_ADMIN_EMAIL || 'riteshrasalpur@gmail.com'
)
  .trim()
  .toLowerCase();

export const PRIMARY_WEBSITE_ADMIN_EMAIL = (
  process.env.WEBSITE_ADMIN_EMAIL || 'filivetechnology@gmail.com'
)
  .trim()
  .toLowerCase();

export const LEGACY_MASTER_ADMIN_EMAILS = [
  'admin@example.com',
  'filive@gmail.com',
] as const;

export function isMasterSuperAdminEmail(email?: string | null): boolean {
  const cleaned = (email || '').trim().toLowerCase();
  if (!cleaned) return false;
  return (
    cleaned === PRIMARY_SUPER_ADMIN_EMAIL ||
    cleaned === PRIMARY_WEBSITE_ADMIN_EMAIL
  );
}

export function isWebsiteAdminEmail(email?: string | null): boolean {
  const cleaned = (email || '').trim().toLowerCase();
  if (!cleaned) return false;
  return (
    cleaned === PRIMARY_WEBSITE_ADMIN_EMAIL ||
    cleaned === PRIMARY_SUPER_ADMIN_EMAIL
  );
}

export function isPrimaryWebsiteAdminEmail(email?: string | null): boolean {
  const cleaned = (email || '').trim().toLowerCase();
  return cleaned.length > 0 && cleaned === PRIMARY_WEBSITE_ADMIN_EMAIL;
}

export function getEconomyResetSecurityMobile(): { mobile: string; extension: string } {
  const raw = (process.env.ECONOMY_RESET_SECURITY_MOBILE || '8294431101')
    .toString()
    .replace(/[\s+-]/g, '')
    .trim();
  const digits10 = raw.length > 10 ? raw.slice(-10) : raw;
  return { mobile: digits10, extension: '91' };
}

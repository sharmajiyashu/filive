import axios from 'axios';
import mongoose from 'mongoose';
import Country from '../models/Country';

/** E.164 dial code → ISO 3166-1 alpha-2. First match wins for shared codes (e.g. +1 → US). */
const DIAL_TO_ISO: Record<string, string> = {
  '1': 'US',
  '7': 'RU',
  '20': 'EG',
  '27': 'ZA',
  '30': 'GR',
  '31': 'NL',
  '32': 'BE',
  '33': 'FR',
  '34': 'ES',
  '36': 'HU',
  '39': 'IT',
  '40': 'RO',
  '41': 'CH',
  '43': 'AT',
  '44': 'GB',
  '45': 'DK',
  '46': 'SE',
  '47': 'NO',
  '48': 'PL',
  '49': 'DE',
  '51': 'PE',
  '52': 'MX',
  '53': 'CU',
  '54': 'AR',
  '55': 'BR',
  '56': 'CL',
  '57': 'CO',
  '58': 'VE',
  '60': 'MY',
  '61': 'AU',
  '62': 'ID',
  '63': 'PH',
  '64': 'NZ',
  '65': 'SG',
  '66': 'TH',
  '81': 'JP',
  '82': 'KR',
  '84': 'VN',
  '86': 'CN',
  '90': 'TR',
  '91': 'IN',
  '92': 'PK',
  '93': 'AF',
  '94': 'LK',
  '95': 'MM',
  '98': 'IR',
  '212': 'MA',
  '213': 'DZ',
  '216': 'TN',
  '218': 'LY',
  '220': 'GM',
  '221': 'SN',
  '233': 'GH',
  '234': 'NG',
  '254': 'KE',
  '255': 'TZ',
  '256': 'UG',
  '351': 'PT',
  '352': 'LU',
  '353': 'IE',
  '354': 'IS',
  '358': 'FI',
  '359': 'BG',
  '370': 'LT',
  '371': 'LV',
  '372': 'EE',
  '380': 'UA',
  '381': 'RS',
  '385': 'HR',
  '386': 'SI',
  '420': 'CZ',
  '421': 'SK',
  '852': 'HK',
  '853': 'MO',
  '855': 'KH',
  '856': 'LA',
  '880': 'BD',
  '886': 'TW',
  '960': 'MV',
  '961': 'LB',
  '962': 'JO',
  '963': 'SY',
  '964': 'IQ',
  '965': 'KW',
  '966': 'SA',
  '967': 'YE',
  '968': 'OM',
  '970': 'PS',
  '971': 'AE',
  '972': 'IL',
  '973': 'BH',
  '974': 'QA',
  '975': 'BT',
  '976': 'MN',
  '977': 'NP',
  '992': 'TJ',
  '993': 'TM',
  '994': 'AZ',
  '995': 'GE',
  '996': 'KG',
  '998': 'UZ',
};

export function isoFromDialCode(extension?: string | null): string | null {
  if (!extension) return null;
  const digits = String(extension).replace(/\D/g, '');
  if (!digits) return null;
  for (let len = Math.min(4, digits.length); len >= 1; len--) {
    const iso = DIAL_TO_ISO[digits.slice(0, len)];
    if (iso) return iso;
  }
  return null;
}

export function countryCodeFromIpHeaders(headers?: Record<string, any> | null): string | null {
  if (!headers) return null;
  const raw =
    headers['cf-ipcountry'] ||
    headers['x-vercel-ip-country'] ||
    headers['x-country-code'] ||
    headers['x-appengine-country'];
  if (!raw) return null;
  const code = String(Array.isArray(raw) ? raw[0] : raw).trim().toUpperCase();
  if (!code || code === 'XX' || code === 'T1') return null;
  return code;
}

const IP_COUNTRY_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const ipCountryCache = new Map<string, { code: string | null; expiresAt: number }>();

export function extractClientIp(req: { headers?: Record<string, any>; ip?: string; socket?: { remoteAddress?: string } }): string | null {
  const xff = req.headers?.['x-forwarded-for'];
  const rawXff = Array.isArray(xff) ? xff[0] : xff;
  const candidates = [
    typeof req.headers?.['cf-connecting-ip'] === 'string' ? req.headers['cf-connecting-ip'].trim() : '',
    typeof req.headers?.['true-client-ip'] === 'string' ? req.headers['true-client-ip'].trim() : '',
    typeof req.headers?.['x-client-ip'] === 'string' ? req.headers['x-client-ip'].trim() : '',
    ...(typeof rawXff === 'string' ? rawXff.split(',').map((s) => s.trim()) : []),
    typeof req.headers?.['x-real-ip'] === 'string' ? req.headers['x-real-ip'].trim() : '',
    typeof req.ip === 'string' ? req.ip.trim() : '',
    typeof req.socket?.remoteAddress === 'string' ? req.socket.remoteAddress.trim() : '',
  ].filter(Boolean);

  for (const raw of candidates) {
    const ip = raw.replace(/^::ffff:/i, '');
    if (
      ip === '127.0.0.1' ||
      ip === '::1' ||
      ip === 'localhost' ||
      ip.startsWith('10.') ||
      ip.startsWith('192.168.') ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(ip) ||
      ip.toLowerCase().startsWith('fc') ||
      ip.toLowerCase().startsWith('fd') ||
      ip.toLowerCase().startsWith('fe80:')
    ) {
      continue;
    }
    return ip;
  }
  return null;
}

/**
 * Resolves the visitor's ISO-2 country code from CDN headers first, then falls back
 * to fast cached public IP lookups so direct/VPS deployments do not miss GeoIP.
 */
export async function resolveIpCountryFromRequest(req: {
  headers?: Record<string, any>;
  ip?: string;
  socket?: { remoteAddress?: string };
}): Promise<string | null> {
  const headerCode = countryCodeFromIpHeaders(req.headers);
  if (headerCode) return headerCode;

  const ip = extractClientIp(req);
  if (!ip) return null;

  const cached = ipCountryCache.get(ip);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.code;
  }

  const providers: Array<{ url: string; field?: string; plainText?: boolean }> = [
    { url: `https://api.country.is/${encodeURIComponent(ip)}`, field: 'country' },
    { url: `https://ipwho.is/${encodeURIComponent(ip)}`, field: 'country_code' },
    { url: `https://ipapi.co/${encodeURIComponent(ip)}/country_code/`, plainText: true },
  ];

  for (const provider of providers) {
    try {
      const res = await axios.get(provider.url, { timeout: 1800 });
      const raw = provider.plainText
        ? String(res.data ?? '')
        : String((res.data as any)?.[provider.field || 'country'] ?? '');
      const rawCode = raw.trim().toUpperCase();
      const code = /^[A-Z]{2}$/.test(rawCode) && rawCode !== 'XX' ? rawCode : null;
      if (code) {
        if (ipCountryCache.size > 2000) {
          ipCountryCache.clear();
        }
        ipCountryCache.set(ip, { code, expiresAt: Date.now() + IP_COUNTRY_CACHE_TTL_MS });
        return code;
      }
    } catch {
      // try next GeoIP provider
    }
  }
  return null;
}

export function isoFromLocaleAndTimezone(signals: {
  localeCountryCode?: string | null;
  deviceLocale?: string | null;
  timezoneName?: string | null;
  timezoneOffsetMinutes?: number | null;
}): string | null {
  const rawLocaleIso = (signals.localeCountryCode || '').trim().toUpperCase();
  const tagParts = (signals.deviceLocale || '').trim().split(/[-_]/);
  const tagRegion = tagParts.length >= 2 ? tagParts[tagParts.length - 1].toUpperCase() : '';
  const localeIso = /^[A-Z]{2}$/.test(rawLocaleIso) && rawLocaleIso !== 'XX'
    ? rawLocaleIso
    : (/^[A-Z]{2}$/.test(tagRegion) && tagRegion !== 'XX' ? tagRegion : '');

  const tzName = (signals.timezoneName || '').trim().toUpperCase();
  const offset = typeof signals.timezoneOffsetMinutes === 'number' && Number.isFinite(signals.timezoneOffsetMinutes)
    ? signals.timezoneOffsetMinutes
    : null;

  if (offset === 330) {
    if (tzName.includes('SLST') || tzName.includes('LKT') || localeIso === 'LK') return 'LK';
    return 'IN';
  }
  if (offset === 345) return 'NP';
  if (offset === 210) return 'IR';
  if (offset === 270) return 'AF';
  if (offset === 390) return 'MM';
  if (offset === 300 && (tzName.includes('PKT') || localeIso === 'PK')) return 'PK';
  if (offset === 360 && (tzName.includes('BST') || localeIso === 'BD')) return 'BD';
  if (offset === 240 && (tzName.includes('GST') || localeIso === 'AE')) return 'AE';

  if (offset === 480) {
    if (['PH', 'MY', 'SG', 'TW', 'HK', 'CN', 'MO', 'BN', 'ID', 'AU'].includes(localeIso)) {
      return localeIso;
    }
    if (tzName.includes('PHT') || tzName === 'PST') return 'PH';
    if (tzName.includes('MYT')) return 'MY';
    if (tzName.includes('SGT')) return 'SG';
    if (tzName.includes('HKT')) return 'HK';
  }
  if (offset === 420) {
    if (['ID', 'TH', 'VN', 'KH', 'LA'].includes(localeIso)) return localeIso;
    if (tzName.includes('WIB')) return 'ID';
  }
  if (offset === 540) {
    if (['JP', 'KR', 'TL', 'PW'].includes(localeIso)) return localeIso;
    if (tzName.includes('JST')) return 'JP';
    if (tzName.includes('KST')) return 'KR';
  }

  if (localeIso) {
    const isUsOffset = offset !== null && offset >= -660 && offset <= -240;
    const isUkOffset = offset !== null && offset >= 0 && offset <= 60;
    if (localeIso === 'US' && offset !== null && !isUsOffset) return null;
    if (localeIso === 'GB' && offset !== null && !isUkOffset) return null;
    return localeIso;
  }

  return null;
}

const GPS_COUNTRY_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const gpsCountryCache = new Map<string, { code: string | null; expiresAt: number }>();

export async function reverseGeocodeCountryIso(lat?: number | null, lng?: number | null): Promise<string | null> {
  if (typeof lat !== 'number' || typeof lng !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lng)) {
    return null;
  }
  if (lat === 0 && lng === 0) return null;

  const cacheKey = `${lat.toFixed(2)},${lng.toFixed(2)}`;
  const cached = gpsCountryCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.code;
  }

  try {
    const res = await axios.get(
      `https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${encodeURIComponent(lat)}&longitude=${encodeURIComponent(lng)}&localityLanguage=en`,
      { timeout: 1500 }
    );
    const rawCode = typeof res.data?.countryCode === 'string' ? res.data.countryCode.trim().toUpperCase() : '';
    const code = /^[A-Z]{2}$/.test(rawCode) && rawCode !== 'XX' ? rawCode : null;
    if (gpsCountryCache.size > 2000) {
      gpsCountryCache.clear();
    }
    gpsCountryCache.set(cacheKey, { code, expiresAt: Date.now() + GPS_COUNTRY_CACHE_TTL_MS });
    return code;
  } catch {
    return null;
  }
}

export async function resolveCountryFromSignals(signals: {
  countryId?: string | null;
  countryCode?: string | null;
  extension?: string | null;
  ipCountry?: string | null;
  localeCountryCode?: string | null;
  deviceLocale?: string | null;
  timezoneName?: string | null;
  timezoneOffsetMinutes?: number | null;
  lat?: number | null;
  lng?: number | null;
}): Promise<{ countryId?: mongoose.Types.ObjectId; country?: string } | null> {
  if (signals.countryId && mongoose.Types.ObjectId.isValid(signals.countryId)) {
    const byId = await Country.findById(signals.countryId);
    if (byId) {
      return { countryId: byId._id as mongoose.Types.ObjectId, country: byId.code };
    }
  }

  const gpsCountry = await reverseGeocodeCountryIso(signals.lat, signals.lng);
  const localeTzCountry = isoFromLocaleAndTimezone({
    localeCountryCode: signals.localeCountryCode,
    deviceLocale: signals.deviceLocale,
    timezoneName: signals.timezoneName,
    timezoneOffsetMinutes: signals.timezoneOffsetMinutes,
  });

  const codes = [
    signals.countryCode,
    gpsCountry,
    isoFromDialCode(signals.extension),
    signals.ipCountry,
    localeTzCountry,
  ]
    .map((c) => (c ? String(c).trim().toUpperCase() : ''))
    .filter(Boolean);

  for (const code of codes) {
    const byCode = await Country.findOne({
      $or: [
        { code: { $regex: new RegExp(`^${code}$`, 'i') } },
        { name: { $regex: new RegExp(`^${code}$`, 'i') } },
      ],
      isActive: { $ne: false },
    });
    if (byCode) {
      return { countryId: byCode._id as mongoose.Types.ObjectId, country: byCode.code };
    }
  }

  // Fallback: match active Country in MongoDB directly by phone/dial code prefix (e.g. "919876..." -> 91)
  if (signals.extension) {
    const digits = String(signals.extension).replace(/\D/g, '');
    if (digits.length >= 1) {
      const dialNums: number[] = [];
      for (let len = Math.min(4, digits.length); len >= 1; len--) {
        const n = Number(digits.slice(0, len));
        if (Number.isFinite(n) && n > 0 && !dialNums.includes(n)) {
          dialNums.push(n);
        }
      }
      if (dialNums.length > 0) {
        const matches = await Country.find({
          $or: [
            { phoneCode: { $in: dialNums } },
            { countryCode: { $in: dialNums } },
          ],
          isActive: { $ne: false },
        }).lean();
        if (matches.length > 0) {
          for (const dial of dialNums) {
            const matched = matches.find(
              (c: any) => Number(c.phoneCode) === dial || Number(c.countryCode) === dial
            );
            if (matched) {
              return { countryId: matched._id as mongoose.Types.ObjectId, country: (matched as any).code };
            }
          }
        }
      }
    }
  }

  return null;
}

export const ISO_TO_DIAL: Record<string, number> = {
  KE: 254,
  AE: 971,
  IT: 39,
  TG: 228,
  LY: 218,
  ZA: 27,
  GH: 233,
  ZM: 260,
  ET: 251,
  SG: 65,
  GB: 44,
  KW: 965,
  UG: 256,
  CA: 1,
  FR: 33,
  NL: 31,
  AU: 61,
  EG: 20,
  QA: 974,
  RU: 7,
  DE: 49,
  GR: 30,
  MM: 95,
  BJ: 229,
  ES: 34,
  UZ: 998,
  AD: 376,
  AR: 54,
  LK: 94,
  SN: 221,
  KR: 82,
  AF: 93,
  OM: 968,
  BR: 55,
  IN: 91,
  PK: 92,
  NP: 977,
  BD: 880,
  US: 1,
  CN: 86,
  JP: 81,
  SA: 966,
  PH: 63,
  ID: 62,
  MY: 60,
  TH: 66,
  VN: 84,
  KH: 855,
  TW: 886,
  HK: 852,
  TR: 90,
  NG: 234,
  BH: 973,
};

export function getCountryPhoneCode(isoCode?: string | null): number | undefined {
  if (!isoCode) return undefined;
  const upper = isoCode.trim().toUpperCase();
  return ISO_TO_DIAL[upper];
}


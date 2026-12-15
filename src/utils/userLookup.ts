import mongoose from 'mongoose';
import { Container } from 'typedi';
import Country from '../models/Country';
import User from '../models/User';
import { LevelService } from '../services/app/LevelService';
import { resolveCountryFromSignals } from './phoneCountry';

export function toPlainObject(doc: any) {
  if (!doc) return null;
  return doc.toObject ? doc.toObject() : doc;
}

export function formatLevelInfo(levelInfo: any) {
  if (!levelInfo) return null;
  const lvl = typeof levelInfo.currentLevel?.levelNumber === 'number' ? levelInfo.currentLevel.levelNumber : 0;
  return {
    ...levelInfo,
    level: lvl,
    levelNumber: lvl,
  };
}

export function formatCountryObject(country: any) {
  const obj = toPlainObject(country);
  if (!obj) return null;
  const rawPhone = obj.phoneCode ?? obj.countryCode;
  const numericDial = typeof rawPhone === 'number'
    ? rawPhone
    : (typeof rawPhone === 'string' && /^\d+$/.test(rawPhone.trim()) ? Number(rawPhone.trim()) : null);
  return {
    _id: obj._id,
    name: obj.name,
    code: obj.code,
    flag: obj.flag,
    phoneCode: numericDial,
    countryCode: numericDial,
    currencySymbol: obj.currencySymbol ?? null,
    currencyCode: obj.currencyCode ?? null,
  };
}

export function ageFromDob(dob?: Date | string | null): number | null {
  if (!dob) return null;
  const birthDate = new Date(dob);
  if (Number.isNaN(birthDate.getTime())) return null;
  const now = new Date();
  let age = now.getFullYear() - birthDate.getFullYear();
  const monthDiff = now.getMonth() - birthDate.getMonth();
  if (monthDiff < 0 || (monthDiff === 0 && now.getDate() < birthDate.getDate())) {
    age -= 1;
  }
  return age >= 0 ? age : null;
}

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function resolveCountryObject(user: InstanceType<typeof User> | Record<string, any>) {
  if (!user) return null;
  const rawUser = (user as any) || {};

  const populated = rawUser.countryId as any;
  if (populated && typeof populated === 'object' && populated._id && (populated.name || populated.code || populated.flag)) {
    return formatCountryObject(populated);
  }

  if (rawUser.country && typeof rawUser.country === 'object' && (rawUser.country._id || rawUser.country.code || rawUser.country.name)) {
    return formatCountryObject(rawUser.country);
  }

  if (rawUser.countryId) {
    const countryId = typeof rawUser.countryId === 'object' ? rawUser.countryId._id || rawUser.countryId : rawUser.countryId;
    if (mongoose.Types.ObjectId.isValid(countryId)) {
      const country = await Country.findById(countryId);
      if (country) return formatCountryObject(country);
    }
  }

  const countrySignal = typeof rawUser.country === 'string' ? rawUser.country.trim() : '';
  if (countrySignal) {
    const pattern = new RegExp(`^${escapeRegex(countrySignal)}$`, 'i');
    const country = await Country.findOne({
      $or: [{ code: pattern }, { name: pattern }],
    });
    if (country) return formatCountryObject(country);
  }

  const nationalitySignal = typeof rawUser.nationality === 'string' ? rawUser.nationality.trim() : '';
  if (nationalitySignal) {
    const pattern = new RegExp(`^${escapeRegex(nationalitySignal)}$`, 'i');
    const country = await Country.findOne({
      $or: [{ code: pattern }, { name: pattern }],
    });
    if (country) return formatCountryObject(country);
  }

  const countryCodeSignal = typeof rawUser.countryCode === 'string' ? rawUser.countryCode.trim() : '';
  if (countryCodeSignal) {
    const pattern = new RegExp(`^${escapeRegex(countryCodeSignal)}$`, 'i');
    const country = await Country.findOne({
      $or: [{ code: pattern }, { name: pattern }],
    });
    if (country) return formatCountryObject(country);
  }

  if (countrySignal || nationalitySignal || countryCodeSignal) {
    const rawName = countrySignal || nationalitySignal || countryCodeSignal;
    const isIso2 = /^[a-zA-Z]{2}$/.test(rawName);
    const code = countryCodeSignal || (isIso2 ? rawName.toUpperCase() : null);
    let displayName = rawName;
    if (code && isIso2 && rawName.toUpperCase() === code.toUpperCase()) {
      try {
        const regionNames = new Intl.DisplayNames(['en'], { type: 'region' });
        displayName = regionNames.of(code.toUpperCase()) || rawName;
      } catch {
        displayName = rawName;
      }
    }
    const flag =
      rawUser.country_flag ||
      (code && /^[a-zA-Z]{2}$/.test(code) ? `https://flagcdn.com/w160/${code.toLowerCase()}.png` : null);
    return {
      _id: null,
      name: displayName,
      code,
      flag,
      phoneCode: null,
      countryCode: null,
      currencySymbol: null,
      currencyCode: null,
    };
  }

  const rawMobile = typeof rawUser.mobile === 'string' ? rawUser.mobile.trim() : '';
  const mobileSignal = rawMobile.replace(/\D/g, '');
  const hasDialPrefix = rawMobile.startsWith('+') || mobileSignal.length >= 11;
  const waExt = typeof rawUser.whatsappCountryCode === 'string' ? rawUser.whatsappCountryCode.replace(/\D/g, '') : '';
  const dialSignal = hasDialPrefix ? mobileSignal : waExt;
  if (dialSignal.length >= 1) {
    const resolved = await resolveCountryFromSignals({ extension: dialSignal });
    if (resolved?.countryId) {
      const country = await Country.findById(resolved.countryId);
      if (country) return formatCountryObject(country);
    }
  }

  return null;
}

export type UserCountryAgeFields = {
  country: ReturnType<typeof formatCountryObject>;
  countryId: ReturnType<typeof formatCountryObject>;
  countryCode: string | null;
  country_flag: string | null;
  nationality: string | null;
  age: number | null;
};

export async function attachUserCountryAndAge<T extends Record<string, any>>(
  user: T
): Promise<T & UserCountryAgeFields & { level: number; levelNumber: number; wealthLevel: number; charmLevel: number; richLevelInfo: any; charmLevelInfo: any; levelInfo: any }> {
  const payload = (user ?? {}) as any;
  if (!user) return payload;
  const rawUser = user as any;
  const country = await resolveCountryObject(user);
  payload.country = country;
  payload.countryId = country;
  payload.countryCode = country?.code ?? (typeof rawUser.countryCode === 'string' ? rawUser.countryCode : null);
  payload.country_flag = country?.flag ?? (typeof rawUser.country_flag === 'string' ? rawUser.country_flag : null);
  payload.nationality =
    country?.name ??
    (typeof rawUser.nationality === 'string' && rawUser.nationality.trim() ? rawUser.nationality.trim() : null) ??
    payload.countryCode ??
    null;
  payload.age = ageFromDob(rawUser.dob);

  // Issue 3: Verification badge strictly requires approved face/video verification
  payload.isVerified = rawUser.videoVerificationStatus === 'approved';
  payload.isFaceVerified = rawUser.videoVerificationStatus === 'approved';
  payload.videoVerificationStatus = rawUser.videoVerificationStatus || 'none';

  try {
    const levelService = Container.get(LevelService);
    const richCoins = rawUser.wealthCoins !== undefined ? rawUser.wealthCoins : (rawUser.coins || 0);
    const charmCoins = rawUser.charmCoins || 0;
    const [richLevelInfo, charmLevelInfo] = await Promise.all([
      levelService.getLevelInfoForCoins(richCoins, 'rich'),
      levelService.getLevelInfoForCoins(charmCoins, 'charm'),
    ]);
    const formattedRich = formatLevelInfo(richLevelInfo);
    const formattedCharm = formatLevelInfo(charmLevelInfo);
    const richLevelNum = typeof formattedRich?.level === 'number' ? formattedRich.level : 0;
    const charmLevelNum = typeof formattedCharm?.level === 'number' ? formattedCharm.level : 0;

    const wealthObj = typeof payload.wealthLevel === 'object' && payload.wealthLevel !== null
      ? {
          ...payload.wealthLevel,
          levelNumber: payload.wealthLevel.levelNumber ?? richLevelNum,
          name: payload.wealthLevel.name || formattedRich?.name || (richLevelNum > 0 ? `Wealth Lv.${richLevelNum}` : 'Wealth Lv.0'),
          color: payload.wealthLevel.color || formattedRich?.color || '#CD7F32',
          minCoins: payload.wealthLevel.minCoins ?? formattedRich?.minCoins ?? 0,
          maxCoins: payload.wealthLevel.maxCoins ?? formattedRich?.maxCoins ?? 0,
          progressPercentage: payload.wealthLevel.progressPercentage ?? formattedRich?.progressPercentage ?? 0,
          imageUrl: payload.wealthLevel.imageUrl || formattedRich?.imageUrl || null,
        }
      : {
          levelNumber: richLevelNum,
          name: formattedRich?.name || (richLevelNum > 0 ? `Wealth Lv.${richLevelNum}` : 'Wealth Lv.0'),
          color: formattedRich?.color || '#CD7F32',
          minCoins: formattedRich?.minCoins ?? 0,
          maxCoins: formattedRich?.maxCoins ?? 0,
          progressPercentage: formattedRich?.progressPercentage ?? 0,
          imageUrl: formattedRich?.imageUrl || null,
        };

    const charmObj = typeof payload.charmLevel === 'object' && payload.charmLevel !== null
      ? {
          ...payload.charmLevel,
          levelNumber: payload.charmLevel.levelNumber ?? charmLevelNum,
          name: payload.charmLevel.name || formattedCharm?.name || (charmLevelNum > 0 ? `Charm Lv.${charmLevelNum}` : 'Charm Lv.0'),
          color: payload.charmLevel.color || formattedCharm?.color || '#FF1F65',
          minCoins: payload.charmLevel.minCoins ?? formattedCharm?.minCoins ?? 0,
          maxCoins: payload.charmLevel.maxCoins ?? formattedCharm?.maxCoins ?? 0,
          progressPercentage: payload.charmLevel.progressPercentage ?? formattedCharm?.progressPercentage ?? 0,
          imageUrl: payload.charmLevel.imageUrl || formattedCharm?.imageUrl || null,
        }
      : {
          levelNumber: charmLevelNum,
          name: formattedCharm?.name || (charmLevelNum > 0 ? `Charm Lv.${charmLevelNum}` : 'Charm Lv.0'),
          color: formattedCharm?.color || '#FF1F65',
          minCoins: formattedCharm?.minCoins ?? 0,
          maxCoins: formattedCharm?.maxCoins ?? 0,
          progressPercentage: formattedCharm?.progressPercentage ?? 0,
          imageUrl: formattedCharm?.imageUrl || null,
        };

    payload.level = richLevelNum;
    payload.levelNumber = richLevelNum;
    payload.richLevel = richLevelNum;
    payload.wealthLevel = richLevelNum;
    payload.charmLevel = charmLevelNum;
    payload.wealthLevelInfo = wealthObj;
    payload.charmLevelMeta = charmObj;
    payload.wealthLevelNumber = richLevelNum;
    payload.charmLevelNumber = charmLevelNum;
    payload.richLevelInfo = formattedRich;
    payload.charmLevelInfo = formattedCharm;
    payload.levelInfo = formattedRich;
  } catch (err) {
    const fallbackWealth = typeof payload.wealthLevel === 'number'
      ? payload.wealthLevel
      : (typeof payload.wealthLevel?.levelNumber === 'number' ? payload.wealthLevel.levelNumber : (payload.wealthLevelNumber ?? 0));
    const fallbackCharm = typeof payload.charmLevel === 'number'
      ? payload.charmLevel
      : (typeof payload.charmLevel?.levelNumber === 'number' ? payload.charmLevel.levelNumber : (payload.charmLevelNumber ?? 0));
    payload.level = payload.level ?? fallbackWealth;
    payload.levelNumber = payload.levelNumber ?? fallbackWealth;
    payload.richLevel = payload.richLevel ?? fallbackWealth;
    payload.wealthLevelNumber = payload.wealthLevelNumber ?? fallbackWealth;
    payload.charmLevelNumber = payload.charmLevelNumber ?? fallbackCharm;
    payload.wealthLevel = fallbackWealth;
    payload.charmLevel = fallbackCharm;
  }

  return payload;
}

export async function getUserCountryAndLevels(
  user: InstanceType<typeof User> | Record<string, any>,
  levelService: LevelService
) {
  const rawUser = (user as any) || {};
  const richCoins = rawUser.wealthCoins !== undefined ? rawUser.wealthCoins : (rawUser.coins || 0);
  const charmCoins = rawUser.charmCoins || 0;
  const [country, richLevelInfo, charmLevelInfo] = await Promise.all([
    resolveCountryObject(rawUser),
    levelService.getLevelInfoForCoins(richCoins, 'rich'),
    levelService.getLevelInfoForCoins(charmCoins, 'charm'),
  ]);

  const levelInfo = formatLevelInfo(richLevelInfo);
  const charmLevel = formatLevelInfo(charmLevelInfo);

  const richLevelNum = typeof levelInfo?.level === 'number' ? levelInfo.level : 0;
  const charmLevelNum = typeof charmLevel?.level === 'number' ? charmLevel.level : 0;

  return {
    country,
    countryId: country?._id ?? rawUser.countryId ?? null,
    level: richLevelNum,
    levelNumber: richLevelNum,
    wealthLevel: richLevelNum,
    charmLevel: charmLevelNum,
    levelInfo,
    richLevelInfo: levelInfo,
    charmLevelInfo: charmLevel,
  };
}

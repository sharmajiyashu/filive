import dotenv from 'dotenv';
import path from 'path';
import dns from 'node:dns';

dns.setDefaultResultOrder('ipv4first');
try {
  dns.setServers(['8.8.8.8', '8.8.4.4']);
} catch (e) {
  // Ignore
}

dotenv.config({ path: path.join(process.cwd(), '.env') });

import createDbConnection from '../api/loaders/db';
import AppLogger from '../api/loaders/logger';
import User from '../models/User';
import { isoFromDialCode, resolveCountryFromSignals } from '../utils/phoneCountry';

export interface UserCountrySeedSummary {
  scanned: number;
  updated: number;
  skipped: number;
  byCountry: Record<string, number>;
  dryRun: boolean;
}

export async function seedUserCountryFromMobile(options?: {
  dryRun?: boolean;
}): Promise<UserCountrySeedSummary> {
  const dryRun = Boolean(options?.dryRun);

  const users = await User.find({
    $or: [
      { countryId: { $exists: false } },
      { countryId: null },
      { country: { $exists: false } },
      { country: null },
      { country: '' },
      { countryCode: { $exists: false } },
      { countryCode: null },
      { countryCode: '' },
      { nationality: { $exists: false } },
      { nationality: null },
      { nationality: '' },
    ],
  })
    .select('_id name userId mobile whatsapp countryId country countryCode nationality whatsappCountryCode')
    .lean();

  let updated = 0;
  let skipped = 0;
  const byCountry: Record<string, number> = {};

  for (const user of users) {
    const rawMobile = String((user as any).mobile || '').trim();
    const digits = rawMobile.replace(/\D/g, '');
    const hasDialPrefix = rawMobile.startsWith('+') || digits.length >= 11;

    const rawWhatsapp = String((user as any).whatsapp || '').trim();
    const waDigits = rawWhatsapp.replace(/\D/g, '');
    const hasWaPrefix = rawWhatsapp.startsWith('+') || waDigits.length >= 11;

    const waCodeDigits = String((user as any).whatsappCountryCode || '').replace(/\D/g, '');

    const rawCountrySignals = [
      (user as any).country,
      (user as any).countryCode,
      (user as any).nationality,
    ]
      .map((val) => (typeof val === 'string' ? val.trim() : ''))
      .filter(Boolean);

    const existingIsoOrName = rawCountrySignals.find((val) => !/^\+?\d+$/.test(val));
    const numericCountrySignal = rawCountrySignals.find((val) => /^\+?\d+$/.test(val))?.replace(/\D/g, '');

    const extensionSignal =
      (hasDialPrefix ? digits : undefined) ||
      (waCodeDigits || undefined) ||
      (hasWaPrefix ? waDigits : undefined) ||
      numericCountrySignal ||
      undefined;

    const resolved = await resolveCountryFromSignals({
      countryId: (user as any).countryId ? String((user as any).countryId) : undefined,
      countryCode: existingIsoOrName,
      extension: extensionSignal,
    });

    const fallbackCode =
      resolved?.country ||
      (existingIsoOrName && existingIsoOrName.length <= 3 ? existingIsoOrName.toUpperCase() : undefined) ||
      (extensionSignal ? isoFromDialCode(extensionSignal) : undefined) ||
      undefined;

    if (!resolved?.countryId && !fallbackCode) {
      skipped += 1;
      continue;
    }

    const patch: Record<string, any> = {};
    if (!(user as any).countryId && resolved?.countryId) {
      patch.countryId = resolved.countryId;
    }
    if (!(user as any).country || String((user as any).country).trim() === '') {
      if (resolved?.country || fallbackCode) {
        patch.country = resolved?.country || fallbackCode;
      }
    }
    if (!(user as any).countryCode || String((user as any).countryCode).trim() === '') {
      if (resolved?.country || fallbackCode) {
        patch.countryCode = resolved?.country || fallbackCode;
      }
    }
    if (!(user as any).nationality || String((user as any).nationality).trim() === '') {
      if (resolved?.country || fallbackCode) {
        patch.nationality = resolved?.country || fallbackCode;
      }
    }

    if (Object.keys(patch).length === 0) {
      skipped += 1;
      continue;
    }

    if (!dryRun) {
      await User.updateOne({ _id: user._id }, { $set: patch });
    }

    const bucket = String(patch.countryCode || patch.country || resolved?.country || 'UNKNOWN');
    byCountry[bucket] = (byCountry[bucket] || 0) + 1;
    updated += 1;
  }

  return {
    scanned: users.length,
    updated,
    skipped,
    byCountry,
    dryRun,
  };
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  try {
    await createDbConnection();
    AppLogger.info(
      `🌱 Starting User Country/Nationality backfill from mobile numbers (dryRun=${dryRun})...`
    );
    const summary = await seedUserCountryFromMobile({ dryRun });
    AppLogger.info(
      `✅ Backfill complete: scanned=${summary.scanned}, updated=${summary.updated}, skipped=${summary.skipped}, breakdown=${JSON.stringify(summary.byCountry)}`
    );
    process.exit(0);
  } catch (err) {
    AppLogger.error('❌ User Country Mobile Seeder failed:', err);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

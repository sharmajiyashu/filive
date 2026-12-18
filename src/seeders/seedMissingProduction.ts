import dotenv from 'dotenv';
import path from 'path';
import dns from 'node:dns';

dns.setDefaultResultOrder('ipv4first');
try {
  dns.setServers(['8.8.8.8', '8.8.4.4']);
} catch {
  // Ignore DNS override failures on restricted environments
}

dotenv.config({ path: path.join(process.cwd(), '.env') });

function getArgValue(flag: string): string | undefined {
  const prefix = `${flag}=`;
  const found = process.argv.find((arg) => arg.startsWith(prefix));
  return found ? found.slice(prefix.length).trim() : undefined;
}

const cliMongoUri = getArgValue('--mongo-uri') || process.env.TARGET_MONGODB_URI;
if (cliMongoUri) {
  process.env.MONGODB_URI = cliMongoUri;
}

const DRY_RUN = process.argv.includes('--dry-run');
const onlyArg = getArgValue('--only');
const onlySet = onlyArg
  ? new Set(
      onlyArg
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
    )
  : null;

async function main() {
  const { default: createDbConnection } = await import('../api/loaders/db');
  const { default: AppLogger } = await import('../api/loaders/logger');
  const { seedMissingSettings } = await import('./SettingSeeder');
  const { seedMissingLevels } = await import('./LevelSeeder');
  const { seedCoinPackages } = await import('./CoinPackageSeeder');
  const { seedCountries } = await import('./CountrySeeder');
  const { seedLanguages } = await import('./LanguageSeeder');
  const { seedCareers } = await import('./CareerSeeder');
  const { seedHobbies } = await import('./HobbySeeder');
  const { seedCommissionSlabs } = await import('./CommissionSlabSeeder');
  const { seedGifts } = await import('./GiftSeeder');
  const { seedRoomThemes } = await import('./RoomThemeSeeder');
  const { seedMusic } = await import('./MusicSeeder');
  const { seedPaymentMethods } = await import('./PaymentMethodSeeder');
  const { seedSocialLinks } = await import('./SocialLinkSeeder');
  const { seedVipPlans } = await import('./VipPlanSeeder');
  const { seedHashtags } = await import('./HashtagSeeder');

  const Level = (await import('../models/Level')).default;
  const Country = (await import('../models/Country')).default;
  const Language = (await import('../models/Language')).default;
  const Career = (await import('../models/Career')).default;
  const Hobby = (await import('../models/Hobby')).default;
  const CommissionSlab = (await import('../models/CommissionSlab')).default;
  const Gift = (await import('../models/Gift')).default;
  const RoomTheme = (await import('../models/RoomTheme')).default;
  const Music = (await import('../models/Music')).default;
  const PaymentMethod = (await import('../models/PaymentMethod')).default;
  const SocialLink = (await import('../models/SocialLink')).default;
  const VipPlan = (await import('../models/VipPlan')).default;
  const Hashtag = (await import('../models/Hashtag')).default;
  const CoinPackage = (await import('../models/CoinPackage')).default;

  try {
    await createDbConnection();
    AppLogger.info(
      `🛡️ Production Missing-Only Seeder started${DRY_RUN ? ' (DRY RUN)' : ''}${
        onlySet ? ` | only=${Array.from(onlySet).join(',')}` : ''
      }`
    );

    const shouldRun = (name: string) => !onlySet || onlySet.has(name.toLowerCase());

    // 1. Levels: always safe — inserts only missing default level entries, never deletes or overwrites
    if (shouldRun('levels')) {
      const existingLevels = await Level.countDocuments();
      if (DRY_RUN) {
        AppLogger.info(`ℹ️ [DRY RUN] levels currently in DB: ${existingLevels}`);
      } else {
        await seedMissingLevels();
      }
    }

    // 2. AppSettings: inserts only missing setting keys, never overwrites existing production settings
    if (shouldRun('settings')) {
      if (DRY_RUN) {
        AppLogger.info('ℹ️ [DRY RUN] Would insert any missing AppSetting keys without overwriting existing keys');
      } else {
        await seedMissingSettings();
      }
    }

    // 3. Empty-only master collections (seeded ONLY if count === 0; existing production data is untouched)
    const emptyOnlyModules: Array<{ name: string; model: any; run: () => Promise<void> }> = [
      { name: 'countries', model: Country, run: seedCountries },
      { name: 'languages', model: Language, run: seedLanguages },
      { name: 'careers', model: Career, run: seedCareers },
      { name: 'hobbies', model: Hobby, run: seedHobbies },
      { name: 'hashtags', model: Hashtag, run: seedHashtags },
      { name: 'commissionslabs', model: CommissionSlab, run: seedCommissionSlabs },
      { name: 'vipplans', model: VipPlan, run: seedVipPlans },
      { name: 'coinpackages', model: CoinPackage, run: seedCoinPackages },
      { name: 'gifts', model: Gift, run: seedGifts },
      { name: 'roomthemes', model: RoomTheme, run: seedRoomThemes },
      { name: 'music', model: Music, run: seedMusic },
      { name: 'paymentmethods', model: PaymentMethod, run: seedPaymentMethods },
      { name: 'sociallinks', model: SocialLink, run: seedSocialLinks },
    ];

    for (const mod of emptyOnlyModules) {
      if (!shouldRun(mod.name)) continue;
      const count = await mod.model.countDocuments();
      if (count > 0) {
        AppLogger.info(`⏭️ ${mod.name}: skipped (${count} existing record(s) found)`);
        continue;
      }
      if (DRY_RUN) {
        AppLogger.info(`🌱 [DRY RUN] ${mod.name}: empty (0 records) -> would seed`);
      } else {
        AppLogger.info(`🌱 ${mod.name}: empty (0 records) -> seeding now...`);
        await mod.run();
      }
    }

    AppLogger.info('✅ Production Missing-Only Seeder completed safely (no Users or existing records overwritten).');
    process.exit(0);
  } catch (err) {
    AppLogger.error('❌ Production Missing-Only Seeder failed', err);
    process.exit(1);
  }
}

main();

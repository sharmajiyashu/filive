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
  const match = process.argv.find((arg) => arg.startsWith(prefix));
  return match ? match.slice(prefix.length).trim() : undefined;
}

const cliMongoUri = getArgValue('--mongo-uri') || process.env.TARGET_MONGODB_URI;
if (cliMongoUri) {
  process.env.MONGODB_URI = cliMongoUri;
}

const DEFAULT_GOOGLE_WEB_CLIENT_ID =
  '44206032482-6tf9dsui0jval880vnbs82vholpjb7jq.apps.googleusercontent.com';
const DRY_RUN = process.argv.includes('--dry-run');

export async function seedGoogleSettings() {
  const { default: AppLogger } = await import('../api/loaders/logger');
  const { default: AppSetting } = await import('../models/AppSetting');

  const clientId =
    getArgValue('--client-id') ||
    process.env.GOOGLE_CLIENT_ID?.trim() ||
    DEFAULT_GOOGLE_WEB_CLIENT_ID;
  const clientSecret =
    getArgValue('--client-secret') || process.env.GOOGLE_CLIENT_SECRET?.trim() || '';
  const androidClientId =
    getArgValue('--android-client-id') ||
    process.env.GOOGLE_ANDROID_CLIENT_ID?.trim() ||
    '';
  const iosClientId =
    getArgValue('--ios-client-id') || process.env.GOOGLE_IOS_CLIENT_ID?.trim() || '';

  const googleSettings = [
    {
      key: 'google_login_enabled',
      value: true,
      description: 'Google login toggle status',
    },
    {
      key: 'google_client_id',
      value: clientId,
      description: 'Google Web OAuth Client ID (serverClientId)',
    },
    {
      key: 'google_client_secret',
      value: clientSecret,
      description: 'Google OAuth Client Secret',
    },
    {
      key: 'google_android_client_id',
      value: androidClientId,
      description: 'Google Android OAuth Client ID',
    },
    {
      key: 'google_ios_client_id',
      value: iosClientId,
      description: 'Google iOS OAuth Client ID',
    },
  ];

  for (const setting of googleSettings) {
    let savedValue = setting.value;
    if (!DRY_RUN) {
      const updated = await AppSetting.findOneAndUpdate(
        { key: setting.key },
        { $set: setting },
        { upsert: true, new: true }
      );
      savedValue = updated.value;
    }

    const displayVal =
      setting.key === 'google_client_secret' &&
      typeof savedValue === 'string' &&
      savedValue.length > 8
        ? `${savedValue.slice(0, 4)}****${savedValue.slice(-4)}`
        : savedValue;

    AppLogger.info(
      `${DRY_RUN ? '[DRY RUN] ' : ''}✅ Seeded setting: ${setting.key} = "${displayVal}"`
    );
  }
}

async function main() {
  const { default: createDbConnection } = await import('../api/loaders/db');
  const { default: AppLogger } = await import('../api/loaders/logger');

  try {
    await createDbConnection();
    AppLogger.info(
      `🌱 Starting Google Auth Settings seeder${DRY_RUN ? ' (DRY RUN)' : ''}...`
    );
    await seedGoogleSettings();
    AppLogger.info('🚀 Google Auth Settings successfully saved into MongoDB!');
    process.exit(0);
  } catch (err) {
    AppLogger.error('❌ Google Auth Settings Seeder failed:', err);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

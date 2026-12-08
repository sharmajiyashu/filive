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
import AppSetting from '../models/AppSetting';

const DEFAULT_FACEBOOK_APP_ID = '1498340645678792';
const DEFAULT_FACEBOOK_APP_SECRET = '8655589e4aa5fecbfe334b5668e504af';
const DEFAULT_FACEBOOK_CLIENT_TOKEN = 'e3f14dd6a8a2ec550854108adba7e008';

function getArgValue(prefix: string): string | undefined {
  const match = process.argv.find((arg) => arg.startsWith(`${prefix}=`));
  return match ? match.slice(prefix.length + 1).trim() : undefined;
}

export async function seedFacebookSettings() {
  const appId = getArgValue('--app-id') || process.env.FACEBOOK_APP_ID?.trim() || DEFAULT_FACEBOOK_APP_ID;
  const appSecret = getArgValue('--app-secret') || process.env.FACEBOOK_APP_SECRET?.trim() || DEFAULT_FACEBOOK_APP_SECRET;
  const clientToken = getArgValue('--client-token') || process.env.FACEBOOK_CLIENT_TOKEN?.trim() || DEFAULT_FACEBOOK_CLIENT_TOKEN;

  const fbSettings = [
    {
      key: 'facebook_login_enabled',
      value: true,
      description: 'Facebook login toggle status',
    },
    {
      key: 'facebook_app_id',
      value: appId,
      description: 'Facebook App ID',
    },
    {
      key: 'facebook_app_secret',
      value: appSecret,
      description: 'Facebook App Secret',
    },
    {
      key: 'facebook_client_token',
      value: clientToken,
      description: 'Facebook Client Token',
    },
  ];

  for (const setting of fbSettings) {
    const updated = await AppSetting.findOneAndUpdate(
      { key: setting.key },
      { $set: setting },
      { upsert: true, new: true }
    );
    const displayVal =
      setting.key === 'facebook_app_secret' && typeof updated.value === 'string' && updated.value.length > 8
        ? `${updated.value.slice(0, 4)}****${updated.value.slice(-4)}`
        : updated.value;
    AppLogger.info(`✅ Seeded setting: ${setting.key} = "${displayVal}"`);
  }
}

async function main() {
  try {
    await createDbConnection();
    AppLogger.info('🌱 Starting Facebook Auth Settings seeder...');
    await seedFacebookSettings();
    AppLogger.info('🚀 Facebook Auth Settings successfully saved into MongoDB!');
    process.exit(0);
  } catch (err) {
    AppLogger.error('❌ Facebook Auth Settings Seeder failed:', err);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

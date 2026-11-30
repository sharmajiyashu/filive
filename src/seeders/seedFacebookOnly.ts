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

async function main() {
  try {
    await createDbConnection();
    AppLogger.info('🌱 Starting Facebook Auth Settings seeder...');

    const fbSettings = [
      {
        key: 'facebook_login_enabled',
        value: true,
        description: 'Facebook login toggle status'
      },
      {
        key: 'facebook_app_id',
        value: process.env.FACEBOOK_APP_ID || '1498340645678792',
        description: 'Facebook App ID'
      },
      {
        key: 'facebook_app_secret',
        value: process.env.FACEBOOK_APP_SECRET || '8655589e4aa5fecbfe334b5668e504af',
        description: 'Facebook App Secret'
      },
      {
        key: 'facebook_client_token',
        value: process.env.FACEBOOK_CLIENT_TOKEN || 'e3f14dd6a8a2ec550854108adba7e008',
        description: 'Facebook Client Token'
      }
    ];

    for (const setting of fbSettings) {
      const updated = await AppSetting.findOneAndUpdate(
        { key: setting.key },
        setting,
        { upsert: true, new: true }
      );
      AppLogger.info(`✅ Seeded setting: ${setting.key} = "${updated.value}"`);
    }

    AppLogger.info('🚀 Facebook Auth Settings successfully seeded into MongoDB!');
    process.exit(0);
  } catch (err) {
    AppLogger.error('❌ Facebook Auth Settings Seeder failed:', err);
    process.exit(1);
  }
}

main();

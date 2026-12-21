import dotenv from 'dotenv';
import path from 'path';
import dns from 'node:dns';
import mongoose from 'mongoose';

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

import createDbConnection from '../api/loaders/db';
import AppLogger from '../api/loaders/logger';
import CoinPackage from '../models/CoinPackage';
import PaymentMethod from '../models/PaymentMethod';
import AppSetting from '../models/AppSetting';

interface PlayProductMapping {
  knownId: string;
  name: string;
  coins: number;
  usdPrice: number;
  playStoreProductId: string;
}

const USER_PLAY_PRODUCT_MAPPINGS: PlayProductMapping[] = [
  {
    knownId: '6afe8421388c45ab8a7cc5e8',
    name: 'Starter',
    coins: 5000,
    usdPrice: 1.49,
    playStoreProductId: 'filive_coins_5000',
  },
  {
    knownId: '6afe8534388c45ab8a7cc859',
    name: 'Basic',
    coins: 10000,
    usdPrice: 2.99,
    playStoreProductId: 'filive_coins_10000',
  },
  {
    knownId: '6afe857c388c45ab8a7cc99b',
    name: 'Popular',
    coins: 20000,
    usdPrice: 5.99,
    playStoreProductId: 'filive_coins_20000',
  },
  {
    knownId: '6afe85cf388c45ab8a7ccb22',
    name: 'Value',
    coins: 50000,
    usdPrice: 14.99,
    playStoreProductId: 'filive_coins_50000',
  },
  {
    knownId: '6afe860f388c45ab8a7ccc55',
    name: 'Premium',
    coins: 100000,
    usdPrice: 29.99,
    playStoreProductId: 'filive_coins_100000',
  },
  {
    knownId: '6afe864a388c45ab8a7ccc98',
    name: 'Mega',
    coins: 200000,
    usdPrice: 59.99,
    playStoreProductId: 'filive_coins_200000',
  },
  {
    knownId: '6afe8680388c45ab8a7cccdb',
    name: 'Super',
    coins: 500000,
    usdPrice: 149.99,
    playStoreProductId: 'filive_coins_500000',
  },
];

async function main() {
  try {
    await createDbConnection();
    AppLogger.info(
      `🚀 Starting Play Store Product ID seeder (${DRY_RUN ? 'DRY RUN' : 'LIVE UPDATE'})...`
    );

    const results: Array<Record<string, any>> = [];

    for (const item of USER_PLAY_PRODUCT_MAPPINGS) {
      let targetPkg = mongoose.Types.ObjectId.isValid(item.knownId)
        ? await CoinPackage.findById(item.knownId)
        : null;

      if (!targetPkg) {
        targetPkg = await CoinPackage.findOne({
          targetAudience: 'user',
          coins: item.coins,
        });
      }

      if (!targetPkg) {
        results.push({
          name: item.name,
          coins: item.coins,
          previousProductId: '-',
          newProductId: item.playStoreProductId,
          status: 'NOT_FOUND',
        });
        continue;
      }

      const previousProductId = String(targetPkg.playStoreProductId || '');
      const changed = previousProductId !== item.playStoreProductId;

      if (!DRY_RUN && changed) {
        await CoinPackage.updateOne(
          { _id: targetPkg._id },
          { $set: { playStoreProductId: item.playStoreProductId } }
        );
      }

      results.push({
        id: String(targetPkg._id),
        name: String(targetPkg.name || item.name).trim(),
        coins: targetPkg.coins,
        usdPrice: targetPkg.price,
        previousProductId: previousProductId || '(empty)',
        newProductId: item.playStoreProductId,
        status: !changed ? 'UNCHANGED' : DRY_RUN ? 'WOULD_UPDATE' : 'UPDATED',
      });
    }

    console.log('\n=== PLAY STORE USER PACKAGE MAPPING RESULTS ===');
    console.table(results);

    // Check Google Play Gateway & Service Account status
    const [gpMethod, gpSettings] = await Promise.all([
      PaymentMethod.findOne({ gateway: 'googleplay' }).lean(),
      AppSetting.find({
        key: {
          $in: [
            'payment_gateway_googleplay_enabled',
            'payment_gateway_googleplay_package_name',
            'payment_gateway_googleplay_service_account_json',
            'payment_gateway_googleplay_strict_verify',
          ],
        },
      }).lean(),
    ]);

    const settingMap: Record<string, any> = {};
    for (const s of gpSettings as any[]) {
      settingMap[s.key] = s.value;
    }

    const saRaw = String(settingMap.payment_gateway_googleplay_service_account_json || '').trim();
    const hasServiceAccount = saRaw.startsWith('{') && saRaw.includes('private_key');

    console.log('=== GOOGLE PLAY READINESS CHECK ===');
    console.log('Gateway Active:', Boolean((gpMethod as any)?.isActive), '| Show In App:', Boolean((gpMethod as any)?.showInApp));
    console.log('Settings Enabled:', Boolean(settingMap.payment_gateway_googleplay_enabled ?? true));
    console.log('Package Name:', settingMap.payment_gateway_googleplay_package_name || 'com.app.filive');
    console.log('Strict Verify:', Boolean(settingMap.payment_gateway_googleplay_strict_verify ?? true));
    console.log('Service Account JSON Configured:', hasServiceAccount);

    if (!hasServiceAccount && Boolean(settingMap.payment_gateway_googleplay_strict_verify ?? true)) {
      console.warn(
        '\n⚠️  WARNING: Service Account JSON is NOT configured yet! Add it in Admin Panel > Payment Gateways > Google Play before testing live purchases.'
      );
    }

    AppLogger.info('✅ Play Store Product ID seeder finished.');
    await mongoose.disconnect();
    process.exit(0);
  } catch (error) {
    AppLogger.error('❌ Failed to run Play Store Product ID seeder:', error);
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
  }
}

main();

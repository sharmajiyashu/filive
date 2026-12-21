import dotenv from 'dotenv';
import path from 'path';
import dns from 'node:dns';
import mongoose from 'mongoose';

dns.setDefaultResultOrder('ipv4first');
try {
  dns.setServers(['8.8.8.8', '8.8.4.4']);
} catch {
  // Ignore DNS override failures
}

dotenv.config({ path: path.join(process.cwd(), '.env') });

import createDbConnection from '../api/loaders/db';
import CoinPackage from '../models/CoinPackage';
import PaymentMethod from '../models/PaymentMethod';
import AppSetting from '../models/AppSetting';
import ExchangeRateService from '../services/common/ExchangeRateService';

/**
 * Exports all CoinPackage documents along with Google Play gateway & settings status
 * so Play Store In-App Purchase Product IDs can be configured cleanly.
 */
async function main() {
  try {
    await createDbConnection();

    const exchangeService = ExchangeRateService.getInstance();
    try {
      await exchangeService.refreshRates();
    } catch {
      // Fallback to built-in/cached rates if external rate API is unavailable
    }
    const inrRate = exchangeService.getRate('INR');

    const [packages, googlePlayMethods, googlePlaySettings] = await Promise.all([
      CoinPackage.find({}).sort({ targetAudience: 1, price: 1, coins: 1 }).lean(),
      PaymentMethod.find({ gateway: 'googleplay' }).lean(),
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

    const settingsSummary: Record<string, any> = {};
    for (const s of googlePlaySettings as any[]) {
      if (s.key === 'payment_gateway_googleplay_service_account_json') {
        const val = String(s.value || '').trim();
        settingsSummary.serviceAccountConfigured = val.startsWith('{') && val.includes('private_key');
        if (settingsSummary.serviceAccountConfigured) {
          try {
            const parsed = JSON.parse(val);
            settingsSummary.serviceAccountEmail = parsed.client_email || '';
            settingsSummary.serviceAccountProjectId = parsed.project_id || '';
          } catch {
            settingsSummary.serviceAccountEmail = 'INVALID_JSON';
          }
        }
      } else {
        settingsSummary[s.key] = s.value;
      }
    }

    const formattedPackages = packages.map((pkg: any, idx: number) => {
      const usdPrice = Number(pkg.price || 0);
      const approxInr = exchangeService.roundLocalPrice(usdPrice * inrRate, 'INR');
      const suggestedProductId = `filive_coins_${pkg.coins || idx + 1}${
        pkg.targetAudience && pkg.targetAudience !== 'all' && pkg.targetAudience !== 'user'
          ? `_${pkg.targetAudience}`
          : ''
      }`;

      return {
        '#': idx + 1,
        id: String(pkg._id),
        name: pkg.name,
        coins: pkg.coins,
        bonus: pkg.bonus || 0,
        usdPrice,
        approxInr,
        targetAudience: pkg.targetAudience || 'all',
        isActive: Boolean(pkg.isActive),
        playStoreProductId: pkg.playStoreProductId || '',
        appStoreProductId: pkg.appStoreProductId || '',
        suggestedProductId,
      };
    });

    console.log('\n==================== EXCHANGE RATE ====================');
    console.log(`1 USD ≈ ₹${inrRate} INR`);

    console.log('\n==================== GOOGLE PLAY GATEWAY STATUS ====================');
    console.log(JSON.stringify({ googlePlayMethods, settingsSummary }, null, 2));

    console.log(`\n==================== COIN PACKAGES (${formattedPackages.length}) ====================`);
    console.table(formattedPackages);

    console.log('\n==================== COPY-PASTE JSON START ====================');
    console.log(
      JSON.stringify(
        {
          totalPackages: formattedPackages.length,
          inrRate,
          settingsSummary,
          googlePlayMethods,
          packages: formattedPackages,
        },
        null,
        2
      )
    );
    console.log('==================== COPY-PASTE JSON END ====================\n');

    await mongoose.disconnect();
    process.exit(0);
  } catch (error) {
    console.error('Failed to export coin packages:', error);
    process.exit(1);
  }
}

main();

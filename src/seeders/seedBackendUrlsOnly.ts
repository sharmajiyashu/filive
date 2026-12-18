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

const rawBackendUrl =
  getArgValue('--backend-url') ||
  process.env.BACKEND_PUBLIC_URL ||
  process.env.APP_URL ||
  process.env.BACKEND_URL ||
  'https://filive.in/backend';

const rawWebsiteUrl =
  getArgValue('--website-url') ||
  process.env.WEBSITE_PUBLIC_URL ||
  'https://filive.in';

const BACKEND_BASE = rawBackendUrl.trim().replace(/\/+$/, '');
const WEBSITE_BASE = rawWebsiteUrl.trim().replace(/\/+$/, '');
const LEGACY_HOST_REGEX = /https?:\/\/[^/\s"']*creatamax\.in/gi;
const DRY_RUN = process.argv.includes('--dry-run');

function rewriteLegacyString(input: string, isWebsiteKey = false): { value: string; changed: boolean } {
  if (!LEGACY_HOST_REGEX.test(input)) {
    return { value: input, changed: false };
  }
  LEGACY_HOST_REGEX.lastIndex = 0;
  const target = isWebsiteKey ? WEBSITE_BASE : BACKEND_BASE;
  const next = input.replace(LEGACY_HOST_REGEX, target);
  return { value: next, changed: next !== input };
}

function rewriteRecursive(val: any, isWebsiteKey = false): { value: any; changed: boolean } {
  if (typeof val === 'string') {
    return rewriteLegacyString(val, isWebsiteKey);
  }
  if (Array.isArray(val)) {
    let anyChanged = false;
    const mapped = val.map((item) => {
      const res = rewriteRecursive(item, isWebsiteKey);
      if (res.changed) anyChanged = true;
      return res.value;
    });
    return { value: mapped, changed: anyChanged };
  }
  if (val && typeof val === 'object' && !(val instanceof Date)) {
    let anyChanged = false;
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(val)) {
      const res = rewriteRecursive(v, isWebsiteKey);
      if (res.changed) anyChanged = true;
      out[k] = res.value;
    }
    return { value: out, changed: anyChanged };
  }
  return { value: val, changed: false };
}

async function replaceLegacyUrlsInField(
  model: any,
  modelName: string,
  fields: string[],
  AppLogger: any
): Promise<number> {
  const regexFilter = { $or: fields.map((f) => ({ [f]: { $regex: 'creatamax\\.in', $options: 'i' } })) };
  const docs = await model.find(regexFilter);
  let updatedCount = 0;

  for (const doc of docs) {
    let dirty = false;
    for (const field of fields) {
      const current = doc.get(field);
      if (typeof current === 'string') {
        const res = rewriteLegacyString(current, false);
        if (res.changed) {
          doc.set(field, res.value);
          dirty = true;
        }
      }
    }
    if (dirty) {
      if (!DRY_RUN) {
        await doc.save();
      }
      updatedCount += 1;
    }
  }

  if (updatedCount > 0) {
    AppLogger.info(`🔄 ${modelName}: updated ${updatedCount} legacy creatamax.in URL document(s)`);
  }
  return updatedCount;
}

async function main() {
  const { default: createDbConnection } = await import('../api/loaders/db');
  const { default: AppLogger } = await import('../api/loaders/logger');
  const { default: AppSetting } = await import('../models/AppSetting');
  const { default: Media } = await import('../models/Media');
  const { default: Banner } = await import('../models/Banner');
  const { default: Gift } = await import('../models/Gift');
  const { default: StoreItem } = await import('../models/StoreItem');
  const { default: Music } = await import('../models/Music');
  const { default: RoomTheme } = await import('../models/RoomTheme');

  try {
    await createDbConnection();

    AppLogger.info(
      `🌱 Running Backend URLs Seeder${DRY_RUN ? ' (DRY RUN)' : ''} | BACKEND_BASE=${BACKEND_BASE} | WEBSITE_BASE=${WEBSITE_BASE}`
    );

    const canonicalSettings = [
      {
        key: 'payment_gateway_cashfree_notify_url',
        value: `${BACKEND_BASE}/v1/api/app/coins/cashfree/callback`,
        description: 'Cashfree Webhook Notification Callback URL',
      },
      {
        key: 'payment_gateway_pandapay_notify_url',
        value: `${BACKEND_BASE}/v1/api/app/coins/pandapay/callback`,
        description: 'PandaPay Webhook Notification Callback URL',
      },
      {
        key: 'payment_gateway_nekpay_notify_url',
        value: `${BACKEND_BASE}/v1/api/app/coins/nekpay/callback`,
        description: 'NEKpay Webhook Notification Callback URL',
      },
      {
        key: 'payment_gateway_nekpay_page_url',
        value: `${BACKEND_BASE}/v1/api/app/coins/nekpay/return`,
        description: 'NEKpay Frontend Return Redirect URL',
      },
      {
        key: 'deep_link_base_url',
        value: `${WEBSITE_BASE}/invite`,
        description: 'Base URL for invitation deep links',
      },
      {
        key: 'official_website_url',
        value: WEBSITE_BASE,
        description: 'Official web address',
      },
      {
        key: 'play_store_url',
        value: 'https://play.google.com/store/apps/details?id=com.app.filive&pcampaignid=web_share',
        description: 'Google Play Store download URL shown on website',
      },
      {
        key: 'privacy_policy_url',
        value: `${WEBSITE_BASE}/privacy-policy`,
        description: 'Privacy Policy official URL',
      },
      {
        key: 'terms_conditions_url',
        value: `${WEBSITE_BASE}/user-agreement`,
        description: 'User Agreement / Terms official URL',
      },
      {
        key: 'refund_policy_url',
        value: `${WEBSITE_BASE}/refund-policy`,
        description: 'Refund Policy official URL',
      },
      {
        key: 'child_safety_policy_url',
        value: `${WEBSITE_BASE}/child-safety`,
        description: 'Child Safety Policy official URL',
      },
      {
        key: 'delete_account_url',
        value: `${WEBSITE_BASE}/delete-account`,
        description: 'Google Play Data Safety Account Deletion URL',
      },
    ];

    for (const item of canonicalSettings) {
      if (!DRY_RUN) {
        await AppSetting.findOneAndUpdate(
          { key: item.key },
          { key: item.key, value: item.value, description: item.description },
          { upsert: true, new: true }
        );
      }
      AppLogger.info(`✅ ${item.key} => ${item.value}`);
    }

    // Also sweep any remaining AppSetting documents that still contain creatamax.in
    const allSettings = await AppSetting.find({});
    let extraSettingsUpdated = 0;
    const websiteKeys = new Set([
      'deep_link_base_url',
      'official_website_url',
      'privacy_policy_url',
      'terms_conditions_url',
      'refund_policy_url',
      'child_safety_policy_url',
      'delete_account_url',
    ]);

    for (const setting of allSettings) {
      const isWeb = websiteKeys.has(String(setting.key));
      const res = rewriteRecursive(setting.value, isWeb);
      if (res.changed) {
        if (!DRY_RUN) {
          setting.value = res.value;
          setting.markModified('value');
          await setting.save();
        }
        extraSettingsUpdated += 1;
        AppLogger.info(`🧹 Replaced legacy creatamax.in in AppSetting key: ${setting.key}`);
      }
    }

    // Sweep media/asset collections for any legacy creatamax.in URLs
    const mediaCount = await replaceLegacyUrlsInField(Media, 'Media', ['url'], AppLogger);
    const bannerCount = await replaceLegacyUrlsInField(Banner, 'Banner', ['image', 'link', 'actionUrl'], AppLogger);
    const giftCount = await replaceLegacyUrlsInField(Gift, 'Gift', ['image', 'svga'], AppLogger);
    const storeCount = await replaceLegacyUrlsInField(StoreItem, 'StoreItem', ['image', 'svga'], AppLogger);
    const musicCount = await replaceLegacyUrlsInField(Music, 'Music', ['url', 'coverImage'], AppLogger);
    const themeCount = await replaceLegacyUrlsInField(RoomTheme, 'RoomTheme', ['image'], AppLogger);

    AppLogger.info(
      `🎉 Backend URLs Seeder finished! Updated ${canonicalSettings.length} canonical settings, ${extraSettingsUpdated} extra AppSettings, and ${
        mediaCount + bannerCount + giftCount + storeCount + musicCount + themeCount
      } asset documents.`
    );
    process.exit(0);
  } catch (err) {
    AppLogger.error('❌ Backend URLs Seeder failed', err);
    process.exit(1);
  }
}

main();

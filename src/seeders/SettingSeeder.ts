import AppSetting from '../models/AppSetting';
import AppLogger from '../api/loaders/logger';
import {
  DEFAULT_PRIVACY_POLICY_TEXT,
  DEFAULT_USER_AGREEMENT_TEXT,
  DEFAULT_REFUND_POLICY_TEXT,
  DEFAULT_CHILD_SAFETY_POLICY_TEXT,
  DEFAULT_LEGAL_EFFECTIVE_DATE,
} from '../constants/legalDocuments';

function getDefaultAppSettings() {
  const rawEnvBase =
    process.env.BACKEND_PUBLIC_URL ||
    process.env.APP_URL ||
    process.env.BACKEND_URL ||
    '';
  const backendBase =
    rawEnvBase && !/creatamax\.in/i.test(rawEnvBase)
      ? rawEnvBase.trim().replace(/\/+$/, '')
      : 'https://filive.in/backend';
  const nekpayNotifyEnv =
    process.env.NEKPAY_NOTIFY_URL && !/creatamax\.in/i.test(process.env.NEKPAY_NOTIFY_URL)
      ? process.env.NEKPAY_NOTIFY_URL.trim()
      : '';
  const nekpayPageEnv =
    process.env.NEKPAY_PAGE_URL && !/creatamax\.in/i.test(process.env.NEKPAY_PAGE_URL)
      ? process.env.NEKPAY_PAGE_URL.trim()
      : '';
  return [
      { key: 'family_creation_charge', value: 3000, description: 'Cost to create a family in coins' },
      { key: 'app_name', value: 'Filive', description: 'Application name' },
      { key: 'coin_to_bean_rate', value: 1, description: 'Coin to Bean exchange rate for Self conversion (1 Bean = X Coins)' },
      { key: 'bean_to_coin_rate_other', value: 0.95, description: 'Bean to Coin exchange rate for Other user transfer (10,000 Beans = 9,500 Coins)' },
      { key: 'min_coin_to_bean_transfer', value: 100, description: 'Minimum beans required for exchange' },
      { key: 'exchange_rate_base_beans', value: 10000, description: 'Base beans amount displayed in exchange rate banner' },
      {
        key: 'call_price_tiers',
        value: [
          { minLevel: 0, maxLevel: 7, audioPrice: 1200, videoPrice: 2500, label: 'Level 0–7' },
          { minLevel: 8, maxLevel: 15, audioPrice: 1500, videoPrice: 3000, label: 'Level 8–15' },
          { minLevel: 16, maxLevel: 25, audioPrice: 2000, videoPrice: 4000, label: 'Level 16–25' },
          { minLevel: 26, maxLevel: 35, audioPrice: 2500, videoPrice: 5000, label: 'Level 26–35' },
          { minLevel: 36, maxLevel: 42, audioPrice: 3000, videoPrice: 6500, label: 'Level 36–42' },
          { minLevel: 43, maxLevel: 45, audioPrice: 4000, videoPrice: 8000, label: 'Level 43–45' },
        ],
        description: 'Level-based audio and video call price options and tiers'
      },
      {
        key: 'marital_statuses',
        value: ['Single', 'In Love', 'Engaged', 'Married', 'Separated', 'Divorced', 'Widowed', 'Secret', 'Complicated'],
        description: 'List of available marital statuses and emotional states'
      },
      {
        key: 'height_options',
        value: ['140cm', '145cm', '150cm', '155cm', '160cm', '165cm', '170cm', '175cm', '180cm', '185cm', '190cm', '195cm', '200cm', '205cm', '210cm'],
        description: 'List of standard height options for edit profile'
      },
      {
        key: 'weight_options',
        value: ['40kg', '45kg', '50kg', '55kg', '60kg', '65kg', '70kg', '75kg', '80kg', '85kg', '90kg', '95kg', '100kg', '105kg', '110kg', '115kg', '120kg'],
        description: 'List of standard weight options for edit profile'
      },
      {
        key: 'feedback_types',
        value: ['bug_report', 'feature_request', 'billing_issue', 'general_inquiry'],
        description: 'List of available help & feedback types'
      },
      {
        key: 'home_banner_image_url',
        value: 'https://images.unsplash.com/photo-1607604276583-eef5d076aa5f?w=1200',
        description: 'Home screen banner URL'
      },
      {
        key: 'party_room_banner_image_url',
        value: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819?w=1200',
        description: 'Party room banner URL'
      },
      {
        key: 'recharge_offer_banner_image_url',
        value: 'https://images.unsplash.com/photo-1607082348824-0a96f2a4b9da?w=1200',
        description: 'Recharge offer banner URL'
      },
      {
        key: 'home_banners',
        value: ['https://images.unsplash.com/photo-1607604276583-eef5d076aa5f?w=1200'],
        description: 'List of home banners'
      },
      {
        key: 'party_room_banners',
        value: ['https://images.unsplash.com/photo-1514525253161-7a46d19cd819?w=1200'],
        description: 'List of party room banners'
      },
      {
        key: 'recharge_offer_banners',
        value: ['https://images.unsplash.com/photo-1607082348824-0a96f2a4b9da?w=1200'],
        description: 'List of recharge offer banners'
      },
      {
        key: 'invite_reward_coins',
        value: 2000,
        description: 'Reward in coins for each user invited/referred'
      },
      {
        key: 'gift_commission_percent',
        value: 20,
        description: 'Gift commission platform cut percentage (remaining % goes to host as beans)'
      },
      {
        key: 'deep_link_base_url',
        value: 'https://filive.in/invite',
        description: 'Base URL for invitation deep links'
      },
      {
        key: 'default_album_image_url',
        value: '',
        description: 'Default album placeholder shown when a user has no uploaded album photos'
      },

      // Connect With Us – Social Media Links (empty until client URLs are set)
      { key: 'social_facebook_url', value: '', description: 'Facebook page URL' },
      { key: 'social_instagram_url', value: '', description: 'Instagram profile URL' },
      { key: 'social_youtube_url', value: '', description: 'YouTube channel URL' },
      { key: 'social_twitter_url', value: '', description: 'Twitter/X profile URL' },
      { key: 'social_telegram_url', value: '', description: 'Telegram channel or group URL' },
      { key: 'social_whatsapp_url', value: '', description: 'WhatsApp contact link (e.g. https://wa.me/...)' },
      { key: 'social_tiktok_url', value: '', description: 'TikTok profile URL' },

      // Cashfree Gateway Seed
      { key: 'payment_gateway_cashfree_enabled', value: true, description: 'Cashfree gateway toggle status' },
      { key: 'payment_gateway_cashfree_mode', value: process.env.CASHFREE_MODE || 'production', description: 'Cashfree environment mode (production or sandbox)' },
      { key: 'payment_gateway_cashfree_app_id', value: process.env.CASHFREE_APP_ID || '', description: 'Cashfree App / Client ID' },
      { key: 'payment_gateway_cashfree_secret_key', value: process.env.CASHFREE_SECRET_KEY || '', description: 'Cashfree Secret Key' },
      { key: 'payment_gateway_cashfree_api_version', value: process.env.CASHFREE_API_VERSION || '2023-08-01', description: 'Cashfree PG API Version' },
      { key: 'payment_gateway_cashfree_notify_url', value: `${backendBase}/v1/api/app/coins/cashfree/callback`, description: 'Cashfree Webhook Notification Callback URL' },

      // PandaPay Gateway Seed
      { key: 'payment_gateway_pandapay_enabled', value: false, description: 'PandaPay gateway toggle status' },
      { key: 'payment_gateway_pandapay_gateway_url', value: 'https://pandaxpay.sbs', description: 'PandaPay gateway base URL' },
      { key: 'payment_gateway_pandapay_merchant_id', value: 'm_6ae9d055c1172ea450cd1507', description: 'PandaPay Merchant ID' },
      { key: 'payment_gateway_pandapay_secret_key', value: 'sk_3235a3fe02192c28a4fb9c5bfdc75dd0bb9a26c2b02a16e4113038f9da5f7913', description: 'PandaPay Pay-in Secret Key' },
      { key: 'payment_gateway_pandapay_trade_type', value: 'upi', description: 'PandaPay Trade Type' },
      { key: 'payment_gateway_pandapay_notify_url', value: `${backendBase}/v1/api/app/coins/pandapay/callback`, description: 'PandaPay Webhook Notification Callback URL' },

      // NEKpay Gateway Seed
      { key: 'payment_gateway_nekpay_enabled', value: true, description: 'NEKpay gateway toggle status' },
      { key: 'payment_gateway_nekpay_mode', value: process.env.NEKPAY_MODE || 'test', description: 'NEKpay environment mode (test or production)' },
      { key: 'payment_gateway_nekpay_gateway_url', value: process.env.NEKPAY_GATEWAY_URL || 'https://api.nekpayment.com', description: 'NEKpay gateway base URL' },
      { key: 'payment_gateway_nekpay_merchant_id', value: process.env.NEKPAY_MCH_ID || '999100111', description: 'NEKpay Merchant ID' },
      { key: 'payment_gateway_nekpay_secret_key', value: process.env.NEKPAY_SECRET_KEY || '741dc77231d8466aaa352c5ddb52bd07', description: 'NEKpay Pay-in Secret Key' },
      { key: 'payment_gateway_nekpay_pay_type', value: process.env.NEKPAY_PAY_TYPE || '151', description: 'NEKpay Channel Code (pay_type)' },
      { key: 'payment_gateway_nekpay_test_merchant_id', value: process.env.NEKPAY_TEST_MCH_ID || '999100111', description: 'NEKpay Test Merchant ID' },
      { key: 'payment_gateway_nekpay_test_secret_key', value: process.env.NEKPAY_TEST_SECRET_KEY || '741dc77231d8466aaa352c5ddb52bd07', description: 'NEKpay Test Pay-in Secret Key' },
      { key: 'payment_gateway_nekpay_test_pay_type', value: process.env.NEKPAY_TEST_PAY_TYPE || '151', description: 'NEKpay Test Channel Code (pay_type)' },
      { key: 'payment_gateway_nekpay_notify_url', value: nekpayNotifyEnv || `${backendBase}/v1/api/app/coins/nekpay/callback`, description: 'NEKpay Webhook Notification Callback URL' },
      { key: 'payment_gateway_nekpay_page_url', value: nekpayPageEnv || `${backendBase}/v1/api/app/coins/nekpay/return`, description: 'NEKpay Frontend Return Redirect URL' },
      { key: 'payment_gateway_nekpay_callback_ip', value: process.env.NEKPAY_CALLBACK_IP || '18.138.7.232', description: 'NEKpay Expected Callback Server IP' },
      { key: 'payment_gateway_nekpay_verify_callback_ip', value: false, description: 'Strictly enforce NEKpay callback source IP verification' },
      { key: 'payment_gateway_nekpay_country_configs', value: [], description: 'Optional per-country NEKpay channel (pay_type), currency, and merchant overrides' },

      // Razorpay Gateway Seed
      { key: 'payment_gateway_razorpay_enabled', value: true, description: 'Razorpay gateway toggle status' },
      { key: 'payment_gateway_razorpay_merchant_id', value: 'RKaMsbocngrNr4', description: 'Razorpay Merchant ID' },
      { key: 'payment_gateway_razorpay_key_id', value: 'rzp_live_TOLcZZUrGcgCad', description: 'Razorpay Live Key ID' },
      { key: 'payment_gateway_razorpay_key_secret', value: 'l2iC9Y61NpDsaec0FROTkqsr', description: 'Razorpay Live Secret Key' },

      { key: 'auth_otp_provider', value: 'firebase', description: 'Default OTP delivery provider: firebase (Free SMS) or whatsapp' },

      // Facebook Auth Settings Seed
      { key: 'facebook_login_enabled', value: true, description: 'Facebook login toggle status' },
      { key: 'facebook_app_id', value: process.env.FACEBOOK_APP_ID || '1498340645678792', description: 'Facebook App ID' },
      { key: 'facebook_app_secret', value: process.env.FACEBOOK_APP_SECRET || '8655589e4aa5fecbfe334b5668e504af', description: 'Facebook App Secret' },
      { key: 'facebook_client_token', value: process.env.FACEBOOK_CLIENT_TOKEN || 'e3f14dd6a8a2ec550854108adba7e008', description: 'Facebook Client Token' },
      // Google Play In-App Gateway Seed
      { key: 'payment_gateway_googleplay_enabled', value: true, description: 'Google Play IAP gateway toggle status' },
      { key: 'payment_gateway_googleplay_package_name', value: process.env.GOOGLE_PLAY_PACKAGE_NAME || 'com.app.filive', description: 'Google Play App Package Name' },
      { key: 'payment_gateway_googleplay_license_key', value: '', description: 'Google Play Public License Key' },
      { key: 'payment_gateway_googleplay_service_account_json', value: process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON || '', description: 'Google Play Developer API Service Account JSON' },
      { key: 'payment_gateway_googleplay_strict_verify', value: true, description: 'Strictly verify Google Play purchase tokens via Android Publisher API v3' },

      // Apple Pay / Store In-App Gateway Seed
      { key: 'payment_gateway_applepay_enabled', value: true, description: 'Apple Pay IAP gateway toggle status' },
      { key: 'payment_gateway_applepay_bundle_id', value: 'com.filive.app', description: 'Apple App Bundle Identifier' },
      { key: 'payment_gateway_applepay_merchant_id', value: '', description: 'Apple Pay Merchant Identifier' },
      { key: 'payment_gateway_applepay_shared_secret', value: '', description: 'Apple App Store Shared Secret' },

      // Auto Translation Seed
      { key: 'google_translate_api_key', value: process.env.GOOGLE_TRANSLATE_API_KEY || 'AIzaSyAeYK_YooZqvGW9Nk3zqJwfGO5QABxaWpo', description: 'Google Cloud Translation API Key' },
      { key: 'auto_translate_chat_enabled', value: true, description: 'Auto translate non-English chat messages to English' },

      // Legal & Compliance Policies Seed
      { key: 'privacy_policy_content', value: DEFAULT_PRIVACY_POLICY_TEXT, description: 'Dynamic Privacy Policy full legal text' },
      { key: 'privacy_policy_updated_at', value: DEFAULT_LEGAL_EFFECTIVE_DATE, description: 'Privacy Policy effective date' },
      { key: 'privacy_policy_url', value: 'https://filive.in/privacy-policy', description: 'Privacy Policy official URL' },

      { key: 'user_agreement_content', value: DEFAULT_USER_AGREEMENT_TEXT, description: 'Dynamic User Agreement full legal text' },
      { key: 'user_agreement_updated_at', value: DEFAULT_LEGAL_EFFECTIVE_DATE, description: 'User Agreement effective date' },
      { key: 'terms_conditions_url', value: 'https://filive.in/user-agreement', description: 'User Agreement / Terms official URL' },

      { key: 'refund_policy_content', value: DEFAULT_REFUND_POLICY_TEXT, description: 'Dynamic Refund Policy full legal text' },
      { key: 'refund_policy_updated_at', value: DEFAULT_LEGAL_EFFECTIVE_DATE, description: 'Refund Policy effective date' },
      { key: 'refund_policy_url', value: 'https://filive.in/refund-policy', description: 'Refund Policy official URL' },

      { key: 'child_safety_policy_content', value: DEFAULT_CHILD_SAFETY_POLICY_TEXT, description: 'Dynamic Child Safety Policy full legal text' },
      { key: 'child_safety_policy_updated_at', value: DEFAULT_LEGAL_EFFECTIVE_DATE, description: 'Child Safety Policy effective date' },
      { key: 'child_safety_policy_url', value: 'https://filive.in/child-safety', description: 'Child Safety Policy official URL' },
      { key: 'delete_account_url', value: 'https://filive.in/delete-account', description: 'Google Play Data Safety Account Deletion URL' },

      { key: 'contact_us_email', value: 'support@filive.in', description: 'Official support and grievance contact email' },
      { key: 'official_website_url', value: 'https://filive.in', description: 'Official web address' },
      { key: 'play_store_url', value: 'https://play.google.com/store/apps/details?id=com.app.filive&pcampaignid=web_share', description: 'Google Play Store download URL shown on website' },
      { key: 'app_store_url', value: '', description: 'Apple App Store download URL shown on website' },
      { key: 'appgallery_url', value: '', description: 'Huawei AppGallery download URL shown on website' },
      { key: 'contact_us_address', value: 'Filive Office, Flat No. 18, Filive Office Road, Near Main Market, Godda, Jharkhand – 814133, India.', description: 'Official registered physical address' },
  ];
}

export async function seedSettings() {
  try {
    const settings = getDefaultAppSettings();
    for (const setting of settings) {
      await AppSetting.findOneAndUpdate(
        { key: setting.key },
        setting,
        { upsert: true, new: true }
      );
    }
    AppLogger.info('✅ App settings seeded');
  } catch (error) {
    AppLogger.error('❌ Error seeding app settings:', error);
  }
}

/** Insert only AppSetting keys that do not exist yet; never overwrites production values. */
export async function seedMissingSettings() {
  try {
    const settings = getDefaultAppSettings();
    let insertedCount = 0;
    for (const setting of settings) {
      const existing = await AppSetting.findOne({ key: setting.key }).select('_id');
      if (!existing) {
        await AppSetting.create(setting);
        insertedCount += 1;
      }
    }
    AppLogger.info(`✅ Missing AppSettings check complete: inserted ${insertedCount} new key(s)`);
  } catch (error) {
    AppLogger.error('❌ Error seeding missing app settings:', error);
  }
}

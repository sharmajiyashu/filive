import { Service } from 'typedi';
import AppSetting from '../../models/AppSetting';
import {
  DEFAULT_PRIVACY_POLICY_TEXT,
  DEFAULT_USER_AGREEMENT_TEXT,
  DEFAULT_REFUND_POLICY_TEXT,
  DEFAULT_CHILD_SAFETY_POLICY_TEXT,
  DEFAULT_LEGAL_EFFECTIVE_DATE,
} from '../../constants/legalDocuments';

@Service()
export class AppSettingService {
  private defaultSettings = {
    coin_to_bean_rate: 1,
    bean_to_coin_rate_other: 0.95,
    min_coin_to_bean_transfer: 100,
    exchange_rate_base_beans: 10000,
    beans_per_usd: 10000,
    usd_to_inr_exchange_rate: 95.0,
    cashout_enabled: true,
    cashout_allowed_days: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'],
    cashout_disabled_message: 'Beans cash out is currently closed. Please check the allowed withdrawal schedule.',
    cashout_fee_type: 'percentage',
    cashout_fee_value: 0,
    call_price_tiers: [
      { minLevel: 0, maxLevel: 7, audioPrice: 1200, videoPrice: 2500, label: 'Level 0–7' },
      { minLevel: 8, maxLevel: 15, audioPrice: 1500, videoPrice: 3000, label: 'Level 8–15' },
      { minLevel: 16, maxLevel: 25, audioPrice: 2000, videoPrice: 4000, label: 'Level 16–25' },
      { minLevel: 26, maxLevel: 35, audioPrice: 2500, videoPrice: 5000, label: 'Level 26–35' },
      { minLevel: 36, maxLevel: 42, audioPrice: 3000, videoPrice: 6500, label: 'Level 36–42' },
      { minLevel: 43, maxLevel: 45, audioPrice: 4000, videoPrice: 8000, label: 'Level 43–45' },
    ],
    marital_statuses: ['single', 'divorced', 'married', 'secret', 'inlove'],
    agency_global_commission_rate: 10,
    agency_use_commission_slabs: true,
    agency_auto_settlement_enabled: true,
    agency_settlement_day: 3,
    agency_data_enabled: true,
    host_application_enabled: true,
    agent_ranking_enabled: true,
    activity_center_enabled: true,
    agency_invite_enabled: true,
    home_live_tab_enabled: true,
    daily_rewards_enabled: true,
    daily_rewards_start_date: '',
    daily_rewards_end_date: '',
    daily_rewards_missed_call_limit: 3,
    daily_rewards_require_face_verification: true,
    daily_rewards_banner_image_url: '',
    daily_rewards_milestones: [
      { id: '2h', label: '2 Hours', hours: 2, femaleCoins: 1000, maleCoins: 500 },
      { id: '4h', label: '4 Hours', hours: 4, femaleCoins: 2000, maleCoins: 1000 },
      { id: '6h', label: '6 Hours', hours: 6, femaleCoins: 3000, maleCoins: 1500 },
      { id: '8h', label: '8 Hours', hours: 8, femaleCoins: 4000, maleCoins: 2000 },
    ],
    e_day_min_hours: 1,
    call_platform_fee_percent: 10,
    gift_commission_percent: 20,
    invite_reward_coins: 2000,
    recharge_service_min_level: 2,
    deep_link_base_url: 'https://filive.app/invite',
    home_banner_image_url: 'https://images.unsplash.com/photo-1607604276583-eef5d076aa5f?w=1200',
    party_room_banner_image_url: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819?w=1200',
    recharge_offer_banner_image_url: 'https://images.unsplash.com/photo-1607082348824-0a96f2a4b9da?w=1200',
    home_banners: ['https://images.unsplash.com/photo-1607604276583-eef5d076aa5f?w=1200'],
    party_room_banners: ['https://images.unsplash.com/photo-1514525253161-7a46d19cd819?w=1200'],
    recharge_offer_banners: ['https://images.unsplash.com/photo-1607082348824-0a96f2a4b9da?w=1200'],
    default_album_image_url: '',
    auth_otp_provider: 'msg91', // 'msg91' | 'firebase' | 'whatsapp'
    // Role Tag Settings
    host_role_image: '',
    agency_role_image: '',
    coin_trader_role_image: '',
    bd_role_image: '',
    cs_role_image: '',
    customer_service_role_image: '',
    // About Us & Legal Settings
    about_us_title: 'About FiLive',
    about_us_content: 'Welcome to FiLive – your premier live streaming, voice party, and social entertainment platform. Connect with talented creators, make real-time friends, participate in thrilling live rooms, and share your memorable moments across the globe.',
    about_us_version: 'V_1.1.18.2025698',
    company_name: 'FiLive Entertainment Private Limited',
    official_website_url: 'https://filive.in',
    terms_conditions_url: 'https://filive.in/user-agreement',
    privacy_policy_url: 'https://filive.in/privacy-policy',
    contact_us_email: 'support@filive.in',
    contact_us_phone: '+91 98765 43210',
    contact_us_address: 'Filive Office, Flat No. 18, Filive Office Road, Near Main Market, Godda, Jharkhand – 814133, India.',
    privacy_policy_content: DEFAULT_PRIVACY_POLICY_TEXT,
    privacy_policy_updated_at: DEFAULT_LEGAL_EFFECTIVE_DATE,
    user_agreement_content: DEFAULT_USER_AGREEMENT_TEXT,
    user_agreement_updated_at: DEFAULT_LEGAL_EFFECTIVE_DATE,
    refund_policy_url: 'https://filive.in/refund-policy',
    refund_policy_content: DEFAULT_REFUND_POLICY_TEXT,
    refund_policy_updated_at: DEFAULT_LEGAL_EFFECTIVE_DATE,
    child_safety_policy_url: 'https://filive.in/child-safety',
    child_safety_policy_content: DEFAULT_CHILD_SAFETY_POLICY_TEXT,
    child_safety_policy_updated_at: DEFAULT_LEGAL_EFFECTIVE_DATE,
    delete_account_url: 'https://filive.in/delete-account',
    // Website & Enquiry Settings
    website_enquiry_email: 'filive@gmail.com',
    website_permission_emails: ['filive@gmail.com'],
    website_recharge_enabled: true,
    website_contact_notifications_enabled: true,
    // Recharge Promo First Card (App Recharge Screen)
    recharge_promo_enabled: true,
    recharge_promo_title: 'Official Website Recharge',
    recharge_promo_subtitle: 'Extra savings & instant coins via website link',
    recharge_promo_badge: '2-4% OFF',
    recharge_promo_url: 'https://filive.in/wallet',
    // Connect With Us – Social Media Links
    social_facebook_url: '',
    social_instagram_url: '',
    social_youtube_url: '',
    social_twitter_url: '',
    social_telegram_url: '',
    social_whatsapp_url: '',
    social_tiktok_url: '',
    // Payment Gateway Settings (Cashfree)
    payment_gateway_cashfree_enabled: true,
    payment_gateway_cashfree_mode: process.env.CASHFREE_MODE || 'production',
    payment_gateway_cashfree_app_id: process.env.CASHFREE_APP_ID || '',
    payment_gateway_cashfree_secret_key: process.env.CASHFREE_SECRET_KEY || '',
    payment_gateway_cashfree_api_version: process.env.CASHFREE_API_VERSION || '2023-08-01',
    payment_gateway_cashfree_notify_url: 'https://filive.in/api/v1/api/app/coins/cashfree/callback',

    // Payment Gateway Settings (PandaPay)
    payment_gateway_pandapay_enabled: false,
    payment_gateway_pandapay_gateway_url: 'https://pandaxpay.sbs',
    payment_gateway_pandapay_merchant_id: 'm_6ae9d055c1172ea450cd1507',
    payment_gateway_pandapay_secret_key: 'sk_3235a3fe02192c28a4fb9c5bfdc75dd0bb9a26c2b02a16e4113038f9da5f7913',
    payment_gateway_pandapay_trade_type: 'upi',
    payment_gateway_pandapay_notify_url: 'https://filive.in/api/v1/api/app/coins/pandapay/callback',

    // Payment Gateway Settings (NEKpay)
    payment_gateway_nekpay_enabled: true,
    payment_gateway_nekpay_mode: process.env.NEKPAY_MODE || 'test',
    payment_gateway_nekpay_gateway_url: process.env.NEKPAY_GATEWAY_URL || 'https://api.nekpayment.com',
    payment_gateway_nekpay_merchant_id: process.env.NEKPAY_MCH_ID || '999100111',
    payment_gateway_nekpay_secret_key: process.env.NEKPAY_SECRET_KEY || '741dc77231d8466aaa352c5ddb52bd07',
    payment_gateway_nekpay_pay_type: process.env.NEKPAY_PAY_TYPE || '151',
    payment_gateway_nekpay_test_merchant_id: process.env.NEKPAY_TEST_MCH_ID || '999100111',
    payment_gateway_nekpay_test_secret_key: process.env.NEKPAY_TEST_SECRET_KEY || '741dc77231d8466aaa352c5ddb52bd07',
    payment_gateway_nekpay_test_pay_type: process.env.NEKPAY_TEST_PAY_TYPE || '151',
    payment_gateway_nekpay_notify_url: process.env.NEKPAY_NOTIFY_URL || 'https://filive.in/api/v1/api/app/coins/nekpay/callback',
    payment_gateway_nekpay_page_url: process.env.NEKPAY_PAGE_URL || 'https://filive.in/api/v1/api/app/coins/nekpay/return',
    payment_gateway_nekpay_callback_ip: process.env.NEKPAY_CALLBACK_IP || '18.138.7.232',
    payment_gateway_nekpay_verify_callback_ip: false,
    payment_gateway_nekpay_country_configs: [] as any[],

    // Payment Gateway Settings (Razorpay)
    payment_gateway_razorpay_enabled: true,
    payment_gateway_razorpay_mode: process.env.RAZORPAY_MODE || 'production',
    payment_gateway_razorpay_merchant_id: 'RKaMsbocngrNr4',
    payment_gateway_razorpay_key_id: process.env.RAZORPAY_KEY_ID || 'rzp_live_TOLcZZUrGcgCad',
    payment_gateway_razorpay_key_secret: process.env.RAZORPAY_KEY_SECRET || 'l2iC9Y61NpDsaec0FROTkqsr',
    payment_gateway_razorpay_test_key_id: process.env.RAZORPAY_KEY_ID?.startsWith('rzp_test_') ? process.env.RAZORPAY_KEY_ID : 'rzp_test_SZYYs3lDnJ1ZqS',
    payment_gateway_razorpay_test_key_secret: process.env.RAZORPAY_KEY_SECRET || 'rcLXRBXWdPWE3IyQe9q7FTPe',

    // Social Auth & Login Settings (Google & Facebook)
    google_login_enabled: true,
    google_client_id: process.env.GOOGLE_CLIENT_ID || '',
    google_client_secret: process.env.GOOGLE_CLIENT_SECRET || '',
    google_android_client_id: process.env.GOOGLE_ANDROID_CLIENT_ID || '',
    google_ios_client_id: process.env.GOOGLE_IOS_CLIENT_ID || '',

    facebook_login_enabled: true,
    facebook_app_id: process.env.FACEBOOK_APP_ID || '1498340645678792',
    facebook_app_secret: process.env.FACEBOOK_APP_SECRET || '8655589e4aa5fecbfe334b5668e504af',
    facebook_client_token: process.env.FACEBOOK_CLIENT_TOKEN || 'e3f14dd6a8a2ec550854108adba7e008',

    phone_login_enabled: true,
    email_login_enabled: true,
    msg91_widget_id: process.env.MSG91_WIDGET_ID || '366c68696766383438313835',
    msg91_auth_token: process.env.MSG91_AUTH_TOKEN || '597733TkZNhRQfW6b17db04P1',
    msg91_auth_key: process.env.MSG91_AUTH_KEY || '597733AuXmcXpIU6b17d660P1',
    msg91_otp_length: Number(process.env.MSG91_OTP_LENGTH || 6),

    // Auto Translation Settings
    google_translate_api_key: process.env.GOOGLE_TRANSLATE_API_KEY || '',
    auto_translate_chat_enabled: true,

    // Agora Video Quality Settings (Live Stream & 1-on-1 Video Call)
    // Recommended HD defaults: 720x1280 @ 30fps, adaptive bitrate (0, minBitrate -1), high viewer stream
    agora_live_video_width: 720,
    agora_live_video_height: 1280,
    agora_live_video_fps: 30,
    agora_live_video_bitrate: 0,
    agora_live_video_min_bitrate: -1,
    agora_live_viewer_stream_type: 'high', // 'high' | 'low'
    agora_live_degradation_preference: 'maintain_quality', // 'maintain_quality' | 'maintain_framerate' | 'maintain_balanced'
    agora_call_video_width: 720,
    agora_call_video_height: 1280,
    agora_call_video_fps: 30,
    agora_call_video_bitrate: 0,
    agora_call_video_min_bitrate: -1,
    agora_call_degradation_preference: 'maintain_quality', // 'maintain_quality' | 'maintain_framerate' | 'maintain_balanced'

    // Google Play In-App Billing Settings
    payment_gateway_googleplay_enabled: true,
    payment_gateway_googleplay_package_name: process.env.GOOGLE_PLAY_PACKAGE_NAME || 'com.app.filive',
    payment_gateway_googleplay_license_key: '',
    payment_gateway_googleplay_service_account_json: process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON || '',
    payment_gateway_googleplay_strict_verify: true,

    // Payment Gateway Settings (BladePay / SilkPay - Pakistan & Bangladesh + USDT Crypto for Coin Sellers)
    payment_gateway_bladepay_enabled: true,
    payment_gateway_bladepay_mode: process.env.BLADEPAY_MODE || 'production',
    payment_gateway_bladepay_base_url: process.env.BLADEPAY_BASE_URL || '',
    payment_gateway_bladepay_api_token: process.env.BLADEPAY_API_TOKEN || '',
    payment_gateway_bladepay_test_base_url: process.env.BLADEPAY_TEST_BASE_URL || '',
    payment_gateway_bladepay_test_api_token: process.env.BLADEPAY_TEST_API_TOKEN || '',
    payment_gateway_bladepay_notify_url:
      process.env.BLADEPAY_NOTIFY_URL || 'https://filive.in/backend/v1/api/app/coins/bladepay/callback',
    payment_gateway_bladepay_return_url:
      process.env.BLADEPAY_RETURN_URL || 'https://filive.in/backend/v1/api/app/coins/bladepay/return',
    payment_gateway_bladepay_country_configs: [] as any[],

    // USDT Crypto via BladePay (All countries, Coin Sellers only)
    payment_gateway_usdt_enabled: true,
    payment_gateway_usdt_currency: process.env.BLADEPAY_USDT_CURRENCY || 'USDT',
    payment_gateway_usdt_base_url: process.env.BLADEPAY_USDT_BASE_URL || '',
    payment_gateway_usdt_api_token: process.env.BLADEPAY_USDT_API_TOKEN || '',

    // Payment Gateway Settings (SunPay)
    payment_gateway_sunpay_enabled: true,
    payment_gateway_sunpay_mode: process.env.SUNPAY_MODE || 'production',
    payment_gateway_sunpay_base_url: process.env.SUNPAY_BASE_URL || '',
    payment_gateway_sunpay_api_token: process.env.SUNPAY_API_TOKEN || '',
    payment_gateway_sunpay_test_base_url: process.env.SUNPAY_TEST_BASE_URL || 'http://localhost:4009',
    payment_gateway_sunpay_test_api_token: process.env.SUNPAY_TEST_API_TOKEN || '',
    payment_gateway_sunpay_notify_url:
      process.env.SUNPAY_NOTIFY_URL || 'https://filive.in/backend/v1/api/app/coins/sunpay/callback',
    payment_gateway_sunpay_return_url:
      process.env.SUNPAY_RETURN_URL || 'https://filive.in/backend/v1/api/app/coins/sunpay/return',
    payment_gateway_sunpay_country_configs: [] as any[],
  };

  async getSettings() {
    const settings = await AppSetting.find();
    const settingsMap = settings.reduce((acc: any, curr) => {
      acc[curr.key] = curr.value;
      return acc;
    }, {});

    // Ensure defaults exist only when missing in database
    for (const [key, value] of Object.entries(this.defaultSettings)) {
      if (settingsMap[key] === undefined) {
        await AppSetting.create({ key, value });
        settingsMap[key] = value;
      }
    }

    return settingsMap;
  }

  async getSettingValue(key: string): Promise<any> {
    const setting = await AppSetting.findOne({ key });
    if (setting) return setting.value;

    const defaultValue = (this.defaultSettings as any)[key];
    if (defaultValue !== undefined) {
      await AppSetting.create({ key, value: defaultValue });
      return defaultValue;
    }
    return null;
  }

  async updateSetting(key: string, value: any) {
    return this.updateSettings({ [key]: value });
  }

  async updateSettings(settings: { [key: string]: any }) {
    for (const [key, value] of Object.entries(settings)) {
      await AppSetting.findOneAndUpdate(
        { key },
        { value },
        { upsert: true, new: true }
      );
    }
    return this.getSettings();
  }

  public normalizeDailyRewardMilestones(rawMilestones: any) {
    const fallback = (this.defaultSettings as any).daily_rewards_milestones;
    const source = Array.isArray(rawMilestones) && rawMilestones.length > 0 ? rawMilestones : fallback;
    const seen = new Set<string>();
    const normalized = source
      .map((m: any, idx: number) => {
        const hoursNum = Number(m?.hours ?? m?.targetHours);
        const hours = Number.isFinite(hoursNum) && hoursNum > 0 ? Math.min(24, Math.round(hoursNum * 100) / 100) : (idx + 1) * 2;
        const rawId = m?.id ? String(m.id).trim() : `${hours}h`;
        const id = seen.has(rawId) ? `${rawId}_${idx}` : rawId;
        seen.add(id);
        const femaleCoins = Math.max(0, Math.round(Number(m?.femaleCoins ?? m?.femaleRewardCoins ?? 0) || 0));
        const maleCoins = Math.max(0, Math.round(Number(m?.maleCoins ?? m?.maleRewardCoins ?? 0) || 0));
        const label = m?.label && String(m.label).trim() ? String(m.label).trim() : `${hours} ${hours === 1 ? 'Hour' : 'Hours'}`;
        return {
          id,
          label,
          hours,
          targetSeconds: Math.round(hours * 3600),
          femaleCoins,
          maleCoins,
        };
      })
      .sort((a: any, b: any) => a.hours - b.hours);
    return normalized;
  }

  public normalizeCallPriceTiers(rawTiers: any) {
    const source = Array.isArray(rawTiers) && rawTiers.length > 0
      ? rawTiers
      : this.defaultSettings.call_price_tiers;

    return source
      .map((tier: any) => {
        const minLevel = tier?.minLevel !== undefined && tier?.minLevel !== null && !isNaN(Number(tier.minLevel))
          ? Math.max(0, Number(tier.minLevel))
          : 0;
        const maxLevel = tier?.maxLevel !== undefined && tier?.maxLevel !== null && !isNaN(Number(tier.maxLevel))
          ? Math.max(minLevel, Number(tier.maxLevel))
          : minLevel;
        const audioPrice = Math.max(1, Number(tier?.audioPrice || 1200));
        const videoPrice = Math.max(1, Number(tier?.videoPrice || 2500));
        const label = tier?.label ? String(tier.label).trim() : `Level ${minLevel}–${maxLevel}`;
        return { minLevel, maxLevel, audioPrice, videoPrice, label };
      })
      .sort((a, b) => a.minLevel - b.minLevel);
  }

  public async getCallPriceTiers() {
    const raw = await this.getSettingValue('call_price_tiers');
    return this.normalizeCallPriceTiers(raw);
  }

  public async resolveCallPricesForUser(
    charmLevel: number,
    currentVoice?: number,
    currentVideo?: number
  ) {
    const tiers = await this.getCallPriceTiers();
    const levelNum = Number.isFinite(charmLevel) ? Math.max(0, charmLevel) : 0;
    const unlockedTiers = tiers.filter((t) => levelNum >= t.minLevel);
    const effectiveUnlocked = unlockedTiers.length > 0 ? unlockedTiers : [tiers[0]];

    const matchedTier =
      effectiveUnlocked.find((t) => levelNum >= t.minLevel && levelNum <= t.maxLevel) ||
      effectiveUnlocked[effectiveUnlocked.length - 1];

    const allowedAudio = new Set(effectiveUnlocked.map((t) => t.audioPrice));
    const allowedVideo = new Set(effectiveUnlocked.map((t) => t.videoPrice));

    const voiceNum = Number(currentVoice || 0);
    const videoNum = Number(currentVideo || 0);

    const voiceValid = voiceNum > 0 && allowedAudio.has(voiceNum);
    const videoValid = videoNum > 0 && allowedVideo.has(videoNum);

    return {
      tiers,
      unlockedTiers: effectiveUnlocked,
      matchedTier,
      voiceCallPrice: voiceValid ? voiceNum : matchedTier.audioPrice,
      videoCallPrice: videoValid ? videoNum : matchedTier.videoPrice,
      snappedVoice: !voiceValid,
      snappedVideo: !videoValid,
    };
  }
}

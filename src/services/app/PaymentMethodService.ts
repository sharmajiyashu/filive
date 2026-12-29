import { Service, Inject, Container } from 'typedi';
import PaymentMethod, {
  PaymentGatewayKey,
  PaymentTargetAudience,
} from '../../models/PaymentMethod';
import User from '../../models/User';
import Country from '../../models/Country';
import { AppSettingService } from '../common/AppSettingService';
import { LevelService } from './LevelService';

const GATEWAY_SETTING_KEYS: Record<PaymentGatewayKey, string> = {
  razorpay: 'payment_gateway_razorpay_enabled',
  cashfree: 'payment_gateway_cashfree_enabled',
  pandapay: 'payment_gateway_pandapay_enabled',
  nekpay: 'payment_gateway_nekpay_enabled',
  bladepay: 'payment_gateway_bladepay_enabled',
  usdt: 'payment_gateway_usdt_enabled',
  sunpay: 'payment_gateway_sunpay_enabled',
  googleplay: 'payment_gateway_googleplay_enabled',
  applepay: 'payment_gateway_applepay_enabled',
};

@Service()
export class PaymentMethodService {
  constructor(
    @Inject() private appSettingService: AppSettingService
  ) { }

  public async resolveUserRichLevel(userId?: string): Promise<number> {
    if (!userId) return 0;
    try {
      const user = await User.findById(userId).select('richCoins coins').lean();
      if (!user) return 0;
      const richCoins = Number((user as any).richCoins || user.coins || 0);
      const levelService = Container.get(LevelService);
      const info = await levelService.getLevelInfoForCoins(richCoins, 'rich');
      return Number(info?.currentLevel?.levelNumber || 0);
    } catch {
      return 0;
    }
  }

  public async resolveUserCountryCode(userId?: string, countryCode?: string): Promise<string | undefined> {
    if (countryCode && countryCode.trim() !== '') {
      const normalized = countryCode.trim();
      if (/^[a-zA-Z]{2}$/.test(normalized)) {
        return normalized.toUpperCase();
      }
      const matched = await Country.findOne({
        $or: [
          { code: { $regex: new RegExp(`^${normalized}$`, 'i') } },
          { name: { $regex: new RegExp(`^${normalized}$`, 'i') } },
        ],
      }).select('code');
      if (matched?.code) return matched.code.toUpperCase();
      return normalized.toUpperCase();
    }
    if (!userId) return undefined;

    const user = await User.findById(userId).select('countryId countryCode country nationality mobile');
    if (!user) return undefined;

    if (user.countryId) {
      const country = await Country.findById(user.countryId).select('code');
      if (country?.code) return country.code.toUpperCase();
    }

    const directCode = (user.countryCode || user.country || user.nationality || '').toString().trim();
    if (directCode) {
      if (/^[a-zA-Z]{2}$/.test(directCode)) return directCode.toUpperCase();
      const matched = await Country.findOne({
        $or: [
          { code: { $regex: new RegExp(`^${directCode}$`, 'i') } },
          { name: { $regex: new RegExp(`^${directCode}$`, 'i') } },
        ],
      }).select('code');
      if (matched?.code) return matched.code.toUpperCase();
    }

    const mobile = (user.mobile || '').toString().trim();
    if (mobile.startsWith('+92') || mobile.startsWith('92')) return 'PK';
    if (mobile.startsWith('+880') || mobile.startsWith('880')) return 'BD';
    if (mobile.startsWith('+971') || mobile.startsWith('971')) return 'AE';
    if (mobile.startsWith('+91') || mobile.startsWith('91')) return 'IN';
    return undefined;
  }

  private async isGatewayDisabledForCountry(settingKey: string, countryCode?: string): Promise<boolean> {
    if (!countryCode) return false;
    const raw = await this.appSettingService.getSettingValue(settingKey);
    if (!Array.isArray(raw)) return false;
    const upper = countryCode.trim().toUpperCase();
    const match = raw.find(
      (entry: any) => String(entry?.countryCode || '').trim().toUpperCase() === upper
    );
    return Boolean(match && match.enabled === false);
  }

  private async ensureDefaults() {
    const defaults = [
      {
        gateway: 'razorpay' as const,
        displayName: 'Razorpay (UPI, Cards, NetBanking)',
        subtitle: 'UPI, Cards, NetBanking',
        countries: ['ALL', 'IN', '*'],
        targetAudience: 'all' as const,
        isActive: true,
        showInApp: true,
        showInWeb: true,
      },
      {
        gateway: 'cashfree' as const,
        displayName: 'Cashfree Payments (UPI, Cards, Wallets)',
        subtitle: 'UPI, Cards, Wallets',
        countries: ['ALL', 'IN', '*'],
        targetAudience: 'all' as const,
        isActive: true,
        showInApp: true,
        showInWeb: true,
      },
      {
        gateway: 'pandapay' as const,
        displayName: 'PandaPay',
        subtitle: 'UPI Instant Pay',
        countries: ['ALL', 'IN', '*'],
        targetAudience: 'all' as const,
        isActive: false,
        showInApp: false,
        showInWeb: false,
      },
      {
        gateway: 'nekpay' as const,
        displayName: 'NEKpay (UPI, NetBanking)',
        subtitle: 'UPI, NetBanking',
        countries: ['ALL', 'IN', '*'],
        targetAudience: 'all' as const,
        isActive: true,
        showInApp: true,
        showInWeb: true,
      },
      {
        gateway: 'bladepay' as const,
        displayName: 'BladePay (Easypaisa, JazzCash, bKash, Nagad)',
        subtitle: 'Easypaisa, JazzCash, bKash, Nagad',
        countries: ['PK', 'BD'],
        targetAudience: 'all' as const,
        isActive: true,
        showInApp: true,
        showInWeb: true,
      },
      {
        gateway: 'usdt' as const,
        displayName: 'USDT Crypto (TRC20 / ERC20)',
        subtitle: 'TRC20 / ERC20',
        countries: ['ALL', '*'],
        targetAudience: 'seller' as const,
        isActive: true,
        showInApp: true,
        showInWeb: true,
      },
      {
        gateway: 'sunpay' as const,
        displayName: 'SunPay (UPI, Cards, Instant Pay)',
        subtitle: 'UPI, Cards, Instant Pay',
        countries: ['ALL', 'IN', '*'],
        targetAudience: 'all' as const,
        isActive: true,
        showInApp: true,
        showInWeb: true,
      },
      {
        gateway: 'googleplay' as const,
        displayName: 'Google Play (In-App Purchase)',
        subtitle: 'Google Pay, UPI, Cards & Play Balance',
        countries: ['ALL', '*'],
        targetAudience: 'all' as const,
        isActive: true,
        showInApp: true,
        showInWeb: false,
      },
      {
        gateway: 'applepay' as const,
        displayName: 'Apple Pay (In-App Purchase)',
        subtitle: 'iOS In-App Purchase',
        countries: ['ALL', '*'],
        targetAudience: 'all' as const,
        isActive: true,
        showInApp: true,
        showInWeb: false,
      },
    ];
    for (const method of defaults) {
      const existing = await PaymentMethod.findOne({ gateway: method.gateway });
      if (!existing) {
        await PaymentMethod.create(method);
      } else if (existing.subtitle === undefined || existing.subtitle === null) {
        existing.subtitle = method.subtitle;
        await existing.save();
      }
    }
  }

  /**
   * Active payment methods, filtered by country + audience + platform (app/web) + devicePlatform (android/ios) + AppSetting master switch.
   */
  public async getAvailablePaymentMethods(
    countryCode?: string,
    audience: 'user' | 'seller' | 'website' = 'user',
    platform: 'app' | 'web' = 'app',
    devicePlatform?: string,
    amount?: number,
    userRichLevel?: number
  ) {
    await this.ensureDefaults();
    const code = countryCode?.trim().toUpperCase();
    const devPlat = devicePlatform?.trim().toLowerCase();
    const audienceFilter =
      audience === 'website'
        ? { $in: ['all', 'website'] }
        : { $in: ['all', audience] };
    const query: any = {
      isActive: true,
      targetAudience: audienceFilter,
    };

    if (platform === 'web') {
      query.showInWeb = { $ne: false };
    } else {
      query.showInApp = { $ne: false };
    }

    if (code) {
      // Must match specific country code, or global 'ALL' / '*'
      query.countries = { $in: [code, 'ALL', '*'] };
    }

    const methods = await PaymentMethod.find(query).sort({ gateway: 1 });

    const available = [];

    for (const method of methods) {
      const gw = (method.gateway || '').toLowerCase();

      // Native IAP gateways are not supported on web
      if (platform === 'web' && (gw === 'googleplay' || gw === 'applepay')) {
        continue;
      }

      // Device-specific filtering:
      // Android devices must NEVER see Apple Pay
      if (devPlat === 'android' && gw === 'applepay') {
        continue;
      }
      // Apple (iOS) devices must NEVER see Google Play
      if ((devPlat === 'ios' || devPlat === 'iphone' || devPlat === 'ipad') && gw === 'googleplay') {
        continue;
      }

      const settingKey = GATEWAY_SETTING_KEYS[method.gateway as PaymentGatewayKey];
      if (settingKey) {
        const enabled = await this.appSettingService.getSettingValue(settingKey);
        const isFalsy = enabled === false || enabled === 'false' || enabled === '0' || enabled === 0;
        if (isFalsy) continue;
      }

      if (
        gw === 'nekpay' &&
        (await this.isGatewayDisabledForCountry('payment_gateway_nekpay_country_configs', code))
      ) {
        continue;
      }

      if (
        gw === 'bladepay' &&
        (await this.isGatewayDisabledForCountry('payment_gateway_bladepay_country_configs', code))
      ) {
        continue;
      }

      if (
        gw === 'sunpay' &&
        (await this.isGatewayDisabledForCountry('payment_gateway_sunpay_country_configs', code))
      ) {
        continue;
      }

      const isWeb = platform === 'web';
      const isStoreIap = gw === 'googleplay' || gw === 'applepay';

      // Min/Max amount limits apply on both app and website
      const minAmount =
        typeof method.minAmount === 'number' && method.minAmount > 0
          ? method.minAmount
          : null;
      const maxAmount =
        typeof method.maxAmount === 'number' && method.maxAmount > 0
          ? method.maxAmount
          : null;

      // Min Rich Level applies on app; gateway discount applies ONLY on mobile app user recharge (not seller or website)
      const minRichLevel =
        !isWeb && typeof method.minRichLevel === 'number' && method.minRichLevel > 0
          ? method.minRichLevel
          : null;
      const discountPercent =
        !isWeb &&
        audience === 'user' &&
        !isStoreIap &&
        typeof method.discountPercent === 'number' &&
        method.discountPercent > 0
          ? Math.min(50, method.discountPercent)
          : 0;

      if (!isWeb && minRichLevel !== null && userRichLevel !== undefined && userRichLevel < minRichLevel) {
        continue;
      }

      if (typeof amount === 'number' && Number.isFinite(amount) && amount > 0) {
        if (minAmount !== null && amount < minAmount) continue;
        if (maxAmount !== null && amount > maxAmount) continue;
      }

      available.push({
        gateway: method.gateway,
        displayName: method.displayName,
        subtitle: method.subtitle ?? '',
        targetAudience: method.targetAudience,
        countries: method.countries,
        showInApp: method.showInApp !== false,
        showInWeb: method.showInWeb !== false,
        minAmount,
        maxAmount,
        minRichLevel,
        discountPercent,
      });
    }

    return available;
  }

  /**
   * Throws if gateway is not allowed for this user country + recharge audience + platform.
   */
  public async assertPaymentGatewayAllowed(
    userId: string,
    gateway: PaymentGatewayKey,
    audience: 'user' | 'seller' | 'website' = 'user',
    platform: 'app' | 'web' = 'app',
    countryCodeOverride?: string,
    transactionAmount?: number
  ) {
    await this.ensureDefaults();

    if (platform === 'web' && (gateway === 'googleplay' || gateway === 'applepay')) {
      throw new Error(`${gateway} payment gateway is not supported on the website`);
    }

    const settingKey = GATEWAY_SETTING_KEYS[gateway];
    const enabled = await this.appSettingService.getSettingValue(settingKey);
    const isFalsy = enabled === false || enabled === 'false' || enabled === '0' || enabled === 0;
    if (isFalsy) {
      throw new Error(`${gateway} payment gateway is currently disabled by administrator`);
    }

    const userCountry = await this.resolveUserCountryCode(userId, countryCodeOverride);
    const countryCode = userCountry || 'IN';

    const method = await PaymentMethod.findOne({ gateway, isActive: true });
    if (!method) {
      throw new Error(`${gateway} payment method is not available`);
    }

    if (platform === 'web' && method.showInWeb === false) {
      throw new Error(`${method.displayName} is not enabled for web payments`);
    }

    if (platform === 'app' && method.showInApp === false) {
      throw new Error(`${method.displayName} is not enabled for mobile app payments`);
    }

    const audienceOk =
      method.targetAudience === 'all' ||
      method.targetAudience === audience ||
      (audience === 'website' &&
        method.targetAudience !== ('seller' as any) &&
        method.showInWeb !== false);
    if (!audienceOk) {
      throw new Error(
        `${method.displayName} is not available for ${audience} recharge in your region`
      );
    }

    const countries = (method.countries || []).map((c) => c.toUpperCase());
    const isAll = countries.length === 0 || countries.includes('ALL') || countries.includes('*');
    if (!isAll && !countries.includes(countryCode)) {
      if (method.gateway === 'bladepay' || method.gateway === 'usdt') {
        throw new Error(
          `${method.displayName} is not available in country ${countryCode}`
        );
      }
      if (method.gateway !== 'razorpay' && method.gateway !== 'cashfree' && method.gateway !== 'nekpay') {
        if (platform !== 'web') {
          throw new Error(
            `${method.displayName} is not available in country ${countryCode}`
          );
        }
      }
    }

    if (
      gateway === 'nekpay' &&
      (await this.isGatewayDisabledForCountry('payment_gateway_nekpay_country_configs', countryCode))
    ) {
      throw new Error(`${method.displayName} is not enabled for country ${countryCode}`);
    }

    if (
      gateway === 'bladepay' &&
      (await this.isGatewayDisabledForCountry('payment_gateway_bladepay_country_configs', countryCode))
    ) {
      throw new Error(`${method.displayName} is not enabled for country ${countryCode}`);
    }

    if (
      gateway === 'sunpay' &&
      (await this.isGatewayDisabledForCountry('payment_gateway_sunpay_country_configs', countryCode))
    ) {
      throw new Error(`${method.displayName} is not enabled for country ${countryCode}`);
    }

    if (platform !== 'web' && typeof method.minRichLevel === 'number' && method.minRichLevel > 0) {
      const userRichLevel = await this.resolveUserRichLevel(userId);
      if (userRichLevel < method.minRichLevel) {
        throw new Error(
          `${method.displayName} requires Rich Level ${method.minRichLevel} or above`
        );
      }
    }

    if (
      typeof transactionAmount === 'number' &&
      Number.isFinite(transactionAmount) &&
      transactionAmount > 0
    ) {
      const minAmt = typeof method.minAmount === 'number' && method.minAmount > 0 ? method.minAmount : null;
      const maxAmt = typeof method.maxAmount === 'number' && method.maxAmount > 0 ? method.maxAmount : null;
      if (minAmt !== null && transactionAmount < minAmt) {
        throw new Error(`${method.displayName} requires a minimum transaction amount of ${minAmt}`);
      }
      if (maxAmt !== null && transactionAmount > maxAmt) {
        throw new Error(`${method.displayName} allows a maximum transaction amount of ${maxAmt}`);
      }
    }

    return { countryCode, method };
  }

  public async assertPackageAllowedForAudience(
    packageAudience: PaymentTargetAudience | string | undefined,
    rechargeAudience: 'user' | 'seller' | 'website'
  ) {
    const pkgAudience = (packageAudience || 'all') as PaymentTargetAudience | string;
    if (pkgAudience === 'all') return;
    if (pkgAudience === 'website' && (rechargeAudience === 'website' || rechargeAudience === 'user')) {
      return;
    }
    if (pkgAudience !== rechargeAudience) {
      throw new Error(
        `This package is only available for ${pkgAudience} recharge, not ${rechargeAudience}`
      );
    }
  }
}

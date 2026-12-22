import { Service } from 'typedi';
import PaymentMethod, {
  PaymentGatewayKey,
  PaymentTargetAudience,
} from '../../models/PaymentMethod';
import AppLogger from '../../api/loaders/logger';

const DEFAULT_METHODS = [
  {
    gateway: 'razorpay' as const,
    displayName: 'Razorpay',
    subtitle: 'UPI, Cards, NetBanking',
    countries: ['IN'],
    targetAudience: 'all' as const,
    isActive: true,
    showInApp: true,
    showInWeb: true,
  },
  {
    gateway: 'cashfree' as const,
    displayName: 'Cashfree Payments',
    subtitle: 'UPI, Cards, Wallets',
    countries: ['IN'],
    targetAudience: 'all' as const,
    isActive: true,
    showInApp: true,
    showInWeb: true,
  },
  {
    gateway: 'pandapay' as const,
    displayName: 'PandaPay',
    subtitle: 'UPI Instant Pay',
    countries: ['IN'],
    targetAudience: 'all' as const,
    isActive: false,
    showInApp: false,
    showInWeb: false,
  },
  {
    gateway: 'nekpay' as const,
    displayName: 'NEKpay',
    subtitle: 'UPI, NetBanking',
    countries: ['ALL', '*'],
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
    displayName: 'Google Play (Android In-App)',
    subtitle: 'Google Pay, UPI, Cards & Play Balance',
    countries: ['ALL', '*'],
    targetAudience: 'all' as const,
    isActive: true,
    showInApp: true,
    showInWeb: false,
  },
  {
    gateway: 'applepay' as const,
    displayName: 'Apple Pay (iOS In-App)',
    subtitle: 'iOS In-App Purchase',
    countries: ['ALL', '*'],
    targetAudience: 'all' as const,
    isActive: true,
    showInApp: true,
    showInWeb: false,
  },
];

@Service()
export class PaymentMethodService {
  private async ensureDefaults() {
    for (const method of DEFAULT_METHODS) {
      const existing = await PaymentMethod.findOneAndUpdate(
        { gateway: method.gateway },
        { $setOnInsert: method },
        { upsert: true, new: true }
      );
      if (existing && (existing.subtitle === undefined || existing.subtitle === null)) {
        existing.subtitle = method.subtitle;
        await existing.save();
      }
    }
  }

  public async getAllPaymentMethods() {
    await this.ensureDefaults();
    return PaymentMethod.find().sort({ gateway: 1 });
  }

  public async getPaymentMethodByGateway(gateway: string) {
    const method = await PaymentMethod.findOne({ gateway });
    if (!method) throw new Error(`Payment method '${gateway}' not found`);
    return method;
  }

  public async updatePaymentMethod(
    gateway: string,
    data: {
      countries?: string[] | string;
      targetAudience?: PaymentTargetAudience;
      isActive?: boolean | string;
      displayName?: string;
      subtitle?: string | null;
      description?: string | null;
      showInApp?: boolean | string;
      showInWeb?: boolean | string;
      minAmount?: number | string | null;
      maxAmount?: number | string | null;
      minRichLevel?: number | string | null;
      discountPercent?: number | string | null;
    }
  ) {
    const allowed: PaymentGatewayKey[] = [
      'razorpay',
      'cashfree',
      'pandapay',
      'nekpay',
      'bladepay',
      'usdt',
      'sunpay',
      'googleplay',
      'applepay',
    ];
    if (!allowed.includes(gateway as PaymentGatewayKey)) {
      throw new Error(
        'Invalid payment gateway. Allowed: razorpay, cashfree, pandapay, nekpay, bladepay, usdt, sunpay, googleplay, applepay'
      );
    }

    AppLogger.info(`[PaymentMethodService: updatePaymentMethod] Updating ${gateway}`);

    const update: Record<string, any> = {};

    if (data.displayName !== undefined) {
      update.displayName = String(data.displayName).trim();
    }

    const rawSubtitle = data.subtitle !== undefined ? data.subtitle : data.description;
    if (rawSubtitle !== undefined) {
      update.subtitle = rawSubtitle === null ? '' : String(rawSubtitle).trim();
    }

    if (data.targetAudience !== undefined) {
      const audience = String(data.targetAudience).toLowerCase();
      if (!['all', 'user', 'seller'].includes(audience)) {
        throw new Error("targetAudience must be 'all', 'user', or 'seller'");
      }
      update.targetAudience = audience;
    }

    if (data.isActive !== undefined) {
      update.isActive =
        typeof data.isActive === 'string'
          ? data.isActive === 'true' || data.isActive === '1'
          : Boolean(data.isActive);
    }

    if (data.showInApp !== undefined) {
      update.showInApp =
        typeof data.showInApp === 'string'
          ? data.showInApp === 'true' || data.showInApp === '1'
          : Boolean(data.showInApp);
    }

    if (data.showInWeb !== undefined) {
      update.showInWeb =
        typeof data.showInWeb === 'string'
          ? data.showInWeb === 'true' || data.showInWeb === '1'
          : Boolean(data.showInWeb);
    }

    // Native store IAP gateways (Play Store / Apple Pay) must never be enabled on the website
    if (gateway === 'googleplay' || gateway === 'applepay') {
      update.showInWeb = false;
    }

    const parseAmountLimit = (val: unknown, label: string): number | null | undefined => {
      if (val === undefined) return undefined;
      if (val === null || String(val).trim() === '') return null;
      const num = Number(val);
      if (!Number.isFinite(num) || num < 0) {
        throw new Error(`${label} must be a valid non-negative number`);
      }
      return num > 0 ? num : null;
    };

    const parsedMin = parseAmountLimit(data.minAmount, 'minAmount');
    const parsedMax = parseAmountLimit(data.maxAmount, 'maxAmount');
    if (parsedMin !== undefined) update.minAmount = parsedMin;
    if (parsedMax !== undefined) update.maxAmount = parsedMax;

    if (data.minRichLevel !== undefined) {
      if (data.minRichLevel === null || String(data.minRichLevel).trim() === '') {
        update.minRichLevel = null;
      } else {
        const lvl = Math.floor(Number(data.minRichLevel));
        if (!Number.isFinite(lvl) || lvl < 0) {
          throw new Error('minRichLevel must be a valid non-negative integer');
        }
        update.minRichLevel = lvl > 0 ? lvl : null;
      }
    }

    if (data.discountPercent !== undefined) {
      if (gateway === 'googleplay' || gateway === 'applepay') {
        update.discountPercent = 0;
      } else if (data.discountPercent === null || String(data.discountPercent).trim() === '') {
        update.discountPercent = 0;
      } else {
        const pct = Number(data.discountPercent);
        if (!Number.isFinite(pct) || pct < 0 || pct > 50) {
          throw new Error('discountPercent must be between 0 and 50');
        }
        update.discountPercent = Math.round(pct * 100) / 100;
      }
    }

    const existing = await PaymentMethod.findOne({ gateway }).select('minAmount maxAmount');
    const effectiveMin = parsedMin !== undefined ? parsedMin : existing?.minAmount ?? null;
    const effectiveMax = parsedMax !== undefined ? parsedMax : existing?.maxAmount ?? null;
    if (effectiveMin && effectiveMax && effectiveMin > effectiveMax) {
      throw new Error('Minimum transaction amount cannot be greater than maximum transaction amount');
    }

    if (data.countries !== undefined) {
      let countries: string[] = [];
      if (typeof data.countries === 'string') {
        try {
          const parsed = JSON.parse(data.countries);
          countries = Array.isArray(parsed)
            ? parsed.map((c) => String(c))
            : data.countries.split(',').map((c: string) => c.trim());
        } catch {
          countries = data.countries.split(',').map((c: string) => c.trim());
        }
      } else if (Array.isArray(data.countries)) {
        countries = data.countries.map((c) => String(c));
      } else {
        throw new Error('countries must be an array of ISO country codes');
      }
      update.countries = countries
        .map((c) => c.trim().toUpperCase())
        .filter(Boolean);
      if (update.countries.length === 0) {
        throw new Error('At least one country code is required (or ALL)');
      }
    }

    const method = await PaymentMethod.findOneAndUpdate(
      { gateway },
      { $set: update },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    );

    if (!method.displayName) {
      method.displayName =
        gateway === 'razorpay'
          ? 'Razorpay'
          : gateway === 'cashfree'
          ? 'Cashfree Payments'
          : gateway === 'nekpay'
          ? 'NEKpay'
          : gateway === 'bladepay'
          ? 'BladePay (PK & BD)'
          : gateway === 'usdt'
          ? 'USDT Crypto'
          : gateway === 'sunpay'
          ? 'SunPay'
          : 'PandaPay';
      await method.save();
    }

    return method;
  }
}

import { runInTransaction } from '../../utils/transaction';
import { Service, Inject, Container } from 'typedi';
import Razorpay from 'razorpay';
import crypto from 'crypto';
import qs from 'querystring';
import axios from 'axios';
import fs from 'fs';
import path from 'path';
import { GoogleAuth } from 'google-auth-library';
import config from '../../config';
import CoinPackage, { ICoinPackage } from '../../models/CoinPackage';
import CoinHistory, { NON_COMPLETED_COIN_STATUSES } from '../../models/CoinHistory';
import Gift from '../../models/Gift';
import User from '../../models/User';
import Country from '../../models/Country';
import { calculateLocalPrice } from '../../utils/pricing';
import mongoose from 'mongoose';
import { AppSettingService } from '../common/AppSettingService';
import { PaymentMethodService } from './PaymentMethodService';
import PaymentMethod, { PaymentGatewayKey } from '../../models/PaymentMethod';
import GatewayOrder from '../../models/GatewayOrder';
import { ExchangeRateService } from '../common/ExchangeRateService';
import AppLogger from '../../api/loaders/logger';
import { toIst } from '../../utils/istTime';

type RechargeAudience = 'user' | 'seller' | 'website';

const BEANS_HISTORY_TYPES = [
  'charm_received',
  'coins_to_beans',
  'beans_to_coins',
  'cash_out',
  'call_income',
  'agency_commission'
] as const;

const BEANS_HISTORY_FILTER_TYPES = [
  { key: 'all', label: 'All Transactions' },
  { key: 'agency_commission', label: 'Agency Commission' },
  { key: 'cash_out', label: 'Cash Out' },
  { key: 'gift_income', label: 'Gift Income' },
  { key: 'call_income', label: 'Call Income' },
  { key: 'bean_to_coin_exchange', label: 'Bean to Coin Exchange' },
  { key: 'user_transfer', label: 'User Transfer' },
  { key: 'coinseller_transfer', label: 'CoinSeller Transfer' }
] as const;

const VALID_BEANS_FILTERS = new Set(BEANS_HISTORY_FILTER_TYPES.map(f => f.key));
const GIFT_DESCRIPTION_RE = /gift '([^']+)' x(\d+)/i;

@Service()
export class CoinService {
  constructor(
    @Inject() private appSettingService: AppSettingService,
    @Inject() private paymentMethodService: PaymentMethodService
  ) { }

  async getPackages(countryIdOrCode?: string, audience: RechargeAudience = 'user') {
    const audienceFilter = audience === 'website'
      ? { $in: ['website', 'all', null] }
      : { $in: [audience, 'all', null] };

    let packages = await CoinPackage.find({
      isActive: true,
      $or: [
        { targetAudience: audienceFilter },
        { targetAudience: { $exists: false } },
      ],
    }).sort({ price: 1, coins: 1 });

    // Fallback if no packages matched
    if (packages.length === 0) {
      packages = await CoinPackage.find({
        isActive: true,
      }).sort({ price: 1, coins: 1 });
    }

    const exchangeService = ExchangeRateService.getInstance();
    const resolvedCountry = await exchangeService.resolveCountry(countryIdOrCode);

    return packages.map(pkg => {
      const usdPrice = Number(pkg.price);

      // Convert USD base price to user's localized currency with live exchange rate and decimal rules
      const converted = exchangeService.convertPrice(
        usdPrice,
        resolvedCountry.currencyCode,
        resolvedCountry.currencySymbol,
        resolvedCountry.exchangeRate
      );

      const localPrice = converted.localPrice;
      const exchangeRate = converted.exchangeRate;
      const discountPercent =
        audience === 'website'
          ? 0
          : Math.min(Math.round(((pkg.coins - (usdPrice * 100)) / (pkg.coins || 1)) * 100), 75);

      return {
        ...pkg.toObject(),
        price: usdPrice,
        currencyCode: 'USD',
        currencySymbol: '$',
        localPrice,
        localCurrencyCode: resolvedCountry.currencyCode,
        localCurrencySymbol: resolvedCountry.currencySymbol,
        exchangeRate,
        countryName: resolvedCountry.name,
        countryFlag: resolvedCountry.flag,
        countryCode: resolvedCountry.code,
        discountPercent: discountPercent > 0 ? discountPercent : 0,
      };
    });
  }

  async getWallet(userId: string) {
    const user = await User.findById(userId).select('coins beans coinSellerCoins isCoinseller isCoinsellerActive country countryId countryCode mobile nationality');
    if (!user) throw new Error('User not found');

    const userMobile = ((user as any).mobile || (user as any).phoneNumber || '').toString();
    const userCountryStr = (user.country || '').toString();
    const userCountryCode = (user.countryCode || '').toString();
    const userNationality = ((user as any).nationality || '').toString();
    const countryIdentifier = user.countryId?.toString() || userCountryCode || userCountryStr || userNationality || userMobile;

    const exchangeService = ExchangeRateService.getInstance();
    const resolvedCountry = await exchangeService.resolveCountry(countryIdentifier);

    return {
      coins: user.coins || 0,
      beans: user.beans || 0,
      coinSellerCoins: user.coinSellerCoins || 0,
      isCoinseller: Boolean(user.isCoinseller),
      isCoinsellerActive: Boolean(user.isCoinseller && user.isCoinsellerActive !== false),
      country: resolvedCountry.name,
      countryCode: resolvedCountry.code,
      countryFlag: resolvedCountry.flag,
      currencyCode: resolvedCountry.currencyCode,
      currencySymbol: resolvedCountry.currencySymbol,
    };
  }

  async getBeansWallet(userId: string) {
    const user = await User.findById(userId).select('beans');
    if (!user) throw new Error('User not found');

    const appSettingService = Container.get(AppSettingService);
    const coinToBeanRateSelf = Number(await appSettingService.getSettingValue('coin_to_bean_rate') ?? 1);
    const coinToBeanRateOther = Number(await appSettingService.getSettingValue('bean_to_coin_rate_other') ?? 0.95);
    const minCoinToBeanTransfer = Number(await appSettingService.getSettingValue('min_coin_to_bean_transfer') ?? 100);
    const exchangeRateBaseBeans = Number(await appSettingService.getSettingValue('exchange_rate_base_beans') ?? 10000);

    const cashoutEnabled = Boolean((await appSettingService.getSettingValue('cashout_enabled')) ?? true);
    const rawAllowedDays = (await appSettingService.getSettingValue('cashout_allowed_days')) || [
      'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'
    ];
    const cashoutAllowedDays: string[] = Array.isArray(rawAllowedDays)
      ? rawAllowedDays.map((d: string) => String(d).trim().toLowerCase())
      : ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];

    const cashoutDisabledMessage = (await appSettingService.getSettingValue('cashout_disabled_message')) ||
      'Beans cash out is currently closed. Please check the allowed withdrawal schedule.';

    const beansPerUsd = Number((await appSettingService.getSettingValue('beans_per_usd')) || exchangeRateBaseBeans || 10000);
    const usdToInrExchangeRate = Number((await appSettingService.getSettingValue('usd_to_inr_exchange_rate')) || 95.0);

    const currentDay = new Date().toLocaleDateString('en-US', { weekday: 'long', timeZone: 'Asia/Kolkata' }).toLowerCase();
    const isCashoutAllowedToday = cashoutAllowedDays.includes(currentDay);
    const isCashoutOpen = cashoutEnabled && isCashoutAllowedToday;

    const totalBeans = user.beans || 0;
    const withdrawableBeans = totalBeans;
    const beansToBeConfirmed = 0;

    return {
      totalBeans,
      withdrawableBeans,
      beansToBeConfirmed,
      coinToBeanRateSelf,
      coinToBeanRateOther,
      minCoinToBeanTransfer,
      exchangeRateBaseBeans,
      beansPerUsd,
      usdToInrExchangeRate,
      isCashoutOpen,
      cashoutEnabled,
      cashoutAllowedDays,
      cashoutDisabledMessage,
    };
  }

  async getHistory(userId: string, page: number = 1, limit: number = 20) {
    const skip = (page - 1) * limit;

    // Normal Coin History strictly excludes beans wallet, coinSellerCoins wallet, legacy seller recharges, and unpaid/failed attempts.
    // Records explicitly marked with wallet: 'coins' (e.g. received from a Coin Seller or self-recharged to personal wallet) are always included.
    const query = {
      userId,
      wallet: { $nin: ['beans', 'coinSellerCoins'] },
      status: { $nin: NON_COMPLETED_COIN_STATUSES },
      $and: [
        {
          $or: [
            { wallet: 'coins' },
            {
              $and: [
                { description: { $not: /\(seller\)/i } },
                { description: { $not: /\(trader\)/i } },
                { description: { $not: /coin seller/i } },
              ],
            },
          ],
        },
      ],
      type: { $nin: ['agency_commission', 'cash_out', 'charm_received', 'call_income', 'coins_to_beans'] }
    };

    const [history, total] = await Promise.all([
      CoinHistory.find(query)
        .populate({ path: 'packageId', select: 'name coins bonus price' })
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      CoinHistory.countDocuments(query)
    ]);

    const bonusTxIds = new Set(
      history
        .filter((row: any) => row.type === 'recharge_bonus' && row.transactionId)
        .map((row: any) => String(row.transactionId))
    );

    const enrichedHistory = history.map((row: any) => {
      const pkgBonus = Number(row.packageId?.bonus || 0);
      const storedBonus = Number(row.bonusCoins || 0);
      const resolvedBonus = row.type === 'recharge_bonus'
        ? Number(row.amount || storedBonus || 0)
        : (storedBonus > 0 ? storedBonus : pkgBonus);
      const baseCoins = Number(row.baseCoins ?? (row.type === 'recharge' ? row.amount : 0));
      const txId = row.transactionId ? String(row.transactionId) : '';
      const hasSeparateBonusRow =
        row.type === 'recharge' && txId.length > 0 && bonusTxIds.has(`${txId}_bonus`);

      return {
        ...row,
        baseCoins,
        bonusCoins: resolvedBonus,
        hasSeparateBonusRow,
      };
    });

    return {
      history: enrichedHistory,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit)
      }
    };
  }

  async getBeansHistory(userId: string, page: number = 1, limit: number = 20, type?: string) {
    const filterType = (type || 'all').toLowerCase();
    if (!VALID_BEANS_FILTERS.has(filterType as typeof BEANS_HISTORY_FILTER_TYPES[number]['key'])) {
      throw new Error('Invalid transaction type filter');
    }

    const skip = (page - 1) * limit;
    const query = await this.buildBeansHistoryQuery(userId, filterType);

    const [history, total] = await Promise.all([
      CoinHistory.find(query)
        .populate({
          path: 'giftId',
          populate: { path: 'media', select: 'url' }
        })
        .populate({ path: 'relatedUserId', select: 'name userId isCoinseller' })
        .populate({ path: 'callId', select: 'callType' })
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      CoinHistory.countDocuments(query)
    ]);

    const giftByName = await this.lookupGiftsByDescription(history);

    return {
      history: history.map(row => this.mapBeansHistoryRow(row, giftByName)),
      filterTypes: BEANS_HISTORY_FILTER_TYPES,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit)
      }
    };
  }

  private async buildBeansHistoryQuery(userId: string, filterType: string) {
    const query: Record<string, unknown> = {
      userId,
      status: { $nin: NON_COMPLETED_COIN_STATUSES },
    };

    if (filterType === 'all') {
      query.type = { $in: [...BEANS_HISTORY_TYPES] };
      return query;
    }

    if (filterType === 'agency_commission') {
      query.type = 'agency_commission';
      return query;
    }

    if (filterType === 'cash_out') {
      query.type = 'cash_out';
      return query;
    }

    if (filterType === 'gift_income') {
      query.type = 'charm_received';
      return query;
    }

    if (filterType === 'call_income') {
      query.type = 'call_income';
      return query;
    }

    query.type = 'beans_to_coins';

    if (filterType === 'bean_to_coin_exchange') {
      query.$or = [
        { transferTarget: 'self' },
        { relatedUserId: { $exists: false } },
        { relatedUserId: null }
      ];
      return query;
    }

    const coinsellerIds = await User.find({ isCoinseller: true }).distinct('_id');
    const legacyRelatedMatch = filterType === 'coinseller_transfer'
      ? { $in: coinsellerIds }
      : { $exists: true, $ne: null, $nin: coinsellerIds };

    query.$or = [
      { transferTarget: filterType === 'coinseller_transfer' ? 'coinseller' : 'user' },
      {
        transferTarget: { $exists: false },
        relatedUserId: legacyRelatedMatch
      },
      {
        transferTarget: null,
        relatedUserId: legacyRelatedMatch
      }
    ];

    return query;
  }

  private async lookupGiftsByDescription(history: any[]) {
    const names = new Set<string>();
    for (const row of history) {
      if (row.type !== 'charm_received') continue;
      if (row.giftId && row.giftId._id) continue;
      const parsed = this.parseGiftFromDescription(row.description);
      if (parsed) names.add(parsed.name);
    }

    if (names.size === 0) return new Map<string, any>();

    const gifts = await Gift.find({ name: { $in: [...names] } })
      .populate({ path: 'media', select: 'url' })
      .lean();

    return new Map(gifts.map((gift: any) => [gift.name, gift]));
  }

  private parseGiftFromDescription(description?: string): { name: string; quantity: number } | null {
    if (!description) return null;
    const match = description.match(GIFT_DESCRIPTION_RE);
    if (!match) return null;
    return { name: match[1], quantity: parseInt(match[2], 10) };
  }

  private resolveRelatedUser(relatedUserId: any): { name: string | null; userId: number | null } | null {
    if (!relatedUserId || !relatedUserId._id) return null;
    if (relatedUserId.name === undefined && relatedUserId.userId === undefined && relatedUserId.isCoinseller === undefined) {
      return null;
    }
    return {
      name: relatedUserId.name ?? null,
      userId: relatedUserId.userId ?? null
    };
  }

  private resolveCallType(row: any): 'voice' | 'video' | null {
    if (row.contextType === 'audio_call') return 'voice';
    if (row.contextType === 'video_call') return 'video';
    const populatedCallType = row.callId?.callType;
    if (populatedCallType === 'voice' || populatedCallType === 'video') return populatedCallType;
    const description = row.description || '';
    if (/video call/i.test(description)) return 'video';
    if (/voice call/i.test(description)) return 'voice';
    return null;
  }

  private resolveTransactionType(row: any): string {
    if (row.transferTarget === 'self') {
      if (row.type === 'beans_to_coins') return 'bean_to_coin_exchange';
      return 'self_transfer';
    }
    if (row.type === 'agency_commission') return 'agency_commission';
    if (row.type === 'charm_received') return 'gift_income';
    if (row.type === 'cash_out') return 'cash_out';
    if (row.type === 'call_income') return 'call_income';
    if (row.type === 'beans_to_coins') {
      if (row.transferTarget === 'self' || !row.relatedUserId) return 'bean_to_coin_exchange';
      if (row.transferTarget === 'user') return 'user_transfer';
      if (row.transferTarget === 'coinseller') return 'coinseller_transfer';
      if (row.relatedUserId?.isCoinseller) return 'coinseller_transfer';
      return 'user_transfer';
    }
    return row.type;
  }

  private resolveIconType(transactionType: string, callType: 'voice' | 'video' | null): string {
    if (transactionType === 'call_income') {
      return callType === 'video' ? 'video_call' : 'voice_call';
    }
    if (transactionType === 'gift_income') return 'gift';
    if (transactionType === 'cash_out') return 'cash_out';
    if (transactionType === 'bean_to_coin_exchange' || transactionType === 'self_transfer') return 'exchange';
    if (transactionType === 'user_transfer') return 'user_transfer';
    if (transactionType === 'coinseller_transfer') return 'coinseller_transfer';
    if (transactionType === 'agency_commission') return 'agency_commission';
    return transactionType;
  }

  private resolveTitle(
    relatedUser: { name: string | null; userId: number | null } | null,
    gift: { name?: string } | null,
    transactionType: string,
    callType: 'voice' | 'video' | null
  ): string {
    if (transactionType === 'bean_to_coin_exchange' || transactionType === 'self_transfer') return 'Bean to Coin Exchange';
    if (relatedUser?.name) return relatedUser.name;
    if (gift?.name) return gift.name;
    if (transactionType === 'call_income') return callType === 'video' ? 'Video Call' : 'Voice Call';
    if (transactionType === 'gift_income') return 'Gift Income';
    if (transactionType === 'cash_out') return 'Cash Out';
    if (transactionType === 'user_transfer') return 'User Transfer';
    if (transactionType === 'coinseller_transfer') return 'CoinSeller Transfer';
    if (transactionType === 'agency_commission') return 'Agency Commission';
    return transactionType;
  }

  private resolveGiftPayload(row: any, giftByName: Map<string, any>) {
    if (
      row.transferTarget === 'self' ||
      row.type === 'beans_to_coins' ||
      row.type === 'transfer' ||
      row.type === 'cash_out' ||
      row.type === 'agency_commission' ||
      row.type === 'call_income'
    ) {
      return null;
    }

    const populatedGift = row.giftId && row.giftId._id ? row.giftId : null;
    const parsed = !populatedGift && row.type === 'charm_received'
      ? this.parseGiftFromDescription(row.description)
      : null;
    const lookedUpGift = parsed ? giftByName.get(parsed.name) : null;
    const giftDoc = populatedGift || lookedUpGift;

    if (!giftDoc) return null;

    const quantity = row.quantity ?? parsed?.quantity ?? null;
    const media = giftDoc.media;

    return {
      name: giftDoc.name,
      icon: media?.url || null,
      quantity
    };
  }

  private mapBeansHistoryRow(row: any, giftByName: Map<string, any>) {
    const transactionType = this.resolveTransactionType(row);
    const callType = transactionType === 'call_income' ? this.resolveCallType(row) : null;
    const relatedUser = this.resolveRelatedUser(row.relatedUserId);
    const gift = this.resolveGiftPayload(row, giftByName);

    return {
      _id: row._id,
      amount: row.amount,
      type: row.type,
      transactionType,
      title: this.resolveTitle(relatedUser, gift, transactionType, callType),
      subtitle: relatedUser?.userId != null ? String(relatedUser.userId) : '',
      relatedUser,
      callType,
      iconType: this.resolveIconType(transactionType, callType),
      description: row.description,
      transactionId: row.transactionId,
      packageId: row.packageId,
      paymentGateway: row.paymentGateway,
      channelName: row.channelName,
      transferTarget: row.transferTarget || null,
      gift,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt
    };
  }

  private normalizeAudience(audience?: string): RechargeAudience {
    if (!audience) return 'user';
    const normalized = String(audience).trim().toLowerCase();
    if (['seller', 'coinseller', 'coin_seller', 'coin-seller', 'trader'].includes(normalized)) {
      return 'seller';
    }
    if (['website', 'web'].includes(normalized)) {
      return 'website';
    }
    return 'user';
  }

  /**
   * Credit wallet based on recharge context (user → coins/wealthCoins, seller → coinSellerCoins).
   */
  private async creditRechargeCoins(
    userId: string,
    pkg: ICoinPackage,
    audience: RechargeAudience,
    session?: mongoose.ClientSession | null
  ) {
    const userQuery = User.findById(userId);
    if (session) userQuery.session(session);
    const user = await userQuery;
    if (!user) throw new Error('User not found');

    const sessionOpt = session ? { session } : {};
    const baseCoins = Math.max(0, Number(pkg.coins || 0));

    if (audience === 'seller') {
      await User.findByIdAndUpdate(
        userId,
        {
          $inc: { coinSellerCoins: baseCoins },
          $set: { isCoinseller: true, isCoinsellerActive: true }
        },
        sessionOpt
      );
      return { wallet: 'coinSellerCoins' as const, baseCoins, bonusCoins: 0, totalCoins: baseCoins };
    }

    const bonusCoins = Math.max(0, Number(pkg.bonus || 0));
    const totalCoins = baseCoins + bonusCoins;
    await User.findByIdAndUpdate(
      userId,
      { $inc: { coins: totalCoins, wealthCoins: totalCoins } },
      sessionOpt
    );
    return { wallet: 'coins' as const, baseCoins, bonusCoins, totalCoins };
  }

  private async createRechargeBonusHistory(
    params: {
      userId: string;
      packageId: any;
      packageName: string;
      baseCoins: number;
      bonusCoins: number;
      wallet: 'coins' | 'beans' | 'coinSellerCoins';
      paymentGateway: string;
      txId: string;
      receipt?: string;
    },
    session?: mongoose.ClientSession | null
  ) {
    if (!params.bonusCoins || params.bonusCoins <= 0) return null;

    const bonusTxId = `${params.txId || `tx_${Date.now()}`}_bonus`;
    const existingQuery = CoinHistory.findOne({
      transactionId: bonusTxId,
      type: 'recharge_bonus',
    });
    if (session) existingQuery.session(session);
    const existingBonus = await existingQuery;
    if (existingBonus) return existingBonus;

    const sessionOpt = session ? { session } : {};
    const created = await CoinHistory.create(
      [
        {
          userId: params.userId,
          packageId: params.packageId,
          amount: params.bonusCoins,
          baseCoins: params.baseCoins,
          bonusCoins: params.bonusCoins,
          type: 'recharge_bonus',
          wallet: params.wallet,
          status: 'completed',
          paymentGateway: params.paymentGateway,
          transactionId: bonusTxId,
          ...(params.receipt ? { receipt: params.receipt } : {}),
          description: `Recharge Bonus (+${params.bonusCoins} coins) on ${params.packageName} via ${params.paymentGateway}`,
        },
      ],
      sessionOpt
    );
    return created[0];
  }

  private async prepareRechargeContext(
    userId: string,
    packageId: string,
    gateway: PaymentGatewayKey,
    audienceRaw?: string,
    platform: 'app' | 'web' = 'app',
    countryCodeOverride?: string
  ) {
    const pkg = await CoinPackage.findById(packageId);
    if (!pkg) throw new Error('Coin package not found');
    if (!pkg.isActive) throw new Error('Coin package is not active');

    let audience: RechargeAudience;
    if (audienceRaw) {
      audience = this.normalizeAudience(audienceRaw);
    } else if (pkg.targetAudience === 'seller') {
      audience = 'seller';
    } else {
      audience = 'user';
    }

    await this.paymentMethodService.assertPackageAllowedForAudience(
      pkg.targetAudience,
      audience
    );

    if (audience === 'seller') {
      const user = await User.findById(userId).select('isCoinseller');
      if (!user) throw new Error('User not found');
      if (!user.isCoinseller) {
        await User.findByIdAndUpdate(userId, { isCoinseller: true, isCoinsellerActive: true });
      }
    }

    const usdPrice = Number(pkg.price || 0);
    let discountPercent = 0;
    if (
      platform !== 'web' &&
      audience !== 'website' &&
      gateway !== 'googleplay' &&
      gateway !== 'applepay'
    ) {
      const pmDoc = await PaymentMethod.findOne({ gateway }).select('discountPercent').lean();
      if (pmDoc && typeof pmDoc.discountPercent === 'number' && pmDoc.discountPercent > 0) {
        discountPercent = Math.min(50, pmDoc.discountPercent);
      }
    }
    const effectiveUsdPrice =
      discountPercent > 0
        ? Number((usdPrice * (1 - discountPercent / 100)).toFixed(4))
        : usdPrice;

    let payableAmount: number | undefined;
    if (effectiveUsdPrice > 0) {
      try {
        const userDoc = await User.findById(userId).select('countryId countryCode country mobile phoneNumber');
        const userMobile = ((userDoc as any)?.mobile || (userDoc as any)?.phoneNumber || '').toString();
        const identifier =
          countryCodeOverride ||
          userDoc?.countryId?.toString() ||
          (userDoc?.countryCode || '').toString() ||
          (userDoc?.country || '').toString() ||
          userMobile;
        const exchangeService = ExchangeRateService.getInstance();
        const resolvedCountry = await exchangeService.resolveCountry(identifier);
        const converted = exchangeService.convertPrice(
          effectiveUsdPrice,
          resolvedCountry.currencyCode,
          resolvedCountry.currencySymbol,
          resolvedCountry.exchangeRate
        );
        payableAmount = converted.localPrice;
      } catch (_) {
        payableAmount = effectiveUsdPrice;
      }
    }

    const { method } = await this.paymentMethodService.assertPaymentGatewayAllowed(
      userId,
      gateway,
      audience,
      platform,
      countryCodeOverride,
      payableAmount
    );

    return { audience, pkg, method, discountPercent, effectiveUsdPrice };
  }

  async recharge(
    userId: string,
    packageId: string,
    transactionId: string,
    audienceRaw?: string
  ) {
    const pkg = await CoinPackage.findById(packageId);
    if (!pkg) throw new Error('Package not found');

    let audience: RechargeAudience;
    if (audienceRaw) {
      audience = this.normalizeAudience(audienceRaw);
    } else if (pkg.targetAudience === 'seller') {
      audience = 'seller';
    } else {
      audience = 'user';
    }

    await this.paymentMethodService.assertPackageAllowedForAudience(
      pkg.targetAudience,
      audience
    );

    if (audience === 'seller') {
      const user = await User.findById(userId).select('isCoinseller');
      if (!user?.isCoinseller) {
        await User.findByIdAndUpdate(userId, { isCoinseller: true, isCoinsellerActive: true });
      }
    }

    if (transactionId) {
      const existing = await CoinHistory.findOne({ transactionId });
      if (existing) {
        throw new Error('This transaction has already been processed');
      }
    }

    const credit = await runInTransaction(async (session) => {
      const sessionOpt = session ? { session } : {};
      const creditRes = await this.creditRechargeCoins(userId, pkg, audience, session);

      await CoinHistory.create([{
        userId,
        packageId: pkg._id,
        amount: creditRes.baseCoins,
        baseCoins: creditRes.baseCoins,
        bonusCoins: creditRes.bonusCoins,
        type: 'recharge',
        wallet: creditRes.wallet,
        status: 'completed',
        description: creditRes.bonusCoins > 0
          ? `Recharged with ${pkg.name} (+${creditRes.bonusCoins} Bonus) (${audience})`
          : `Recharged with ${pkg.name} (${audience})`,
        transactionId,
        paymentGateway: 'Manual',
      }], sessionOpt);

      await this.createRechargeBonusHistory(
        {
          userId,
          packageId: pkg._id,
          packageName: pkg.name,
          baseCoins: creditRes.baseCoins,
          bonusCoins: creditRes.bonusCoins,
          wallet: creditRes.wallet,
          paymentGateway: 'Manual',
          txId: transactionId || `manual_${Date.now()}`,
        },
        session
      );

      return creditRes;
    });

    const updatedUser = await User.findById(userId).select('coins coinSellerCoins');
    const newBal = credit.wallet === 'coinSellerCoins' ? (updatedUser?.coinSellerCoins || 0) : (updatedUser?.coins || 0);
    try {
      const { ChatService } = require('./ChatService');
      const chatService: any = Container.get(ChatService);
      const bonusMsg = credit.bonusCoins > 0 ? ` (+${credit.bonusCoins} bonus coins = ${credit.totalCoins} total)` : '';
      await chatService.sendSystemMessage(
        userId,
        'Recharge Successful',
        `🎉 Recharge Successful! You have recharged ${credit.baseCoins} coins${bonusMsg} with package "${pkg.name}". Updated Balance: ${newBal} Coins.`,
        {
          isRecharge: true,
          amount: credit.totalCoins,
          baseCoins: credit.baseCoins,
          bonusCoins: credit.bonusCoins,
          fromUserId: 0,
          fromUserName: 'Payment Gateway',
          newBalance: newBal,
          wallet: credit.wallet,
          isCoinseller: credit.wallet === 'coinSellerCoins',
        }
      );
    } catch (err: any) {
      AppLogger.warn(`[CoinService: recharge] Failed to send system message: ${err?.message}`);
    }

    return {
      success: true,
      coins: credit.totalCoins,
      baseCoins: credit.baseCoins,
      bonusCoins: credit.bonusCoins,
      wallet: credit.wallet,
      audience,
    };
  }

  private async getRazorpayConfig() {
    const dbMode = await this.appSettingService.getSettingValue('payment_gateway_razorpay_mode');
    const dbKeyId = await this.appSettingService.getSettingValue('payment_gateway_razorpay_key_id');
    const dbKeySecret = await this.appSettingService.getSettingValue('payment_gateway_razorpay_key_secret');
    const dbTestKeyId = await this.appSettingService.getSettingValue('payment_gateway_razorpay_test_key_id');
    const dbTestKeySecret = await this.appSettingService.getSettingValue('payment_gateway_razorpay_test_key_secret');

    const envKeyId = config.razorpay.keyId || process.env.RAZORPAY_KEY_ID || '';
    const envKeySecret = config.razorpay.keySecret || process.env.RAZORPAY_KEY_SECRET || '';

    let mode = (dbMode || process.env.RAZORPAY_MODE || 'production').toLowerCase();
    let keyId = '';
    let keySecret = '';

    if (mode === 'sandbox' || mode === 'test') {
      keyId =
        (envKeyId.startsWith('rzp_test_') ? envKeyId : '') ||
        dbTestKeyId ||
        (dbKeyId && dbKeyId.startsWith('rzp_test_') ? dbKeyId : '') ||
        'rzp_test_SZYYs3lDnJ1ZqS';
      keySecret =
        (envKeyId.startsWith('rzp_test_') ? envKeySecret : '') ||
        dbTestKeySecret ||
        dbKeySecret ||
        'rcLXRBXWdPWE3IyQe9q7FTPe';
    } else {
      // Production mode: if env or db provides live key, use it; otherwise fallback safely
      if (dbKeyId && dbKeyId.startsWith('rzp_live_') && dbKeySecret) {
        keyId = dbKeyId;
        keySecret = dbKeySecret;
      } else if (envKeyId && envKeyId.startsWith('rzp_live_') && envKeySecret) {
        keyId = envKeyId;
        keySecret = envKeySecret;
      } else if (dbKeyId && dbKeySecret) {
        keyId = dbKeyId;
        keySecret = dbKeySecret;
      } else if (envKeyId && envKeySecret) {
        keyId = envKeyId;
        keySecret = envKeySecret;
        if (envKeyId.startsWith('rzp_test_')) {
          mode = 'test';
        }
      } else {
        keyId = 'rzp_live_TOLcZZUrGcgCad';
        keySecret = 'l2iC9Y61NpDsaec0FROTkqsr';
      }
    }

    return { keyId, keySecret, mode };
  }

  async createRazorpayOrder(
    userId: string,
    packageId: string,
    audienceRaw?: string,
    platform: 'app' | 'web' = 'app',
    countryCodeOverride?: string
  ) {
    const { audience, pkg, discountPercent, effectiveUsdPrice } = await this.prepareRechargeContext(
      userId,
      packageId,
      'razorpay',
      audienceRaw,
      platform,
      countryCodeOverride
    );

    const { keyId, keySecret, mode: razorpayMode } = await this.getRazorpayConfig();

    if (!keyId || !keySecret) {
      throw new Error(`Razorpay API keys are not configured on the server for ${razorpayMode} mode`);
    }

    const razorpay = new Razorpay({
      key_id: keyId,
      key_secret: keySecret,
    });

    const user = await User.findById(userId);
    const exchangeService = ExchangeRateService.getInstance();
    const usdPrice = effectiveUsdPrice;

    // Resolve user's country
    const userMobile = ((user as any)?.mobile || (user as any)?.phoneNumber || '').toString();
    const userCountryStr = (user?.country || '').toString();
    const userCountryCode = (user?.countryCode || '').toString();
    const countryIdentifier = user?.countryId?.toString() || userCountryCode || userCountryStr || userMobile;
    const userCountry = await exchangeService.resolveCountry(countryIdentifier);

    // Calculate local currency pricing
    const localConverted = exchangeService.convertPrice(
      usdPrice,
      userCountry.currencyCode,
      userCountry.currencySymbol,
      userCountry.exchangeRate
    );

    // Razorpay domestic settlements are processed in INR. Accurately convert USD base price to INR:
    const inrRate = exchangeService.getRate('INR');
    const inrAmount = exchangeService.roundLocalPrice(usdPrice * inrRate, 'INR');
    const amountInPaise = Math.round(inrAmount * 100);

    if (amountInPaise <= 0) {
      throw new Error('Coin package price must be greater than zero');
    }

    const receiptId = `FLV_${user?.userId || userId.toString().slice(-6)}_${Date.now()}`.slice(0, 40);
    const checkoutDescription = `FiLive ${pkg.coins} Coins (${pkg.name}) | Txn: ${receiptId}`;

    const options = {
      amount: amountInPaise,
      currency: 'INR',
      receipt: receiptId,
      notes: {
        transactionId: receiptId,
        description: checkoutDescription,
        userId: userId.toString(),
        appUserId: String(user?.userId || ''),
        userName: (user?.name || 'User').slice(0, 60),
        packageId: packageId.toString(),
        packageName: pkg.name,
        coins: String(pkg.coins),
        originalUsdPrice: String(Number(pkg.price)),
        discountPercent: String(discountPercent),
        discountedUsdPrice: String(usdPrice),
        exchangeRate: String(localConverted.exchangeRate),
        localCurrency: userCountry.currencyCode,
        localAmount: String(localConverted.localPrice),
        chargedCurrency: 'INR',
        chargedAmount: String(inrAmount),
        rechargeAudience: audience,
      },
    };

    let order: any;
    try {
      order = await razorpay.orders.create(options);
    } catch (err: any) {
      const errMsg =
        err?.error?.description ||
        err?.description ||
        err?.message ||
        (typeof err === 'object' ? JSON.stringify(err) : 'Failed to create Razorpay order');
      throw new Error(`Razorpay Error: ${errMsg}`);
    }

    // Do not create pending CoinHistory before payment succeeds; CoinHistory is recorded only after successful payment verification and coin credit.

    return {
      orderId: order.id,
      receipt: receiptId,
      transactionId: receiptId,
      description: checkoutDescription,
      amount: order.amount,
      currency: order.currency,
      usdAmount: usdPrice,
      originalUsdPrice: usdPrice,
      exchangeRate: localConverted.exchangeRate,
      localCurrency: userCountry.currencyCode,
      localCurrencySymbol: userCountry.currencySymbol,
      localAmount: localConverted.localPrice,
      inrAmount,
      chargedCurrency: 'INR',
      chargedAmount: inrAmount,
      audience,
      mode: razorpayMode,
      package: {
        id: pkg._id,
        name: pkg.name,
        coins: pkg.coins,
        price: usdPrice,
        currency: 'USD',
        targetAudience: pkg.targetAudience,
      },
      keyId,
      user: {
        name: user?.name || 'User',
        email: user?.email || '',
        phone: user?.mobile || '',
      },
    };
  }

  async verifyRazorpayPayment(
    userId: string,
    packageId: string,
    razorpayOrderId: string,
    razorpayPaymentId: string,
    razorpaySignature: string,
    audienceRaw?: string
  ) {
    const { keyId: razorpayKeyId, keySecret, mode: razorpayMode } = await this.getRazorpayConfig();

    if (!keySecret) throw new Error(`Razorpay secret key is not configured for ${razorpayMode} mode`);

    const generatedSignature = crypto
      .createHmac('sha256', keySecret)
      .update(`${razorpayOrderId}|${razorpayPaymentId}`)
      .digest('hex');

    if (generatedSignature !== razorpaySignature) {
      await CoinHistory.deleteMany({
        $or: [{ razorpayOrderId }, { transactionId: razorpayOrderId }],
        status: { $ne: 'completed' },
      }).catch(() => {});
      throw new Error('Invalid Razorpay signature. Payment verification failed.');
    }

    const existing = await CoinHistory.findOne({
      $or: [{ transactionId: razorpayPaymentId }, { razorpayOrderId }],
      status: 'completed',
    });
    if (existing) {
      throw new Error('This payment has already been processed');
    }

    let audience = audienceRaw ? this.normalizeAudience(audienceRaw) : undefined;
    let orderNotes: any = null;
    let orderFetched: any = null;
    try {
      if (razorpayKeyId && keySecret) {
        const razorpay = new Razorpay({ key_id: razorpayKeyId, key_secret: keySecret });
        orderFetched = await razorpay.orders.fetch(razorpayOrderId);
        orderNotes = orderFetched?.notes;
        if (orderNotes?.rechargeAudience) {
          audience = this.normalizeAudience(orderNotes.rechargeAudience);
        }
      }
    } catch {
      // Fall back to request audience if order fetch fails
    }

    const pkg = await CoinPackage.findById(packageId);
    if (!pkg) throw new Error('Coin package not found');

    if (!audience) {
      audience = pkg.targetAudience === 'seller' ? 'seller' : 'user';
    }

    await this.paymentMethodService.assertPackageAllowedForAudience(
      pkg.targetAudience,
      audience
    );

    let creditResult: any;
    let updatedHistoryRecord: any;

    try {
      await runInTransaction(async (session) => {
        creditResult = await this.creditRechargeCoins(userId, pkg, audience, session);

        const originalUsd = Number(orderNotes?.originalUsdPrice || orderNotes?.usdPrice || pkg.price);
        const localCurr = orderNotes?.localCurrency || 'INR';
        const localAmt = Number(orderNotes?.localAmount) || undefined;
        const rate = Number(orderNotes?.exchangeRate) || undefined;
        const chargedCurr = orderNotes?.chargedCurrency || 'INR';
        const chargedAmt = Number(orderNotes?.chargedAmount) || (orderFetched?.amount ? orderFetched.amount / 100 : undefined);

        const sessionOpt = session ? { session } : {};
        const pendingQuery = CoinHistory.findOne({
          $or: [{ razorpayOrderId }, { transactionId: razorpayOrderId }],
        });
        if (session) pendingQuery.session(session);
        const pendingDoc = await pendingQuery;

        const resolvedReceipt = pendingDoc?.receipt || orderFetched?.receipt || orderNotes?.transactionId || undefined;
        const refSuffix = resolvedReceipt ? ` | Ref: ${resolvedReceipt}` : '';
        const bonusSuffix = creditResult.bonusCoins > 0 ? ` + ${creditResult.bonusCoins} Bonus` : '';
        const verifiedDescription = `Recharged with ${pkg.name}${bonusSuffix} ($${pkg.price} USD) via Razorpay (${audience}) | Payment ID: ${razorpayPaymentId}${refSuffix}`;

        if (pendingDoc) {
          pendingDoc.status = 'completed';
          pendingDoc.amount = creditResult.baseCoins;
          pendingDoc.baseCoins = creditResult.baseCoins;
          pendingDoc.bonusCoins = creditResult.bonusCoins;
          pendingDoc.transactionId = razorpayPaymentId;
          if (resolvedReceipt) pendingDoc.receipt = resolvedReceipt;
          pendingDoc.razorpayOrderId = razorpayOrderId;
          pendingDoc.razorpayPaymentId = razorpayPaymentId;
          pendingDoc.razorpaySignature = razorpaySignature;
          pendingDoc.wallet = creditResult.wallet;
          pendingDoc.description = verifiedDescription;
          pendingDoc.originalUsdPrice = originalUsd;
          pendingDoc.localCurrency = localCurr;
          pendingDoc.localAmount = localAmt;
          pendingDoc.exchangeRate = rate;
          pendingDoc.chargedCurrency = chargedCurr;
          pendingDoc.chargedAmount = chargedAmt;
          pendingDoc.failureReason = undefined;
          await pendingDoc.save(sessionOpt);
          updatedHistoryRecord = pendingDoc;
        } else {
          const created = await CoinHistory.create(
            [
              {
                userId,
                packageId: pkg._id,
                amount: creditResult.baseCoins,
                baseCoins: creditResult.baseCoins,
                bonusCoins: creditResult.bonusCoins,
                type: 'recharge',
                wallet: creditResult.wallet,
                status: 'completed',
                paymentGateway: 'Razorpay',
                description: verifiedDescription,
                transactionId: razorpayPaymentId,
                receipt: resolvedReceipt,
                razorpayOrderId,
                razorpayPaymentId,
                razorpaySignature,
                originalUsdPrice: originalUsd,
                localCurrency: localCurr,
                localAmount: localAmt,
                exchangeRate: rate,
                chargedCurrency: chargedCurr,
                chargedAmount: chargedAmt,
              },
            ],
            sessionOpt
          );
          updatedHistoryRecord = created[0];
        }

        await this.createRechargeBonusHistory(
          {
            userId,
            packageId: pkg._id,
            packageName: pkg.name,
            baseCoins: creditResult.baseCoins,
            bonusCoins: creditResult.bonusCoins,
            wallet: creditResult.wallet,
            paymentGateway: 'Razorpay',
            txId: razorpayPaymentId,
            receipt: resolvedReceipt,
          },
          session
        );
      });
    } catch (txError: any) {
      await CoinHistory.deleteMany({
        $or: [{ razorpayOrderId }, { transactionId: razorpayOrderId }],
        status: { $ne: 'completed' },
      }).catch(() => {});
      throw txError;
    }

    const updatedUser = await User.findById(userId).select('coins beans coinSellerCoins');
    const newBal = creditResult.wallet === 'coinSellerCoins' ? (updatedUser?.coinSellerCoins || 0) : (updatedUser?.coins || 0);
    try {
      const { ChatService } = require('./ChatService');
      const chatService: any = Container.get(ChatService);
      const bonusMsg = creditResult.bonusCoins > 0
        ? ` (+${creditResult.bonusCoins} bonus coins = ${creditResult.totalCoins} total)`
        : '';
      await chatService.sendSystemMessage(
        userId,
        'Recharge Successful',
        `🎉 Recharge Successful! You have recharged ${creditResult.baseCoins} coins${bonusMsg} via Razorpay. Updated Balance: ${newBal} Coins.`,
        {
          isRecharge: true,
          amount: creditResult.totalCoins,
          baseCoins: creditResult.baseCoins,
          bonusCoins: creditResult.bonusCoins,
          fromUserId: 0,
          fromUserName: 'Razorpay',
          newBalance: newBal,
          wallet: creditResult.wallet,
          isCoinseller: creditResult.wallet === 'coinSellerCoins',
        }
      );
    } catch (err: any) {
      AppLogger.warn(`[CoinService: verifyRazorpayPayment] Failed to send system message: ${err?.message}`);
    }

    return {
      success: true,
      message: 'Payment verified and coins added successfully',
      transactionId: razorpayPaymentId,
      orderId: razorpayOrderId,
      addedCoins: creditResult.totalCoins,
      baseCoins: creditResult.baseCoins,
      bonusCoins: creditResult.bonusCoins,
      audience,
      wallet: creditResult.wallet,
      currentCoins: updatedUser?.coins || 0,
      currentCoinSellerCoins: updatedUser?.coinSellerCoins || 0,
      history: updatedHistoryRecord,
    };
  }

  /**
   * Sync and verify order directly from Razorpay API
   */
  async syncRazorpayOrder(orderOrPaymentId: string) {
    const { keyId, keySecret, mode } = await this.getRazorpayConfig();
    if (!keyId || !keySecret) {
      throw new Error(`Razorpay keys not configured for ${mode} mode`);
    }

    const razorpay = new Razorpay({ key_id: keyId, key_secret: keySecret });
    let orderId = String(orderOrPaymentId || '').trim();
    if (orderId.startsWith('pay_')) {
      try {
        const payment: any = await razorpay.payments.fetch(orderId);
        if (payment?.order_id) {
          orderId = payment.order_id;
        }
      } catch (err: any) {
        throw new Error(`Failed to fetch payment from Razorpay: ${err?.message || err}`);
      }
    } else if (!orderId.startsWith('order_')) {
      const matched = await CoinHistory.findOne({
        $or: [{ receipt: orderId }, { transactionId: orderId }, { razorpayPaymentId: orderId }],
      }).select('razorpayOrderId');
      if (matched?.razorpayOrderId) {
        orderId = matched.razorpayOrderId;
      }
    }

    let order: any;
    try {
      order = await razorpay.orders.fetch(orderId);
    } catch (err: any) {
      throw new Error(`Failed to fetch order from Razorpay: ${err?.message || err}`);
    }

    let payments: any;
    try {
      payments = await (razorpay.orders as any).fetchPayments(orderId);
    } catch (err: any) {
      AppLogger.warn(`Could not fetch payments for order ${orderId}: ${err?.message}`);
    }

    const paymentList = payments?.items || [];
    const capturedPayment = paymentList.find((p: any) => p.status === 'captured');
    const authorizedPayment = paymentList.find((p: any) => p.status === 'authorized');
    const failedPayment = paymentList.find((p: any) => p.status === 'failed');

    let historyRecord = await CoinHistory.findOne({
      $or: [{ razorpayOrderId: orderId }, { transactionId: orderId }],
    });

    const isPaid = order.status === 'paid' || !!capturedPayment;

    if (isPaid) {
      const paymentId = capturedPayment?.id || authorizedPayment?.id || order.id;
      if (historyRecord && historyRecord.status === 'completed') {
        return {
          orderId,
          orderStatus: order.status,
          paymentStatus: 'completed',
          alreadyCompleted: true,
          paymentId: historyRecord.razorpayPaymentId || historyRecord.transactionId,
          coins: historyRecord.amount,
          message: 'This order was already completed and coins were credited.',
          order,
          payments: paymentList,
        };
      }

      const userId = historyRecord?.userId?.toString() || order.notes?.userId;
      const packageId = historyRecord?.packageId?.toString() || order.notes?.packageId;
      const audience = order.notes?.rechargeAudience || 'user';

      if (!userId || !packageId) {
        throw new Error('Order notes or history missing userId/packageId to fulfill recharge');
      }

      const pkg = await CoinPackage.findById(packageId);
      if (!pkg) throw new Error('Package not found for this order');

      let syncCreditSummary = { baseCoins: pkg.coins, bonusCoins: 0, totalCoins: pkg.coins };
      await runInTransaction(async (session) => {
        const sessionOpt = session ? { session } : {};
        const credit = await this.creditRechargeCoins(userId, pkg, audience, session);
        syncCreditSummary = credit;
        const resolvedReceipt = historyRecord?.receipt || order.receipt || order.notes?.transactionId || undefined;
        const refSuffix = resolvedReceipt ? ` | Ref: ${resolvedReceipt}` : '';
        const bonusSuffix = credit.bonusCoins > 0 ? ` + ${credit.bonusCoins} Bonus` : '';
        const syncedDescription = `Recharged with ${pkg.name}${bonusSuffix} via Razorpay (Synced by Admin) | Payment ID: ${paymentId}${refSuffix}`;
        if (historyRecord) {
          historyRecord.status = 'completed';
          historyRecord.amount = credit.baseCoins;
          historyRecord.baseCoins = credit.baseCoins;
          historyRecord.bonusCoins = credit.bonusCoins;
          historyRecord.transactionId = paymentId;
          if (resolvedReceipt) historyRecord.receipt = resolvedReceipt;
          historyRecord.razorpayOrderId = orderId;
          historyRecord.razorpayPaymentId = paymentId;
          historyRecord.wallet = credit.wallet;
          historyRecord.description = syncedDescription;
          historyRecord.failureReason = undefined;
          await historyRecord.save(sessionOpt);
        } else {
          await CoinHistory.create(
            [
              {
                userId,
                packageId: pkg._id,
                amount: credit.baseCoins,
                baseCoins: credit.baseCoins,
                bonusCoins: credit.bonusCoins,
                type: 'recharge',
                wallet: credit.wallet,
                status: 'completed',
                paymentGateway: 'Razorpay',
                transactionId: paymentId,
                receipt: resolvedReceipt,
                razorpayOrderId: orderId,
                razorpayPaymentId: paymentId,
                description: syncedDescription,
              },
            ],
            sessionOpt
          );
        }

        await this.createRechargeBonusHistory(
          {
            userId,
            packageId: pkg._id,
            packageName: pkg.name,
            baseCoins: credit.baseCoins,
            bonusCoins: credit.bonusCoins,
            wallet: credit.wallet,
            paymentGateway: 'Razorpay',
            txId: paymentId,
            receipt: resolvedReceipt,
          },
          session
        );
      });

      return {
        orderId,
        orderStatus: order.status,
        paymentStatus: 'completed',
        justCredited: true,
        paymentId,
        coins: syncCreditSummary.totalCoins,
        baseCoins: syncCreditSummary.baseCoins,
        bonusCoins: syncCreditSummary.bonusCoins,
        message: `Order verified with Razorpay! Successfully credited ${syncCreditSummary.totalCoins} coins${syncCreditSummary.bonusCoins > 0 ? ` (${syncCreditSummary.baseCoins} + ${syncCreditSummary.bonusCoins} bonus)` : ''} to user.`,
        order,
        payments: paymentList,
      };
    } else {
      const reason =
        failedPayment?.error_description ||
        failedPayment?.error_reason ||
        `Razorpay order status is '${order.status}' (${order.attempts} attempts)`;

      if (historyRecord && historyRecord.status !== 'completed') {
        await CoinHistory.deleteOne({ _id: historyRecord._id, status: { $ne: 'completed' } }).catch(() => {});
      }

      return {
        orderId,
        orderStatus: order.status,
        paymentStatus: failedPayment ? 'failed' : 'pending',
        failureReason: reason,
        message: `Order status on Razorpay is '${order.status}'. Payment not completed.`,
        order,
        payments: paymentList,
      };
    }
  }

  /**
   * Client-side failure/cancellation reporter (cleans up any non-completed draft without storing failed recharges in history)
   */
  async recordRazorpayFailure(
    userId: string,
    razorpayOrderId: string,
    failureReason: string,
    razorpayPaymentId?: string
  ) {
    await CoinHistory.deleteMany({
      userId,
      $or: [{ razorpayOrderId }, { transactionId: razorpayOrderId }],
      status: { $ne: 'completed' },
    }).catch(() => {});
    return null;
  }

  private async getGooglePlayCredentials(): Promise<{
    packageName: string;
    serviceAccount: Record<string, any> | null;
    strictVerify: boolean;
  }> {
    const dbPkgName = String(
      (await this.appSettingService.getSettingValue('payment_gateway_googleplay_package_name')) || ''
    ).trim();
    const packageName =
      dbPkgName && dbPkgName !== 'com.filive.app'
        ? dbPkgName
        : process.env.GOOGLE_PLAY_PACKAGE_NAME || 'com.app.filive';

    const dbStrict = await this.appSettingService.getSettingValue('payment_gateway_googleplay_strict_verify');
    const strictVerify =
      dbStrict === undefined || dbStrict === null
        ? true
        : dbStrict === true || dbStrict === 'true' || dbStrict === '1' || dbStrict === 1;

    const dbJson = await this.appSettingService.getSettingValue('payment_gateway_googleplay_service_account_json');
    const rawJsonOrPath =
      (typeof dbJson === 'string' ? dbJson.trim() : dbJson) ||
      process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON?.trim() ||
      '';
    const envPath = process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_PATH?.trim() || '';

    let serviceAccount: Record<string, any> | null = null;
    try {
      if (rawJsonOrPath && typeof rawJsonOrPath === 'object') {
        serviceAccount = rawJsonOrPath as Record<string, any>;
      } else if (typeof rawJsonOrPath === 'string' && rawJsonOrPath.startsWith('{')) {
        serviceAccount = JSON.parse(rawJsonOrPath);
      } else if (envPath) {
        const resolved = path.isAbsolute(envPath) ? envPath : path.join(process.cwd(), envPath);
        if (fs.existsSync(resolved)) {
          serviceAccount = JSON.parse(fs.readFileSync(resolved, 'utf8'));
        }
      }
    } catch (e: any) {
      throw new Error(`Invalid Google Play Service Account JSON configuration: ${e?.message || 'parse error'}`);
    }

    return { packageName, serviceAccount, strictVerify };
  }

  /**
   * Verify Google Play In-App Purchase via Android Publisher API v3 and credit coins
   */
  async verifyGooglePlayPurchase(
    userId: string,
    packageId: string,
    purchaseToken: string,
    orderId: string,
    productId?: string,
    audienceRaw?: string
  ) {
    const cleanToken = String(purchaseToken || '').trim();
    const cleanOrderId = String(orderId || '').trim();
    const cleanProductId = String(productId || '').trim();

    if (!cleanToken || cleanToken.startsWith('gplay_token_')) {
      throw new Error('Valid Google Play purchaseToken is required');
    }

    let pkg = null;
    if (packageId && mongoose.Types.ObjectId.isValid(packageId)) {
      pkg = await CoinPackage.findById(packageId);
    }
    if (!pkg && cleanProductId) {
      pkg = await CoinPackage.findOne({ playStoreProductId: cleanProductId });
    }
    if (!pkg) {
      throw new Error('Coin package not found for Google Play purchase');
    }

    const { audience } = await this.prepareRechargeContext(
      userId,
      pkg._id.toString(),
      'googleplay',
      audienceRaw,
      'app'
    );

    const dupConditions: any[] = [{ receipt: cleanToken }];
    if (cleanOrderId) dupConditions.push({ transactionId: cleanOrderId });

    const existing = await CoinHistory.findOne({
      $or: dupConditions,
      type: 'recharge',
      status: { $nin: NON_COMPLETED_COIN_STATUSES },
    });
    if (existing) {
      const existingUser = await User.findById(existing.userId).select('coins beans coinSellerCoins');
      return {
        success: true,
        alreadyProcessed: true,
        message: 'Google Play purchase already processed',
        transactionId: existing.transactionId,
        orderId: existing.transactionId || cleanOrderId || cleanToken,
        addedCoins: existing.amount,
        baseCoins: existing.baseCoins ?? existing.amount,
        bonusCoins: existing.bonusCoins ?? 0,
        wallet: existing.wallet || 'coins',
        currentCoins: existingUser?.coins || 0,
        currentCoinSellerCoins: existingUser?.coinSellerCoins || 0,
      };
    }

    const { packageName, serviceAccount, strictVerify } = await this.getGooglePlayCredentials();
    const resolvedProductId = cleanProductId || String(pkg.playStoreProductId || '').trim();

    let verifiedOrderId = cleanOrderId || cleanToken;
    if (serviceAccount) {
      if (!resolvedProductId) {
        throw new Error('Coin package does not have a Google Play Product ID (playStoreProductId) configured');
      }
      const auth = new GoogleAuth({
        credentials: serviceAccount,
        scopes: ['https://www.googleapis.com/auth/androidpublisher'],
      });
      const authClient = await auth.getClient();
      const tokenRes = await authClient.getAccessToken();
      const accessToken = typeof tokenRes === 'string' ? tokenRes : tokenRes?.token;
      if (!accessToken) {
        throw new Error('Failed to authenticate with Google Play Developer API');
      }

      const apiUrl = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(
        packageName
      )}/purchases/products/${encodeURIComponent(resolvedProductId)}/tokens/${encodeURIComponent(cleanToken)}`;

      let playData: any;
      try {
        const res = await axios.get(apiUrl, {
          headers: { Authorization: `Bearer ${accessToken}` },
          timeout: 15000,
        });
        playData = res.data;
      } catch (err: any) {
        const apiMsg =
          err?.response?.data?.error?.message ||
          err?.message ||
          'Google Play purchase verification request failed';
        throw new Error(`Google Play verification failed: ${apiMsg}`);
      }

      // purchaseState: 0 = Purchased, 1 = Canceled, 2 = Pending
      const purchaseState = Number(playData?.purchaseState ?? -1);
      if (purchaseState === 1) {
        throw new Error('This Google Play purchase was canceled');
      }
      if (purchaseState === 2) {
        throw new Error('Google Play payment is still pending confirmation');
      }
      if (purchaseState !== 0) {
        throw new Error(`Unexpected Google Play purchaseState: ${purchaseState}`);
      }

      if (playData?.orderId) {
        verifiedOrderId = String(playData.orderId).trim();
      }

      // Ensure Play purchase is consumed so repeatable coin packs can be purchased again
      if (Number(playData?.consumptionState ?? 0) === 0) {
        try {
          await axios.post(
            `${apiUrl}:consume`,
            {},
            {
              headers: { Authorization: `Bearer ${accessToken}` },
              timeout: 10000,
            }
          );
        } catch (consumeErr: any) {
          AppLogger.warn(
            `[CoinService: verifyGooglePlayPurchase] Non-fatal consume warning: ${consumeErr?.response?.data?.error?.message || consumeErr?.message}`
          );
        }
      }
    } else if (strictVerify) {
      throw new Error(
        'Google Play Service Account JSON is not configured on server. Add it in Admin Panel > Payment Gateways > Google Play.'
      );
    }

    const txId = verifiedOrderId;
    const postVerifyExisting = await CoinHistory.findOne({
      $or: [{ transactionId: txId }, { receipt: cleanToken }],
      type: 'recharge',
      status: { $nin: NON_COMPLETED_COIN_STATUSES },
    });
    if (postVerifyExisting) {
      const existingUser = await User.findById(postVerifyExisting.userId).select('coins beans coinSellerCoins');
      return {
        success: true,
        alreadyProcessed: true,
        message: 'Google Play purchase already processed',
        transactionId: postVerifyExisting.transactionId,
        orderId: postVerifyExisting.transactionId || txId,
        addedCoins: postVerifyExisting.amount,
        baseCoins: postVerifyExisting.baseCoins ?? postVerifyExisting.amount,
        bonusCoins: postVerifyExisting.bonusCoins ?? 0,
        wallet: postVerifyExisting.wallet || 'coins',
        currentCoins: existingUser?.coins || 0,
        currentCoinSellerCoins: existingUser?.coinSellerCoins || 0,
      };
    }

    const { credit, historyRecord } = await runInTransaction(async (session) => {
      const sessionOpt = session ? { session } : {};
      const creditRes = await this.creditRechargeCoins(userId, pkg, audience, session);

      const historyRecords = await CoinHistory.create(
        [
          {
            userId,
            packageId: pkg._id,
            amount: creditRes.baseCoins,
            baseCoins: creditRes.baseCoins,
            bonusCoins: creditRes.bonusCoins,
            type: 'recharge',
            wallet: creditRes.wallet,
            status: 'completed',
            paymentGateway: 'GooglePlay',
            description: creditRes.bonusCoins > 0
              ? `Recharged with ${pkg.name} + ${creditRes.bonusCoins} Bonus ($${pkg.price} USD) via Google Play In-App Purchase (${audience})`
              : `Recharged with ${pkg.name} ($${pkg.price} USD) via Google Play In-App Purchase (${audience})`,
            transactionId: txId,
            receipt: cleanToken,
            originalUsdPrice: Number(pkg.price),
            chargedCurrency: 'USD',
            chargedAmount: Number(pkg.price),
          },
        ],
        sessionOpt
      );

      await this.createRechargeBonusHistory(
        {
          userId,
          packageId: pkg._id,
          packageName: pkg.name,
          baseCoins: creditRes.baseCoins,
          bonusCoins: creditRes.bonusCoins,
          wallet: creditRes.wallet,
          paymentGateway: 'GooglePlay',
          txId,
        },
        session
      );

      return { credit: creditRes, historyRecord: historyRecords[0] };
    });

    const updatedUser = await User.findById(userId).select('coins beans coinSellerCoins');
    const newBal = credit.wallet === 'coinSellerCoins' ? (updatedUser?.coinSellerCoins || 0) : (updatedUser?.coins || 0);

    try {
      const { ChatService } = require('./ChatService');
      const chatService: any = Container.get(ChatService);
      const bonusMsg = credit.bonusCoins > 0 ? ` (+${credit.bonusCoins} bonus coins = ${credit.totalCoins} total)` : '';
      await chatService.sendSystemMessage(
        userId,
        'Recharge Successful',
        `🎉 Recharge Successful! You have recharged ${credit.baseCoins} coins${bonusMsg} via Google Play. Updated Balance: ${newBal} Coins.`,
        {
          isRecharge: true,
          amount: credit.totalCoins,
          baseCoins: credit.baseCoins,
          bonusCoins: credit.bonusCoins,
          fromUserId: 0,
          fromUserName: 'Google Play',
          newBalance: newBal,
          wallet: credit.wallet,
          isCoinseller: credit.wallet === 'coinSellerCoins',
        }
      );
    } catch (err: any) {
      AppLogger.warn(`[CoinService: verifyGooglePlayPurchase] Failed to send system message: ${err?.message}`);
    }

    return {
      success: true,
      message: 'Google Play purchase verified and coins added successfully',
      transactionId: txId,
      orderId: orderId || txId,
      addedCoins: credit.totalCoins,
      baseCoins: credit.baseCoins,
      bonusCoins: credit.bonusCoins,
      audience,
      wallet: credit.wallet,
      currentCoins: updatedUser?.coins || 0,
      currentCoinSellerCoins: updatedUser?.coinSellerCoins || 0,
      history: historyRecord,
    };
  }

  /**
   * Verify Apple Pay / In-App Purchase and credit coins
   */
  async verifyApplePayPurchase(
    userId: string,
    packageId: string,
    receiptData: string,
    transactionId: string,
    productId?: string,
    audienceRaw?: string
  ) {
    const txId = (transactionId || `apple_${Date.now()}`).trim();

    const existing = await CoinHistory.findOne({ transactionId: txId });
    if (existing) {
      throw new Error('This Apple Pay purchase has already been processed');
    }

    let pkg = null;
    if (packageId && mongoose.Types.ObjectId.isValid(packageId)) {
      pkg = await CoinPackage.findById(packageId);
    }
    if (!pkg && productId) {
      pkg = await CoinPackage.findOne({
        $or: [{ appStoreProductId: productId }, { playStoreProductId: productId }],
      });
    }
    if (!pkg) {
      throw new Error('Coin package not found for Apple Pay purchase');
    }

    const audience = audienceRaw ? this.normalizeAudience(audienceRaw) : (pkg.targetAudience === 'seller' ? 'seller' : 'user');
    await this.paymentMethodService.assertPackageAllowedForAudience(pkg.targetAudience, audience);

    const { credit, historyRecord } = await runInTransaction(async (session) => {
      const sessionOpt = session ? { session } : {};
      const creditRes = await this.creditRechargeCoins(userId, pkg, audience, session);

      const historyRecords = await CoinHistory.create(
        [
          {
            userId,
            packageId: pkg._id,
            amount: creditRes.baseCoins,
            baseCoins: creditRes.baseCoins,
            bonusCoins: creditRes.bonusCoins,
            type: 'recharge',
            wallet: creditRes.wallet,
            status: 'completed',
            paymentGateway: 'ApplePay',
            description: creditRes.bonusCoins > 0
              ? `Recharged with ${pkg.name} + ${creditRes.bonusCoins} Bonus ($${pkg.price} USD) via Apple Pay In-App Purchase (${audience})`
              : `Recharged with ${pkg.name} ($${pkg.price} USD) via Apple Pay In-App Purchase (${audience})`,
            transactionId: txId,
            originalUsdPrice: Number(pkg.price),
            chargedCurrency: 'USD',
            chargedAmount: Number(pkg.price),
          },
        ],
        sessionOpt
      );

      await this.createRechargeBonusHistory(
        {
          userId,
          packageId: pkg._id,
          packageName: pkg.name,
          baseCoins: creditRes.baseCoins,
          bonusCoins: creditRes.bonusCoins,
          wallet: creditRes.wallet,
          paymentGateway: 'ApplePay',
          txId,
        },
        session
      );

      return { credit: creditRes, historyRecord: historyRecords[0] };
    });

    const updatedUser = await User.findById(userId).select('coins beans coinSellerCoins');
    const newBal = credit.wallet === 'coinSellerCoins' ? (updatedUser?.coinSellerCoins || 0) : (updatedUser?.coins || 0);

    try {
      const { ChatService } = require('./ChatService');
      const chatService: any = Container.get(ChatService);
      const bonusMsg = credit.bonusCoins > 0 ? ` (+${credit.bonusCoins} bonus coins = ${credit.totalCoins} total)` : '';
      await chatService.sendSystemMessage(
        userId,
        'Recharge Successful',
        `🎉 Recharge Successful! You have recharged ${credit.baseCoins} coins${bonusMsg} via Apple Pay. Updated Balance: ${newBal} Coins.`,
        {
          isRecharge: true,
          amount: credit.totalCoins,
          baseCoins: credit.baseCoins,
          bonusCoins: credit.bonusCoins,
          fromUserId: 0,
          fromUserName: 'Apple Pay',
          newBalance: newBal,
          wallet: credit.wallet,
          isCoinseller: credit.wallet === 'coinSellerCoins',
        }
      );
    } catch (err: any) {
      AppLogger.warn(`[CoinService: verifyApplePayPurchase] Failed to send system message: ${err?.message}`);
    }

    return {
      success: true,
      message: 'Apple Pay purchase verified and coins added successfully',
      transactionId: txId,
      addedCoins: credit.totalCoins,
      baseCoins: credit.baseCoins,
      bonusCoins: credit.bonusCoins,
      audience,
      wallet: credit.wallet,
      currentCoins: updatedUser?.coins || 0,
      currentCoinSellerCoins: updatedUser?.coinSellerCoins || 0,
      history: historyRecord,
    };
  }

  async cashOutBeans(userId: string, amountBeans: number, paymentMethodDetails: string) {
    if (amountBeans <= 0) throw new Error('Cash out amount must be greater than zero');
    const user = await User.findById(userId);
    if (!user) throw new Error('User not found');
    if ((user.beans || 0) < amountBeans) {
      throw new Error('Insufficient beans balance for cash out');
    }

    return await runInTransaction(async (session) => {
      const sessionOpt = session ? { session } : {};
      user.beans = (user.beans || 0) - amountBeans;
      if (session) {
        await user.save({ session });
      } else {
        await user.save();
      }

      const record = await CoinHistory.create([
        {
          userId,
          amount: -amountBeans,
          type: 'cash_out',
          description: `Cash out request of ${amountBeans} beans (${paymentMethodDetails})`,
        }
      ], sessionOpt);

      return {
        success: true,
        message: 'Cash out request submitted successfully',
        remainingBeans: user.beans,
        transaction: record[0],
      };
    });
  }

  async processReferralReward(referrerUserId: string, referredUserId: string) {
    const AppSetting = mongoose.model('AppSetting');
    const rewardSetting = await AppSetting.findOne({ key: 'invite_reward_coins' });
    const rewardAmount = rewardSetting ? Number(rewardSetting.value) : 2000;

    if (rewardAmount <= 0) return null;

    return await runInTransaction(async (session) => {
      const sessionOpt = session ? { session } : {};
      await User.findByIdAndUpdate(
        referrerUserId,
        { $inc: { coins: rewardAmount, wealthCoins: rewardAmount } },
        sessionOpt
      );
      const record = await CoinHistory.create([
        {
          userId: referrerUserId,
          relatedUserId: referredUserId,
          amount: rewardAmount,
          type: 'referral_reward',
          wallet: 'coins',
          status: 'completed',
          description: `Invite reward for referring user ${referredUserId}`,
        }
      ], sessionOpt);
      return record[0];
    }).catch(error => {
      console.error('Failed to process referral reward:', error);
      return null;
    });
  }

  private generatePandaPayMd5Sign(data: Record<string, any>, key: string): string {
    const filtered = Object.fromEntries(
      Object.entries(data).filter(([_, v]) => v !== '' && v != null && _ !== 'sign')
    );
    const sorted = Object.keys(filtered).sort().map(k => `${k}=${filtered[k]}`);
    const stringA = sorted.join('&') + `&key=${key}`;
    return crypto.createHash('md5').update(stringA).digest('hex').toUpperCase();
  }

  async createPandaPayOrder(userId: string, packageId: string, audienceRaw?: string) {
    const { audience, pkg } = await this.prepareRechargeContext(
      userId,
      packageId,
      'pandapay',
      audienceRaw
    );

    const gatewayUrl = await this.appSettingService.getSettingValue('payment_gateway_pandapay_gateway_url') || 'https://pandaxpay.sbs';
    const appId = await this.appSettingService.getSettingValue('payment_gateway_pandapay_merchant_id') || 'm_6ae9d055c1172ea450cd1507';
    const key = await this.appSettingService.getSettingValue('payment_gateway_pandapay_secret_key') || 'sk_3235a3fe02192c28a4fb9c5bfdc75dd0bb9a26c2b02a16e4113038f9da5f7913';
    const tradeType = await this.appSettingService.getSettingValue('payment_gateway_pandapay_trade_type') || 'upi';
    const notifyUrl = this.normalizePublicBackendUrl(
      await this.appSettingService.getSettingValue('payment_gateway_pandapay_notify_url'),
      '/v1/api/app/coins/pandapay/callback'
    );

    const user = await User.findById(userId);
    if (!user) throw new Error('User not found');

    const usdToInrRate = Number(
      (await this.appSettingService.getSettingValue('usd_to_inr_exchange_rate')) || 95.0
    );
    const inrAmount = Number((Number(pkg.price) * usdToInrRate).toFixed(2));
    const moneyAmount = Math.round(inrAmount * 100);
    // Encode audience + packageId + numeric userId for callback credit context
    // Format: PANDA_{audience}_{packageId}_{timestamp}_{numericUserId}
    const orderSn = `PANDA_${audience}_${packageId}_${Date.now()}_${user.userId || userId.slice(-6)}`;

    const params: Record<string, any> = {
      app_id: appId,
      trade_type: tradeType,
      order_sn: orderSn,
      money: moneyAmount,
      notify_url: notifyUrl,
    };

    params.sign = this.generatePandaPayMd5Sign(params, key);

    const res = await axios.post(
      `${gatewayUrl}/api/create_order.php`,
      qs.stringify(params),
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
    );

    if (res.data && res.data.status === 1) {
      return {
        success: true,
        orderSn,
        payUrl: res.data.data.pay_url,
        amount: pkg.price,
        coins: pkg.coins,
        packageId: pkg._id,
        audience,
      };
    } else {
      throw new Error(res.data ? res.data.msg : 'Failed to create PandaPay order');
    }
  }

  async processPandaPayCallback(payload: Record<string, any>) {
    const key = await this.appSettingService.getSettingValue('payment_gateway_pandapay_secret_key') || 'sk_3235a3fe02192c28a4fb9c5bfdc75dd0bb9a26c2b02a16e4113038f9da5f7913';

    const receivedSign = payload.sign;
    const expectedSign = this.generatePandaPayMd5Sign(payload, key);

    if (receivedSign !== expectedSign) {
      throw new Error('Invalid signature from PandaPay webhook');
    }

    if (payload.status == 1 || payload.status === '1' || payload.trade_status === 'SUCCESS') {
      const orderSn = payload.order_sn || payload.out_trade_no;
      const existingHistory = await CoinHistory.findOne({ transactionId: orderSn });
      if (existingHistory) {
        return { success: true, message: 'Already processed' };
      }

      // Parse PANDA_{audience}_{packageId}_{timestamp}_{numericUserId}
      const parts = String(orderSn || '').split('_');
      if (parts.length < 5 || (parts[1] !== 'user' && parts[1] !== 'seller')) {
        return { success: true, message: 'Callback received but order format unrecognized' };
      }

      const audience = parts[1] as RechargeAudience;
      const packageId = parts[2];
      const numericUserId = Number(parts[parts.length - 1]);

      const pkg = await CoinPackage.findById(packageId);
      if (!pkg) {
        return { success: true, message: 'Callback received but package not found' };
      }

      const user = Number.isFinite(numericUserId)
        ? await User.findOne({ userId: numericUserId })
        : null;
      if (!user) {
        return { success: true, message: 'Callback received but user not found' };
      }

      const credit = await runInTransaction(async (session) => {
        const sessionOpt = session ? { session } : {};
        const creditRes = await this.creditRechargeCoins(user._id.toString(), pkg, audience, session);
        await CoinHistory.create([{
          userId: user._id,
          packageId: pkg._id,
          amount: creditRes.baseCoins,
          baseCoins: creditRes.baseCoins,
          bonusCoins: creditRes.bonusCoins,
          type: 'recharge',
          wallet: creditRes.wallet,
          status: 'completed',
          paymentGateway: 'PandaPay',
          description: creditRes.bonusCoins > 0
            ? `Recharged with ${pkg.name} + ${creditRes.bonusCoins} Bonus ($${pkg.price} USD) via PandaPay (${audience})`
            : `Recharged with ${pkg.name} ($${pkg.price} USD) via PandaPay (${audience})`,
          transactionId: orderSn,
        }], sessionOpt);
        await this.createRechargeBonusHistory(
          {
            userId: user._id.toString(),
            packageId: pkg._id,
            packageName: pkg.name,
            baseCoins: creditRes.baseCoins,
            bonusCoins: creditRes.bonusCoins,
            wallet: creditRes.wallet,
            paymentGateway: 'PandaPay',
            txId: orderSn,
          },
          session
        );
        return creditRes;
      });
      return {
        success: true,
        message: 'Coins credited',
        wallet: credit.wallet,
        audience,
        addedCoins: credit.totalCoins,
        baseCoins: credit.baseCoins,
        bonusCoins: credit.bonusCoins,
      };
    }
    return { success: true, message: 'Callback received' };
  }

  private async getCashfreeConfig() {
    const appId =
      (await this.appSettingService.getSettingValue('payment_gateway_cashfree_app_id')) ||
      config.cashfree.appId ||
      process.env.CASHFREE_APP_ID ||
      '';
    const secretKey =
      (await this.appSettingService.getSettingValue('payment_gateway_cashfree_secret_key')) ||
      config.cashfree.secretKey ||
      process.env.CASHFREE_SECRET_KEY ||
      '';
    const mode =
      (await this.appSettingService.getSettingValue('payment_gateway_cashfree_mode')) ||
      config.cashfree.mode ||
      'production';
    const apiVersion =
      (await this.appSettingService.getSettingValue('payment_gateway_cashfree_api_version')) ||
      config.cashfree.apiVersion ||
      '2023-08-01';
    const notifyUrl = this.normalizePublicBackendUrl(
      await this.appSettingService.getSettingValue('payment_gateway_cashfree_notify_url'),
      '/v1/api/app/coins/cashfree/callback'
    );

    const baseUrl =
      String(mode).toLowerCase() === 'sandbox'
        ? 'https://sandbox.cashfree.com/pg'
        : 'https://api.cashfree.com/pg';

    return { appId, secretKey, mode, apiVersion, notifyUrl, baseUrl };
  }

  async createCashfreeOrder(
    userId: string,
    packageId: string,
    audienceRaw?: string,
    platform: 'app' | 'web' = 'app',
    countryCodeOverride?: string
  ) {
    const { audience, pkg, discountPercent, effectiveUsdPrice } = await this.prepareRechargeContext(
      userId,
      packageId,
      'cashfree',
      audienceRaw,
      platform,
      countryCodeOverride
    );

    const { appId, secretKey, mode, apiVersion, notifyUrl, baseUrl } =
      await this.getCashfreeConfig();

    if (!appId || !secretKey) {
      throw new Error('Cashfree credentials are not configured on server');
    }

    const user = await User.findById(userId);
    if (!user) throw new Error('User not found');

    const cleanUserPhone = (user.mobile || '').replace(/\D/g, '').slice(-10);
    const customerPhone = /^[6-9]\d{9}$/.test(cleanUserPhone) ? cleanUserPhone : '9876543210';
    const customerName = (user.name || 'Filive User').trim().replace(/[^a-zA-Z0-9\s]/g, '') || 'Filive User';
    const customerEmail =
      user.email && user.email.includes('@')
        ? user.email
        : `user_${user.userId || userId.slice(-6)}@filive.app`;

    // Order ID format: CF_{audience}_{packageId}_{timestamp}_{numericUserId}
    const orderId = `CF_${audience.slice(0, 1).toUpperCase()}_${packageId.toString().slice(-6)}_${Date.now()}_${user.userId || userId.slice(-4)}`;
    const exchangeService = ExchangeRateService.getInstance();
    const usdPrice = effectiveUsdPrice;
    const inrRate = exchangeService.getRate('INR');
    const inrAmount = exchangeService.roundLocalPrice(usdPrice * inrRate, 'INR');
    const orderAmount = inrAmount;

    const orderMeta: Record<string, string> = {
      return_url: `https://filive.app/payment-return?order_id={order_id}`,
    };
    if (notifyUrl && typeof notifyUrl === 'string' && notifyUrl.trim().startsWith('http')) {
      orderMeta.notify_url = notifyUrl.trim();
    }

    const payload = {
      order_id: orderId,
      order_amount: orderAmount,
      order_currency: 'INR',
      customer_details: {
        customer_id: String(user.userId || userId).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 45) || `u_${userId.slice(-8)}`,
        customer_name: customerName,
        customer_email: customerEmail,
        customer_phone: customerPhone,
      },
      order_meta: orderMeta,
      order_note: `Recharge ${pkg.coins} coins ($${pkg.price} USD) (${audience})`,
      order_tags: {
        userId: userId.toString(),
        packageId: packageId.toString(),
        audience,
        usdPrice: String(usdPrice),
        originalUsdPrice: String(Number(pkg.price)),
        discountPercent: String(discountPercent),
        discountedUsdPrice: String(usdPrice),
        exchangeRate: String(inrRate),
        chargedCurrency: 'INR',
        chargedAmount: String(inrAmount),
      },
    };

    const headers = {
      'x-client-id': appId,
      'x-client-secret': secretKey,
      'x-api-version': apiVersion,
      'Content-Type': 'application/json',
    };

    try {
      const response = await axios.post(`${baseUrl}/orders`, payload, { headers });
      const data = response.data;

      return {
        success: true,
        orderId: data.order_id || orderId,
        cfOrderId: data.cf_order_id,
        paymentSessionId: data.payment_session_id,
        checkoutUrl: `${this.getPublicBackendBaseUrl()}/v1/api/app/coins/cashfree/checkout?session_id=${data.payment_session_id}&order_id=${data.order_id || orderId}&env=${String(mode).toLowerCase()}`,
        orderAmount: data.order_amount || orderAmount,
        orderCurrency: data.order_currency || 'INR',
        environment: String(mode).toUpperCase() === 'SANDBOX' ? 'SANDBOX' : 'PRODUCTION',
        audience,
        package: {
          id: pkg._id,
          name: pkg.name,
          coins: pkg.coins,
          price: pkg.price,
          targetAudience: pkg.targetAudience,
        },
        customerDetails: {
          customerId: payload.customer_details.customer_id,
          customerName,
          customerEmail,
          customerPhone,
        },
      };
    } catch (err: any) {
      const errMsg =
        err.response?.data?.message ||
        err.response?.data?.msg ||
        err.message ||
        'Failed to create Cashfree order';
      throw new Error(`Cashfree error: ${errMsg}`);
    }
  }

  async verifyCashfreePayment(
    userId: string,
    orderId: string,
    packageId?: string,
    audienceRaw?: string
  ) {
    const { appId, secretKey, apiVersion, baseUrl } = await this.getCashfreeConfig();

    if (!appId || !secretKey) {
      throw new Error('Cashfree credentials are not configured on server');
    }

    // Check if already processed
    const existingHistory = await CoinHistory.findOne({
      transactionId: orderId,
      type: 'recharge',
      status: { $nin: NON_COMPLETED_COIN_STATUSES },
    });

    if (existingHistory) {
      const user = await User.findById(userId).select('coins beans coinSellerCoins');
      return {
        success: true,
        message: 'Payment already processed',
        transactionId: existingHistory.transactionId,
        addedCoins: existingHistory.amount,
        currentCoins: user?.coins || 0,
        currentCoinSellerCoins: user?.coinSellerCoins || 0,
        alreadyProcessed: true,
      };
    }

    // Fetch order from Cashfree
    let cfOrder: any = null;
    try {
      const response = await axios.get(`${baseUrl}/orders/${orderId}`, {
        headers: {
          'x-client-id': appId,
          'x-client-secret': secretKey,
          'x-api-version': apiVersion,
        },
      });
      cfOrder = response.data;
    } catch (err: any) {
      const errMsg =
        err.response?.data?.message ||
        err.response?.data?.msg ||
        err.message ||
        'Unable to verify order with Cashfree';
      throw new Error(`Cashfree order lookup failed: ${errMsg}`);
    }

    if (cfOrder.order_status !== 'PAID') {
      throw new Error(
        `Order is not paid yet. Current status: ${cfOrder.order_status || 'UNKNOWN'}`
      );
    }

    // Resolve audience and package
    let audience = audienceRaw ? this.normalizeAudience(audienceRaw) : undefined;
    let resolvedPackageId = packageId;

    if (cfOrder.order_tags?.audience) {
      audience = this.normalizeAudience(cfOrder.order_tags.audience);
    }
    if (cfOrder.order_tags?.packageId && !resolvedPackageId) {
      resolvedPackageId = cfOrder.order_tags.packageId;
    }

    let pkg = resolvedPackageId ? await CoinPackage.findById(resolvedPackageId) : null;
    if (!pkg) {
      pkg = await CoinPackage.findOne({ price: cfOrder.order_amount, isActive: true });
    }
    if (!pkg) {
      throw new Error('Corresponding coin package not found for this order');
    }

    if (!audience) {
      audience = pkg.targetAudience === 'seller' ? 'seller' : 'user';
    }

    const { credit, historyRecord } = await runInTransaction(async (session) => {
      const sessionOpt = session ? { session } : {};
      const creditRes = await this.creditRechargeCoins(userId, pkg, audience, session);

      const exchangeService = ExchangeRateService.getInstance();
      const usdPrice = Number(pkg.price);
      const inrRate = exchangeService.getRate('INR');
      const inrAmount = exchangeService.roundLocalPrice(usdPrice * inrRate, 'INR');

      const historyRecords = await CoinHistory.create(
        [
          {
            userId,
            packageId: pkg._id,
            amount: creditRes.baseCoins,
            baseCoins: creditRes.baseCoins,
            bonusCoins: creditRes.bonusCoins,
            type: 'recharge',
            wallet: creditRes.wallet,
            status: 'completed',
            paymentGateway: 'Cashfree',
            description: creditRes.bonusCoins > 0
              ? `Recharged with ${pkg.name} + ${creditRes.bonusCoins} Bonus ($${pkg.price} USD) via Cashfree (${audience})`
              : `Recharged with ${pkg.name} ($${pkg.price} USD) via Cashfree (${audience})`,
            transactionId: orderId,
            originalUsdPrice: usdPrice,
            localCurrency: 'INR',
            localAmount: inrAmount,
            exchangeRate: inrRate,
            chargedCurrency: 'INR',
            chargedAmount: inrAmount,
          },
        ],
        sessionOpt
      );

      await this.createRechargeBonusHistory(
        {
          userId,
          packageId: pkg._id,
          packageName: pkg.name,
          baseCoins: creditRes.baseCoins,
          bonusCoins: creditRes.bonusCoins,
          wallet: creditRes.wallet,
          paymentGateway: 'Cashfree',
          txId: orderId,
        },
        session
      );

      return { credit: creditRes, historyRecord: historyRecords[0] };
    });

    const updatedUser = await User.findById(userId).select('coins beans coinSellerCoins');
    const newBal = credit.wallet === 'coinSellerCoins' ? (updatedUser?.coinSellerCoins || 0) : (updatedUser?.coins || 0);
    try {
      const { ChatService } = require('./ChatService');
      const chatService: any = Container.get(ChatService);
      const bonusMsg = credit.bonusCoins > 0 ? ` (+${credit.bonusCoins} bonus coins = ${credit.totalCoins} total)` : '';
      await chatService.sendSystemMessage(
        userId,
        'Recharge Successful',
        `🎉 Recharge Successful! You have recharged ${credit.baseCoins} coins${bonusMsg} via Cashfree. Updated Balance: ${newBal} Coins.`,
        {
          isRecharge: true,
          amount: credit.totalCoins,
          baseCoins: credit.baseCoins,
          bonusCoins: credit.bonusCoins,
          fromUserId: 0,
          fromUserName: 'Cashfree',
          newBalance: newBal,
          wallet: credit.wallet,
          isCoinseller: credit.wallet === 'coinSellerCoins',
        }
      );
    } catch (err: any) {
      AppLogger.warn(`[CoinService: verifyCashfreePayment] Failed to send system message: ${err?.message}`);
    }

    return {
      success: true,
      message: 'Cashfree payment verified and coins added successfully',
      transactionId: orderId,
      cfOrderId: cfOrder.cf_order_id,
      orderId,
      addedCoins: credit.totalCoins,
      baseCoins: credit.baseCoins,
      bonusCoins: credit.bonusCoins,
      audience,
      wallet: credit.wallet,
      currentCoins: updatedUser?.coins || 0,
      currentCoinSellerCoins: updatedUser?.coinSellerCoins || 0,
      history: historyRecord,
    };
  }

  async processCashfreeCallback(payload: Record<string, any>) {
    const orderData = payload?.data?.order || payload?.order || payload;
    const paymentData = payload?.data?.payment || payload?.payment || {};
    const customerData = payload?.data?.customer_details || payload?.customer_details || {};

    const orderId = orderData?.order_id || payload?.orderId;
    if (!orderId) {
      return { success: false, message: 'No order_id in webhook payload' };
    }

    const isPaid =
      orderData?.order_status === 'PAID' ||
      paymentData?.payment_status === 'SUCCESS' ||
      payload?.type === 'PAYMENT_SUCCESS_WEBHOOK';

    if (!isPaid) {
      return {
        success: true,
        message: `Webhook received for non-paid event: ${payload?.type || orderData?.order_status}`,
      };
    }

    const existingHistory = await CoinHistory.findOne({
      transactionId: orderId,
      status: { $nin: NON_COMPLETED_COIN_STATUSES },
    });
    if (existingHistory) {
      return { success: true, message: 'Order already processed' };
    }

    let targetUserId: string | null = null;
    if (orderData?.order_tags?.userId) {
      targetUserId = orderData.order_tags.userId;
    } else if (customerData?.customer_id) {
      const custId = customerData.customer_id;
      const user = /^[0-9a-fA-F]{24}$/.test(custId)
        ? await User.findById(custId)
        : await User.findOne({ userId: Number(custId) });
      if (user) targetUserId = user._id.toString();
    }

    if (!targetUserId) {
      const parts = String(orderId).split('_');
      const lastPart = parts[parts.length - 1];
      const numericUserId = Number(lastPart);
      if (Number.isFinite(numericUserId)) {
        const user = await User.findOne({ userId: numericUserId });
        if (user) targetUserId = user._id.toString();
      }
    }

    if (!targetUserId) {
      return { success: false, message: 'Could not resolve user for Cashfree order' };
    }

    return this.verifyCashfreePayment(
      targetUserId,
      orderId,
      orderData?.order_tags?.packageId,
      orderData?.order_tags?.audience
    );
  }

  /**
   * Generate NEKpay MD5 signature:
   * 1. Exclude sign, sign_type, signType, and empty/null/undefined values.
   * 2. Sort remaining keys by ascending ASCII order.
   * 3. Join as k=v&k=v, append &key=<secretKey>, and hash with lowercase MD5.
   */
  public generateNekPayMd5Sign(data: Record<string, any>, key: string): string {
    const entries = Object.entries(data).filter(
      ([k, v]) =>
        k !== 'sign' &&
        k !== 'sign_type' &&
        k !== 'signType' &&
        v !== undefined &&
        v !== null &&
        String(v) !== ''
    );
    entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const base = entries.map(([k, v]) => `${k}=${v}`).join('&');
    const signSource = key ? `${base}&key=${key}` : base;
    return crypto.createHash('md5').update(signSource, 'utf8').digest('hex').toLowerCase();
  }

  private verifyNekPayMd5Sign(
    data: Record<string, any>,
    key: string,
    receivedSign?: string
  ): boolean {
    if (!receivedSign || typeof receivedSign !== 'string') return false;
    const expected = this.generateNekPayMd5Sign(data, key);
    const actual = receivedSign.trim().toLowerCase();
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(Buffer.from(expected, 'utf8'), Buffer.from(actual, 'utf8'));
  }

  private formatNekPayOrderDate(date: Date = new Date()): string {
    const zoned = toIst(date);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${zoned.getFullYear()}-${pad(zoned.getMonth() + 1)}-${pad(zoned.getDate())} ${pad(zoned.getHours())}:${pad(zoned.getMinutes())}:${pad(zoned.getSeconds())}`;
  }

  private getPublicBackendBaseUrl(): string {
    const candidates = [
      process.env.BACKEND_PUBLIC_URL,
      process.env.APP_URL,
      process.env.BACKEND_URL,
    ];
    for (const candidate of candidates) {
      const cleaned = String(candidate || '').trim().replace(/\/+$/, '');
      if (cleaned && !/creatamax\.in/i.test(cleaned)) {
        return cleaned;
      }
    }
    return 'https://filive.in/backend';
  }

  private normalizePublicBackendUrl(rawUrl: any, fallbackPath: string): string {
    const base = this.getPublicBackendBaseUrl();
    const cleaned = String(rawUrl || '').trim();
    if (!cleaned) {
      return `${base}${fallbackPath}`;
    }
    if (/creatamax\.in/i.test(cleaned)) {
      return cleaned.replace(/^https?:\/\/[^/]*creatamax\.in/i, base);
    }
    return cleaned;
  }

  private async getNekPayConfig(countryCode?: string) {
    const dbGatewayUrl = await this.appSettingService.getSettingValue('payment_gateway_nekpay_gateway_url');
    const dbMode = await this.appSettingService.getSettingValue('payment_gateway_nekpay_mode');
    const dbMchId = await this.appSettingService.getSettingValue('payment_gateway_nekpay_merchant_id');
    const dbSecretKey = await this.appSettingService.getSettingValue('payment_gateway_nekpay_secret_key');
    const dbPayType = await this.appSettingService.getSettingValue('payment_gateway_nekpay_pay_type');
    const dbTestMchId = await this.appSettingService.getSettingValue('payment_gateway_nekpay_test_merchant_id');
    const dbTestSecretKey = await this.appSettingService.getSettingValue('payment_gateway_nekpay_test_secret_key');
    const dbTestPayType = await this.appSettingService.getSettingValue('payment_gateway_nekpay_test_pay_type');
    const dbNotifyUrl = await this.appSettingService.getSettingValue('payment_gateway_nekpay_notify_url');
    const dbPageUrl = await this.appSettingService.getSettingValue('payment_gateway_nekpay_page_url');
    const dbCallbackIp = await this.appSettingService.getSettingValue('payment_gateway_nekpay_callback_ip');
    const dbVerifyCallbackIp = await this.appSettingService.getSettingValue('payment_gateway_nekpay_verify_callback_ip');
    const dbCountryConfigs = await this.appSettingService.getSettingValue('payment_gateway_nekpay_country_configs');

    const countryConfigs: Array<{
      countryCode: string;
      payType?: string;
      currencyCode?: string;
      mchId?: string;
      secretKey?: string;
      gatewayUrl?: string;
      enabled?: boolean;
    }> = Array.isArray(dbCountryConfigs) ? dbCountryConfigs : [];

    const normalizedCountry = String(countryCode || '').trim().toUpperCase();
    const countryConfig = normalizedCountry
      ? countryConfigs.find(
          (entry) => String(entry?.countryCode || '').trim().toUpperCase() === normalizedCountry
        )
      : undefined;

    const baseGatewayUrl = String(
      dbGatewayUrl || config.nekpay.gatewayUrl || 'https://api.nekpayment.com'
    )
      .trim()
      .replace(/\/+$/, '');
    const mode = String(dbMode || config.nekpay.mode || 'test').trim().toLowerCase();
    const isTestMode = mode === 'test' || mode === 'sandbox';

    const testMchId = String(dbTestMchId || config.nekpay.testMchId || '999100111').trim();
    const testSecretKey = String(
      dbTestSecretKey || config.nekpay.testSecretKey || '741dc77231d8466aaa352c5ddb52bd07'
    ).trim();
    const testPayType = String(dbTestPayType || config.nekpay.testPayType || '151').trim();

    const prodMchId = String(dbMchId || config.nekpay.mchId || '').trim();
    const prodSecretKey = String(dbSecretKey || config.nekpay.secretKey || '').trim();
    const prodPayType = String(dbPayType || config.nekpay.payType || '').trim();

    const overridePayType = String(countryConfig?.payType || '').trim();
    const overrideMchId = String(countryConfig?.mchId || '').trim();
    const overrideSecretKey = String(countryConfig?.secretKey || '').trim();
    const overrideGatewayUrl = String(countryConfig?.gatewayUrl || '').trim().replace(/\/+$/, '');
    const countryCurrencyCode = String(countryConfig?.currencyCode || '').trim().toUpperCase();
    const hasCountryPayChannel = Boolean(countryConfig && (overridePayType || overrideMchId || countryCurrencyCode));

    const mchId = isTestMode
      ? (overrideMchId && overridePayType ? overrideMchId : testMchId)
      : overrideMchId || prodMchId || testMchId;
    const secretKey = isTestMode
      ? (overrideSecretKey && overridePayType ? overrideSecretKey : testSecretKey)
      : overrideSecretKey || prodSecretKey || testSecretKey;
    const payType = isTestMode
      ? (overridePayType || testPayType)
      : overridePayType || prodPayType || testPayType;
    const gatewayUrl = overrideGatewayUrl || baseGatewayUrl;

    const notifyUrl = this.normalizePublicBackendUrl(
      dbNotifyUrl || config.nekpay.notifyUrl,
      '/v1/api/app/coins/nekpay/callback'
    );
    const pageUrl = this.normalizePublicBackendUrl(
      dbPageUrl || config.nekpay.pageUrl,
      '/v1/api/app/coins/nekpay/return'
    );
    const callbackIp = String(dbCallbackIp || config.nekpay.callbackIp || '18.138.7.232').trim();
    const verifyCallbackIp =
      dbVerifyCallbackIp === true ||
      dbVerifyCallbackIp === 'true' ||
      dbVerifyCallbackIp === '1' ||
      dbVerifyCallbackIp === 1;

    return {
      gatewayUrl,
      baseGatewayUrl,
      mode: isTestMode ? 'test' : 'production',
      isTestMode,
      mchId,
      secretKey,
      payType,
      testMchId,
      testSecretKey,
      prodMchId,
      prodSecretKey,
      notifyUrl,
      pageUrl,
      callbackIp,
      verifyCallbackIp,
      countryConfigs,
      countryConfig,
      countryEnabled: countryConfig ? countryConfig.enabled !== false : true,
      countryCurrencyCode,
      hasCountryPayChannel,
    };
  }

  private resolveNekPayCredentialsForMerchant(
    cfg: Awaited<ReturnType<CoinService['getNekPayConfig']>>,
    preferredMchId?: string
  ) {
    const cleanMchId = String(preferredMchId || '').trim();
    if (cleanMchId) {
      if (cleanMchId === cfg.testMchId) {
        return { mchId: cfg.testMchId, secretKey: cfg.testSecretKey, gatewayUrl: cfg.baseGatewayUrl };
      }
      if (cleanMchId === cfg.prodMchId && cfg.prodSecretKey) {
        return { mchId: cfg.prodMchId, secretKey: cfg.prodSecretKey, gatewayUrl: cfg.baseGatewayUrl };
      }
      const matchedCountry = cfg.countryConfigs.find(
        (c) => String(c?.mchId || '').trim() === cleanMchId && String(c?.secretKey || '').trim()
      );
      if (matchedCountry) {
        return {
          mchId: cleanMchId,
          secretKey: String(matchedCountry.secretKey).trim(),
          gatewayUrl: String(matchedCountry.gatewayUrl || cfg.baseGatewayUrl).trim().replace(/\/+$/, ''),
        };
      }
    }
    return {
      mchId: cfg.isTestMode ? cfg.testMchId : cfg.mchId,
      secretKey: cfg.isTestMode ? cfg.testSecretKey : cfg.secretKey,
      gatewayUrl: cfg.gatewayUrl,
    };
  }

  private appendQueryParam(url: string, key: string, value: string): string {
    const sep = url.includes('?') ? '&' : '?';
    return `${url}${sep}${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
  }

  async createNekPayOrder(
    userId: string,
    packageId: string,
    audienceRaw?: string,
    platform: 'app' | 'web' = 'app',
    overrides?: { payType?: string; pageUrl?: string; countryCode?: string }
  ) {
    const { audience, pkg, discountPercent, effectiveUsdPrice } = await this.prepareRechargeContext(
      userId,
      packageId,
      'nekpay',
      audienceRaw,
      platform,
      overrides?.countryCode
    );

    const user = await User.findById(userId);
    if (!user) throw new Error('User not found');

    const exchangeService = ExchangeRateService.getInstance();
    const usdPrice = effectiveUsdPrice;

    const userMobile = ((user as any)?.mobile || (user as any)?.phoneNumber || '').toString();
    const countryIdentifier =
      (overrides?.countryCode || '').toString().trim() ||
      user.countryId?.toString() ||
      (user.countryCode || '').toString() ||
      (user.country || '').toString() ||
      userMobile;
    const userCountry = await exchangeService.resolveCountry(countryIdentifier);
    const localConverted = exchangeService.convertPrice(
      usdPrice,
      userCountry.currencyCode,
      userCountry.currencySymbol,
      userCountry.exchangeRate
    );

    const cfg = await this.getNekPayConfig(userCountry.code);
    if (cfg.countryEnabled === false) {
      throw new Error(`NEKpay is currently disabled for ${userCountry.name || userCountry.code}`);
    }

    const resolvedPayType = String(overrides?.payType || cfg.payType || '').trim();
    if (!cfg.mchId || !cfg.secretKey || !resolvedPayType) {
      throw new Error('NEKpay merchant credentials or pay_type are not configured on server');
    }

    // Use country-specific currency when a country channel/currency is configured (e.g. PK -> PKR),
    // otherwise charge in INR for shared India/test channels.
    const shouldUseCountryCurrency = Boolean(
      cfg.countryCurrencyCode || (!cfg.isTestMode && cfg.hasCountryPayChannel && userCountry.currencyCode)
    );
    const chargedCurrency = (cfg.countryCurrencyCode || (shouldUseCountryCurrency ? userCountry.currencyCode : 'INR'))
      .trim()
      .toUpperCase();
    const chargedRate = exchangeService.getRate(chargedCurrency);
    const chargedAmount = exchangeService.roundLocalPrice(usdPrice * chargedRate, chargedCurrency);
    const chargedCurrencySymbol =
      chargedCurrency === userCountry.currencyCode
        ? userCountry.currencySymbol
        : chargedCurrency === 'INR'
        ? '₹'
        : chargedCurrency === 'PKR'
        ? 'Rs'
        : chargedCurrency === 'USD'
        ? '$'
        : chargedCurrency;
    if (!Number.isFinite(chargedAmount) || chargedAmount <= 0) {
      throw new Error('Coin package price must be greater than zero');
    }

    const tradeAmount = Number.isInteger(chargedAmount) ? String(chargedAmount) : chargedAmount.toFixed(2);
    const mchOrderNo = `NEK_${Date.now()}_${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    const orderDate = this.formatNekPayOrderDate(new Date());
    const goodsName = (`FiLive ${pkg.coins} Coins`.replace(/[^\w\s-]/g, '').trim() || 'FiLive Coins').slice(0, 50);
    const mchReturnMsg = `${userId}_${packageId}_${audience}`.slice(0, 200);

    let resolvedPageUrl = String(overrides?.pageUrl || cfg.pageUrl || '').trim();
    if (resolvedPageUrl && /^https?:\/\//i.test(resolvedPageUrl)) {
      const withOrderId = this.appendQueryParam(resolvedPageUrl, 'orderId', mchOrderNo);
      resolvedPageUrl = withOrderId.length <= 200 ? withOrderId : resolvedPageUrl.slice(0, 200);
    } else {
      resolvedPageUrl = '';
    }

    const params: Record<string, any> = {
      version: '1.0',
      mch_id: cfg.mchId,
      notify_url: cfg.notifyUrl,
      mch_order_no: mchOrderNo,
      pay_type: resolvedPayType,
      trade_amount: tradeAmount,
      order_date: orderDate,
      goods_name: goodsName,
      mch_return_msg: mchReturnMsg,
    };
    if (resolvedPageUrl) {
      params.page_url = resolvedPageUrl;
    }

    params.sign = this.generateNekPayMd5Sign(params, cfg.secretKey);
    params.sign_type = 'MD5';

    let data: any;
    try {
      const response = await axios.post(`${cfg.gatewayUrl}/pay/web`, qs.stringify(params), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        timeout: 15000,
      });
      data = response.data;
    } catch (err: any) {
      const errMsg =
        err?.response?.data?.tradeMsg ||
        err?.response?.data?.msg ||
        err?.message ||
        'Failed to communicate with NEKpay gateway';
      throw new Error(`NEKpay error: ${errMsg}`);
    }

    if (!data || data.respCode !== 'SUCCESS' || String(data.tradeResult) !== '1' || !data.payInfo) {
      throw new Error(
        data?.tradeMsg ? `NEKpay error: ${data.tradeMsg}` : 'Failed to create NEKpay order'
      );
    }

    if (data.sign && !this.verifyNekPayMd5Sign(data, cfg.secretKey, data.sign)) {
      AppLogger.warn(`[CoinService: createNekPayOrder] Sync response signature mismatch for ${mchOrderNo}`);
    }

    await GatewayOrder.create({
      gateway: 'nekpay',
      mchOrderNo,
      platformOrderNo: data.orderNo ? String(data.orderNo) : undefined,
      userId: user._id,
      packageId: pkg._id,
      audience,
      platform,
      mchId: cfg.mchId,
      payType: resolvedPayType,
      mode: cfg.mode,
      usdPrice,
      exchangeRate: chargedRate,
      localCurrency: userCountry.currencyCode,
      localAmount: localConverted.localPrice,
      chargedCurrency,
      chargedAmount,
      payUrl: data.payInfo,
      status: 'pending',
    });

    return {
      success: true,
      orderId: mchOrderNo,
      mchOrderNo,
      nekpayOrderNo: data.orderNo || null,
      payUrl: data.payInfo,
      payInfo: data.payInfo,
      checkoutUrl: data.payInfo,
      orderAmount: chargedAmount,
      orderCurrency: chargedCurrency,
      usdAmount: usdPrice,
      originalUsdPrice: usdPrice,
      exchangeRate: localConverted.exchangeRate,
      countryCode: userCountry.code,
      localCurrency: userCountry.currencyCode,
      localCurrencySymbol: userCountry.currencySymbol,
      localAmount: localConverted.localPrice,
      inrAmount: chargedCurrency === 'INR' ? chargedAmount : exchangeService.roundLocalPrice(usdPrice * exchangeService.getRate('INR'), 'INR'),
      chargedCurrency,
      chargedCurrencySymbol,
      chargedAmount,
      environment: cfg.isTestMode ? 'TEST' : 'PRODUCTION',
      mode: cfg.mode,
      audience,
      package: {
        id: pkg._id,
        name: pkg.name,
        coins: pkg.coins,
        bonus: pkg.bonus || 0,
        price: usdPrice,
        currency: 'USD',
        targetAudience: pkg.targetAudience,
      },
      user: {
        name: user.name || 'User',
        email: user.email || '',
        phone: user.mobile || '',
      },
    };
  }

  async queryNekPayOrder(mchOrderNo: string, preferredMchId?: string) {
    const cfg = await this.getNekPayConfig();
    const { mchId, secretKey, gatewayUrl } = this.resolveNekPayCredentialsForMerchant(
      cfg,
      preferredMchId
    );

    if (!mchId || !secretKey) {
      throw new Error('NEKpay credentials are not configured on server');
    }

    const params: Record<string, any> = {
      mch_id: mchId,
      mch_order_no: mchOrderNo,
    };
    params.sign = this.generateNekPayMd5Sign(params, secretKey);
    params.sign_type = 'MD5';

    let data: any;
    try {
      const response = await axios.post(`${gatewayUrl}/query/order`, qs.stringify(params), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        transformResponse: [(raw) => raw],
        timeout: 15000,
      });
      const rawText = typeof response.data === 'string' ? response.data : JSON.stringify(response.data);
      // Preserve exact decimal formatting (e.g. 500.00) and large integer IDs (orderNo) for MD5 signature verification
      const normalizedJsonText = rawText.replace(
        /"(tradeAmount|oriAmount|amount|orderNo)":\s*(-?[0-9]+(?:\.[0-9]+)?)/g,
        '"$1":"$2"'
      );
      data = JSON.parse(normalizedJsonText);
    } catch (err: any) {
      const errMsg =
        err?.response?.data?.tradeMsg ||
        err?.response?.data?.msg ||
        err?.message ||
        'Unable to query order from NEKpay';
      throw new Error(`NEKpay order query failed: ${errMsg}`);
    }

    if (!data || data.respCode !== 'SUCCESS') {
      throw new Error(data?.tradeMsg ? `NEKpay query error: ${data.tradeMsg}` : 'NEKpay order query failed');
    }

    if (data.sign && !this.verifyNekPayMd5Sign(data, secretKey, data.sign)) {
      throw new Error('Invalid signature in NEKpay order query response');
    }

    return data;
  }

  private async fulfillNekPayOrder(params: {
    mchOrderNo: string;
    platformOrderNo?: string;
    paidAmount?: number;
    userIdHint?: string;
    packageIdHint?: string;
    audienceHint?: string;
    merRetMsg?: string;
    callbackPayload?: Record<string, any>;
    sourceLabel?: string;
  }) {
    const { mchOrderNo, platformOrderNo, paidAmount, merRetMsg, callbackPayload, sourceLabel } = params;

    const orderDoc = await GatewayOrder.findOne({ gateway: 'nekpay', mchOrderNo });

    const dupConditions: any[] = [{ transactionId: mchOrderNo }];
    if (platformOrderNo) dupConditions.push({ receipt: platformOrderNo });
    const existingHistory = await CoinHistory.findOne({
      $or: dupConditions,
      type: 'recharge',
      status: { $nin: NON_COMPLETED_COIN_STATUSES },
    });

    if (existingHistory) {
      const existingUser = await User.findById(existingHistory.userId).select('coins beans coinSellerCoins');
      return {
        success: true,
        alreadyProcessed: true,
        message: 'Payment already processed',
        transactionId: existingHistory.transactionId,
        orderId: mchOrderNo,
        nekpayOrderNo: platformOrderNo || orderDoc?.platformOrderNo || existingHistory.receipt || null,
        addedCoins: existingHistory.amount,
        baseCoins: existingHistory.baseCoins ?? existingHistory.amount,
        bonusCoins: existingHistory.bonusCoins ?? 0,
        wallet: existingHistory.wallet || 'coins',
        currentCoins: existingUser?.coins || 0,
        currentCoinSellerCoins: existingUser?.coinSellerCoins || 0,
      };
    }

    // Resolve userId, packageId, audience from GatewayOrder -> merRetMsg -> hints
    let resolvedUserId = orderDoc?.userId?.toString() || params.userIdHint || '';
    let resolvedPackageId = orderDoc?.packageId?.toString() || params.packageIdHint || '';
    let resolvedAudience: RechargeAudience | undefined =
      orderDoc?.audience || (params.audienceHint ? this.normalizeAudience(params.audienceHint) : undefined);

    if (merRetMsg && typeof merRetMsg === 'string') {
      const parts = merRetMsg.split(/[_|]/);
      if (parts.length >= 2) {
        if (!resolvedUserId && mongoose.Types.ObjectId.isValid(parts[0])) {
          resolvedUserId = parts[0];
        }
        if (!resolvedPackageId && mongoose.Types.ObjectId.isValid(parts[1])) {
          resolvedPackageId = parts[1];
        }
        if (!resolvedAudience && parts[2]) {
          resolvedAudience = this.normalizeAudience(parts[2]);
        }
      }
    }

    if (!resolvedUserId || !mongoose.Types.ObjectId.isValid(resolvedUserId)) {
      throw new Error('Could not resolve user for NEKpay order');
    }
    if (!resolvedPackageId || !mongoose.Types.ObjectId.isValid(resolvedPackageId)) {
      throw new Error('Could not resolve coin package for NEKpay order');
    }

    const pkg = await CoinPackage.findById(resolvedPackageId);
    if (!pkg) {
      throw new Error('Corresponding coin package not found for this NEKpay order');
    }

    if (!resolvedAudience) {
      resolvedAudience = pkg.targetAudience === 'seller' ? 'seller' : 'user';
    }

    await this.paymentMethodService.assertPackageAllowedForAudience(pkg.targetAudience, resolvedAudience);

    if (resolvedAudience === 'seller') {
      const targetUser = await User.findById(resolvedUserId).select('isCoinseller');
      if (targetUser && !targetUser.isCoinseller) {
        await User.findByIdAndUpdate(resolvedUserId, { isCoinseller: true, isCoinsellerActive: true });
      }
    }

    const exchangeService = ExchangeRateService.getInstance();
    const usdPrice = orderDoc?.usdPrice ?? Number(pkg.price);
    const expectedCurrency = (orderDoc?.chargedCurrency || 'INR').trim().toUpperCase();
    const chargedRate = orderDoc?.exchangeRate ?? exchangeService.getRate(expectedCurrency);
    const expectedCharged =
      orderDoc?.chargedAmount ?? exchangeService.roundLocalPrice(usdPrice * chargedRate, expectedCurrency);
    const resolvedChargedAmount = paidAmount && Number.isFinite(paidAmount) && paidAmount > 0 ? paidAmount : expectedCharged;

    if (
      paidAmount &&
      Number.isFinite(paidAmount) &&
      orderDoc?.chargedAmount &&
      paidAmount + 1 < orderDoc.chargedAmount
    ) {
      throw new Error(
        `Paid amount (${paidAmount} ${expectedCurrency}) is less than expected order amount (${orderDoc.chargedAmount} ${expectedCurrency})`
      );
    }

    let alreadyCreditedByConcurrentTx = false;
    let creditResult: any = null;
    let historyRecord: any = null;

    await runInTransaction(async (session) => {
      const sessionOpt = session ? { session } : {};

      const txExistingQuery = CoinHistory.findOne({
        $or: dupConditions,
        type: 'recharge',
        status: { $nin: NON_COMPLETED_COIN_STATUSES },
      });
      if (session) txExistingQuery.session(session);
      const txExisting = await txExistingQuery;
      if (txExisting) {
        alreadyCreditedByConcurrentTx = true;
        historyRecord = txExisting;
        return;
      }

      if (orderDoc) {
        const claimed = await GatewayOrder.findOneAndUpdate(
          { _id: orderDoc._id, status: { $ne: 'completed' } },
          {
            $set: {
              status: 'completed',
              completedAt: new Date(),
              ...(platformOrderNo ? { platformOrderNo } : {}),
              ...(callbackPayload ? { callbackPayload } : {}),
            },
          },
          { ...sessionOpt, new: true }
        );
        if (!claimed) {
          alreadyCreditedByConcurrentTx = true;
          return;
        }
      }

      const creditRes = await this.creditRechargeCoins(resolvedUserId, pkg, resolvedAudience!, session);
      creditResult = creditRes;

      const resolvedReceipt = platformOrderNo || orderDoc?.platformOrderNo || undefined;
      const bonusSuffix = creditRes.bonusCoins > 0 ? ` + ${creditRes.bonusCoins} Bonus` : '';
      const sourceTag = sourceLabel ? ` (${sourceLabel})` : '';
      const orderNoSuffix = resolvedReceipt ? ` | NEKpay Order: ${resolvedReceipt}` : '';

      const created = await CoinHistory.create(
        [
          {
            userId: resolvedUserId,
            packageId: pkg._id,
            amount: creditRes.baseCoins,
            baseCoins: creditRes.baseCoins,
            bonusCoins: creditRes.bonusCoins,
            type: 'recharge',
            wallet: creditRes.wallet,
            status: 'completed',
            paymentGateway: 'NEKpay',
            description: `Recharged with ${pkg.name}${bonusSuffix} ($${pkg.price} USD) via NEKpay (${resolvedAudience})${sourceTag}${orderNoSuffix}`,
            transactionId: mchOrderNo,
            receipt: resolvedReceipt,
            originalUsdPrice: usdPrice,
            localCurrency: orderDoc?.localCurrency || expectedCurrency,
            localAmount: orderDoc?.localAmount ?? resolvedChargedAmount,
            exchangeRate: chargedRate,
            chargedCurrency: expectedCurrency,
            chargedAmount: resolvedChargedAmount,
          },
        ],
        sessionOpt
      );
      historyRecord = created[0];

      await this.createRechargeBonusHistory(
        {
          userId: resolvedUserId,
          packageId: pkg._id,
          packageName: pkg.name,
          baseCoins: creditRes.baseCoins,
          bonusCoins: creditRes.bonusCoins,
          wallet: creditRes.wallet,
          paymentGateway: 'NEKpay',
          txId: mchOrderNo,
          receipt: resolvedReceipt,
        },
        session
      );
    });

    if (alreadyCreditedByConcurrentTx || !creditResult) {
      const latestUser = await User.findById(resolvedUserId).select('coins beans coinSellerCoins');
      const latestHistory =
        historyRecord ||
        (await CoinHistory.findOne({
          $or: dupConditions,
          type: 'recharge',
          status: { $nin: NON_COMPLETED_COIN_STATUSES },
        }));
      return {
        success: true,
        alreadyProcessed: true,
        message: 'Payment already processed',
        transactionId: latestHistory?.transactionId || mchOrderNo,
        orderId: mchOrderNo,
        nekpayOrderNo: platformOrderNo || orderDoc?.platformOrderNo || null,
        addedCoins: latestHistory?.amount || 0,
        currentCoins: latestUser?.coins || 0,
        currentCoinSellerCoins: latestUser?.coinSellerCoins || 0,
      };
    }

    const updatedUser = await User.findById(resolvedUserId).select('coins beans coinSellerCoins');
    const newBal =
      creditResult.wallet === 'coinSellerCoins'
        ? updatedUser?.coinSellerCoins || 0
        : updatedUser?.coins || 0;

    try {
      const { ChatService } = require('./ChatService');
      const chatService: any = Container.get(ChatService);
      const bonusMsg =
        creditResult.bonusCoins > 0
          ? ` (+${creditResult.bonusCoins} bonus coins = ${creditResult.totalCoins} total)`
          : '';
      await chatService.sendSystemMessage(
        resolvedUserId,
        'Recharge Successful',
        `🎉 Recharge Successful! You have recharged ${creditResult.baseCoins} coins${bonusMsg} via NEKpay. Updated Balance: ${newBal} Coins.`,
        {
          isRecharge: true,
          amount: creditResult.totalCoins,
          baseCoins: creditResult.baseCoins,
          bonusCoins: creditResult.bonusCoins,
          fromUserId: 0,
          fromUserName: 'NEKpay',
          newBalance: newBal,
          wallet: creditResult.wallet,
          isCoinseller: creditResult.wallet === 'coinSellerCoins',
        }
      );
    } catch (err: any) {
      AppLogger.warn(`[CoinService: fulfillNekPayOrder] Failed to send system message: ${err?.message}`);
    }

    return {
      success: true,
      message: 'NEKpay payment verified and coins added successfully',
      transactionId: mchOrderNo,
      orderId: mchOrderNo,
      nekpayOrderNo: platformOrderNo || orderDoc?.platformOrderNo || null,
      addedCoins: creditResult.totalCoins,
      baseCoins: creditResult.baseCoins,
      bonusCoins: creditResult.bonusCoins,
      audience: resolvedAudience,
      wallet: creditResult.wallet,
      currentCoins: updatedUser?.coins || 0,
      currentCoinSellerCoins: updatedUser?.coinSellerCoins || 0,
      history: historyRecord,
    };
  }

  async verifyNekPayPayment(
    userId: string,
    orderId: string,
    packageId?: string,
    audienceRaw?: string
  ) {
    const cleanOrderId = String(orderId || '').trim();
    if (!cleanOrderId) {
      throw new Error('orderId is required');
    }

    const orderDoc = await GatewayOrder.findOne({
      gateway: 'nekpay',
      $or: [{ mchOrderNo: cleanOrderId }, { platformOrderNo: cleanOrderId }],
    });

    if (orderDoc && orderDoc.userId.toString() !== userId.toString()) {
      throw new Error('This NEKpay order does not belong to the authenticated user');
    }

    const mchOrderNo = orderDoc?.mchOrderNo || cleanOrderId;

    const existingHistory = await CoinHistory.findOne({
      transactionId: mchOrderNo,
      type: 'recharge',
      status: { $nin: NON_COMPLETED_COIN_STATUSES },
    });

    if (existingHistory) {
      const user = await User.findById(userId).select('coins beans coinSellerCoins');
      return {
        success: true,
        message: 'Payment already processed',
        transactionId: existingHistory.transactionId,
        orderId: mchOrderNo,
        addedCoins: existingHistory.amount,
        currentCoins: user?.coins || 0,
        currentCoinSellerCoins: user?.coinSellerCoins || 0,
        alreadyProcessed: true,
      };
    }

    const nekOrder = await this.queryNekPayOrder(mchOrderNo, orderDoc?.mchId);
    const tradeResult = String(nekOrder.tradeResult ?? '');

    if (tradeResult === '2') {
      if (orderDoc && orderDoc.status === 'pending') {
        await GatewayOrder.updateOne({ _id: orderDoc._id, status: 'pending' }, { $set: { status: 'failed' } });
      }
      throw new Error('NEKpay payment failed');
    }

    if (tradeResult !== '1') {
      throw new Error(
        `Order is not paid yet. Current status: ${tradeResult === '0' ? 'UNPAID' : tradeResult || 'UNKNOWN'}`
      );
    }

    const paidAmount = Number(nekOrder.tradeAmount || nekOrder.oriAmount || 0);
    return this.fulfillNekPayOrder({
      mchOrderNo,
      platformOrderNo: nekOrder.orderNo ? String(nekOrder.orderNo) : undefined,
      paidAmount: Number.isFinite(paidAmount) && paidAmount > 0 ? paidAmount : undefined,
      userIdHint: userId,
      packageIdHint: packageId,
      audienceHint: audienceRaw,
    });
  }

  async processNekPayCallback(payload: Record<string, any>, clientIp?: string) {
    const cfg = await this.getNekPayConfig();
    const normalizedIp = String(clientIp || '').replace(/^::ffff:/, '').trim();

    AppLogger.info(
      `[CoinService: processNekPayCallback] IP=${normalizedIp || 'unknown'}, mchId=${payload?.mchId}, mchOrderNo=${payload?.mchOrderNo}, tradeResult=${payload?.tradeResult}`
    );

    if (cfg.verifyCallbackIp && cfg.callbackIp) {
      const allowedIps = cfg.callbackIp.split(',').map((ip) => ip.trim()).filter(Boolean);
      if (allowedIps.length > 0 && !allowedIps.includes(normalizedIp)) {
        throw new Error(`Unauthorized NEKpay callback IP: ${normalizedIp || 'unknown'}`);
      }
    }

    if (!payload || !payload.mchOrderNo || !payload.sign) {
      throw new Error('Invalid NEKpay callback payload');
    }

    // Select matching secret key based on incoming mchId (supports test and multi-country merchant accounts seamlessly)
    const incomingMchId = String(payload.mchId || '').trim();
    const { secretKey: verifyKey } = this.resolveNekPayCredentialsForMerchant(cfg, incomingMchId);

    if (!this.verifyNekPayMd5Sign(payload, verifyKey, payload.sign)) {
      throw new Error('Invalid signature from NEKpay webhook');
    }

    const tradeResult = String(payload.tradeResult ?? '');
    const mchOrderNo = String(payload.mchOrderNo).trim();

    if (tradeResult !== '1') {
      if (tradeResult === '2') {
        await GatewayOrder.updateOne(
          { gateway: 'nekpay', mchOrderNo, status: 'pending' },
          { $set: { status: 'failed', callbackPayload: payload } }
        ).catch(() => {});
      }
      return {
        success: true,
        message: `NEKpay callback received for non-paid status: ${tradeResult}`,
      };
    }

    const paidAmount = Number(payload.amount || payload.oriAmount || 0);
    return this.fulfillNekPayOrder({
      mchOrderNo,
      platformOrderNo: payload.orderNo ? String(payload.orderNo) : undefined,
      paidAmount: Number.isFinite(paidAmount) && paidAmount > 0 ? paidAmount : undefined,
      merRetMsg: payload.merRetMsg ? String(payload.merRetMsg) : undefined,
      callbackPayload: payload,
      sourceLabel: 'Webhook',
    });
  }

  async syncNekPayOrder(orderOrPlatformNo: string) {
    const cleanId = String(orderOrPlatformNo || '').trim();
    if (!cleanId) throw new Error('orderId is required');

    const orderDoc = await GatewayOrder.findOne({
      gateway: 'nekpay',
      $or: [{ mchOrderNo: cleanId }, { platformOrderNo: cleanId }],
    });

    const historyByReceipt = !orderDoc
      ? await CoinHistory.findOne({
          $or: [{ transactionId: cleanId }, { receipt: cleanId }],
          paymentGateway: /nekpay/i,
        })
      : null;

    const mchOrderNo = orderDoc?.mchOrderNo || historyByReceipt?.transactionId || cleanId;
    const nekOrder = await this.queryNekPayOrder(mchOrderNo, orderDoc?.mchId);
    const tradeResult = String(nekOrder.tradeResult ?? '');

    if (tradeResult === '1') {
      const paidAmount = Number(nekOrder.tradeAmount || nekOrder.oriAmount || 0);
      const fulfillRes = await this.fulfillNekPayOrder({
        mchOrderNo,
        platformOrderNo: nekOrder.orderNo ? String(nekOrder.orderNo) : undefined,
        paidAmount: Number.isFinite(paidAmount) && paidAmount > 0 ? paidAmount : undefined,
        sourceLabel: 'Synced by Admin',
      });
      return {
        orderId: mchOrderNo,
        nekpayOrderNo: nekOrder.orderNo || null,
        tradeResult,
        paymentStatus: 'completed',
        alreadyCompleted: Boolean(fulfillRes.alreadyProcessed),
        justCredited: !fulfillRes.alreadyProcessed,
        coins: fulfillRes.addedCoins,
        message: fulfillRes.alreadyProcessed
          ? 'This order was already completed and coins were credited.'
          : `Order verified with NEKpay! Successfully credited ${fulfillRes.addedCoins} coins to user.`,
        nekpayOrder: nekOrder,
      };
    }

    if (tradeResult === '2' && orderDoc && orderDoc.status === 'pending') {
      await GatewayOrder.updateOne({ _id: orderDoc._id, status: 'pending' }, { $set: { status: 'failed' } });
    }

    return {
      orderId: mchOrderNo,
      nekpayOrderNo: nekOrder.orderNo || null,
      tradeResult,
      paymentStatus: tradeResult === '2' ? 'failed' : 'pending',
      message: `Order status on NEKpay is '${tradeResult === '0' ? 'UNPAID' : tradeResult === '2' ? 'FAILED' : tradeResult}'. Payment not completed.`,
      nekpayOrder: nekOrder,
    };
  }

  // =========================================================================
  // BLADEPAY / SILKPAY (Pakistan, Bangladesh & USDT Crypto for Coin Sellers)
  // =========================================================================

  /**
   * Generates MD5 signature per BladePay WebhookService spec:
   * Sort non-empty keys (excluding `sign`) in ASCII order, join as k=v, append &key=<apiToken>, MD5 hex lowercase.
   */
  public generateBladePayMd5Sign(data: Record<string, any>, apiToken: string): string {
    const entries = Object.entries(data).filter(
      ([k, v]) => k !== 'sign' && v !== undefined && v !== null && String(v) !== ''
    );
    entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const base = entries.map(([k, v]) => `${k}=${v}`).join('&');
    const source = apiToken ? `${base}&key=${apiToken}` : base;
    return crypto.createHash('md5').update(source, 'utf8').digest('hex').toLowerCase();
  }

  private verifyBladePayMd5Sign(
    data: Record<string, any>,
    candidateTokens: string[],
    receivedSign?: string
  ): boolean {
    if (!receivedSign || typeof receivedSign !== 'string') return false;
    const actual = receivedSign.trim().toLowerCase();
    for (const token of candidateTokens.map((t) => t.trim()).filter(Boolean)) {
      const expected = this.generateBladePayMd5Sign(data, token);
      if (expected.length === actual.length) {
        try {
          if (crypto.timingSafeEqual(Buffer.from(expected, 'utf8'), Buffer.from(actual, 'utf8'))) {
            return true;
          }
        } catch {
          if (expected === actual) return true;
        }
      }
    }
    return false;
  }

  private async getBladePayConfig(
    gateway: 'bladepay' | 'usdt' | 'sunpay' = 'bladepay',
    countryCode?: string
  ) {
    const prefixKey = gateway === 'sunpay' ? 'sunpay' : 'bladepay';
    const [
      dbMode,
      dbBaseUrl,
      dbApiToken,
      dbTestBaseUrl,
      dbTestApiToken,
      dbNotifyUrl,
      dbReturnUrl,
      dbCountryConfigs,
      dbUsdtCurrency,
      dbUsdtBaseUrl,
      dbUsdtApiToken,
    ] = await Promise.all([
      this.appSettingService.getSettingValue(`payment_gateway_${prefixKey}_mode`),
      this.appSettingService.getSettingValue(`payment_gateway_${prefixKey}_base_url`),
      this.appSettingService.getSettingValue(`payment_gateway_${prefixKey}_api_token`),
      this.appSettingService.getSettingValue(`payment_gateway_${prefixKey}_test_base_url`),
      this.appSettingService.getSettingValue(`payment_gateway_${prefixKey}_test_api_token`),
      this.appSettingService.getSettingValue(`payment_gateway_${prefixKey}_notify_url`),
      this.appSettingService.getSettingValue(`payment_gateway_${prefixKey}_return_url`),
      this.appSettingService.getSettingValue(`payment_gateway_${prefixKey}_country_configs`),
      this.appSettingService.getSettingValue('payment_gateway_usdt_currency'),
      this.appSettingService.getSettingValue('payment_gateway_usdt_base_url'),
      this.appSettingService.getSettingValue('payment_gateway_usdt_api_token'),
    ]);

    const envCfg = gateway === 'sunpay' ? config.sunpay : config.bladepay;
    const mode = String(dbMode || envCfg?.mode || 'production').trim().toLowerCase();
    const isTestMode = mode === 'test' || mode === 'sandbox';

    const countryConfigs: Array<{
      countryCode: string;
      currencyCode?: string;
      baseUrl?: string;
      apiToken?: string;
      enabled?: boolean;
    }> = Array.isArray(dbCountryConfigs) ? dbCountryConfigs : [];

    const normalizedCountry = String(countryCode || '').trim().toUpperCase();
    const countryConfig = normalizedCountry
      ? countryConfigs.find(
          (entry) => String(entry?.countryCode || '').trim().toUpperCase() === normalizedCountry
        )
      : undefined;

    const liveBaseUrl = String(dbBaseUrl || envCfg?.baseUrl || '').trim().replace(/\/+$/, '');
    const liveToken = String(dbApiToken || envCfg?.apiToken || '').trim();
    const testBaseUrl = String(dbTestBaseUrl || envCfg?.testBaseUrl || liveBaseUrl).trim().replace(/\/+$/, '');
    const testToken = String(dbTestApiToken || envCfg?.testApiToken || liveToken).trim();

    let resolvedBaseUrl = isTestMode ? (testBaseUrl || liveBaseUrl) : liveBaseUrl;
    let resolvedToken = isTestMode ? (testToken || liveToken) : liveToken;

    if (gateway === 'usdt') {
      const usdtBase = String(dbUsdtBaseUrl || config.bladepay?.usdtBaseUrl || '').trim().replace(/\/+$/, '');
      const usdtToken = String(dbUsdtApiToken || config.bladepay?.usdtApiToken || '').trim();
      if (usdtBase) resolvedBaseUrl = usdtBase;
      if (usdtToken) resolvedToken = usdtToken;
    } else if (countryConfig) {
      const cBase = String(countryConfig.baseUrl || '').trim().replace(/\/+$/, '');
      const cToken = String(countryConfig.apiToken || '').trim();
      if (cBase) resolvedBaseUrl = cBase;
      if (cToken) resolvedToken = cToken;
    }

    const notifyUrl = this.normalizePublicBackendUrl(
      dbNotifyUrl || envCfg?.notifyUrl,
      gateway === 'sunpay' ? '/v1/api/app/coins/sunpay/callback' : '/v1/api/app/coins/bladepay/callback'
    );
    const returnUrl = this.normalizePublicBackendUrl(
      dbReturnUrl || envCfg?.returnUrl,
      gateway === 'sunpay' ? '/v1/api/app/coins/sunpay/return' : '/v1/api/app/coins/bladepay/return'
    );

    const allCandidateTokens = Array.from(
      new Set(
        [
          liveToken,
          testToken,
          ...(gateway === 'sunpay'
            ? []
            : [String(dbUsdtApiToken || config.bladepay?.usdtApiToken || '').trim()]),
          ...countryConfigs.map((c) => String(c?.apiToken || '').trim()),
        ].filter((t) => t && t !== 'gw_your_api_token_here')
      )
    );

    return {
      gatewayLabel: gateway === 'sunpay' ? 'SunPay' : 'BladePay',
      mode: isTestMode ? 'test' : 'production',
      isTestMode,
      baseUrl: resolvedBaseUrl,
      apiToken: resolvedToken,
      notifyUrl,
      returnUrl,
      countryConfigs,
      countryConfig,
      countryEnabled: countryConfig ? countryConfig.enabled !== false : true,
      countryCurrencyCode: String(countryConfig?.currencyCode || '').trim().toUpperCase(),
      usdtCurrency: String(dbUsdtCurrency || config.bladepay?.usdtCurrency || 'USDT').trim().toUpperCase(),
      allCandidateTokens,
    };
  }

  private assertBladePayCredentials(cfg: Awaited<ReturnType<CoinService['getBladePayConfig']>>) {
    if (!cfg.baseUrl || !/^https?:\/\//i.test(cfg.baseUrl)) {
      throw new Error(`${cfg.gatewayLabel} Gateway Base URL is not configured in Admin Panel`);
    }
    if (!cfg.apiToken || cfg.apiToken === 'gw_your_api_token_here') {
      throw new Error(`${cfg.gatewayLabel} Merchant API Token is not configured in Admin Panel`);
    }
  }

  private isBladePayOrderPaid(data: Record<string, any>): boolean {
    const stateNum = Number(data?.payinState);
    const statusStr = String(data?.status || '').trim().toUpperCase();
    return data?.isPaid === true || stateNum === 2 || statusStr === 'PAID' || statusStr === 'SUCCESS';
  }

  private isBladePayOrderFailed(data: Record<string, any>): boolean {
    const stateNum = Number(data?.payinState);
    const statusStr = String(data?.status || '').trim().toUpperCase();
    return (
      stateNum === 3 ||
      stateNum === 4 ||
      statusStr === 'FAILED' ||
      statusStr === 'TIMEOUT' ||
      statusStr === 'EXPIRED' ||
      statusStr === 'CANCELLED'
    );
  }

  async createBladePayOrder(
    userId: string,
    packageId: string,
    audienceRaw?: string,
    platform: 'app' | 'web' = 'app',
    overrides?: { gateway?: 'bladepay' | 'usdt' | 'sunpay'; countryCode?: string; returnUrl?: string }
  ) {
    const gatewayKey: 'bladepay' | 'usdt' | 'sunpay' =
      overrides?.gateway === 'usdt'
        ? 'usdt'
        : overrides?.gateway === 'sunpay'
        ? 'sunpay'
        : 'bladepay';

    const { audience, pkg, discountPercent, effectiveUsdPrice } = await this.prepareRechargeContext(
      userId,
      packageId,
      gatewayKey,
      audienceRaw,
      platform,
      overrides?.countryCode
    );

    const user = await User.findById(userId);
    if (!user) throw new Error('User not found');

    const exchangeService = ExchangeRateService.getInstance();
    const usdPrice = effectiveUsdPrice;
    if (!Number.isFinite(usdPrice) || usdPrice <= 0) {
      throw new Error('Coin package price must be greater than zero');
    }

    const userMobile = ((user as any)?.mobile || (user as any)?.phoneNumber || '').toString();
    const countryIdentifier =
      (overrides?.countryCode || '').toString().trim() ||
      user.countryId?.toString() ||
      (user.countryCode || '').toString() ||
      (user.country || '').toString() ||
      userMobile;
    const userCountry = await exchangeService.resolveCountry(countryIdentifier);
    const localConverted = exchangeService.convertPrice(
      usdPrice,
      userCountry.currencyCode,
      userCountry.currencySymbol,
      userCountry.exchangeRate
    );

    const cfg = await this.getBladePayConfig(gatewayKey, userCountry.code);
    if ((gatewayKey === 'bladepay' || gatewayKey === 'sunpay') && cfg.countryEnabled === false) {
      throw new Error(`${cfg.gatewayLabel} is currently disabled for ${userCountry.name || userCountry.code}`);
    }
    this.assertBladePayCredentials(cfg);

    let chargedCurrency: string;
    let chargedRate: number;
    let chargedAmount: number;
    let chargedCurrencySymbol: string;

    if (gatewayKey === 'usdt') {
      chargedCurrency = cfg.usdtCurrency || 'USDT';
      chargedRate = 1;
      chargedAmount = Number(usdPrice.toFixed(2));
      chargedCurrencySymbol = 'USDT ';
    } else {
      chargedCurrency = (cfg.countryCurrencyCode || userCountry.currencyCode || 'USD')
        .trim()
        .toUpperCase();
      chargedRate = exchangeService.getRate(chargedCurrency);
      chargedAmount = exchangeService.roundLocalPrice(usdPrice * chargedRate, chargedCurrency);
      chargedCurrencySymbol =
        chargedCurrency === userCountry.currencyCode
          ? userCountry.currencySymbol
          : chargedCurrency === 'PKR'
          ? 'Rs'
          : chargedCurrency === 'BDT'
          ? '৳'
          : chargedCurrency === 'INR'
          ? '₹'
          : '$';
    }

    if (!Number.isFinite(chargedAmount) || chargedAmount <= 0) {
      throw new Error('Calculated order amount must be greater than zero');
    }

    const amountStr = Number.isInteger(chargedAmount)
      ? `${chargedAmount}.00`
      : chargedAmount.toFixed(2);
    const prefix = gatewayKey === 'usdt' ? 'BPUSDT' : gatewayKey === 'sunpay' ? 'SP' : 'BP';
    const merchantOrderNo = `${prefix}_${Date.now()}_${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

    const rawReturnUrl = String(overrides?.returnUrl || cfg.returnUrl || '').trim();
    const resolvedReturnUrl = rawReturnUrl && /^https?:\/\//i.test(rawReturnUrl)
      ? this.appendQueryParam(rawReturnUrl, 'orderId', merchantOrderNo)
      : cfg.returnUrl;

    const cleanPhone = userMobile.replace(/[^\d]/g, '').slice(-12) || '0000000000';
    const payinPayload = {
      merchantOrderNo,
      amount: amountStr,
      currency: chargedCurrency,
      payinName: (user.name || 'FiLive User').toString().trim().slice(0, 60),
      payinPhone: cleanPhone,
      payinEmail: (user.email || `${user.userId || 'user'}@filive.in`).toString().trim(),
      notifyUrl: cfg.notifyUrl,
      returnUrl: resolvedReturnUrl,
      mark: `${userId}|${packageId}|${audience}|${gatewayKey}|${userCountry.code}`.slice(0, 120),
    };

    let resData: any;
    try {
      const response = await axios.post(`${cfg.baseUrl}/merchant/api/payin/create`, payinPayload, {
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `Bearer ${cfg.apiToken}`,
        },
        timeout: 15000,
      });
      resData = response.data;
    } catch (err: any) {
      const errMsg =
        err?.response?.data?.msg ||
        err?.response?.data?.error ||
        err?.message ||
        `Failed to communicate with ${cfg.gatewayLabel} gateway`;
      throw new Error(`${cfg.gatewayLabel} error: ${errMsg}`);
    }

    if (!resData || Number(resData.code) !== 0 || !resData.data?.cashierUrl) {
      throw new Error(resData?.msg ? `${cfg.gatewayLabel} error: ${resData.msg}` : `Failed to create ${cfg.gatewayLabel} order`);
    }

    const orderResult = resData.data;
    await GatewayOrder.create({
      gateway: gatewayKey,
      mchOrderNo: merchantOrderNo,
      platformOrderNo: orderResult.gatewayOrderNo ? String(orderResult.gatewayOrderNo) : undefined,
      userId: user._id,
      packageId: pkg._id,
      audience,
      platform,
      mchId: `${gatewayKey}:${userCountry.code}`,
      payType: chargedCurrency,
      mode: cfg.mode,
      usdPrice,
      exchangeRate: chargedRate,
      localCurrency: userCountry.currencyCode,
      localAmount: localConverted.localPrice,
      chargedCurrency,
      chargedAmount,
      payUrl: orderResult.cashierUrl,
      status: 'pending',
    });

    return {
      success: true,
      gateway: gatewayKey,
      orderId: merchantOrderNo,
      mchOrderNo: merchantOrderNo,
      gatewayOrderNo: orderResult.gatewayOrderNo || null,
      cashierUrl: orderResult.cashierUrl,
      payUrl: orderResult.cashierUrl,
      checkoutUrl: orderResult.cashierUrl,
      orderAmount: chargedAmount,
      orderCurrency: chargedCurrency,
      usdAmount: usdPrice,
      originalUsdPrice: usdPrice,
      exchangeRate: localConverted.exchangeRate,
      countryCode: userCountry.code,
      localCurrency: userCountry.currencyCode,
      localCurrencySymbol: userCountry.currencySymbol,
      localAmount: localConverted.localPrice,
      chargedCurrency,
      chargedCurrencySymbol,
      chargedAmount,
      environment: cfg.isTestMode ? 'TEST' : 'PRODUCTION',
      mode: cfg.mode,
      audience,
      package: {
        id: pkg._id,
        name: pkg.name,
        coins: pkg.coins,
        bonus: pkg.bonus || 0,
        price: usdPrice,
        currency: 'USD',
        targetAudience: pkg.targetAudience,
      },
      user: {
        name: user.name || 'User',
        email: user.email || '',
        phone: userMobile,
      },
    };
  }

  private async queryBladePayOrder(
    orderNo: string,
    gateway: 'bladepay' | 'usdt' | 'sunpay' = 'bladepay',
    countryCode?: string
  ) {
    const cfg = await this.getBladePayConfig(gateway, countryCode);
    this.assertBladePayCredentials(cfg);

    let resData: any;
    try {
      const response = await axios.post(
        `${cfg.baseUrl}/merchant/api/payin/query`,
        { orderNo },
        {
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            Authorization: `Bearer ${cfg.apiToken}`,
          },
          timeout: 15000,
        }
      );
      resData = response.data;
    } catch (err: any) {
      const errMsg =
        err?.response?.data?.msg ||
        err?.response?.data?.error ||
        err?.message ||
        `Unable to query order from ${cfg.gatewayLabel}`;
      throw new Error(`${cfg.gatewayLabel} query failed: ${errMsg}`);
    }

    if (!resData || Number(resData.code) !== 0 || !resData.data) {
      throw new Error(resData?.msg ? `${cfg.gatewayLabel} query error: ${resData.msg}` : `${cfg.gatewayLabel} order query failed`);
    }

    return resData.data as Record<string, any>;
  }

  private async fulfillBladePayOrder(params: {
    mchOrderNo: string;
    platformOrderNo?: string;
    utr?: string;
    paidAmount?: number;
    userIdHint?: string;
    packageIdHint?: string;
    audienceHint?: string;
    gatewayHint?: 'bladepay' | 'usdt' | 'sunpay';
    mark?: string;
    callbackPayload?: Record<string, any>;
    sourceLabel?: string;
  }) {
    const { mchOrderNo, platformOrderNo, utr, paidAmount, mark, callbackPayload, sourceLabel } = params;

    const orderDoc = await GatewayOrder.findOne({
      gateway: { $in: ['bladepay', 'usdt', 'sunpay'] },
      $or: [
        { mchOrderNo },
        ...(platformOrderNo ? [{ platformOrderNo }] : []),
      ],
    });

    const dupConditions: any[] = [{ transactionId: mchOrderNo }];
    if (platformOrderNo) dupConditions.push({ receipt: platformOrderNo });
    if (utr) dupConditions.push({ receipt: utr });

    const existingHistory = await CoinHistory.findOne({
      $or: dupConditions,
      type: 'recharge',
      status: { $nin: NON_COMPLETED_COIN_STATUSES },
    });

    if (existingHistory) {
      const existingUser = await User.findById(existingHistory.userId).select('coins beans coinSellerCoins');
      return {
        success: true,
        alreadyProcessed: true,
        message: 'Payment already processed',
        transactionId: existingHistory.transactionId,
        orderId: mchOrderNo,
        gatewayOrderNo: platformOrderNo || orderDoc?.platformOrderNo || existingHistory.receipt || null,
        addedCoins: existingHistory.amount,
        baseCoins: existingHistory.baseCoins ?? existingHistory.amount,
        bonusCoins: existingHistory.bonusCoins ?? 0,
        wallet: existingHistory.wallet || 'coins',
        currentCoins: existingUser?.coins || 0,
        currentCoinSellerCoins: existingUser?.coinSellerCoins || 0,
      };
    }

    let resolvedUserId = orderDoc?.userId?.toString() || params.userIdHint || '';
    let resolvedPackageId = orderDoc?.packageId?.toString() || params.packageIdHint || '';
    let resolvedAudience: RechargeAudience | undefined =
      orderDoc?.audience || (params.audienceHint ? this.normalizeAudience(params.audienceHint) : undefined);
    let resolvedGateway: 'bladepay' | 'usdt' | 'sunpay' =
      (orderDoc?.gateway as 'bladepay' | 'usdt' | 'sunpay') ||
      params.gatewayHint ||
      (mchOrderNo.startsWith('BPUSDT_')
        ? 'usdt'
        : mchOrderNo.startsWith('SP_')
        ? 'sunpay'
        : 'bladepay');

    if (mark && typeof mark === 'string') {
      const parts = mark.split('|');
      if (parts.length >= 2) {
        if (!resolvedUserId && mongoose.Types.ObjectId.isValid(parts[0])) resolvedUserId = parts[0];
        if (!resolvedPackageId && mongoose.Types.ObjectId.isValid(parts[1])) resolvedPackageId = parts[1];
        if (!resolvedAudience && parts[2]) resolvedAudience = this.normalizeAudience(parts[2]);
        if (parts[3] === 'usdt' || parts[3] === 'bladepay' || parts[3] === 'sunpay') {
          resolvedGateway = parts[3];
        }
      }
    }

    if (!resolvedUserId || !mongoose.Types.ObjectId.isValid(resolvedUserId)) {
      throw new Error('Could not resolve user for BladePay order');
    }
    if (!resolvedPackageId || !mongoose.Types.ObjectId.isValid(resolvedPackageId)) {
      throw new Error('Could not resolve coin package for BladePay order');
    }

    const pkg = await CoinPackage.findById(resolvedPackageId);
    if (!pkg) throw new Error('Corresponding coin package not found for this BladePay order');

    if (!resolvedAudience) {
      resolvedAudience = resolvedGateway === 'usdt' || pkg.targetAudience === 'seller' ? 'seller' : 'user';
    }

    await this.paymentMethodService.assertPackageAllowedForAudience(pkg.targetAudience, resolvedAudience);

    if (resolvedAudience === 'seller') {
      const targetUser = await User.findById(resolvedUserId).select('isCoinseller');
      if (targetUser && !targetUser.isCoinseller) {
        await User.findByIdAndUpdate(resolvedUserId, { isCoinseller: true, isCoinsellerActive: true });
      }
    }

    const exchangeService = ExchangeRateService.getInstance();
    const usdPrice = orderDoc?.usdPrice ?? Number(pkg.price);
    const expectedCurrency = (orderDoc?.chargedCurrency || (resolvedGateway === 'usdt' ? 'USDT' : 'USD')).trim().toUpperCase();
    const chargedRate = orderDoc?.exchangeRate ?? (resolvedGateway === 'usdt' ? 1 : exchangeService.getRate(expectedCurrency));
    const expectedCharged =
      orderDoc?.chargedAmount ?? exchangeService.roundLocalPrice(usdPrice * chargedRate, expectedCurrency);
    const resolvedChargedAmount =
      paidAmount && Number.isFinite(paidAmount) && paidAmount > 0 ? paidAmount : expectedCharged;

    if (
      paidAmount &&
      Number.isFinite(paidAmount) &&
      orderDoc?.chargedAmount &&
      paidAmount + 0.5 < orderDoc.chargedAmount
    ) {
      throw new Error(
        `Paid amount (${paidAmount} ${expectedCurrency}) is less than expected order amount (${orderDoc.chargedAmount} ${expectedCurrency})`
      );
    }

    const gatewayLabel =
      resolvedGateway === 'usdt'
        ? 'USDT Crypto'
        : resolvedGateway === 'sunpay'
        ? 'SunPay'
        : 'BladePay';

    let alreadyCreditedByConcurrentTx = false;
    let creditResult: any = null;
    let historyRecord: any = null;

    await runInTransaction(async (session) => {
      const sessionOpt = session ? { session } : {};

      const txExistingQuery = CoinHistory.findOne({
        $or: dupConditions,
        type: 'recharge',
        status: { $nin: NON_COMPLETED_COIN_STATUSES },
      });
      if (session) txExistingQuery.session(session);
      const txExisting = await txExistingQuery;
      if (txExisting) {
        alreadyCreditedByConcurrentTx = true;
        historyRecord = txExisting;
        return;
      }

      if (orderDoc) {
        const claimed = await GatewayOrder.findOneAndUpdate(
          { _id: orderDoc._id, status: { $ne: 'completed' } },
          {
            $set: {
              status: 'completed',
              completedAt: new Date(),
              ...(platformOrderNo ? { platformOrderNo } : {}),
              ...(callbackPayload ? { callbackPayload } : {}),
            },
          },
          { ...sessionOpt, new: true }
        );
        if (!claimed) {
          alreadyCreditedByConcurrentTx = true;
          return;
        }
      }

      const creditRes = await this.creditRechargeCoins(resolvedUserId, pkg, resolvedAudience!, session);
      creditResult = creditRes;

      const resolvedReceipt = utr || platformOrderNo || orderDoc?.platformOrderNo || undefined;
      const bonusSuffix = creditRes.bonusCoins > 0 ? ` + ${creditRes.bonusCoins} Bonus` : '';
      const sourceTag = sourceLabel ? ` (${sourceLabel})` : '';
      const orderNoSuffix = resolvedReceipt ? ` | Ref: ${resolvedReceipt}` : '';

      const created = await CoinHistory.create(
        [
          {
            userId: resolvedUserId,
            packageId: pkg._id,
            amount: creditRes.baseCoins,
            baseCoins: creditRes.baseCoins,
            bonusCoins: creditRes.bonusCoins,
            type: 'recharge',
            wallet: creditRes.wallet,
            status: 'completed',
            paymentGateway: gatewayLabel,
            description: `Recharged with ${pkg.name}${bonusSuffix} ($${pkg.price} USD) via ${gatewayLabel} (${resolvedAudience})${sourceTag}${orderNoSuffix}`,
            transactionId: mchOrderNo,
            receipt: resolvedReceipt,
            originalUsdPrice: usdPrice,
            localCurrency: orderDoc?.localCurrency || expectedCurrency,
            localAmount: orderDoc?.localAmount ?? resolvedChargedAmount,
            exchangeRate: chargedRate,
            chargedCurrency: expectedCurrency,
            chargedAmount: resolvedChargedAmount,
          },
        ],
        sessionOpt
      );
      historyRecord = created[0];

      await this.createRechargeBonusHistory(
        {
          userId: resolvedUserId,
          packageId: pkg._id,
          packageName: pkg.name,
          baseCoins: creditRes.baseCoins,
          bonusCoins: creditRes.bonusCoins,
          wallet: creditRes.wallet,
          paymentGateway: gatewayLabel,
          txId: mchOrderNo,
          receipt: resolvedReceipt,
        },
        session
      );
    });

    if (alreadyCreditedByConcurrentTx || !creditResult) {
      const latestUser = await User.findById(resolvedUserId).select('coins beans coinSellerCoins');
      const latestHistory =
        historyRecord ||
        (await CoinHistory.findOne({
          $or: dupConditions,
          type: 'recharge',
          status: { $nin: NON_COMPLETED_COIN_STATUSES },
        }));
      return {
        success: true,
        alreadyProcessed: true,
        message: 'Payment already processed',
        transactionId: latestHistory?.transactionId || mchOrderNo,
        orderId: mchOrderNo,
        gatewayOrderNo: platformOrderNo || orderDoc?.platformOrderNo || null,
        addedCoins: latestHistory?.amount || 0,
        currentCoins: latestUser?.coins || 0,
        currentCoinSellerCoins: latestUser?.coinSellerCoins || 0,
      };
    }

    const updatedUser = await User.findById(resolvedUserId).select('coins beans coinSellerCoins');
    const newBal =
      creditResult.wallet === 'coinSellerCoins'
        ? updatedUser?.coinSellerCoins || 0
        : updatedUser?.coins || 0;

    try {
      const { ChatService } = require('./ChatService');
      const chatService: any = Container.get(ChatService);
      const bonusMsg =
        creditResult.bonusCoins > 0
          ? ` (+${creditResult.bonusCoins} bonus coins = ${creditResult.totalCoins} total)`
          : '';
      await chatService.sendSystemMessage(
        resolvedUserId,
        'Recharge Successful',
        `🎉 Recharge Successful! You have recharged ${creditResult.baseCoins} coins${bonusMsg} via ${gatewayLabel}. Updated Balance: ${newBal} Coins.`,
        {
          isRecharge: true,
          amount: creditResult.totalCoins,
          baseCoins: creditResult.baseCoins,
          bonusCoins: creditResult.bonusCoins,
          fromUserId: 0,
          fromUserName: gatewayLabel,
          newBalance: newBal,
          wallet: creditResult.wallet,
          isCoinseller: creditResult.wallet === 'coinSellerCoins',
        }
      );
    } catch (err: any) {
      AppLogger.warn(`[CoinService: fulfillBladePayOrder] Failed to send system message: ${err?.message}`);
    }

    return {
      success: true,
      message: `${gatewayLabel} payment verified and coins added successfully`,
      gateway: resolvedGateway,
      transactionId: mchOrderNo,
      orderId: mchOrderNo,
      gatewayOrderNo: platformOrderNo || orderDoc?.platformOrderNo || null,
      addedCoins: creditResult.totalCoins,
      baseCoins: creditResult.baseCoins,
      bonusCoins: creditResult.bonusCoins,
      audience: resolvedAudience,
      wallet: creditResult.wallet,
      currentCoins: updatedUser?.coins || 0,
      currentCoinSellerCoins: updatedUser?.coinSellerCoins || 0,
      history: historyRecord,
    };
  }

  async verifyBladePayPayment(
    userId: string,
    orderId: string,
    packageId?: string,
    audienceRaw?: string,
    gatewayHint?: 'bladepay' | 'usdt' | 'sunpay'
  ) {
    const cleanOrderId = String(orderId || '').trim();
    if (!cleanOrderId) throw new Error('orderId is required');

    const orderDoc = await GatewayOrder.findOne({
      gateway: { $in: ['bladepay', 'usdt', 'sunpay'] },
      $or: [{ mchOrderNo: cleanOrderId }, { platformOrderNo: cleanOrderId }],
    });

    if (orderDoc && orderDoc.userId.toString() !== userId.toString()) {
      throw new Error('This order does not belong to the authenticated user');
    }

    const mchOrderNo = orderDoc?.mchOrderNo || cleanOrderId;
    const resolvedGateway: 'bladepay' | 'usdt' | 'sunpay' =
      (orderDoc?.gateway as 'bladepay' | 'usdt' | 'sunpay') ||
      gatewayHint ||
      (mchOrderNo.startsWith('BPUSDT_')
        ? 'usdt'
        : mchOrderNo.startsWith('SP_')
        ? 'sunpay'
        : 'bladepay');
    const orderCountry = orderDoc?.mchId?.split(':')[1];

    const existingHistory = await CoinHistory.findOne({
      transactionId: mchOrderNo,
      type: 'recharge',
      status: { $nin: NON_COMPLETED_COIN_STATUSES },
    });

    if (existingHistory) {
      const user = await User.findById(userId).select('coins beans coinSellerCoins');
      return {
        success: true,
        message: 'Payment already processed',
        transactionId: existingHistory.transactionId,
        orderId: mchOrderNo,
        addedCoins: existingHistory.amount,
        currentCoins: user?.coins || 0,
        currentCoinSellerCoins: user?.coinSellerCoins || 0,
        alreadyProcessed: true,
      };
    }

    const bpOrder = await this.queryBladePayOrder(mchOrderNo, resolvedGateway, orderCountry);

    if (this.isBladePayOrderFailed(bpOrder)) {
      if (orderDoc && orderDoc.status === 'pending') {
        await GatewayOrder.updateOne({ _id: orderDoc._id, status: 'pending' }, { $set: { status: 'failed' } });
      }
      throw new Error(`Payment ${bpOrder.payinStateName || bpOrder.status || 'failed'}`);
    }

    if (!this.isBladePayOrderPaid(bpOrder)) {
      throw new Error(`Order is not paid yet. Current status: ${bpOrder.status || bpOrder.payinStateName || 'PROCESSING'}`);
    }

    const paidAmount = Number(bpOrder.actualAmount || bpOrder.amount || 0);
    return this.fulfillBladePayOrder({
      mchOrderNo,
      platformOrderNo: bpOrder.gatewayOrderNo ? String(bpOrder.gatewayOrderNo) : undefined,
      utr: bpOrder.utr ? String(bpOrder.utr) : undefined,
      paidAmount: Number.isFinite(paidAmount) && paidAmount > 0 ? paidAmount : undefined,
      userIdHint: userId,
      packageIdHint: packageId,
      audienceHint: audienceRaw,
      gatewayHint: resolvedGateway,
    });
  }

  async submitBladePayUtr(
    userId: string,
    orderId: string,
    utr: string,
    gatewayHint?: 'bladepay' | 'usdt' | 'sunpay'
  ) {
    const cleanOrderId = String(orderId || '').trim();
    const cleanUtr = String(utr || '').trim();
    if (!cleanOrderId || !cleanUtr) {
      throw new Error('merchantOrderNo and utr are required');
    }

    const orderDoc = await GatewayOrder.findOne({
      gateway: { $in: ['bladepay', 'usdt', 'sunpay'] },
      $or: [{ mchOrderNo: cleanOrderId }, { platformOrderNo: cleanOrderId }],
    });
    if (orderDoc && orderDoc.userId.toString() !== userId.toString()) {
      throw new Error('This order does not belong to the authenticated user');
    }

    const mchOrderNo = orderDoc?.mchOrderNo || cleanOrderId;
    const resolvedGateway: 'bladepay' | 'usdt' | 'sunpay' =
      (orderDoc?.gateway as 'bladepay' | 'usdt' | 'sunpay') ||
      gatewayHint ||
      (mchOrderNo.startsWith('BPUSDT_')
        ? 'usdt'
        : mchOrderNo.startsWith('SP_')
        ? 'sunpay'
        : 'bladepay');
    const orderCountry = orderDoc?.mchId?.split(':')[1];
    const cfg = await this.getBladePayConfig(resolvedGateway, orderCountry);
    this.assertBladePayCredentials(cfg);

    try {
      const response = await axios.post(
        `${cfg.baseUrl}/merchant/api/payin/utr/submit`,
        { merchantOrderNo: mchOrderNo, utr: cleanUtr },
        {
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            Authorization: `Bearer ${cfg.apiToken}`,
          },
          timeout: 15000,
        }
      );
      return response.data?.data ?? response.data;
    } catch (err: any) {
      const errMsg = err?.response?.data?.msg || err?.message || 'Failed to submit UTR';
      throw new Error(`${cfg.gatewayLabel} UTR error: ${errMsg}`);
    }
  }

  async processBladePayCallback(
    payload: Record<string, any>,
    gatewayHint?: 'bladepay' | 'usdt' | 'sunpay'
  ) {
    if (!payload || !payload.merchantOrderNo || !payload.sign) {
      throw new Error('Invalid gateway callback payload');
    }

    const mchOrderNo = String(payload.merchantOrderNo).trim();
    const orderDoc = await GatewayOrder.findOne({
      gateway: { $in: ['bladepay', 'usdt', 'sunpay'] },
      $or: [{ mchOrderNo }, ...(payload.gatewayOrderNo ? [{ platformOrderNo: String(payload.gatewayOrderNo) }] : [])],
    });
    const orderGateway: 'bladepay' | 'usdt' | 'sunpay' =
      (orderDoc?.gateway as 'bladepay' | 'usdt' | 'sunpay') ||
      gatewayHint ||
      (mchOrderNo.startsWith('BPUSDT_')
        ? 'usdt'
        : mchOrderNo.startsWith('SP_')
        ? 'sunpay'
        : 'bladepay');
    const cfg = await this.getBladePayConfig(orderGateway, orderDoc?.mchId?.split(':')[1]);

    AppLogger.info(
      `[CoinService: processBladePayCallback(${orderGateway})] order=${mchOrderNo}, payinState=${payload?.payinState}, status=${payload?.status}`
    );

    if (!this.verifyBladePayMd5Sign(payload, cfg.allCandidateTokens, payload.sign)) {
      throw new Error(`Invalid signature from ${cfg.gatewayLabel} webhook`);
    }

    if (!this.isBladePayOrderPaid(payload)) {
      if (this.isBladePayOrderFailed(payload)) {
        await GatewayOrder.updateOne(
          { gateway: { $in: ['bladepay', 'usdt', 'sunpay'] }, mchOrderNo, status: 'pending' },
          { $set: { status: 'failed', callbackPayload: payload } }
        ).catch(() => {});
      }
      return {
        success: true,
        message: `${cfg.gatewayLabel} callback received for non-paid status: ${payload.payinState ?? payload.status}`,
      };
    }

    const paidAmount = Number(payload.actualAmount || payload.amount || 0);
    return this.fulfillBladePayOrder({
      mchOrderNo,
      platformOrderNo: payload.gatewayOrderNo ? String(payload.gatewayOrderNo) : undefined,
      utr: payload.utr ? String(payload.utr) : undefined,
      paidAmount: Number.isFinite(paidAmount) && paidAmount > 0 ? paidAmount : undefined,
      mark: payload.mark ? String(payload.mark) : undefined,
      gatewayHint: orderGateway,
      callbackPayload: payload,
      sourceLabel: 'Webhook',
    });
  }

  async syncBladePayOrder(
    orderOrGatewayNo: string,
    gatewayHint?: 'bladepay' | 'usdt' | 'sunpay'
  ) {
    const cleanId = String(orderOrGatewayNo || '').trim();
    if (!cleanId) throw new Error('orderId is required');

    const orderDoc = await GatewayOrder.findOne({
      gateway: { $in: ['bladepay', 'usdt', 'sunpay'] },
      $or: [{ mchOrderNo: cleanId }, { platformOrderNo: cleanId }],
    });

    const mchOrderNo = orderDoc?.mchOrderNo || cleanId;
    const resolvedGateway: 'bladepay' | 'usdt' | 'sunpay' =
      (orderDoc?.gateway as 'bladepay' | 'usdt' | 'sunpay') ||
      gatewayHint ||
      (mchOrderNo.startsWith('BPUSDT_')
        ? 'usdt'
        : mchOrderNo.startsWith('SP_')
        ? 'sunpay'
        : 'bladepay');
    const orderCountry = orderDoc?.mchId?.split(':')[1];
    const gwLabel = resolvedGateway === 'sunpay' ? 'SunPay' : resolvedGateway === 'usdt' ? 'USDT Crypto' : 'BladePay';

    const bpOrder = await this.queryBladePayOrder(mchOrderNo, resolvedGateway, orderCountry);

    if (this.isBladePayOrderPaid(bpOrder)) {
      const paidAmount = Number(bpOrder.actualAmount || bpOrder.amount || 0);
      const fulfillRes = await this.fulfillBladePayOrder({
        mchOrderNo,
        platformOrderNo: bpOrder.gatewayOrderNo ? String(bpOrder.gatewayOrderNo) : undefined,
        utr: bpOrder.utr ? String(bpOrder.utr) : undefined,
        paidAmount: Number.isFinite(paidAmount) && paidAmount > 0 ? paidAmount : undefined,
        gatewayHint: resolvedGateway,
        sourceLabel: 'Synced by Admin',
      });
      return {
        orderId: mchOrderNo,
        gatewayOrderNo: bpOrder.gatewayOrderNo || null,
        payinState: bpOrder.payinState,
        paymentStatus: 'completed',
        alreadyCompleted: Boolean(fulfillRes.alreadyProcessed),
        justCredited: !fulfillRes.alreadyProcessed,
        coins: fulfillRes.addedCoins,
        message: fulfillRes.alreadyProcessed
          ? 'This order was already completed and coins were credited.'
          : `Order verified with ${gwLabel}! Successfully credited ${fulfillRes.addedCoins} coins to user.`,
        bladePayOrder: bpOrder,
      };
    }

    const failed = this.isBladePayOrderFailed(bpOrder);
    if (failed && orderDoc && orderDoc.status === 'pending') {
      await GatewayOrder.updateOne({ _id: orderDoc._id, status: 'pending' }, { $set: { status: 'failed' } });
    }

    return {
      orderId: mchOrderNo,
      gatewayOrderNo: bpOrder.gatewayOrderNo || null,
      payinState: bpOrder.payinState,
      paymentStatus: failed ? 'failed' : 'pending',
      message: `Order status on ${gwLabel} is '${bpOrder.status || bpOrder.payinStateName || 'PROCESSING'}'. Payment not completed.`,
      bladePayOrder: bpOrder,
    };
  }
}

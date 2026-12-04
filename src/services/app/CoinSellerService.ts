import { Service, Container, Inject } from 'typedi';
import mongoose from 'mongoose';
import User from '../../models/User';
import CoinHistory from '../../models/CoinHistory';
import CoinPackage from '../../models/CoinPackage';
import { AppSettingService } from '../common/AppSettingService';
import { LevelService } from './LevelService';
import { ChatService } from './ChatService';
import { MediaService } from '../common/MediaService';
import { CloudinaryService } from '../common/CloudinaryService';
import { MediaType } from '../../constants/enum';
import { getUserCountryAndLevels, resolveCountryObject, toPlainObject } from '../../utils/userLookup';
import { formatStoreItem, resolveUserActiveFrame } from '../../utils/activeStorePopulate';
import Country from '../../models/Country';
import { CoinsellerRankingService } from './CoinsellerRankingService';
import { CoinService } from './CoinService';
import { runInTransaction } from '../../utils/transaction';

@Service()
export class CoinSellerService {
  constructor(
    @Inject() private levelService: LevelService,
    @Inject() private chatService: ChatService,
    @Inject() private mediaService: MediaService,
    @Inject() private cloudinaryService: CloudinaryService,
    @Inject() private rankingService: CoinsellerRankingService
  ) { }


  async transferCoins(senderId: string, targetUserId: number, amount: number, salesMethodRaw?: string) {
    if (!amount || amount <= 0) {
      throw new Error('Transfer amount must be greater than zero');
    }

    const sender = await User.findById(senderId).populate('profileImage');
    if (!sender) throw new Error('Sender user not found');
    if (!sender.isCoinseller) {
      if ((sender.coinSellerCoins || 0) >= amount) {
        sender.isCoinseller = true;
        sender.isCoinsellerActive = true;
        await User.findByIdAndUpdate(senderId, { isCoinseller: true, isCoinsellerActive: true });
      } else {
        throw new Error('You are not authorized as a coin seller');
      }
    }
    if (sender.isCoinsellerActive === false) {
      sender.isCoinsellerActive = true;
      await User.findByIdAndUpdate(senderId, { isCoinsellerActive: true });
    }
    if ((sender.coinSellerCoins || 0) < amount) {
      throw new Error('Insufficient available coins balance. Security deposit is locked and cannot be used for trading.');
    }

    const target = await User.findOne({ userId: targetUserId }).populate('profileImage');
    if (!target) {
      throw new Error(`Recipient user with ID ${targetUserId} not found`);
    }

    const isSelf = target._id.toString() === senderId;
    const salesMethod = (salesMethodRaw || (isSelf ? 'user' : (target.isCoinseller ? 'coinseller' : 'user'))).toLowerCase().trim();

    if (isSelf && salesMethod === 'coinseller') {
      throw new Error('You cannot transfer coin seller stock to your own coin seller balance. Select "User" to recharge your personal coin wallet.');
    }

    const isTargetCoinseller = Boolean(target.isCoinseller);
    if (salesMethod === 'coinseller' && !isTargetCoinseller) {
      throw new Error(`User ${target.name || ''} (ID: ${target.userId}) is not a registered Coin Seller. Please select "User" to transfer to their personal coin wallet.`);
    }

    const isCoinsellerTransfer = salesMethod === 'coinseller' && isTargetCoinseller && !isSelf;

    let updatedSender: any;
    let updatedTarget: any;

    await runInTransaction(async (session) => {
      const sessionOpt = session ? { session } : {};

      // 1. Deduct from sender's coinSellerCoins
      updatedSender = await User.findByIdAndUpdate(
        senderId,
        { $inc: { coinSellerCoins: -amount } },
        { ...sessionOpt, new: true }
      );

      // 2. Credit to recipient
      if (isSelf) {
        // Self-recharge: Credit personal wallet coins and wealthCoins
        updatedSender = await User.findByIdAndUpdate(
          senderId,
          { $inc: { coins: amount, wealthCoins: amount } },
          { ...sessionOpt, new: true }
        );
        updatedTarget = updatedSender;
      } else if (isCoinsellerTransfer) {
        // Coin Seller to Coin Seller transfer: Credit target's coinSellerCoins
        updatedTarget = await User.findByIdAndUpdate(
          target._id,
          { $inc: { coinSellerCoins: amount } },
          { ...sessionOpt, new: true }
        );
      } else {
        // Coin Seller to User transfer: Credit target's personal coins and wealthCoins
        updatedTarget = await User.findByIdAndUpdate(
          target._id,
          { $inc: { coins: amount, wealthCoins: amount } },
          { ...sessionOpt, new: true }
        );
      }

      // 3. Create CoinHistory records
      if (isSelf) {
        // Seller wallet deduction
        await CoinHistory.create([{
          userId: sender._id,
          amount: -amount,
          type: 'transfer',
          wallet: 'coinSellerCoins',
          transferTarget: 'self',
          paymentGateway: 'CoinSeller',
          description: `Transferred ${amount} coins to own personal wallet`
        }], sessionOpt);

        // Personal wallet credit
        await CoinHistory.create([{
          userId: sender._id,
          amount: amount,
          type: 'transfer',
          wallet: 'coins',
          transferTarget: 'self',
          paymentGateway: 'CoinSeller',
          description: `Recharged ${amount} coins from own Coin Seller balance`
        }], sessionOpt);
      } else {
        // Sender deduction
        await CoinHistory.create([{
          userId: sender._id,
          relatedUserId: target._id,
          amount: -amount,
          type: 'transfer',
          wallet: 'coinSellerCoins',
          transferTarget: isCoinsellerTransfer ? 'coinseller' : 'user',
          paymentGateway: 'CoinSeller',
          description: `Transferred to ${isCoinsellerTransfer ? 'Coin Seller ' : 'User '}${target.name || 'User'} (ID: ${target.userId})`
        }], sessionOpt);

        // Target credit
        await CoinHistory.create([{
          userId: target._id,
          relatedUserId: sender._id,
          amount: amount,
          type: 'transfer',
          wallet: isCoinsellerTransfer ? 'coinSellerCoins' : 'coins',
          transferTarget: 'coinseller',
          paymentGateway: 'CoinSeller',
          description: isCoinsellerTransfer
            ? `Received ${amount} coins from Coin Seller ${sender.name || 'User'} (ID: ${sender.userId})`
            : `Received ${amount} coins recharge from Coin Seller ${sender.name || 'User'} (ID: ${sender.userId})`
        }], sessionOpt);
      }
    });

    // Determine message & send system messages
    let returnMessage = '';
    if (isSelf) {
      returnMessage = `Successfully transferred ${amount} coins to your personal wallet!`;
      try {
        await this.chatService.sendSystemMessage(
          sender._id.toString(),
          'Self Recharge Successful',
          `🎉 Self Recharge Successful! You transferred ${amount} coins from your Coin Seller inventory to your personal wallet. Updated Wallet Balance: ${updatedSender?.coins || 0} Coins.`,
          {
            isRecharge: true,
            amount,
            fromUserId: sender.userId,
            fromUserName: sender.name,
            newBalance: updatedSender?.coins || 0,
            wallet: 'coins',
            isCoinseller: false,
          }
        );
      } catch (e: any) {
        console.warn(`[CoinSellerService] sendSystemMessage self error: ${e.message}`);
      }
    } else if (isCoinsellerTransfer) {
      returnMessage = `Coins transferred successfully to Coin Seller ${target.name || 'User'} (ID: ${target.userId})`;
      try {
        await this.chatService.sendSystemMessage(
          target._id.toString(),
          'Coin Stock Received',
          `🎉 Coin Stock Received! You have received ${amount} coins from Coin Seller ${sender.name || 'User'} (ID: ${sender.userId}). Updated Coin Seller Balance: ${updatedTarget?.coinSellerCoins || 0} Coins.`,
          {
            isRecharge: true,
            amount,
            fromUserId: sender.userId,
            fromUserName: sender.name,
            newBalance: updatedTarget?.coinSellerCoins || 0,
            wallet: 'coinSellerCoins',
            isCoinseller: true,
          }
        );
      } catch (e: any) {
        console.warn(`[CoinSellerService] sendSystemMessage coinseller error: ${e.message}`);
      }
    } else {
      returnMessage = `Coins transferred successfully to User ${target.name || 'User'} (ID: ${target.userId})`;
      try {
        await this.chatService.sendSystemMessage(
          target._id.toString(),
          'Coins Received',
          `🎉 Recharge Successful! You have received ${amount} coins from Coin Seller ${sender.name || 'User'} (ID: ${sender.userId}). Updated Wallet Balance: ${updatedTarget?.coins || 0} Coins.`,
          {
            isRecharge: true,
            amount,
            fromUserId: sender.userId,
            fromUserName: sender.name,
            newBalance: updatedTarget?.coins || 0,
            wallet: 'coins',
            isCoinseller: false,
          }
        );
      } catch (e: any) {
        console.warn(`[CoinSellerService] sendSystemMessage user error: ${e.message}`);
      }
    }

    return {
      success: true,
      message: returnMessage,
      transferredAmount: amount,
      isSelf,
      isCoinsellerTransfer,
      senderBalance: updatedSender?.coinSellerCoins,
      recipientBalance: isCoinsellerTransfer ? updatedTarget?.coinSellerCoins : updatedTarget?.coins,
      recipient: {
        id: target._id,
        userId: target.userId,
        name: target.name,
        email: target.email
      },
      user: {
        id: target._id,
        userId: target.userId,
        name: target.name,
        email: target.email,
        profileImage: target.profileImage
      },
      coinSeller: {
        id: sender._id,
        userId: sender.userId,
        name: sender.name,
        email: sender.email,
        profileImage: sender.profileImage
      }
    };
  }

  async getSellerSalesHistory(sellerId: string, page: number = 1, limit: number = 20) {
    const skip = (page - 1) * limit;
    const sellerObjectId = new mongoose.Types.ObjectId(sellerId);

    // Query all transactions belonging to this seller's coinSellerCoins wallet
    const query = {
      userId: sellerObjectId,
      $or: [
        { wallet: 'coinSellerCoins' },
        { description: /\(seller\)/i },
        { description: /\(trader\)/i },
        {
          type: 'transfer',
          paymentGateway: 'CoinSeller',
          $or: [
            { transferTarget: { $in: ['user', 'coinseller', 'self'] } },
            { amount: { $lt: 0 } }
          ]
        },
        { description: /coinseller|coin seller|initial coins added by admin|added by admin|deducted by admin/i },
        { paymentGateway: 'Admin', wallet: 'coinSellerCoins' }
      ]
    };

    // Calculate total coins sold (outgoing debits)
    const salesAggregation = await CoinHistory.aggregate([
      {
        $match: {
          userId: sellerObjectId,
          amount: { $lt: 0 },
          $or: [
            { wallet: 'coinSellerCoins' },
            { paymentGateway: 'CoinSeller', type: 'transfer' },
            { description: /coinseller|coin seller/i }
          ]
        }
      },
      { $group: { _id: null, totalCoinsSold: { $sum: { $abs: '$amount' } } } }
    ]);
    const totalCoinsSold = salesAggregation[0]?.totalCoinsSold || 0;

    const [history, total] = await Promise.all([
      CoinHistory.find(query)
        .sort({ createdAt: -1 })
        .populate({
          path: 'relatedUserId',
          select: 'userId name email profileImage bio isPremium country location',
          populate: { path: 'profileImage' }
        })
        .populate('packageId')
        .skip(skip)
        .limit(limit),
      CoinHistory.countDocuments(query)
    ]);

    const soldUsersList = history.map(h => {
      const relatedUser = h.relatedUserId as any;
      const isCredit = (h.amount || 0) > 0;
      let transactionType = 'Transfer';
      let subtitle = 'To User';

      if (isCredit) {
        if (!relatedUser) {
          if (h.type === 'recharge' || /recharge/i.test(h.description || '')) {
            transactionType = 'Recharge';
            subtitle = h.paymentGateway ? `Via ${h.paymentGateway}` : 'Coin Stock Recharge';
          } else if (h.type === 'beans_to_coins' || h.type === 'exchange') {
            transactionType = 'Exchange';
            subtitle = 'Beans to Coins';
          } else {
            transactionType = 'Deposit';
            subtitle = h.description || 'From Admin';
          }
        } else {
          transactionType = 'Received';
          subtitle = `From ${relatedUser.name || 'Coin Seller'}`;
        }
      } else {
        if (h.transferTarget === 'coinseller') {
          transactionType = 'Transfer';
          subtitle = 'To Coin Seller';
        } else if (h.transferTarget === 'self') {
          transactionType = 'Self Recharge';
          subtitle = 'To Personal Wallet';
        } else if (h.paymentGateway === 'Admin' || /deducted by admin|admin/i.test(h.description || '')) {
          transactionType = 'Deduction';
          subtitle = h.description || 'Deducted by Admin';
        } else {
          transactionType = 'Transfer';
          subtitle = 'To User';
        }
      }

      const pkg = h.packageId as any;
      const usdPrice = pkg?.price ? `$${pkg.price}` : '';

      return {
        transactionId: h._id,
        coinsSold: Math.abs(h.amount),
        amount: h.amount,
        isCredit,
        type: transactionType,
        subtitle,
        description: h.description,
        soldAt: h.createdAt,
        usd: usdPrice,
        user: relatedUser ? {
          id: relatedUser._id,  
          userId: relatedUser.userId,
          name: relatedUser.name,
          email: relatedUser.email,
          profileImage: relatedUser.profileImage,
          isPremium: relatedUser.isPremium,
          location: relatedUser.location,
          country: relatedUser.country
        } : {
          id: null,
          userId: null,
          name: transactionType === 'Recharge'
            ? (h.paymentGateway ? `${h.paymentGateway} Payment` : 'Wallet Recharge')
            : (transactionType === 'Exchange'
              ? 'Beans Converted'
              : (isCredit ? 'Admin Credit' : 'Admin Deduction')),
          profileImage: null
        }
      };
    });

    return {
            totalCoinsSold,
      soldUsersList,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit)
      }
    };
  }

  async getSellerDashboard(sellerId: string) {
    const sellerObjectId = new mongoose.Types.ObjectId(sellerId);

    const seller = await User.findById(sellerId)
      .select('userId name coins coinSellerCoins beans mobile whatsapp country countryId profileImage coinSellerPaymentMethods securityDeposit activeFrame isCoinseller isCoinsellerActive selectedRoleTag isBd isCustomerService isCs isAgency isBecomeHost isAgencyHost userRole agency ownedAgency')
      .populate('profileImage')
      .populate('countryId')
      .populate('coinSellerPaymentMethods.qrCode')
      .populate({ path: 'activeFrame', populate: { path: 'media' } });
    if (!seller) throw new Error('Seller not found');
    if (!seller.isCoinseller && (seller.coinSellerCoins || 0) <= 0) {
      throw new Error('You are not authorized as a coin seller');
    }

    const sinceDate = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

    // 1. Calculate 30-day member recharge sales
    const salesMatch30Days = {
      userId: sellerObjectId,
      amount: { $lt: 0 },
      createdAt: { $gte: sinceDate },
      $or: [
        { type: { $in: ['transfer', 'beans_to_coins', 'coinseller', 'recharge'] } },
        { wallet: 'coinSellerCoins' },
        { transferTarget: { $in: ['user', 'coinseller'] } },
        { paymentGateway: 'CoinSeller' },
      ],
    };
    const salesAggregation30 = await CoinHistory.aggregate([
      { $match: salesMatch30Days },
      {
        $group: {
          _id: null,
          totalCoinsSold: { $sum: { $abs: '$amount' } },
          dealsCount: { $sum: 1 },
        },
      },
    ]);
    const dealsLast30Days = salesAggregation30[0]?.totalCoinsSold || 0;
    const dealsCountLast30Days = salesAggregation30[0]?.dealsCount || 0;

    const uniqueCustomers30 = await CoinHistory.distinct('relatedUserId', {
      ...salesMatch30Days,
      relatedUserId: { $exists: true, $ne: null, $nin: [sellerObjectId] },
    });
    const buyersCount30Days = uniqueCustomers30.filter(Boolean).length;

    // 2. Calculate lifetime member recharge sales
    const salesMatchLifetime = {
      userId: sellerObjectId,
      amount: { $lt: 0 },
      $or: [
        { type: { $in: ['transfer', 'beans_to_coins', 'coinseller', 'recharge'] } },
        { wallet: 'coinSellerCoins' },
        { transferTarget: { $in: ['user', 'coinseller'] } },
        { paymentGateway: 'CoinSeller' },
      ],
    };
    const salesAggregationLifetime = await CoinHistory.aggregate([
      { $match: salesMatchLifetime },
      {
        $group: {
          _id: null,
          totalCoinsSold: { $sum: { $abs: '$amount' } },
          dealsCount: { $sum: 1 },
        },
      },
    ]);
    const totalCoinsSold = salesAggregationLifetime[0]?.totalCoinsSold || dealsLast30Days;
    const totalDealsCount = salesAggregationLifetime[0]?.dealsCount || dealsCountLast30Days;

    const uniqueCustomersLifetime = await CoinHistory.distinct('relatedUserId', {
      ...salesMatchLifetime,
      relatedUserId: { $exists: true, $ne: null, $nin: [sellerObjectId] },
    });
    const customerNumbers = uniqueCustomersLifetime.filter(Boolean).length || buyersCount30Days;

    // 3. Dynamic rank and badge
    let coinSellerRank = 1;
    let badge = 'Active Seller';
    try {
      const ranked = await this.rankingService.getRankedSellers({
        country: (seller.countryId as any)?.code || seller.country,
        category: ((seller as any).coinsellerCategory === 'normal' ? 'normal' : 'recharge_service'),
        limit: 100,
        includeExcluded: false,
      });
      const found: any = ranked.sellers.find((s: any) => s.seller._id.toString() === seller._id.toString());
      if (found) {
        coinSellerRank = found.rank;
        badge = found.badge;
      }
    } catch {}

    // 4. Online presence
    let ioServer: any = null;
    try { ioServer = Container.get('socket'); } catch {}
    const sellerIdStr = seller._id.toString();
    const userRoom = ioServer?.sockets?.adapter?.rooms?.get(`user_${sellerIdStr}`);
    const isSocketOnline = Boolean(userRoom && userRoom.size > 0);
    const twoMinutesAgo = Date.now() - 2 * 60 * 1000;
    const isRecentActive = (seller as any).lastActiveAt ? new Date((seller as any).lastActiveAt).getTime() > twoMinutesAgo : false;
    const isOnline = isSocketOnline || (!ioServer && (seller as any).isOnline === true && isRecentActive);

    const formatCoinsAbbr = (n: number) => {
      if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + 'M';
      if (n >= 1_000) return (n / 1_000).toFixed(1) + 'K';
      return n.toString();
    };

    const resolvedFrame = await resolveUserActiveFrame(seller);

    return {
      userId: seller.userId,
      name: seller.name,
      isCoinseller: Boolean(seller.isCoinseller),
      isCoinsellerActive: Boolean(seller.isCoinseller && seller.isCoinsellerActive !== false),
      mobile: seller.mobile,
      whatsapp: seller.whatsapp,
      countryCode: (seller.countryId as any)?.code || seller.country || null,
      profileImage: seller.profileImage,
      activeFrame: resolvedFrame,
      paymentMethods: seller.coinSellerPaymentMethods ? {
        upiId: seller.coinSellerPaymentMethods.upiId || '',
        qrCode: toPlainObject(seller.coinSellerPaymentMethods.qrCode) || null,
        bankDetails: seller.coinSellerPaymentMethods.bankDetails || null,
        acceptedMethods: seller.coinSellerPaymentMethods.acceptedMethods || [],
        paymentInstructions: seller.coinSellerPaymentMethods.paymentInstructions || ''
      } : null,
      availableBalance: seller.coinSellerCoins || 0,
      coinSellerBalance: seller.coinSellerCoins || 0,
      userCoinsBalance: seller.coins || 0,
      beansBalance: seller.beans || 0,
      pendingBalance: 0,
      totalBalance: (seller.coinSellerCoins || 0) + ((seller as any).securityDeposit || 0),
      securityDeposit: (seller as any).securityDeposit || 0,
      totalCoinsSold,
      totalCoinsSoldFormatted: formatCoinsAbbr(totalCoinsSold),
      dealsLast30Days,
      dealsLast30DaysFormatted: formatCoinsAbbr(dealsLast30Days),
      dealsCount: dealsCountLast30Days,
      buyersCount: buyersCount30Days,
      totalDealsCount,
      customerNumbers,
      coinSellerRank,
      rank: coinSellerRank,
      badge,
      isTopSeller: coinSellerRank <= 3,
      isOnline,
      status: isOnline ? 'online' : 'offline',
    };
  }

  async convertBeansToCoins(
    userId: string,
    beansAmount: number,
    targetUserId?: number | string
  ) {
    if (!beansAmount || beansAmount <= 0) {
      throw new Error('Beans amount must be greater than zero');
    }

    const sender = await User.findById(userId);
    if (!sender) throw new Error('User not found');
    if ((sender.beans || 0) < beansAmount) {
      throw new Error('Insufficient beans balance');
    }

    let recipient = sender;
    if (targetUserId) {
      let foundTarget: any = null;
      const numTarget = Number(targetUserId);
      if (!isNaN(numTarget)) {
        foundTarget = await User.findOne({ userId: numTarget });
      }
      if (!foundTarget && mongoose.Types.ObjectId.isValid(String(targetUserId))) {
        foundTarget = await User.findById(targetUserId);
      }
      if (foundTarget && foundTarget._id.toString() !== sender._id.toString()) {
        recipient = foundTarget;
      } else if (!foundTarget && targetUserId) {
        throw new Error('Recipient user with specified ID not found');
      }
    }

    const appSettingService = Container.get(AppSettingService);
    const coinToBeanRateSelf = Number(await appSettingService.getSettingValue('coin_to_bean_rate') ?? 1);
    const coinToBeanRateOther = Number(await appSettingService.getSettingValue('bean_to_coin_rate_other') ?? 0.95);
    const minTransfer = Number(await appSettingService.getSettingValue('min_coin_to_bean_transfer') ?? 100);

    if (beansAmount < minTransfer) {
      throw new Error(`Minimum transfer amount is ${minTransfer} beans`);
    }

    const isTransfer = sender._id.toString() !== recipient._id.toString();
    const effectiveRate = isTransfer ? coinToBeanRateOther : coinToBeanRateSelf;
    const coinsToCredit = Math.floor(beansAmount * effectiveRate);
    if (coinsToCredit <= 0) {
      throw new Error('Converted coins value is too low');
    }

    const targetIsCoinseller = isTransfer ? Boolean(recipient.isCoinseller) : Boolean(sender.isCoinseller);

    return await runInTransaction(async (session) => {
      const sessionOpt = session ? { session } : {};

      // 1. Deduct beans from sender
      await User.findByIdAndUpdate(sender._id, {
        $inc: { beans: -beansAmount }
      }, sessionOpt);

      // 2. Create history record for sender's beans deduction
      await CoinHistory.create([{
        userId: sender._id,
        ...(isTransfer ? { relatedUserId: recipient._id } : {}),
        amount: -beansAmount,
        type: 'beans_to_coins',
        wallet: 'beans',
        transferTarget: isTransfer ? (recipient.isCoinseller ? 'coinseller' : 'user') : 'self',
        paymentGateway: 'CoinSeller',
        description: isTransfer
          ? `Converted ${beansAmount} beans to ${coinsToCredit} ${recipient.isCoinseller ? 'seller coins' : 'coins'} and transferred to ${recipient.name || 'User'} (ID: ${recipient.userId})`
          : `Exchanged ${beansAmount} beans to ${coinsToCredit} ${sender.isCoinseller ? 'seller coins' : 'coins'}`
      }], sessionOpt);

      // 3. Credit coins based on whether recipient (or sender for self) is a Coin Seller
      // RULE: If coinseller -> credit coinSellerCoins ONLY (not normal coins).
      //       If not coinseller -> credit normal coins and wealthCoins.
      if (isTransfer) {
        if (targetIsCoinseller) {
          await User.findByIdAndUpdate(recipient._id, {
            $inc: { coinSellerCoins: coinsToCredit }
          }, sessionOpt);

          await CoinHistory.create([{
            userId: recipient._id,
            relatedUserId: sender._id,
            amount: coinsToCredit,
            type: 'beans_to_coins',
            wallet: 'coinSellerCoins',
            transferTarget: 'coinseller',
            paymentGateway: 'CoinSeller',
            description: `Received ${coinsToCredit} seller coins converted from beans by ${sender.name || 'User'} (ID: ${sender.userId})`
          }], sessionOpt);
        } else {
          await User.findByIdAndUpdate(recipient._id, {
            $inc: { coins: coinsToCredit, wealthCoins: coinsToCredit }
          }, sessionOpt);

          await CoinHistory.create([{
            userId: recipient._id,
            relatedUserId: sender._id,
            amount: coinsToCredit,
            type: 'beans_to_coins',
            wallet: 'coins',
            transferTarget: 'user',
            paymentGateway: 'CoinSeller',
            description: `Received ${coinsToCredit} coins converted from beans by ${sender.name || 'User'} (ID: ${sender.userId})`
          }], sessionOpt);
        }
      } else {
        if (targetIsCoinseller) {
          // Self-exchange by Coin Seller -> goes directly into coinSellerCoins wallet
          await User.findByIdAndUpdate(sender._id, {
            $inc: { coinSellerCoins: coinsToCredit }
          }, sessionOpt);

          await CoinHistory.create([{
            userId: sender._id,
            amount: coinsToCredit,
            type: 'beans_to_coins',
            wallet: 'coinSellerCoins',
            transferTarget: 'self',
            paymentGateway: 'CoinSeller',
            description: `Exchanged ${beansAmount} beans to ${coinsToCredit} seller coins`
          }], sessionOpt);
        } else {
          // Self-exchange by Normal User -> goes to personal coins wallet
          await User.findByIdAndUpdate(sender._id, {
            $inc: { coins: coinsToCredit, wealthCoins: coinsToCredit }
          }, sessionOpt);

          await CoinHistory.create([{
            userId: sender._id,
            amount: coinsToCredit,
            type: 'beans_to_coins',
            wallet: 'coins',
            transferTarget: 'self',
            paymentGateway: 'CoinSeller',
            description: `Converted ${beansAmount} beans to ${coinsToCredit} coins`
          }], sessionOpt);
        }
      }

      // Send system message notifications
      try {
        if (isTransfer) {
          const creditedWalletName = targetIsCoinseller ? 'Coin Seller Balance' : 'Coins Balance';
          const newBal = targetIsCoinseller
            ? (recipient.coinSellerCoins || 0) + coinsToCredit
            : (recipient.coins || 0) + coinsToCredit;

          await this.chatService.sendSystemMessage(
            recipient._id.toString(),
            'Coins Received',
            `🎉 You have received ${coinsToCredit} ${targetIsCoinseller ? 'seller coins' : 'coins'} converted from beans by ${sender.name || 'User'} (ID: ${sender.userId}). Updated ${creditedWalletName}: ${newBal} Coins.`,
            {
              isRecharge: true,
              amount: coinsToCredit,
              fromUserId: sender.userId,
              fromUserName: sender.name,
              newBalance: newBal,
              wallet: targetIsCoinseller ? 'coinSellerCoins' : 'coins',
            }
          );
        } else {
          const creditedWalletName = targetIsCoinseller ? 'Coin Seller Balance' : 'Coins Balance';
          const newBal = targetIsCoinseller
            ? (sender.coinSellerCoins || 0) + coinsToCredit
            : (sender.coins || 0) + coinsToCredit;

          await this.chatService.sendSystemMessage(
            sender._id.toString(),
            'Beans Converted to Coins',
            `🎉 Successfully converted ${beansAmount} beans to ${coinsToCredit} ${targetIsCoinseller ? 'seller coins' : 'coins'}! Updated ${creditedWalletName}: ${newBal} Coins.`,
            {
              isRecharge: true,
              amount: coinsToCredit,
              fromUserId: sender.userId,
              fromUserName: sender.name,
              newBalance: newBal,
              wallet: targetIsCoinseller ? 'coinSellerCoins' : 'coins',
            }
          );
        }
      } catch (e: any) {
        console.warn(`[CoinSellerService] sendSystemMessage error: ${e.message}`);
      }

      return {
        success: true,
        message: isTransfer
          ? `Beans converted to coins and transferred to ${recipient.name || 'User'} (ID: ${recipient.userId}) successfully`
          : `Beans exchanged to ${targetIsCoinseller ? 'seller coins' : 'coins'} successfully`,
        beansDeducted: beansAmount,
        coinsCredited: coinsToCredit,
        wallet: targetIsCoinseller ? 'coinSellerCoins' : 'coins',
        isCoinseller: targetIsCoinseller,
        recipient: {
          id: recipient._id,
          userId: recipient.userId,
          name: recipient.name
        }
      };
    });
  }

  async convertCoinsToBeans(userId: string, coinsAmount: number) {
    if (!coinsAmount || coinsAmount <= 0) {
      throw new Error('Coins amount must be greater than zero');
    }

    const user = await User.findById(userId);
    if (!user) throw new Error('User not found');
    if ((user.coins || 0) < coinsAmount) {
      throw new Error('Insufficient coins balance');
    }

    const appSettingService = Container.get(AppSettingService);
    const coinToBeanRate = await appSettingService.getSettingValue('coin_to_bean_rate') || 1;

    const beansToCredit = coinsAmount * coinToBeanRate;

    return await runInTransaction(async (session) => {
      const sessionOpt = session ? { session } : {};

      // Deduct coins and add beans
      await User.findByIdAndUpdate(userId, {
        $inc: { coins: -coinsAmount, beans: beansToCredit }
      }, sessionOpt);

      // Create history record
      await CoinHistory.create([{
        userId: user._id,
        amount: -coinsAmount,
        type: 'coins_to_beans',
        description: `Converted ${coinsAmount} coins to ${beansToCredit} beans`
      }], sessionOpt);

      return {
        success: true,
        message: 'Coins converted to beans successfully',
        coinsDeducted: coinsAmount,
        beansCredited: beansToCredit
      };
    });
  }

  async checkUser(userId: number) {
    const user = await User.findOne({ userId })
      .populate('profileImage')
      .populate('countryId')
      .populate({ path: 'activeFrame', populate: { path: 'media' } });
    if (!user) {
      throw new Error('Recipient user with specified ID not found');
    }

    const { country, countryId, level, levelInfo, richLevelInfo, charmLevel, charmLevelInfo } =
      await getUserCountryAndLevels(user, this.levelService);
    const resolvedFrame = await resolveUserActiveFrame(user);

    return {
      id: user._id,
      userId: user.userId,
      name: user.name,
      email: user.email,
      profileImage: toPlainObject(user.profileImage),
      activeFrame: resolvedFrame,
      isPremium: user.isPremium,
      location: user.location,
      countryId,
      country,
      level,
      levelInfo,
      richLevelInfo,
      charmLevel,
      charmLevelInfo,
    };
  }

  /**
   * Get public paginated coin sellers list for app users (Recharge Service or Normal Recharge)
   * Ranked dynamically using the 30-day Coins Sold, Unique Users, and Online Duration metrics,
   * plus 7-Day New Seller Promotion and Country-Wise filtering.
   */
  async getPublicCoinSellersList(params: {
    currentUserId?: string;
    page?: number;
    limit?: number;
    country?: string;
    category?: 'normal' | 'recharge_service' | 'all';
    search?: string;
  }) {
    const rankingResult = await this.rankingService.getRankedSellers({
      currentUserId: params.currentUserId,
      page: params.page,
      limit: params.limit,
      country: params.country,
      category: params.category || 'recharge_service',
      search: params.search,
      includeExcluded: false,
    });

    const list = await Promise.all(
      rankingResult.sellers.map(async (item: any) => {
        const { seller, countryObj, coinsSold, uniqueUsersCount, onlineHours, isOnline, isNewSeller, rank, badge, score } = item;

        let dealsFormatted = coinsSold.toString();
        if (coinsSold >= 1_000_000) {
          dealsFormatted = (coinsSold / 1_000_000).toFixed(1) + 'M';
        } else if (coinsSold >= 1_000) {
          dealsFormatted = (coinsSold / 1_000).toFixed(1) + 'K';
        }

        const rawWhatsapp = String(seller.whatsapp || '').trim();
        const rawCountryCode = String(seller.whatsappCountryCode || '').trim();
        const cleanCountryCode = rawCountryCode.replace(/\D/g, '');
        let cleanWhatsapp = rawWhatsapp.replace(/\D/g, '');
        let fullWhatsapp = cleanWhatsapp;
        if (cleanCountryCode && cleanWhatsapp && !cleanWhatsapp.startsWith(cleanCountryCode)) {
          fullWhatsapp = `${cleanCountryCode}${cleanWhatsapp}`;
        }
        const whatsappUrl = fullWhatsapp ? `https://wa.me/${fullWhatsapp}` : '';

        let chatId: string | null = null;
        if (params.currentUserId && params.currentUserId !== seller._id.toString()) {
          try {
            const chat = await this.chatService.getOrCreateSingleChat(params.currentUserId, seller._id.toString());
            chatId = chat ? chat._id.toString() : null;
          } catch (err) {
            chatId = null;
          }
        }

        const resolvedFrame = await resolveUserActiveFrame(seller);

        return {
          _id: seller._id,
          userId: seller.userId,
          name: seller.name || 'Seller',
          profileImage: toPlainObject(seller.profileImage) || null,
          activeFrame: resolvedFrame,
          mobile: seller.mobile || '',
          whatsapp: seller.whatsapp || '',
          whatsappCountryCode: seller.whatsappCountryCode || '',
          coinsellerCountries: seller.coinsellerCountries || [],
          coinsellerCountryIds: seller.coinsellerCountryIds || [],
          whatsappUrl,
          chatId,
          country: seller.country || countryObj?.name || countryObj?.code || 'IND',
          countryObject: countryObj || null,
          rank,
          badge,
          isNewSeller,
          isTopSeller: rank <= 3,
          score: score || 0,
          buyersCount: uniqueUsersCount,
          dealsCount: item.dealsCount || 0,
          dealsLast30Days: coinsSold,
          dealsLast30DaysFormatted: item.dealsLast30DaysFormatted || dealsFormatted,
          coinsSold,
          totalCoinsSold: item.totalCoinsSold || coinsSold,
          totalCoinsSoldFormatted: item.totalCoinsSoldFormatted || dealsFormatted,
          totalDealsCount: item.totalDealsCount || item.dealsCount || 0,
          totalBuyersCount: item.totalBuyersCount || uniqueUsersCount,
          onlineHours,
          isOnline,
          status: isOnline ? 'online' : 'offline',
          sellerCategory: item.category || 'recharge_service',
          paymentMethods: seller.coinSellerPaymentMethods ? {
            upiId: seller.coinSellerPaymentMethods.upiId || '',
            qrCode: toPlainObject(seller.coinSellerPaymentMethods.qrCode) || null,
            bankDetails: seller.coinSellerPaymentMethods.bankDetails || null,
            acceptedMethods: seller.coinSellerPaymentMethods.acceptedMethods || [],
            selectedGateways: seller.coinSellerPaymentMethods.selectedGateways || seller.coinSellerPaymentMethods.acceptedMethods || [],
            paymentInstructions: seller.coinSellerPaymentMethods.paymentInstructions || ''
          } : null,
        };
      })
    );

    return {
      sellers: list,
      pagination: rankingResult.pagination,
      summary: rankingResult.settingsSummary,
    };
  }

  /**
   * Get dedicated CoinSeller Ranking with period filters (daily, weekly, monthly, alltime)
   */
  async getCoinSellerRanking(params: {
    currentUserId?: string;
    period?: string;
    country?: string;
    page?: number;
    limit?: number;
  }) {
    const period = (params.period || 'monthly').toLowerCase();
    const page = Math.max(1, params.page || 1);
    const limit = Math.max(1, Math.min(100, params.limit || 20));
    const skip = (page - 1) * limit;

    const query: any = { isCoinseller: true, isBlocked: false, isCoinsellerActive: { $ne: false } };

    let targetCountry: string | null = (params.country && params.country.trim() !== '' && params.country.trim().toLowerCase() !== 'all')
      ? params.country.trim()
      : null;

    if (!targetCountry && params.currentUserId) {
      const currentUser = await User.findById(params.currentUserId).select('country countryCode countryId').populate('countryId').lean();
      if (currentUser) {
        targetCountry = currentUser.countryCode || (currentUser.countryId as any)?.code || (currentUser.countryId as any)?.name || currentUser.country || null;
      }
    }

    if (targetCountry && targetCountry.toLowerCase() !== 'all') {
      const countryConditions: any[] = [];
      if (mongoose.Types.ObjectId.isValid(targetCountry)) {
        countryConditions.push({ _id: new mongoose.Types.ObjectId(targetCountry) });
      }
      countryConditions.push({ name: { $regex: new RegExp(`^${targetCountry}$`, 'i') } });
      countryConditions.push({ code: { $regex: new RegExp(`^${targetCountry}$`, 'i') } });

      const matchingCountries = await Country.find({ $or: countryConditions });
      const countryObjIds = matchingCountries.map(c => c._id);
      const countryNames = matchingCountries.map(c => c.name);
      const countryCodes = matchingCountries.map(c => c.code);

      const userCountryConditions: any[] = [
        { country: { $regex: new RegExp(`^${targetCountry}$`, 'i') } },
        { countryCode: { $regex: new RegExp(`^${targetCountry}$`, 'i') } },
        { nationality: { $regex: new RegExp(`^${targetCountry}$`, 'i') } },
        { coinsellerCountries: { $regex: new RegExp(`^${targetCountry}$`, 'i') } }
      ];
      if (mongoose.Types.ObjectId.isValid(targetCountry)) {
        userCountryConditions.push({ countryId: new mongoose.Types.ObjectId(targetCountry) });
        userCountryConditions.push({ coinsellerCountryIds: new mongoose.Types.ObjectId(targetCountry) });
      }
      if (countryObjIds.length > 0) {
        userCountryConditions.push({ countryId: { $in: countryObjIds } });
        userCountryConditions.push({ coinsellerCountryIds: { $in: countryObjIds } });
      }
      if (countryNames.length > 0) {
        userCountryConditions.push({ country: { $in: countryNames } });
        userCountryConditions.push({ nationality: { $in: countryNames } });
        userCountryConditions.push({ coinsellerCountries: { $in: countryNames } });
      }
      if (countryCodes.length > 0) {
        userCountryConditions.push({ countryCode: { $in: countryCodes } });
        userCountryConditions.push({ coinsellerCountries: { $in: countryCodes } });
      }
      query.$or = userCountryConditions;
    }

    let startDate: Date | null = null;
    const now = new Date();
    if (period === 'daily') {
      startDate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
    } else if (period === 'weekly') {
      const day = now.getDay();
      const diff = now.getDate() - day + (day === 0 ? -6 : 1);
      startDate = new Date(now.getFullYear(), now.getMonth(), diff, 0, 0, 0, 0);
    } else if (period === 'monthly') {
      startDate = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
    }

    const allSellers = await User.find(query)
      .select('_id userId name profileImage mobile whatsapp whatsappCountryCode country countryId coinsellerCountries coinsellerCountryIds coinSellerCoins coinSellerPaymentMethods createdAt activeFrame isCoinseller isCoinsellerActive selectedRoleTag isBd isCustomerService isCs isAgency isBecomeHost isAgencyHost userRole agency ownedAgency')
      .populate('profileImage')
      .populate('countryId')
      .populate('coinsellerCountryIds')
      .populate('coinSellerPaymentMethods.qrCode')
      .populate({ path: 'activeFrame', populate: { path: 'media' } })
      .lean();

    const rankedSellers = await Promise.all(
      allSellers.map(async (seller) => {
        const sellerObjectId = seller._id;
        const countryObj = await resolveCountryObject(seller as any);

        const matchQuery: any = {
          userId: sellerObjectId,
          type: 'transfer',
          amount: { $lt: 0 }
        };
        if (startDate) {
          matchQuery.createdAt = { $gte: startDate };
        }

        const salesAgg = await CoinHistory.aggregate([
          { $match: matchQuery },
          { $group: { _id: null, totalCoinsSold: { $sum: { $abs: '$amount' } } } }
        ]);
        const periodDeals = salesAgg[0]?.totalCoinsSold || 0;

        const uniqueCustomers = await CoinHistory.distinct('relatedUserId', matchQuery);
        const buyersCount = uniqueCustomers.length;

        return {
          seller,
          countryObj,
          periodDeals,
          buyersCount
        };
      })
    );

    rankedSellers.sort((a, b) => {
      if (b.periodDeals !== a.periodDeals) {
        return b.periodDeals - a.periodDeals;
      }
      return (b.seller.coinSellerCoins || 0) - (a.seller.coinSellerCoins || 0);
    });

    const total = rankedSellers.length;
    const paginatedRankings = rankedSellers.slice(skip, skip + limit);

    const rankings = await Promise.all(
      paginatedRankings.map(async (item, index) => {
        const { seller, countryObj, periodDeals, buyersCount } = item;
        const rank = skip + index + 1;

        let badge = 'Active Seller';
        if (rank === 1) badge = '#1 Top Gold Seller';
        else if (rank === 2) badge = '#2 Silver Seller';
        else if (rank === 3) badge = '#3 Bronze Seller';
        else if (rank <= 10) badge = 'Senior Seller';

        let dealsFormatted = periodDeals.toString();
        if (periodDeals >= 1_000_000) {
          dealsFormatted = (periodDeals / 1_000_000).toFixed(1) + 'M';
        } else if (periodDeals >= 1_000) {
          dealsFormatted = (periodDeals / 1_000).toFixed(1) + 'K';
        }

        const rawWhatsapp = String(seller.whatsapp || '').trim();
        const rawCountryCode = String((seller as any).whatsappCountryCode || '').trim();
        const cleanCountryCode = rawCountryCode.replace(/\D/g, '');
        let cleanWhatsapp = rawWhatsapp.replace(/\D/g, '');
        let fullWhatsapp = cleanWhatsapp;
        if (cleanCountryCode && cleanWhatsapp && !cleanWhatsapp.startsWith(cleanCountryCode)) {
          fullWhatsapp = `${cleanCountryCode}${cleanWhatsapp}`;
        }
        const whatsappUrl = fullWhatsapp ? `https://wa.me/${fullWhatsapp}` : '';

        let chatId: string | null = null;
        if (params.currentUserId && params.currentUserId !== seller._id.toString()) {
          try {
            const chat = await this.chatService.getOrCreateSingleChat(params.currentUserId, seller._id.toString());
            chatId = chat ? chat._id.toString() : null;
          } catch (err) {
            chatId = null;
          }
        }

        let ioServer: any = null;
        try { ioServer = Container.get('socket'); } catch {}
        const sellerIdStr = seller._id.toString();
        const userRoom = ioServer?.sockets?.adapter?.rooms?.get(`user_${sellerIdStr}`);
        const isSocketOnline = Boolean(userRoom && userRoom.size > 0);
        const twoMinutesAgo = Date.now() - 2 * 60 * 1000;
        const isRecentActive = (seller as any).lastActiveAt ? new Date((seller as any).lastActiveAt).getTime() > twoMinutesAgo : false;
        const isOnline = isSocketOnline || (!ioServer && (seller as any).isOnline === true && isRecentActive);

        const resolvedFrame = await resolveUserActiveFrame(seller);

        return {
          _id: seller._id,
          userId: seller.userId,
          name: seller.name || 'Seller',
          profileImage: toPlainObject(seller.profileImage) || null,
          activeFrame: resolvedFrame,
          mobile: seller.mobile || '',
          whatsapp: seller.whatsapp || '',
          whatsappCountryCode: (seller as any).whatsappCountryCode || '',
          coinsellerCountries: (seller as any).coinsellerCountries || [],
          coinsellerCountryIds: (seller as any).coinsellerCountryIds || [],
          whatsappUrl,
          chatId,
          country: seller.country || countryObj?.name || countryObj?.code || 'IND',
          countryObject: countryObj || null,
          rank,
          badge,
          isTopSeller: rank <= 3,
          isOnline,
          status: isOnline ? 'online' : 'offline',
          buyersCount,
          periodDeals,
          periodDealsFormatted: dealsFormatted,
          deals: periodDeals,
          dealsFormatted,
          dealsLast30Days: periodDeals,
          dealsLast30DaysFormatted: dealsFormatted,
          coinsSold: periodDeals,
          paymentMethods: seller.coinSellerPaymentMethods ? {
            upiId: seller.coinSellerPaymentMethods.upiId || '',
            qrCode: toPlainObject(seller.coinSellerPaymentMethods.qrCode) || null,
            bankDetails: seller.coinSellerPaymentMethods.bankDetails || null,
            acceptedMethods: seller.coinSellerPaymentMethods.acceptedMethods || [],
            paymentInstructions: seller.coinSellerPaymentMethods.paymentInstructions || ''
          } : null,
        };
      })
    );

    return {
      period,
      rankings,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit)
      }
    };
  }

  async getCoinSellerPackages(countryId?: string) {
    const coinService = Container.get(CoinService);
    return coinService.getPackages(countryId, 'seller');
  }

  async updateWhatsapp(
    sellerId: string,
    payload: { whatsapp?: string; countryCode?: string; phoneCode?: string | number }
  ) {
    const seller = await User.findById(sellerId).populate('profileImage').populate('countryId');
    if (!seller) throw new Error('Seller not found');
    if (!seller.isCoinseller) {
      if ((seller.coinSellerCoins || 0) > 0) {
        seller.isCoinseller = true;
        seller.isCoinsellerActive = true;
        await seller.save();
      } else {
        throw new Error('You are not authorized as a coin seller');
      }
    }

    const digits = String(payload.whatsapp || '').replace(/\D/g, '');
    if (digits.length < 7 || digits.length > 15) {
      throw new Error('Enter a valid WhatsApp number');
    }

    let prefix = String(payload.phoneCode || payload.countryCode || '').replace(/\D/g, '');
    if (!prefix && payload.countryCode) {
      const iso = String(payload.countryCode).trim().toUpperCase();
      const country = await Country.findOne({ code: { $regex: new RegExp(`^${iso}$`, 'i') } });
      prefix = String((country as any)?.phoneCode || (country as any)?.dialCode || '').replace(/\D/g, '');
    }

    const stored = prefix && !digits.startsWith(prefix) ? `+${prefix}${digits}` : (digits.startsWith('+') ? digits : `+${digits}`);
    seller.whatsapp = stored;
    if (prefix) {
      seller.whatsappCountryCode = `+${prefix}`;
    }
    await seller.save();

    return {
      userId: seller.userId,
      name: seller.name,
      isCoinseller: Boolean(seller.isCoinseller),
      isCoinsellerActive: Boolean(seller.isCoinseller && seller.isCoinsellerActive !== false),
      whatsapp: seller.whatsapp,
      whatsappCountryCode: seller.whatsappCountryCode || (prefix ? `+${prefix}` : null),
      mobile: seller.mobile,
      countryCode: payload.countryCode || null,
      profileImage: seller.profileImage,
    };
  }

  async updatePaymentMethods(
    sellerId: string,
    payload: {
      country?: string;
      selectedGateways?: string[] | string;
      methods?: any[] | string;
      upiId?: string;
      qrCode?: string;
      bankDetails?: {
        accountNumber?: string;
        ifscCode?: string;
        bankName?: string;
        accountHolderName?: string;
        accountType?: string;
        branchName?: string;
      };
      accountNumber?: string;
      ifscCode?: string;
      bankName?: string;
      accountHolderName?: string;
      accountType?: string;
      branchName?: string;
      acceptedMethods?: string[] | string;
      paymentInstructions?: string;
      instructions?: string;
    },
    file?: Express.Multer.File
  ) {
    const seller = await User.findById(sellerId).populate('profileImage').populate('coinSellerPaymentMethods.qrCode').populate('countryId');
    if (!seller) throw new Error('Seller not found');
    if (!seller.isCoinseller) {
      if ((seller.coinSellerCoins || 0) > 0) {
        seller.isCoinseller = true;
        seller.isCoinsellerActive = true;
        await seller.save();
      } else {
        throw new Error('You are not authorized as a coin seller');
      }
    }

    if (!seller.coinSellerPaymentMethods) {
      seller.coinSellerPaymentMethods = {};
    }

    if (payload.country !== undefined) {
      seller.coinSellerPaymentMethods.country = payload.country.trim();
    }

    if (payload.upiId !== undefined) {
      seller.coinSellerPaymentMethods.upiId = payload.upiId.trim();
    }

    if (file) {
      const uploadResults = await this.cloudinaryService.uploadMedia(MediaType.image, [file], 'coin-seller-qr');
      const media = await this.mediaService.createMedia(uploadResults[0]);
      seller.coinSellerPaymentMethods.qrCode = media._id as mongoose.Types.ObjectId;
    } else if (payload.qrCode && mongoose.Types.ObjectId.isValid(payload.qrCode)) {
      seller.coinSellerPaymentMethods.qrCode = new mongoose.Types.ObjectId(payload.qrCode);
    }

    const bankDetails: any = seller.coinSellerPaymentMethods.bankDetails || {};
    let bankDetailsUpdated = false;

    if (typeof payload.bankDetails === 'string') {
      try {
        const parsed = JSON.parse(payload.bankDetails);
        Object.assign(bankDetails, parsed);
        bankDetailsUpdated = true;
      } catch (e) {
        // ignore parse error
      }
    } else if (payload.bankDetails && typeof payload.bankDetails === 'object') {
      Object.assign(bankDetails, payload.bankDetails);
      bankDetailsUpdated = true;
    }

    if (payload.accountNumber !== undefined) {
      bankDetails.accountNumber = payload.accountNumber;
      bankDetailsUpdated = true;
    }
    if (payload.ifscCode !== undefined) {
      bankDetails.ifscCode = payload.ifscCode;
      bankDetailsUpdated = true;
    }
    if (payload.bankName !== undefined) {
      bankDetails.bankName = payload.bankName;
      bankDetailsUpdated = true;
    }
    if (payload.accountHolderName !== undefined) {
      bankDetails.accountHolderName = payload.accountHolderName;
      bankDetailsUpdated = true;
    }
    if (payload.accountType !== undefined) {
      bankDetails.accountType = payload.accountType;
      bankDetailsUpdated = true;
    }
    if (payload.branchName !== undefined) {
      bankDetails.branchName = payload.branchName;
      bankDetailsUpdated = true;
    }

    if (bankDetailsUpdated) {
      seller.coinSellerPaymentMethods.bankDetails = bankDetails;
    }

    if (payload.acceptedMethods !== undefined) {
      if (Array.isArray(payload.acceptedMethods)) {
        seller.coinSellerPaymentMethods.acceptedMethods = payload.acceptedMethods;
      } else if (typeof payload.acceptedMethods === 'string') {
        try {
          const parsed = JSON.parse(payload.acceptedMethods);
          if (Array.isArray(parsed)) {
            seller.coinSellerPaymentMethods.acceptedMethods = parsed;
          } else {
            seller.coinSellerPaymentMethods.acceptedMethods = payload.acceptedMethods.split(',').map((s: string) => s.trim()).filter(Boolean);
          }
        } catch {
          seller.coinSellerPaymentMethods.acceptedMethods = payload.acceptedMethods.split(',').map((s: string) => s.trim()).filter(Boolean);
        }
      }
    }

    if (payload.selectedGateways !== undefined) {
      if (Array.isArray(payload.selectedGateways)) {
        seller.coinSellerPaymentMethods.selectedGateways = payload.selectedGateways;
      } else if (typeof payload.selectedGateways === 'string') {
        try {
          const parsed = JSON.parse(payload.selectedGateways);
          if (Array.isArray(parsed)) {
            seller.coinSellerPaymentMethods.selectedGateways = parsed;
          } else {
            seller.coinSellerPaymentMethods.selectedGateways = payload.selectedGateways.split(',').map((s: string) => s.trim()).filter(Boolean);
          }
        } catch {
          seller.coinSellerPaymentMethods.selectedGateways = payload.selectedGateways.split(',').map((s: string) => s.trim()).filter(Boolean);
        }
      }
      if (!payload.acceptedMethods && seller.coinSellerPaymentMethods.selectedGateways?.length) {
        seller.coinSellerPaymentMethods.acceptedMethods = seller.coinSellerPaymentMethods.selectedGateways;
      }
    }

    if (payload.methods !== undefined) {
      if (Array.isArray(payload.methods)) {
        seller.coinSellerPaymentMethods.methods = payload.methods;
      } else if (typeof payload.methods === 'string') {
        try {
          const parsed = JSON.parse(payload.methods);
          if (Array.isArray(parsed)) {
            seller.coinSellerPaymentMethods.methods = parsed;
          }
        } catch {
          // ignore parse error
        }
      }
    }

    const instructions = payload.paymentInstructions !== undefined ? payload.paymentInstructions : payload.instructions;
    if (instructions !== undefined) {
      seller.coinSellerPaymentMethods.paymentInstructions = instructions;
    }

    await seller.save();

    const updatedSeller = await User.findById(seller._id).populate('coinSellerPaymentMethods.qrCode').populate('countryId');
    const countryCode = payload.country || updatedSeller?.coinSellerPaymentMethods?.country || (updatedSeller?.countryId as any)?.code || updatedSeller?.country || 'IN';
    const availableGateways = await this.getAvailableGatewaysForCountry(countryCode);

    return {
      userId: updatedSeller?.userId,
      name: updatedSeller?.name,
      country: countryCode,
      availableGateways,
      paymentMethods: updatedSeller?.coinSellerPaymentMethods ? {
        country: updatedSeller.coinSellerPaymentMethods.country || countryCode,
        upiId: updatedSeller.coinSellerPaymentMethods.upiId || '',
        qrCode: toPlainObject(updatedSeller.coinSellerPaymentMethods.qrCode) || null,
        bankDetails: updatedSeller.coinSellerPaymentMethods.bankDetails || null,
        acceptedMethods: updatedSeller.coinSellerPaymentMethods.acceptedMethods || [],
        selectedGateways: updatedSeller.coinSellerPaymentMethods.selectedGateways || updatedSeller.coinSellerPaymentMethods.acceptedMethods || [],
        methods: updatedSeller.coinSellerPaymentMethods.methods || [],
        paymentInstructions: updatedSeller.coinSellerPaymentMethods.paymentInstructions || ''
      } : null
    };
  }

  async getPaymentMethods(identifier: string | number, countryFilter?: string) {
    let query: any = {};
    if (typeof identifier === 'number' || (!isNaN(Number(identifier)) && String(identifier).length >= 5)) {
      query = { userId: Number(identifier) };
    } else if (mongoose.Types.ObjectId.isValid(identifier)) {
      query = { _id: new mongoose.Types.ObjectId(identifier) };
    } else {
      throw new Error('Invalid seller identifier');
    }

    const seller = await User.findOne(query)
      .select('userId name mobile whatsapp whatsappCountryCode country countryId coinsellerCountries coinsellerCountryIds profileImage isOnline lastActiveAt isCoinseller isCoinsellerActive selectedRoleTag isBd isCustomerService isCs isAgency isBecomeHost isAgencyHost userRole agency ownedAgency coinsellerCategory coinSellerCoins coinSellerPaymentMethods coinsellerJoinedAt createdAt activeFrame')
      .populate('profileImage')
      .populate('coinSellerPaymentMethods.qrCode')
      .populate('countryId')
      .populate('coinsellerCountryIds')
      .populate({ path: 'activeFrame', populate: { path: 'media' } });

    if (!seller) throw new Error('Seller not found');
    if (!seller.isCoinseller && (seller.coinSellerCoins || 0) <= 0) {
      throw new Error('You are not authorized as a coin seller');
    }

    const countryObj = await resolveCountryObject(seller);
    const countryCode = countryFilter || seller.coinSellerPaymentMethods?.country || countryObj?.code || seller.country || 'IN';
    const availableGateways = await this.getAvailableGatewaysForCountry(countryCode);

    const sellerObjectId = seller._id;
    const sinceDate = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

    // 1. Last 30 days member recharge sales
    const historyMatch = {
      userId: sellerObjectId,
      amount: { $lt: 0 },
      createdAt: { $gte: sinceDate },
      $or: [
        { type: { $in: ['transfer', 'beans_to_coins', 'coinseller', 'recharge'] } },
        { wallet: 'coinSellerCoins' },
        { transferTarget: { $in: ['user', 'coinseller'] } },
        { paymentGateway: 'CoinSeller' },
      ],
    };
    const dealsAgg = await CoinHistory.aggregate([
      { $match: historyMatch },
      {
        $group: {
          _id: null,
          totalCoinsSold: { $sum: { $abs: '$amount' } },
          dealsCount: { $sum: 1 },
        },
      },
    ]);
    const coinsSold30Days = dealsAgg[0]?.totalCoinsSold || 0;
    const dealsCount30Days = dealsAgg[0]?.dealsCount || 0;

    const uniqueBuyers30Days = await CoinHistory.distinct('relatedUserId', {
      ...historyMatch,
      relatedUserId: { $exists: true, $ne: null, $nin: [sellerObjectId] },
    });
    const buyersCount30Days = uniqueBuyers30Days.filter(Boolean).length;

    // 2. Lifetime member recharge sales
    const lifetimeMatch = {
      userId: sellerObjectId,
      amount: { $lt: 0 },
      $or: [
        { type: { $in: ['transfer', 'beans_to_coins', 'coinseller', 'recharge'] } },
        { wallet: 'coinSellerCoins' },
        { transferTarget: { $in: ['user', 'coinseller'] } },
        { paymentGateway: 'CoinSeller' },
      ],
    };
    const lifetimeAgg = await CoinHistory.aggregate([
      { $match: lifetimeMatch },
      {
        $group: {
          _id: null,
          totalCoinsSold: { $sum: { $abs: '$amount' } },
          dealsCount: { $sum: 1 },
        },
      },
    ]);
    const lifetimeCoinsSold = lifetimeAgg[0]?.totalCoinsSold || coinsSold30Days;
    const lifetimeDealsCount = lifetimeAgg[0]?.dealsCount || dealsCount30Days;
    const lifetimeBuyers = await CoinHistory.distinct('relatedUserId', {
      ...lifetimeMatch,
      relatedUserId: { $exists: true, $ne: null, $nin: [sellerObjectId] },
    });
    const lifetimeBuyersCount = lifetimeBuyers.filter(Boolean).length || buyersCount30Days;

    // 3. Real-time online presence with socket check
    let ioServer: any = null;
    try { ioServer = Container.get('socket'); } catch {}
    const sellerIdStr = seller._id.toString();
    const userRoom = ioServer?.sockets?.adapter?.rooms?.get(`user_${sellerIdStr}`);
    const isSocketOnline = Boolean(userRoom && userRoom.size > 0);
    const twoMinutesAgo = Date.now() - 2 * 60 * 1000;
    const isRecentActive = seller.lastActiveAt ? new Date(seller.lastActiveAt).getTime() > twoMinutesAgo : false;
    const isOnline = isSocketOnline || (!ioServer && seller.isOnline === true && isRecentActive);

    // 4. WhatsApp link
    const rawWhatsapp = String(seller.whatsapp || '').trim();
    const rawCountryCode = String((seller as any).whatsappCountryCode || '').trim();
    const cleanCountryCode = rawCountryCode.replace(/\D/g, '');
    let cleanWhatsapp = rawWhatsapp.replace(/\D/g, '');
    let fullWhatsapp = cleanWhatsapp;
    if (cleanCountryCode && cleanWhatsapp && !cleanWhatsapp.startsWith(cleanCountryCode)) {
      fullWhatsapp = `${cleanCountryCode}${cleanWhatsapp}`;
    }
    const whatsappUrl = fullWhatsapp ? `https://wa.me/${fullWhatsapp}` : '';

    // 5. Rank and Badge in Category & Country
    let sellerRank = 1;
    let sellerBadge = 'Active Seller';
    let isNewSeller = false;
    try {
      const ranked = await this.rankingService.getRankedSellers({
        country: countryObj?.code || seller.country,
        category: (seller.coinsellerCategory === 'normal' ? 'normal' : 'recharge_service'),
        limit: 100,
        includeExcluded: false,
      });
      const found: any = ranked.sellers.find((s: any) => s.seller._id.toString() === seller._id.toString());
      if (found) {
        sellerRank = found.rank;
        sellerBadge = found.badge;
        isNewSeller = Boolean(found.isNewSeller);
      }
    } catch {}

    const formatCoinsAbbr = (n: number) => {
      if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + 'M';
      if (n >= 1_000) return (n / 1_000).toFixed(1) + 'K';
      return n.toString();
    };

    const resolvedFrame = await resolveUserActiveFrame(seller);

    return {
      sellerId: seller._id,
      _id: seller._id,
      userId: seller.userId,
      name: seller.name || 'Seller',
      profileImage: toPlainObject(seller.profileImage) || null,
      activeFrame: resolvedFrame,
      mobile: seller.mobile || '',
      whatsapp: seller.whatsapp || '',
      whatsappCountryCode: (seller as any).whatsappCountryCode || '',
      coinsellerCountries: (seller as any).coinsellerCountries || [],
      coinsellerCountryIds: (seller as any).coinsellerCountryIds || [],
      whatsappUrl,
      country: countryObj || countryCode,
      countryObject: countryObj || null,
      rank: sellerRank,
      badge: sellerBadge,
      isTopSeller: sellerRank <= 3,
      isNewSeller,
      isOnline,
      status: isOnline ? 'online' : 'offline',
      dealsLast30Days: coinsSold30Days,
      dealsLast30DaysFormatted: formatCoinsAbbr(coinsSold30Days),
      coinsSold: coinsSold30Days,
      dealsCount: dealsCount30Days,
      buyersCount: buyersCount30Days,
      totalCoinsSold: lifetimeCoinsSold,
      totalCoinsSoldFormatted: formatCoinsAbbr(lifetimeCoinsSold),
      totalDealsCount: lifetimeDealsCount,
      totalBuyersCount: lifetimeBuyersCount,
      availableBalance: seller.coinSellerCoins || 0,
      coinSellerCoins: seller.coinSellerCoins || 0,
      sellerCategory: seller.coinsellerCategory || 'recharge_service',
      availableGateways,
      paymentMethods: seller.coinSellerPaymentMethods ? {
        country: seller.coinSellerPaymentMethods.country || countryCode,
        upiId: seller.coinSellerPaymentMethods.upiId || '',
        qrCode: toPlainObject(seller.coinSellerPaymentMethods.qrCode) || null,
        bankDetails: seller.coinSellerPaymentMethods.bankDetails || null,
        acceptedMethods: seller.coinSellerPaymentMethods.acceptedMethods || [],
        selectedGateways: seller.coinSellerPaymentMethods.selectedGateways || seller.coinSellerPaymentMethods.acceptedMethods || [],
        methods: seller.coinSellerPaymentMethods.methods || [],
        paymentInstructions: seller.coinSellerPaymentMethods.paymentInstructions || ''
      } : null
    };
  }

  public async getAvailableGatewaysForCountry(countryCode?: string) {
    const code = (countryCode || '').trim().toUpperCase();
    const PaymentMethodModel = mongoose.model('PaymentMethod');
    const PayoutMethodModel = mongoose.model('PayoutMethod');

    const paymentQuery: any = { isActive: true, targetAudience: { $in: ['all', 'seller'] } };
    if (code && code !== 'ALL') {
      paymentQuery.countries = { $in: [code, 'ALL', '*'] };
    }
    const methods = await PaymentMethodModel.find(paymentQuery).sort({ gateway: 1 }).lean();

    const payoutQuery: any = { isActive: true };
    if (code && code !== 'ALL') {
      payoutQuery.countries = { $in: [code, 'ALL', '*'] };
    }
    const payoutMethods = await PayoutMethodModel.find(payoutQuery).populate('media').sort({ name: 1 }).lean();
    const appSettingService = Container.get(AppSettingService);

    const gatewaySettingKeys: Record<string, string> = {
      razorpay: 'payment_gateway_razorpay_enabled',
      cashfree: 'payment_gateway_cashfree_enabled',
      pandapay: 'payment_gateway_pandapay_enabled',
      googleplay: 'payment_gateway_googleplay_enabled',
      applepay: 'payment_gateway_applepay_enabled',
    };

    const gatewayList: any[] = [];

    for (const m of methods as any[]) {
      if (m.showInApp === false) continue;
      const gwKey = (m.gateway || '').toLowerCase();
      const settingKey = gatewaySettingKeys[gwKey];
      if (settingKey) {
        const enabled = await appSettingService.getSettingValue(settingKey);
        const isFalsy = enabled === false || enabled === 'false' || enabled === '0' || enabled === 0;
        if (isFalsy) continue;
      }

      gatewayList.push({
        key: m.gateway,
        gateway: m.gateway,
        name: m.displayName,
        displayName: m.displayName,
        type: 'gateway',
        countries: m.countries,
        targetAudience: m.targetAudience,
      });
    }

    for (const p of payoutMethods as any[]) {
      gatewayList.push({
        key: p.name?.toLowerCase().replace(/\s+/g, '_'),
        gateway: p.name?.toLowerCase().replace(/\s+/g, '_'),
        name: p.name,
        displayName: p.name,
        type: 'payout',
        countries: p.countries,
        fields: p.fields || [],
        media: toPlainObject(p.media),
        instructions: p.instructions || '',
      });
    }

    // Default regional presets if none explicitly configured in DB
    if (code === 'BD' || code === 'BDT' || code === 'BANGLADESH') {
      const exists = (k: string) => gatewayList.some(g => g.key === k || g.gateway === k);
      if (!exists('bkash')) gatewayList.push({ key: 'bkash', gateway: 'bkash', name: 'bKash', displayName: 'bKash (Taka)', type: 'mobile_wallet', countries: ['BD'] });
      if (!exists('nagad')) gatewayList.push({ key: 'nagad', gateway: 'nagad', name: 'Nagad', displayName: 'Nagad (Taka)', type: 'mobile_wallet', countries: ['BD'] });
      if (!exists('rocket')) gatewayList.push({ key: 'rocket', gateway: 'rocket', name: 'Rocket', displayName: 'Rocket (Taka)', type: 'mobile_wallet', countries: ['BD'] });
      if (!exists('bank')) gatewayList.push({ key: 'bank', gateway: 'bank', name: 'Bank Transfer', displayName: 'Bank Transfer (BDT)', type: 'bank', countries: ['BD'] });
    } else if (code === 'PK' || code === 'PAKISTAN') {
      const exists = (k: string) => gatewayList.some(g => g.key === k || g.gateway === k);
      if (!exists('easypaisa')) gatewayList.push({ key: 'easypaisa', gateway: 'easypaisa', name: 'Easypaisa', displayName: 'Easypaisa', type: 'mobile_wallet', countries: ['PK'] });
      if (!exists('jazzcash')) gatewayList.push({ key: 'jazzcash', gateway: 'jazzcash', name: 'JazzCash', displayName: 'JazzCash', type: 'mobile_wallet', countries: ['PK'] });
      if (!exists('bank')) gatewayList.push({ key: 'bank', gateway: 'bank', name: 'Bank Transfer', displayName: 'Bank Transfer (PKR)', type: 'bank', countries: ['PK'] });
    } else if (gatewayList.length === 0 || code === 'IN' || code === 'IND' || code === 'INDIA') {
      const exists = (k: string) => gatewayList.some(g => g.key === k || g.gateway === k);
      if (!exists('upi')) gatewayList.push({ key: 'upi', gateway: 'upi', name: 'UPI', displayName: 'UPI (GPay / PhonePe / Paytm / QR)', type: 'upi', countries: ['IN'] });
      if (!exists('bank')) gatewayList.push({ key: 'bank', gateway: 'bank', name: 'Bank Account', displayName: 'Bank Transfer (IMPS / NEFT)', type: 'bank', countries: ['IN', 'ALL'] });
      if (!exists('razorpay')) gatewayList.push({ key: 'razorpay', gateway: 'razorpay', name: 'Razorpay', displayName: 'Razorpay Gateway', type: 'gateway', countries: ['IN'] });
      if (!exists('cashfree')) gatewayList.push({ key: 'cashfree', gateway: 'cashfree', name: 'Cashfree', displayName: 'Cashfree Gateway', type: 'gateway', countries: ['IN'] });
    }

    return gatewayList;
  }
}


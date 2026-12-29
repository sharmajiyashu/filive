import { Service, Container, Inject } from 'typedi';
import mongoose from 'mongoose';
import bcrypt from 'bcrypt';
import User from '../../models/User';
import { BannedDevice } from '../../models/BannedDevice';
import AgencyHost from '../../models/AgencyHost';
import Agency from '../../models/Agency';
import CoinHistory, { NON_COMPLETED_COIN_STATUSES, buildCoinsellerSalesMatch } from '../../models/CoinHistory';
import Country from '../../models/Country';
import Follow from '../../models/Follow';
import UserVisitor from '../../models/UserVisitor';
import Block from '../../models/Block';
import FamilyMember from '../../models/FamilyMember';
import FriendRequest from '../../models/FriendRequest';
import Story from '../../models/Story';
import { LevelService } from '../app/LevelService';
import { attachUserCountryAndAge, getUserCountryAndLevels, ageFromDob } from '../../utils/userLookup';
import { resolveCountryFromSignals } from '../../utils/phoneCountry';
import { FirebasePushService } from '../common/FirebasePushService';
import AppLogger from '../../api/loaders/logger';

type RestrictionBlockType = 'permanent' | 'temporary' | 'instant' | 'device_ban';

export interface RestrictionNotifyResult {
  user: any;
  restriction: {
    reason: string;
    blockedUntil: Date | null;
    blockType: RestrictionBlockType | 'none';
    isBlocked: boolean;
    instantBlock: boolean;
    deviceBan: boolean;
  };
  notified: { socket: boolean; push: boolean };
}

@Service()
export class UserService {
  constructor(@Inject() private firebasePushService: FirebasePushService) { }

  /**
   * Mobile clients should listen for socket event `account_blocked` and clear session/logout.
   * Payload: { type, reason, blockedUntil, blockType, isBlocked, instantBlock, deviceBan }
   * FCM data uses the same keys (all string values).
   */
  private async notifyAccountBlocked(
    user: any,
    blockType: RestrictionBlockType
  ): Promise<{ socket: boolean; push: boolean }> {
    const userId = user._id.toString();
    const reason = user.blockReason || 'Your account has been restricted by Admin';
    const blockedUntilIso = user.blockedUntil ? new Date(user.blockedUntil).toISOString() : '';
    const payload = {
      type: 'account_blocked',
      reason,
      blockedUntil: blockedUntilIso,
      blockType,
      isBlocked: 'true',
      instantBlock: user.instantBlock ? 'true' : 'false',
      deviceBan: user.deviceBan ? 'true' : 'false',
    };

    let socketNotified = false;
    let pushNotified = false;

    try {
      const io = Container.get('socket') as any;
      if (io) {
        const room = `user_${userId}`;
        const sockets = typeof io.in === 'function' && io.in(room).fetchSockets
          ? await io.in(room).fetchSockets()
          : [];

        if (sockets.length > 0) {
          for (const s of sockets) {
            s.emit('account_blocked', {
              ...payload,
              isBlocked: true,
              instantBlock: !!user.instantBlock,
              deviceBan: !!user.deviceBan,
            });
            s.disconnect(true);
          }
        } else {
          io.to(room).emit('account_blocked', {
            ...payload,
            isBlocked: true,
            instantBlock: !!user.instantBlock,
            deviceBan: !!user.deviceBan,
          });
        }
        socketNotified = true;
      }
    } catch (err) {
      AppLogger.warn(`account_blocked socket notify failed for ${userId}: ${err}`);
    }

    try {
      const untilText = blockedUntilIso
        ? ` Until: ${new Date(blockedUntilIso).toLocaleString()}`
        : ' This restriction is permanent.';
      await this.firebasePushService.notifyUser(userId, {
        title: 'Account Restricted',
        body: `${reason}.${untilText}`,
        data: payload,
      });
      pushNotified = true;
    } catch (err) {
      AppLogger.warn(`account_blocked push notify failed for ${userId}: ${err}`);
    }

    return { socket: socketNotified, push: pushNotified };
  }

  private async notifyAccountUnblocked(user: any): Promise<{ socket: boolean; push: boolean }> {
    const userId = user._id.toString();
    const payload = {
      type: 'account_unblocked',
      reason: '',
      blockedUntil: '',
      blockType: 'none',
      isBlocked: 'false',
      instantBlock: 'false',
      deviceBan: 'false',
    };

    let socketNotified = false;
    let pushNotified = false;

    try {
      const io = Container.get('socket') as any;
      if (io) {
        io.to(`user_${userId}`).emit('account_unblocked', {
          type: 'account_unblocked',
          isBlocked: false,
        });
        socketNotified = true;
      }
    } catch (err) {
      AppLogger.warn(`account_unblocked socket notify failed for ${userId}: ${err}`);
    }

    try {
      await this.firebasePushService.notifyUser(userId, {
        title: 'Account Restored',
        body: 'Your account restriction has been removed. You can use the app again.',
        data: payload,
      });
      pushNotified = true;
    } catch (err) {
      AppLogger.warn(`account_unblocked push notify failed for ${userId}: ${err}`);
    }

    return { socket: socketNotified, push: pushNotified };
  }

  private buildRestrictionResult(
    user: any,
    blockType: RestrictionBlockType | 'none',
    notified: { socket: boolean; push: boolean }
  ): RestrictionNotifyResult {
    return {
      user,
      restriction: {
        reason: user.blockReason || '',
        blockedUntil: user.blockedUntil || null,
        blockType,
        isBlocked: !!user.isBlocked,
        instantBlock: !!user.instantBlock,
        deviceBan: !!user.deviceBan,
      },
      notified,
    };
  }
  public async getUsers(pagination: { page: number; limit: number }, filters: any) {
    const { page, limit } = pagination;
    const { search, city, state, role } = filters;

    const query: any = {};
    if (search) {
      query.$or = [
        { name: { $regex: search, $options: 'i' } },
        { email: { $regex: search, $options: 'i' } },
        { mobile: { $regex: search, $options: 'i' } }
      ];

      const searchNumber = Number(search);
      if (!isNaN(searchNumber)) {
        query.$or.push({ userId: searchNumber });
      }
    }
    if (city) query['location.city'] = city;
    if (state) query['location.state'] = state;
    if (role) query.userRole = role;

    const total = await User.countDocuments(query);
    const users = await User.find(query)
      .populate('profileImage')
      .skip((page - 1) * limit)
      .limit(limit)
      .sort({ createdAt: -1 });

    return {
      users,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  public async getUsersManagementList(params: {
    page?: number;
    limit?: number;
    search?: string;
    category?: string;
    gender?: string;
    country?: string;
    status?: string;
    role?: string;
    authProvider?: string;
    startDate?: string;
    endDate?: string;
  }) {
    const page = Math.max(1, params.page || 1);
    const limit = Math.max(1, Math.min(100, params.limit || 10));
    const skip = (page - 1) * limit;

    const query: any = {};

    // Category filter
    if (params.category && params.category !== 'all') {
      if (params.category === 'vip') {
        query.isPremium = true;
      } else if (params.category === 'verified') {
        query.videoVerificationStatus = 'approved';
      } else if (params.category === 'host') {
        const agencyHostDocs = await AgencyHost.find({ status: 'ACCEPTED' }).select('userId').lean();
        const hostUserIds = agencyHostDocs.map((h: any) => h.userId);
        query.$or = [
          { _id: { $in: hostUserIds } },
          { videoVerificationStatus: 'approved' },
          { isVerified: true },
        ];
      } else if (params.category === 'coinseller') {
        query.isCoinseller = true;
      } else if (params.category === 'normal') {
        query.isPremium = false;
      } else if (params.category === 'real') {
        query.isDeleted = { $ne: true };
      } else if (params.category === 'pending_video_verification') {
        query.$or = [
          { videoVerificationStatus: 'pending' },
          { videoVerificationVideo: { $exists: true, $ne: null }, videoVerificationStatus: { $nin: ['approved', 'rejected'] } }
        ];
      }
    }

    // Gender filter
    if (params.gender && params.gender !== 'all') {
      if (params.gender === 'Other') {
        query.gender = { $nin: ['Male', 'Female'] };
      } else {
        query.gender = params.gender;
      }
    }

    // Auth Provider / Registration Type filter
    if (params.authProvider && params.authProvider !== 'all') {
      if (params.authProvider === 'google') {
        query.$or = [{ authProvider: 'google' }, { googleId: { $exists: true, $ne: '' } }];
      } else if (params.authProvider === 'facebook') {
        query.$or = [{ authProvider: 'facebook' }, { facebookId: { $exists: true, $ne: '' } }];
      } else if (params.authProvider === 'apple') {
        query.$or = [{ authProvider: 'apple' }, { appleId: { $exists: true, $ne: '' } }];
      } else if (params.authProvider === 'email') {
        query.$or = [
          { authProvider: 'email' },
          { email: { $exists: true, $ne: '' }, googleId: { $exists: false }, facebookId: { $exists: false }, appleId: { $exists: false } }
        ];
      } else if (params.authProvider === 'phone') {
        query.$or = [
          { authProvider: 'phone' },
          { mobile: { $exists: true, $ne: '' }, googleId: { $exists: false }, facebookId: { $exists: false }, appleId: { $exists: false } }
        ];
      }
    }

    // Country filter
    if (params.country && params.country !== 'all') {
      const escaped = String(params.country).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const countryDoc = await Country.findOne({
        $or: [
          { code: new RegExp(`^${escaped}$`, 'i') },
          { name: new RegExp(`^${escaped}$`, 'i') },
        ],
      });
      query.$and = query.$and || [];
      query.$and.push({
        $or: [
          { country: new RegExp(`^${escaped}$`, 'i') },
          ...(countryDoc ? [{ countryId: countryDoc._id }] : []),
        ],
      });
    }

    // Status filter
    if (params.status && params.status !== 'all') {
      if (params.status === 'blocked') {
        query.$or = [{ isBlocked: true }, { instantBlock: true }, { deviceBan: true }];
      } else if (params.status === 'deleted') {
        query.isDeleted = true;
      } else if (params.status === 'active') {
        query.isBlocked = { $ne: true };
        query.instantBlock = { $ne: true };
        query.deviceBan = { $ne: true };
        query.isDeleted = { $ne: true };
      } else if (params.status === 'online') {
        const fifteenMinsAgo = new Date(Date.now() - 15 * 60 * 1000);
        query.lastLoginAt = { $gte: fifteenMinsAgo };
      } else if (params.status === 'offline') {
        const fifteenMinsAgo = new Date(Date.now() - 15 * 60 * 1000);
        query.$or = [{ lastLoginAt: { $lt: fifteenMinsAgo } }, { lastLoginAt: { $exists: false } }];
      }
    }

    // Role filter
    if (params.role && params.role !== 'all') {
      if (params.role === 'coinseller') {
        query.isCoinseller = true;
      } else if (params.role === 'host') {
        const agencyHostDocs = await AgencyHost.find({ status: 'ACCEPTED' }).select('userId').lean();
        const hostUserIds = agencyHostDocs.map((h: any) => h.userId);
        query.$or = [
          { _id: { $in: hostUserIds } },
          { videoVerificationStatus: 'approved' },
          { isVerified: true },
        ];
      } else if (params.role === 'agency') {
        const agencyDocs = await Agency.find().select('creatorId').lean();
        const agencyOwnerIds = agencyDocs.map((a: any) => a.creatorId);
        query._id = { $in: agencyOwnerIds };
      } else if (params.role === 'admin') {
        query.userRole = 'admin';
      } else if (params.role === 'user') {
        const [agencyHostDocs, agencyDocs] = await Promise.all([
          AgencyHost.find({ status: 'ACCEPTED' }).select('userId').lean(),
          Agency.find().select('creatorId').lean(),
        ]);
        const hostIds = agencyHostDocs.map((h: any) => h.userId);
        const agencyOwnerIds = agencyDocs.map((a: any) => a.creatorId);
        query.userRole = { $ne: 'admin' };
        query.isCoinseller = { $ne: true };
        query.videoVerificationStatus = { $ne: 'approved' };
        query.isVerified = { $ne: true };
        query._id = { $nin: [...hostIds, ...agencyOwnerIds] };
      }
    }

    // Search filter
    if (params.search) {
      const searchRegex = new RegExp(params.search, 'i');
      const numericSearch = Number(params.search);
      query.$or = [
        { name: searchRegex },
        { email: searchRegex },
        { mobile: searchRegex },
        { whatsapp: searchRegex },
        ...(!isNaN(numericSearch) ? [{ userId: numericSearch }] : []),
      ];
    }

    // Date range filter
    // Date range applies to deals/transaction metrics rather than user creation date

    // Date filter base for stats
    const statsDateQuery: any = {};
    if (params.startDate || params.endDate) {
      statsDateQuery.createdAt = {};
      if (params.startDate) statsDateQuery.createdAt.$gte = new Date(params.startDate);
      if (params.endDate) statsDateQuery.createdAt.$lte = new Date(params.endDate);
    }

    const fifteenMinsAgo = new Date(Date.now() - 15 * 60 * 1000);
    const [
      totalUsers,
      totalActiveUsers,
      verifiedUsers,
      vipUsers,
      coinSellers,
      males,
      females,
      otherGender,
      onlineUsers,
      blockedUsers,
      deletedUsers,
    ] = await Promise.all([
      User.countDocuments({ ...statsDateQuery }),
      User.countDocuments({ ...statsDateQuery, isBlocked: { $ne: true }, instantBlock: { $ne: true }, deviceBan: { $ne: true }, isDeleted: { $ne: true } }),
      User.countDocuments({ ...statsDateQuery, videoVerificationStatus: 'approved', isDeleted: { $ne: true } }),
      User.countDocuments({ ...statsDateQuery, $or: [{ isVip: true }, { isPremium: true }, { vipExpiresAt: { $gt: new Date() } }, { vipPlanId: { $ne: null } }], isDeleted: { $ne: true } }),
      User.countDocuments({ ...statsDateQuery, isCoinseller: true, isDeleted: { $ne: true } }),
      User.countDocuments({ ...statsDateQuery, gender: { $regex: /^male$/i }, isDeleted: { $ne: true } }),
      User.countDocuments({ ...statsDateQuery, gender: { $regex: /^female$/i }, isDeleted: { $ne: true } }),
      User.countDocuments({ ...statsDateQuery, gender: { $nin: ['Male', 'Female', 'male', 'female'] }, isDeleted: { $ne: true } }),
      User.countDocuments({ ...statsDateQuery, lastLoginAt: { $gte: fifteenMinsAgo }, isDeleted: { $ne: true } }),
      User.countDocuments({ ...statsDateQuery, $or: [{ isBlocked: true }, { instantBlock: true }, { deviceBan: true }] }),
      User.countDocuments({ ...statsDateQuery, isDeleted: true }),
    ]);

    const activePercentage = totalUsers > 0 ? Number(((totalActiveUsers / totalUsers) * 100).toFixed(1)) : 0;
    const verifiedPercentage = totalUsers > 0 ? Number(((verifiedUsers / totalUsers) * 100).toFixed(1)) : 0;
    const vipPercentage = totalUsers > 0 ? Number(((vipUsers / totalUsers) * 100).toFixed(1)) : 0;
    const coinSellersPercentage = totalUsers > 0 ? Number(((coinSellers / totalUsers) * 100).toFixed(1)) : 0;
    const malesPercentage = totalUsers > 0 ? Number(((males / totalUsers) * 100).toFixed(1)) : 0;
    const femalesPercentage = totalUsers > 0 ? Number(((females / totalUsers) * 100).toFixed(1)) : 0;
    const otherGenderPercentage = totalUsers > 0 ? Number(((otherGender / totalUsers) * 100).toFixed(1)) : 0;
    const onlinePercentage = totalUsers > 0 ? Number(((onlineUsers / totalUsers) * 100).toFixed(1)) : 0;
    const blockedPercentage = totalUsers > 0 ? Number(((blockedUsers / totalUsers) * 100).toFixed(1)) : 0;

    const filteredTotal = await User.countDocuments(query);
    const users = await User.find(query)
      .populate('profileImage')
      .populate('countryId')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean();

    const levelService = Container.get(LevelService);

    const userIds = users.map((u: any) => u._id);
    const [agencyHostLinks, ownedAgenciesList] = await Promise.all([
      AgencyHost.find({ userId: { $in: userIds }, status: 'ACCEPTED' }).select('userId').lean(),
      Agency.find({ creatorId: { $in: userIds } }).select('creatorId').lean(),
    ]);

    const activeHostIdsSet = new Set(agencyHostLinks.map((ah: any) => String(ah.userId)));
    const agencyOwnerIdsSet = new Set(ownedAgenciesList.map((a: any) => String(a.creatorId)));

    const populatedUsers = await Promise.all(
      users.map(async (u) => {
        const userObj: any = u;
        const myFollowing = await Follow.find({ followerId: userObj._id, status: { $ne: 'rejected' } }).select('followingId');
        const myFollowingIds = myFollowing.map((f: any) => f.followingId);

        const [userPostsCount, followersCount, followingCount, mutualFriendsCount, acceptedRequestsCount] = await Promise.all([
          Story.countDocuments({ userId: userObj._id, isBlocked: { $ne: true } }),
          Follow.countDocuments({ followingId: userObj._id, status: { $ne: 'rejected' } }),
          Follow.countDocuments({ followerId: userObj._id, status: { $ne: 'rejected' } }),
          Follow.countDocuments({
            followingId: userObj._id,
            followerId: { $in: myFollowingIds },
            status: { $ne: 'rejected' },
          }),
          FriendRequest.countDocuments({
            $or: [
              { senderId: userObj._id, status: 'accepted' },
              { receiverId: userObj._id, status: 'accepted' },
            ],
          }),
        ]);
        const friendsCount = Math.max(mutualFriendsCount, acceptedRequestsCount);

        const { level, levelInfo, charmLevel, charmLevelInfo } = await getUserCountryAndLevels(userObj, levelService);

        const isOnline = userObj.lastLoginAt
          ? new Date(userObj.lastLoginAt).getTime() > Date.now() - 15 * 60 * 1000
          : false;

        const isAgencyHost = Boolean(userObj.isAgencyHost || userObj.agency);
        const isHost =
          activeHostIdsSet.has(String(userObj._id)) ||
          userObj.videoVerificationStatus === 'approved' ||
          userObj.isVerified === true ||
          userObj.isBecomeHost === true ||
          isAgencyHost;
        const isAgencyOwner = agencyOwnerIdsSet.has(String(userObj._id)) || Boolean((userObj as any).ownedAgency);
        const isCoinseller = Boolean(userObj.isCoinseller);
        const isCustomerService = Boolean(userObj.isCustomerService || userObj.isCs || (userObj as any).isBd);
        const isAdmin = userObj.userRole === 'admin';

        const roles: string[] = [];
        if (isAdmin) roles.push('Admin');
        roles.push('User');
        if (isCoinseller) roles.push('CoinSeller');
        if (isAgencyHost) {
          roles.push('Agency Host');
        } else if (isHost) {
          roles.push('Host');
        }
        if (isAgencyOwner) roles.push('Agency');
        if (isCustomerService) roles.push('Customer Service');

        const roleBadge = roles.join(', ');

        const levelNum = typeof level === 'number' ? level : (typeof levelInfo?.currentLevel?.levelNumber === 'number' ? levelInfo.currentLevel.levelNumber : 0);
        const levelNameVal = levelInfo?.currentLevel?.name || levelInfo?.name;
        const levelNameStr = typeof levelNameVal === 'string' && levelNameVal.trim() !== ''
          ? levelNameVal
          : (typeof levelNameVal === 'object' && levelNameVal?.en ? levelNameVal.en : (levelNum > 0 ? `Wealth Lv.${levelNum}` : 'Wealth Lv.0'));

        const charmLevelNum = typeof charmLevel === 'number' ? charmLevel : (typeof charmLevelInfo?.currentLevel?.levelNumber === 'number' ? charmLevelInfo.currentLevel.levelNumber : 0);
        const charmNameVal = charmLevelInfo?.currentLevel?.name || charmLevelInfo?.name;
        const charmNameStr = typeof charmNameVal === 'string' && charmNameVal.trim() !== ''
          ? charmNameVal
          : (typeof charmNameVal === 'object' && charmNameVal?.en ? charmNameVal.en : (charmLevelNum > 0 ? `Charm Lv.${charmLevelNum}` : 'Charm Lv.0'));

        let authProvider = userObj.authProvider;
        if (!authProvider) {
          if (userObj.googleId) authProvider = 'google';
          else if (userObj.facebookId) authProvider = 'facebook';
          else if (userObj.appleId) authProvider = 'apple';
          else if (userObj.email && !userObj.mobile) authProvider = 'email';
          else if (userObj.mobile) authProvider = 'phone';
          else authProvider = 'phone';
        }

        let loginType = 'Phone';
        if (authProvider === 'google') loginType = 'Google';
        else if (authProvider === 'facebook') loginType = 'Facebook';
        else if (authProvider === 'apple') loginType = 'Apple';
        else if (authProvider === 'email') loginType = 'Email';
        else if (authProvider === 'phone') loginType = 'Phone';

        return attachUserCountryAndAge({
          ...userObj,
          authProvider,
          loginType,
          roleBadge,
          roles,
          isHost,
          isAgencyOwner,
          userType: userObj.isPremium ? 'VIP' : 'Normal',
          status: isOnline ? 'Online' : 'Offline',
          isOnline,
          wealthLevel: {
            levelNumber: levelNum,
            name: levelNameStr,
            minCoins: levelInfo?.currentLevel?.minCoins ?? 0,
            maxCoins: levelInfo?.currentLevel?.maxCoins ?? 0,
            color: levelInfo?.currentLevel?.color ?? '#CD7F32',
            progressPercentage: levelInfo?.progressPercentage ?? 0,
          },
          charmLevel: {
            levelNumber: charmLevelNum,
            name: charmNameStr,
            minCoins: charmLevelInfo?.currentLevel?.minCoins ?? 0,
            maxCoins: charmLevelInfo?.currentLevel?.maxCoins ?? 0,
            color: charmLevelInfo?.currentLevel?.color ?? '#FF1F65',
            progressPercentage: charmLevelInfo?.progressPercentage ?? 0,
          },
          wealthCoins: userObj.wealthCoins || userObj.coins || 0,
          charmCoins: userObj.charmCoins || 0,
          richLevelInfo: levelInfo,
          charmLevelInfo: charmLevelInfo,
          followersCount,
          followingCount,
          friendsCount,
          postsCount: userPostsCount,
          videosCount: 0,
          instantBlock: !!userObj.instantBlock,
          deviceBan: !!userObj.deviceBan,
          isDeleted: !!userObj.isDeleted,
          deletedAt: userObj.deletedAt,
          deletionReason: userObj.deletionReason,
          deletionFeedback: userObj.deletionFeedback,
          daysRemaining: userObj.deletedAt
            ? Math.max(0, Math.ceil(30 - (Date.now() - new Date(userObj.deletedAt).getTime()) / (1000 * 60 * 60 * 24)))
            : null,
        });
      })
    );

    return {
      users: populatedUsers,
      summary: {
        totalUsers,
        totalActiveUsers,
        verifiedUsers,
        vipUsers,
        coinSellers,
        males,
        females,
        otherGender,
        onlineUsers,
        blockedUsers,
        deletedUsers,
        activePercentage,
        verifiedPercentage,
        vipPercentage,
        coinSellersPercentage,
        malesPercentage,
        femalesPercentage,
        otherGenderPercentage,
        onlinePercentage,
        blockedPercentage,
      },
      pagination: {
        total: filteredTotal,
        page,
        limit,
        totalPages: Math.ceil(filteredTotal / limit),
      },
    };
  }

  public async updateUserProfile(userId: string, updateData: any) {
    const user = await User.findById(userId);
    if (!user) throw new Error('USER_NOT_FOUND');

    if (updateData.name !== undefined) {
      const cleanName = typeof updateData.name === 'string' ? updateData.name.trim() : updateData.name;
      if (cleanName) user.name = cleanName;
    }

    if (updateData.email !== undefined) {
      const cleanEmail = typeof updateData.email === 'string' ? updateData.email.trim().toLowerCase() : '';
      if (!cleanEmail) {
        // Unset email so unique sparse index ignores it
        user.set('email', undefined);
      } else {
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(cleanEmail)) {
          throw new Error('Please enter a valid email address');
        }
        const existingEmail = await User.findOne({
          email: cleanEmail,
          _id: { $ne: user._id },
        });
        if (existingEmail) {
          throw new Error(`Email "${cleanEmail}" is already registered with another user.`);
        }
        user.email = cleanEmail;
      }
    }

    if (updateData.mobile !== undefined) {
      const cleanMobile = typeof updateData.mobile === 'string' ? updateData.mobile.trim() : '';
      if (!cleanMobile) {
        // Unset mobile so unique sparse index ignores it
        user.set('mobile', undefined);
      } else {
        const existingMobile = await User.findOne({
          mobile: cleanMobile,
          _id: { $ne: user._id },
        });
        if (existingMobile) {
          throw new Error(`Mobile number "${cleanMobile}" is already registered with another user.`);
        }
        user.mobile = cleanMobile;
      }
    }

    if (updateData.whatsapp !== undefined) {
      const cleanWhatsapp = typeof updateData.whatsapp === 'string' ? updateData.whatsapp.trim() : '';
      if (!cleanWhatsapp) {
        user.set('whatsapp', undefined);
      } else {
        user.whatsapp = cleanWhatsapp;
      }
    }

    if (updateData.whatsappCountryCode !== undefined) {
      const cleanWaCode = typeof updateData.whatsappCountryCode === 'string' ? updateData.whatsappCountryCode.trim() : '';
      if (!cleanWaCode) {
        user.set('whatsappCountryCode', undefined);
      } else {
        user.whatsappCountryCode = cleanWaCode.startsWith('+') ? cleanWaCode : `+${cleanWaCode}`;
      }
    }

    if (updateData.coinsellerCountries !== undefined) {
      if (Array.isArray(updateData.coinsellerCountries)) {
        user.coinsellerCountries = updateData.coinsellerCountries.filter((c: any) => Boolean(c && String(c).trim())).map((c: any) => String(c).trim());
      } else if (!updateData.coinsellerCountries) {
        user.coinsellerCountries = [];
      }
    }

    if (updateData.coinsellerCountryIds !== undefined) {
      if (Array.isArray(updateData.coinsellerCountryIds)) {
        user.coinsellerCountryIds = updateData.coinsellerCountryIds
          .filter((id: any) => mongoose.Types.ObjectId.isValid(id))
          .map((id: any) => new mongoose.Types.ObjectId(id));
      } else if (!updateData.coinsellerCountryIds) {
        user.coinsellerCountryIds = [];
      }
    }

    if (updateData.gender !== undefined) {
      const raw = String(updateData.gender).trim();
      const genderMap: Record<string, 'Male' | 'Female' | 'Other'> = {
        male: 'Male',
        female: 'Female',
        other: 'Other',
        Male: 'Male',
        Female: 'Female',
        Other: 'Other',
      };
      if (genderMap[raw]) user.gender = genderMap[raw];
    }

    if (updateData.country !== undefined || updateData.countryId !== undefined || updateData.countryCode !== undefined) {
      const hasValue = Boolean(
        (updateData.countryId && String(updateData.countryId).trim()) ||
        (updateData.countryCode && String(updateData.countryCode).trim()) ||
        (updateData.country && String(updateData.country).trim())
      );
      if (hasValue) {
        const resolved = await resolveCountryFromSignals({
          countryId: updateData.countryId,
          countryCode: updateData.countryCode || updateData.country,
        });
        if (resolved?.countryId) {
          user.countryId = resolved.countryId;
          user.country = resolved.country || updateData.country || updateData.countryCode;
          if (resolved.country) {
            user.countryCode = resolved.country;
          }
        } else {
          if (updateData.country) user.country = updateData.country;
          if (updateData.countryCode) user.countryCode = updateData.countryCode;
        }
      } else if (updateData.countryId === '' || updateData.country === '') {
        user.set('countryId', undefined);
        user.set('country', undefined);
        user.set('countryCode', undefined);
      }
    }

    if (updateData.dob !== undefined) {
      if (!updateData.dob) {
        user.set('dob', undefined);
      } else {
        const parsedDob = new Date(updateData.dob);
        if (!isNaN(parsedDob.getTime())) user.dob = parsedDob;
      }
    }

    if (updateData.bio !== undefined) {
      user.bio = typeof updateData.bio === 'string' ? updateData.bio.trim() : updateData.bio;
    }

    if (updateData.password !== undefined) {
      const rawPass = typeof updateData.password === 'string' ? updateData.password.trim() : '';
      if (rawPass) {
        if (rawPass.length < 6) {
          throw new Error('Password must be at least 6 characters long');
        }
        user.password = await bcrypt.hash(rawPass, 10);
      }
    }

    if (updateData.coins !== undefined && !Number.isNaN(Number(updateData.coins))) {
      user.coins = Math.max(0, Number(updateData.coins));
    }

    if (updateData.beans !== undefined && !Number.isNaN(Number(updateData.beans))) {
      user.beans = Math.max(0, Number(updateData.beans));
    }

    if (updateData.maritalStatus !== undefined) {
      user.maritalStatus = typeof updateData.maritalStatus === 'string' ? updateData.maritalStatus.trim() : updateData.maritalStatus;
    }

    if (updateData.height !== undefined) {
      user.height = typeof updateData.height === 'string' ? updateData.height.trim() : updateData.height;
    }

    if (updateData.weight !== undefined) {
      user.weight = typeof updateData.weight === 'string' ? updateData.weight.trim() : updateData.weight;
    }

    if (updateData.coinSellerCoins !== undefined && !Number.isNaN(Number(updateData.coinSellerCoins))) {
      user.coinSellerCoins = Math.max(0, Number(updateData.coinSellerCoins));
    }

    if (updateData.securityDeposit !== undefined && !Number.isNaN(Number(updateData.securityDeposit))) {
      user.securityDeposit = Math.max(0, Number(updateData.securityDeposit));
    }

    if (updateData.isCoinseller !== undefined) {
      const isCs = updateData.isCoinseller === true || updateData.isCoinseller === 'true';
      user.isCoinseller = isCs;
      if (isCs) {
        if (!user.coinsellerJoinedAt) { user.coinsellerJoinedAt = new Date(); }
        if (updateData.isCoinsellerActive === undefined) {
          user.isCoinsellerActive = true;
        }
      } else {
        user.isCoinsellerActive = false;
      }
    }

    if (updateData.isCoinsellerActive !== undefined) {
      user.isCoinsellerActive = updateData.isCoinsellerActive === true || updateData.isCoinsellerActive === 'true';
    }

    if (updateData.isPremium !== undefined) {
      user.isPremium = updateData.isPremium === true || updateData.isPremium === 'true';
    }

    if (updateData.isVerified !== undefined) {
      const verifiedVal = updateData.isVerified === true || updateData.isVerified === 'true';
      user.isVerified = verifiedVal;
      if (updateData.videoVerificationStatus === undefined) {
        user.videoVerificationStatus = verifiedVal ? 'approved' : 'none';
      }
    }

    if (updateData.videoVerificationStatus !== undefined) {
      const vStatus = String(updateData.videoVerificationStatus).trim() as 'none' | 'pending' | 'approved' | 'rejected';
      if (['none', 'pending', 'approved', 'rejected'].includes(vStatus)) {
        user.videoVerificationStatus = vStatus;
        user.isVerified = vStatus === 'approved';
      }
    }

    if (updateData.isHost !== undefined) {
      const isH = updateData.isHost === true || updateData.isHost === 'true';
      user.isVerified = isH;
      if (isH) {
        user.videoVerificationStatus = 'approved';
      } else {
        if (user.videoVerificationStatus === 'approved') {
          user.videoVerificationStatus = 'none';
        }
      }
    }

    if (updateData.isCustomerService !== undefined || updateData.isCs !== undefined) {
      const isCsVal = updateData.isCustomerService === true || updateData.isCustomerService === 'true' ||
                      updateData.isCs === true || updateData.isCs === 'true';
      (user as any).isCustomerService = isCsVal;
      (user as any).isCs = isCsVal;
    }

    if (updateData.voiceCallPrice !== undefined && !Number.isNaN(Number(updateData.voiceCallPrice))) {
      user.voiceCallPrice = Math.max(0, Number(updateData.voiceCallPrice));
    }

    if (updateData.videoCallPrice !== undefined && !Number.isNaN(Number(updateData.videoCallPrice))) {
      user.videoCallPrice = Math.max(0, Number(updateData.videoCallPrice));
    }

    if (updateData.userRole !== undefined) {
      if (['user', 'admin'].includes(updateData.userRole)) {
        user.userRole = updateData.userRole;
      } else if (updateData.userRole === 'coinseller') {
        user.userRole = 'user';
        user.isCoinseller = true;
        if (!user.coinsellerJoinedAt) user.coinsellerJoinedAt = new Date();
        user.isCoinsellerActive = true;
      } else if (updateData.userRole === 'host') {
        user.userRole = 'user';
        user.isVerified = true;
        user.videoVerificationStatus = 'approved';
      }
    }

    if (updateData.profileImage !== undefined) {
      if (!updateData.profileImage || updateData.profileImage === 'null' || updateData.profileImage === 'undefined') {
        user.set('profileImage', undefined);
      } else if (mongoose.Types.ObjectId.isValid(updateData.profileImage)) {
        user.profileImage = updateData.profileImage;
      }
    }

    try {
      await user.save();
    } catch (saveError: any) {
      if (saveError?.code === 11000 || saveError?.name === 'MongoServerError') {
        const keyPattern = saveError.keyPattern || saveError.keyValue || {};
        if (keyPattern.email || saveError.message?.includes('email')) {
          throw new Error('This email address is already in use by another user.');
        }
        if (keyPattern.mobile || saveError.message?.includes('mobile')) {
          throw new Error('This mobile number is already in use by another user.');
        }
        if (keyPattern.userId || saveError.message?.includes('userId')) {
          throw new Error('This user ID already exists.');
        }
        throw new Error('Duplicate value detected for unique field: ' + Object.keys(keyPattern).join(', '));
      }
      throw saveError;
    }

    const updatedUser = await User.findById(userId)
      .populate('profileImage', 'url')
      .populate('countryId', 'name code flag image')
      .populate('coinsellerCountryIds', 'name code flag image');

    return updatedUser || user;
  }

  public async deleteUserProfileImage(userId: string) {
    const user = await User.findById(userId);
    if (!user) throw new Error('USER_NOT_FOUND');
    user.set('profileImage', undefined);
    await user.save();
    return { success: true, message: 'Profile image removed successfully' };
  }

  public async deleteUserAlbumPhoto(userId: string, photoId: string) {
    const user = await User.findById(userId);
    if (!user) throw new Error('USER_NOT_FOUND');
    if (!mongoose.Types.ObjectId.isValid(photoId)) {
      throw new Error('Invalid photo ID');
    }
    const targetObjId = new mongoose.Types.ObjectId(photoId);
    user.album = (user.album || []).filter(
      (id: any) => id.toString() !== photoId && (!id.equals || !id.equals(targetObjId))
    );
    await user.save();
    return { success: true, message: 'Album photo removed successfully' };
  }

  public async deleteUser(userId: string, permanent: boolean = false) {
    const user = await User.findById(userId);
    if (!user) throw new Error('USER_NOT_FOUND');

    if (permanent) {
      await User.findByIdAndDelete(userId);
      Promise.allSettled([
        Follow.deleteMany({ $or: [{ followerId: user._id }, { followingId: user._id }] }),
        UserVisitor.deleteMany({ $or: [{ userId: user._id }, { visitorId: user._id }] }),
        Block.deleteMany({ $or: [{ blockerId: user._id }, { blockedId: user._id }] }),
        FamilyMember.deleteMany({ userId: user._id }),
      ]).catch(() => { });
      return { success: true, message: 'User permanently deleted' };
    } else {
      user.isDeleted = true;
      user.deletedAt = new Date();
      user.isBlocked = true;
      user.blockReason = 'Account deactivated / deleted by Admin';
      await user.save();
      return { success: true, message: 'User soft deleted successfully' };
    }
  }

  public async blockUserWithDuration(
    userId: string,
    params: { blockType: 'permanent' | 'temporary'; durationHours?: number; reason?: string }
  ): Promise<RestrictionNotifyResult> {
    const user = await User.findById(userId);
    if (!user) throw new Error('USER_NOT_FOUND');

    user.isBlocked = true;
    user.blockReason =
      params.reason ||
      (params.blockType === 'permanent'
        ? 'Permanently blocked by Admin'
        : 'Temporarily blocked by Admin');

    if (params.blockType === 'temporary' && params.durationHours && params.durationHours > 0) {
      user.blockedUntil = new Date(Date.now() + params.durationHours * 3600 * 1000);
    } else {
      user.blockedUntil = undefined;
    }

    await user.save();
    const notified = await this.notifyAccountBlocked(user, params.blockType);
    return this.buildRestrictionResult(user, params.blockType, notified);
  }

  public async unblockUser(userId: string): Promise<RestrictionNotifyResult> {
    const user = await User.findById(userId);
    if (!user) throw new Error('USER_NOT_FOUND');

    const deviceId = (user.deviceId || '').trim();

    user.isBlocked = false;
    user.blockedUntil = undefined;
    user.blockReason = undefined;
    user.instantBlock = false;
    user.deviceBan = false;

    await user.save();

    if (deviceId) {
      await BannedDevice.updateMany({ deviceId }, { isActive: false });
    }

    const notified = await this.notifyAccountUnblocked(user);
    return this.buildRestrictionResult(user, 'none', notified);
  }

  public async toggleInstantBlock(userId: string): Promise<RestrictionNotifyResult> {
    const user = await User.findById(userId);
    if (!user) throw new Error('USER_NOT_FOUND');
    user.instantBlock = !user.instantBlock;
    if (user.instantBlock) {
      user.isBlocked = true;
      user.blockReason = 'Instant Blocked by Admin';
      user.blockedUntil = undefined;
      await user.save();
      const notified = await this.notifyAccountBlocked(user, 'instant');
      return this.buildRestrictionResult(user, 'instant', notified);
    }

    user.isBlocked = false;
    user.blockedUntil = undefined;
    user.blockReason = undefined;
    await user.save();
    const notified = await this.notifyAccountUnblocked(user);
    return this.buildRestrictionResult(user, 'none', notified);
  }

  public async toggleDeviceBan(userId: string): Promise<RestrictionNotifyResult> {
    const user = await User.findById(userId);
    if (!user) throw new Error('USER_NOT_FOUND');
    user.deviceBan = !user.deviceBan;
    const deviceId = (user.deviceId || '').trim();

    if (user.deviceBan) {
      user.isBlocked = true;
      user.blockReason = 'Device Banned by Admin';
      user.blockedUntil = undefined;
      await user.save();

      if (deviceId) {
        await BannedDevice.findOneAndUpdate(
          { deviceId },
          {
            deviceId,
            bannedByUserId: user._id,
            reason: 'Device Banned by Admin',
            deviceModel: user.deviceModel,
            isActive: true,
          },
          { upsert: true, new: true }
        );

        // Cascade device ban to any other user accounts on this device
        await User.updateMany(
          { deviceId, _id: { $ne: user._id } },
          { deviceBan: true, isBlocked: true, blockReason: 'Device Banned by Admin' }
        );
      }

      const notified = await this.notifyAccountBlocked(user, 'device_ban');
      return this.buildRestrictionResult(user, 'device_ban', notified);
    }

    // Unban device
    user.isBlocked = false;
    user.blockedUntil = undefined;
    user.blockReason = undefined;
    await user.save();

    if (deviceId) {
      await BannedDevice.updateMany({ deviceId }, { isActive: false });
      await User.updateMany(
        { deviceId, blockReason: 'Device Banned by Admin' },
        { deviceBan: false, isBlocked: false, blockReason: undefined }
      );
    }

    const notified = await this.notifyAccountUnblocked(user);
    return this.buildRestrictionResult(user, 'none', notified);
  }

  public async getBannedDevices(): Promise<any[]> {
    return BannedDevice.find({ isActive: true })
      .populate('bannedByUserId', 'name mobile email userId profileImage deviceModel')
      .sort({ createdAt: -1 });
  }

  public async banDeviceDirectly(deviceId: string, reason?: string): Promise<any> {
    const trimmed = (deviceId || '').trim();
    if (!trimmed) throw new Error('DEVICE_ID_REQUIRED');

    const record = await BannedDevice.findOneAndUpdate(
      { deviceId: trimmed },
      { deviceId: trimmed, reason: reason || 'Device Banned by Admin', isActive: true },
      { upsert: true, new: true }
    );

    await User.updateMany(
      { deviceId: trimmed },
      { deviceBan: true, isBlocked: true, blockReason: reason || 'Device Banned by Admin' }
    );

    return record;
  }

  public async unbanDeviceDirectly(deviceId: string): Promise<any> {
    const trimmed = (deviceId || '').trim();
    if (!trimmed) throw new Error('DEVICE_ID_REQUIRED');

    await BannedDevice.updateMany({ deviceId: trimmed }, { isActive: false });
    await User.updateMany(
      { deviceId: trimmed, blockReason: 'Device Banned by Admin' },
      { deviceBan: false, isBlocked: false, blockReason: undefined }
    );

    return { success: true, message: 'Device unbanned successfully' };
  }

  public async toggleUserBlock(userId: string): Promise<RestrictionNotifyResult> {
    const user = await User.findById(userId);
    if (!user) throw new Error('USER_NOT_FOUND');

    if (!user.isBlocked) {
      user.isBlocked = true;
      user.blockReason = user.blockReason || 'Blocked by Admin';
      user.blockedUntil = undefined;
      await user.save();
      const notified = await this.notifyAccountBlocked(user, 'permanent');
      return this.buildRestrictionResult(user, 'permanent', notified);
    }

    user.isBlocked = false;
    user.blockedUntil = undefined;
    user.blockReason = undefined;
    user.instantBlock = false;
    user.deviceBan = false;
    await user.save();
    const notified = await this.notifyAccountUnblocked(user);
    return this.buildRestrictionResult(user, 'none', notified);
  }

  public async adjustUserCoins(
    userId: string,
    amount: number,
    description?: string,
    options?: { isBonus?: boolean; type?: 'recharge' | 'recharge_bonus' | 'other' }
  ) {
    const user = await User.findById(userId);
    if (!user) throw new Error('USER_NOT_FOUND');
    if (amount === 0) return user;

    const currentCoins = user.coins || 0;
    const newCoins = currentCoins + amount;
    if (newCoins < 0) {
      throw new Error(`Insufficient coins balance. Resulting balance cannot be less than zero.`);
    }

    user.coins = newCoins;
    // Only positive recharges/bonuses advance Wealth Level; deductions never reduce or count toward wealthCoins.
    if (amount > 0) {
      user.wealthCoins = Math.max(0, user.wealthCoins || 0) + amount;
    }
    await user.save();

    const isBonus =
      amount > 0 &&
      Boolean(options?.isBonus || options?.type === 'recharge_bonus' || (description && /bonus/i.test(description)));
    const historyType =
      amount > 0
        ? (options?.type === 'recharge_bonus' || isBonus ? 'recharge_bonus' : 'recharge')
        : 'other';

    await CoinHistory.create({
      userId: user._id,
      amount: amount,
      ...(amount > 0 ? { baseCoins: isBonus ? 0 : amount, bonusCoins: isBonus ? amount : 0 } : {}),
      type: historyType,
      wallet: 'coins',
      status: 'completed',
      paymentGateway: 'Admin',
      description:
        description ||
        (amount > 0
          ? (isBonus ? 'Bonus Coins Added by Admin' : 'Coins Added by Admin')
          : 'Coins Deducted by Admin'),
    });

    if (amount > 0) {
      try {
        const { ChatService } = require('../app/ChatService');
        const chatService: any = Container.get(ChatService);
        await chatService.sendSystemMessage(
          user._id.toString(),
          'Coins Added by Admin',
          `🎉 Admin has credited ${amount} coins to your wallet! Updated Balance: ${newCoins} Coins. ${description ? `Note: ${description}` : ''}`,
          {
            isRecharge: true,
            amount,
            fromUserId: 0,
            fromUserName: 'Admin',
            newBalance: newCoins,
            wallet: 'coins',
            isCoinseller: false,
          }
        );
      } catch (err: any) {
        AppLogger.warn(`[UserService: adjustUserCoins] Failed to send system message: ${err?.message}`);
      }
    }

    return user;
  }

  public async adjustUserBeans(userId: string, amount: number, description?: string) {
    const user = await User.findById(userId);
    if (!user) throw new Error('USER_NOT_FOUND');

    const currentBeans = user.beans || 0;
    const newBeans = currentBeans + amount;
    if (newBeans < 0) {
      throw new Error(`Insufficient beans balance. Resulting balance cannot be less than zero.`);
    }

    user.beans = newBeans;
    await user.save();

    await CoinHistory.create({
      userId: user._id,
      amount: amount,
      type: amount >= 0 ? 'charm_received' : 'cash_out',
      wallet: 'beans',
      paymentGateway: 'Admin',
      description: description || (amount >= 0 ? 'Beans Added by Admin' : 'Beans Deducted by Admin'),
    });

    try {
      const { ChatService } = require('../app/ChatService');
      const chatService: any = Container.get(ChatService);
      await chatService.sendSystemMessage(
        user._id.toString(),
        amount >= 0 ? 'Beans Added by Admin' : 'Beans Deducted by Admin',
        amount >= 0
          ? `🎉 Admin has credited ${amount} beans to your wallet! Updated Balance: ${newBeans} Beans. ${description ? `Note: ${description}` : ''}`
          : `⚠️ Admin has deducted ${Math.abs(amount)} beans from your wallet. Updated Balance: ${newBeans} Beans. ${description ? `Note: ${description}` : ''}`,
        {
          isRecharge: false,
          amount,
          fromUserId: 0,
          fromUserName: 'Admin',
          newBalance: newBeans,
          wallet: 'beans',
          isCoinseller: false,
        }
      );
    } catch (err: any) {
      AppLogger.warn(`[UserService: adjustUserBeans] Failed to send system message: ${err?.message}`);
    }

    return user;
  }

  public async toggleCoinseller(userId: string) {
    const user = await User.findById(userId);
    if (!user) throw new Error('USER_NOT_FOUND');
    user.isCoinseller = !user.isCoinseller;
    if (user.isCoinseller) {
      user.isCoinsellerActive = true;
      if (!user.coinsellerJoinedAt) { user.coinsellerJoinedAt = new Date(); }
    } else {
      user.isCoinsellerActive = false;
    }
    await user.save();
    return user;
  }

  public async toggleCoinsellerActive(userId: string) {
    const user = await User.findById(userId);
    if (!user) throw new Error('USER_NOT_FOUND');
    if (!user.isCoinseller) {
      throw new Error('User is not a coin trader');
    }
    user.isCoinsellerActive = user.isCoinsellerActive === false;
    await user.save();
    return user;
  }

  public async setCoinsellerAndRemoveFromAgencies(
    userId: string,
    isCoinseller: boolean = true,
    extras?: {
      whatsapp?: string;
      whatsappCountryCode?: string;
      initialCoins?: number;
      countryId?: string;
      countryCode?: string;
      countries?: string[];
      countryIds?: string[];
      securityDeposit?: number;
    }
  ) {
    const user = await User.findById(userId);
    if (!user) throw new Error('USER_NOT_FOUND');

    user.isCoinseller = isCoinseller;
    if (isCoinseller) {
      user.isCoinsellerActive = true;
      if (!user.coinsellerJoinedAt) { user.coinsellerJoinedAt = new Date(); }
    } else {
      user.isCoinsellerActive = false;
    }

    const whatsapp = extras?.whatsapp?.trim();
    if (whatsapp) {
      user.whatsapp = whatsapp;
    }

    const waCode = extras?.whatsappCountryCode?.trim();
    if (waCode) {
      user.whatsappCountryCode = waCode.startsWith('+') ? waCode : `+${waCode}`;
    }

    // Multi-country support
    let assignedCountryIds: mongoose.Types.ObjectId[] = [];
    let assignedCountries: string[] = [];

    if (Array.isArray(extras?.countryIds) && extras.countryIds.length > 0) {
      for (const cId of extras.countryIds) {
        if (mongoose.Types.ObjectId.isValid(cId)) {
          const objId = new mongoose.Types.ObjectId(cId);
          if (!assignedCountryIds.some((id) => id.equals(objId))) {
            assignedCountryIds.push(objId);
          }
        }
      }
    }

    if (Array.isArray(extras?.countries) && extras.countries.length > 0) {
      assignedCountries = extras.countries.filter((c) => Boolean(c && String(c).trim())).map((c) => String(c).trim());
    }

    // If primary countryId or countryCode given, ensure it's in the arrays
    if (extras?.countryId && mongoose.Types.ObjectId.isValid(extras.countryId)) {
      const objId = new mongoose.Types.ObjectId(extras.countryId);
      if (!assignedCountryIds.some((id) => id.equals(objId))) {
        assignedCountryIds.unshift(objId);
      }
    }
    if (extras?.countryCode && !assignedCountries.includes(extras.countryCode)) {
      assignedCountries.unshift(extras.countryCode);
    }

    if (assignedCountryIds.length > 0) {
      user.coinsellerCountryIds = assignedCountryIds;
      // Set primary countryId to the first country
      user.countryId = assignedCountryIds[0];
      const primaryCountry = await Country.findById(assignedCountryIds[0]);
      if (primaryCountry) {
        user.country = primaryCountry.name;
        user.countryCode = primaryCountry.code;
        if (!assignedCountries.includes(primaryCountry.code)) {
          assignedCountries.push(primaryCountry.code);
        }
        if (!assignedCountries.includes(primaryCountry.name)) {
          assignedCountries.push(primaryCountry.name);
        }
      }
    } else if (extras?.countryId || extras?.countryCode) {
      const country = extras.countryId
        ? await Country.findById(extras.countryId)
        : await Country.findOne({
          $or: [
            { code: extras.countryCode },
            { name: extras.countryCode },
          ],
        });
      if (!country) {
        throw new Error('Country not found');
      }
      user.countryId = country._id;
      user.country = country.name;
      user.countryCode = country.code;
      user.coinsellerCountryIds = [country._id as any];
      if (!assignedCountries.includes(country.code)) {
        assignedCountries.push(country.code);
      }
      if (!assignedCountries.includes(country.name)) {
        assignedCountries.push(country.name);
      }
    }

    if (assignedCountries.length > 0) {
      user.coinsellerCountries = assignedCountries;
    }

    const initialCoins = Number(extras?.initialCoins) || 0;
    if (initialCoins < 0) {
      throw new Error('Initial coins cannot be negative');
    }
    if (extras?.securityDeposit !== undefined && !Number.isNaN(Number(extras.securityDeposit))) {
      user.securityDeposit = Math.max(0, Number(extras.securityDeposit));
    }
    if (initialCoins > 0) {
      user.coinSellerCoins = (user.coinSellerCoins || 0) + initialCoins;
    }

    await user.save();

    const removedHosts = await AgencyHost.deleteMany({ userId: user._id });

    if (initialCoins > 0) {
      await CoinHistory.create({
        userId: user._id,
        amount: initialCoins,
        type: 'other',
        wallet: 'coinSellerCoins',
        paymentGateway: 'Admin',
        description: 'Initial coins added by Admin',
      });
    }

    return {
      user,
      agencyHostsRemoved: removedHosts.deletedCount ?? 0,
    };
  }

  public async adjustCoinsellerCoins(userId: string, amount: number, description?: string) {
    const user = await User.findById(userId);
    if (!user) throw new Error('USER_NOT_FOUND');

    const currentVal = user.coinSellerCoins || 0;
    const newVal = currentVal + amount;

    if (newVal < 0) {
      throw new Error(`Insufficient coinseller coins. Resulting balance cannot be less than zero.`);
    }

    user.coinSellerCoins = newVal;
    await user.save();

    // Log transaction history
    await CoinHistory.create({
      userId: user._id,
      amount: amount,
      type: 'other',
      wallet: 'coinSellerCoins',
      paymentGateway: 'Admin',
      description: description || (amount >= 0 ? 'Added by Admin' : 'Deducted by Admin'),
    });

    if (amount > 0) {
      try {
        const { ChatService } = require('../app/ChatService');
        const chatService: any = Container.get(ChatService);
        await chatService.sendSystemMessage(
          user._id.toString(),
          'Coinseller Stock Added by Admin',
          `🎉 Admin has credited ${amount} coinseller coins to your inventory! Updated Balance: ${newVal} Coins. ${description ? `Note: ${description}` : ''}`,
          {
            isRecharge: true,
            amount,
            fromUserId: 0,
            fromUserName: 'Admin',
            newBalance: newVal,
            wallet: 'coinSellerCoins',
            isCoinseller: true,
          }
        );
      } catch (err: any) {
        AppLogger.warn(`[UserService: adjustCoinsellerCoins] Failed to send system message: ${err?.message}`);
      }
    }

    return user;
  }

  public async updateVideoVerificationStatus(
    userId: string,
    status: 'approved' | 'rejected',
    reason?: string,
    notes?: string
  ) {
    const user = await User.findById(userId);
    if (!user) throw new Error('USER_NOT_FOUND');

    user.videoVerificationStatus = status;
    if (status === 'approved') {
      user.isVerified = true;
      user.verificationRejectReason = undefined;
      if (!user.newHostEligibleAt) {
        user.newHostEligibleAt = new Date();
      }
    } else {
      user.isVerified = false;
      user.verificationRejectReason = reason || 'Documents did not meet verification criteria';
    }

    if (notes) {
      user.verificationAdminNotes = notes;
    }

    await user.save();

    // Send official system message to user
    try {
      const { ReportService } = await import('../app/ReportService');
      const reportService = Container.get(ReportService);
      if (status === 'approved') {
        await reportService.sendOfficialSystemMessage(
          userId,
          'Identity Verification Approved! 🎉',
          'Congratulations! Your 10-second face video verification has been approved by the moderation team. Your profile is now verified and eligible for voice and video calling.',
          { type: 'verification_result', status: 'approved' }
        );
      } else {
        await reportService.sendOfficialSystemMessage(
          userId,
          'Identity Verification Update',
          `Your verification request could not be approved. Reason: ${user.verificationRejectReason}. You may re-submit a 10-second face video verification.`,
          { type: 'verification_result', status: 'rejected', reason: user.verificationRejectReason }
        );
      }
    } catch (err: any) {
      AppLogger.warn(`[UserService] verification notify failed: ${err?.message}`);
    }

    return user;
  }

  public async getCoinTradersList(params: {
    page?: number;
    limit?: number;
    search?: string;
    status?: 'active' | 'inactive' | 'all';
    startDate?: string;
    endDate?: string;
  }) {
    const page = Math.max(1, params.page || 1);
    const limit = Math.max(1, Math.min(100, params.limit || 10));
    const skip = (page - 1) * limit;

    const query: any = { isCoinseller: true };

    if (params.status === 'active') {
      query.isCoinsellerActive = { $ne: false };
    } else if (params.status === 'inactive') {
      query.isCoinsellerActive = false;
    }

    if (params.search) {
      const searchRegex = new RegExp(params.search, 'i');
      const numericSearch = Number(params.search);
      query.$or = [
        { name: searchRegex },
        { email: searchRegex },
        { mobile: searchRegex },
        { whatsapp: searchRegex },
        ...(!isNaN(numericSearch) ? [{ userId: numericSearch }] : []),
      ];
    }

    if (params.startDate || params.endDate) {
      query.createdAt = {};
      if (params.startDate) query.createdAt.$gte = new Date(params.startDate);
      if (params.endDate) query.createdAt.$lte = new Date(params.endDate);
    }

    const [totalTraders, activeTraders, inactiveTraders, totalCoinsAgg, totalSpentAgg] = await Promise.all([
      User.countDocuments({ isCoinseller: true }),
      User.countDocuments({ isCoinseller: true, isCoinsellerActive: { $ne: false } }),
      User.countDocuments({ isCoinseller: true, isCoinsellerActive: false }),
      User.aggregate([
        { $match: { isCoinseller: true } },
        { $group: { _id: null, total: { $sum: '$coinSellerCoins' } } }
      ]),
      CoinHistory.aggregate([
        {
          $match: {
            type: 'transfer',
            amount: { $lt: 0 },
            status: { $nin: NON_COMPLETED_COIN_STATUSES },
            wallet: { $nin: ['coins', 'beans'] },
            transferTarget: { $ne: 'self' },
            paymentGateway: { $ne: 'Admin' },
          },
        },
        { $group: { _id: null, total: { $sum: { $abs: '$amount' } } } }
      ]),
    ]);

    const totalCoins = totalCoinsAgg[0]?.total || 0;
    const totalSpentCoins = totalSpentAgg[0]?.total || 0;

    const filteredTotal = await User.countDocuments(query);
    const traders = await User.find(query)
      .populate('profileImage')
      .populate('countryId')
      .populate('coinsellerCountryIds')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean();

    const tradersWithStats = await Promise.all(
      traders.map(async (trader) => {
        const traderIdObj = new mongoose.Types.ObjectId(trader._id.toString());
        const historyMatch: any = buildCoinsellerSalesMatch(traderIdObj);
        if (params.startDate || params.endDate) {
          historyMatch.createdAt = {};
          if (params.startDate) historyMatch.createdAt.$gte = new Date(params.startDate);
          if (params.endDate) historyMatch.createdAt.$lte = new Date(params.endDate);
        }

        const [spentAgg, dealsCount, uniqueBuyers] = await Promise.all([
          CoinHistory.aggregate([
            { $match: historyMatch },
            { $group: { _id: null, total: { $sum: { $abs: '$amount' } } } }
          ]),
          CoinHistory.countDocuments(historyMatch),
          CoinHistory.distinct('relatedUserId', historyMatch),
        ]);

        const spentCoins = spentAgg[0]?.total || 0;

        return {
          ...trader,
          spentCoins,
          totalDeals: dealsCount || 0,
          totalBuyers: uniqueBuyers.length || 0,
          coinSellerCoins: trader.coinSellerCoins ?? 0,
          coinBalance: trader.coinSellerCoins ?? 0,
          securityDeposit: trader.securityDeposit || 0,
        };
      })
    );

    return {
      traders: tradersWithStats,
      users: tradersWithStats,
      summary: {
        totalTraders,
        activeTraders,
        inactiveTraders,
        totalCoins,
        totalSpentCoins,
      },
      pagination: {
        total: filteredTotal,
        page,
        limit,
        totalPages: Math.ceil(filteredTotal / limit),
      },
    };
  }

  public async getCoinTraderDetails(userId: string, page = 1, limit = 20) {
    let query: any = {};
    if (mongoose.Types.ObjectId.isValid(userId)) {
      query = { _id: userId };
    } else {
      const numericId = Number(userId);
      if (!isNaN(numericId)) {
        query = { userId: numericId };
      } else {
        query = { _id: userId };
      }
    }

    const user = await User.findOne(query)
      .populate('profileImage')
      .populate('countryId')
      .populate('coinsellerCountryIds');

    if (!user) {
      throw new Error('Coin Trader user not found');
    }

    const userObjectId = user._id;

    // Strict filter for Coin Trader transactions (ONLY Coin Trader stock/deals, NEVER beans or normal user transactions!)
    const coinTraderFilter: any = {
      userId: userObjectId,
      wallet: { $nin: ['beans', 'coins'] },
      status: { $nin: NON_COMPLETED_COIN_STATUSES },
      type: {
        $nin: [
          'gift_received',
          'gift_sent',
          'call_income',
          'call_spent',
          'cash_out',
          'charm_received',
          'coins_to_beans',
          'family_creation',
          'agency_commission',
          'referral_reward',
        ],
      },
      $or: [
        { wallet: 'coinSellerCoins' },
        { paymentGateway: 'CoinSeller' },
        { transferTarget: { $in: ['coinseller', 'user'] } },
        { description: { $regex: /coinseller|coin seller|trader|stock/i } },
      ],
    };

    const traderSalesMatch = buildCoinsellerSalesMatch(userObjectId);

    // Aggregate stats strictly from Coin Trader activity
    const [spentAgg, receivedAgg, rechargeAgg, dealsCount, uniqueBuyers] = await Promise.all([
      CoinHistory.aggregate([
        { $match: traderSalesMatch },
        { $group: { _id: null, total: { $sum: { $abs: '$amount' } } } },
      ]),
      CoinHistory.aggregate([
        { $match: { ...coinTraderFilter, amount: { $gt: 0 } } },
        { $group: { _id: null, total: { $sum: '$amount' } } },
      ]),
      CoinHistory.aggregate([
        { $match: { ...coinTraderFilter, type: 'recharge', amount: { $gt: 0 } } },
        { $group: { _id: null, total: { $sum: '$amount' } } },
      ]),
      CoinHistory.countDocuments(traderSalesMatch),
      CoinHistory.distinct('relatedUserId', traderSalesMatch),
    ]);

    const spentCoins = spentAgg[0]?.total || 0;
    const receivedCoins = receivedAgg[0]?.total || 0;
    const topUpCoins = rechargeAgg[0]?.total || 0;
    const totalDeals = dealsCount || 0;
    const totalBuyers = uniqueBuyers?.filter(Boolean).length || 0;

    // Get Country and Levels
    const levelService = Container.get(LevelService);
    const { country, level, levelInfo } = await getUserCountryAndLevels(user, levelService);

    // Paginated Coin History for this trader (strictly coin trader transactions!)
    const historySkip = (page - 1) * limit;
    const historyTotal = await CoinHistory.countDocuments(coinTraderFilter);
    const transactions = await CoinHistory.find(coinTraderFilter)
      .populate({ path: 'relatedUserId', select: 'name email userId profileImage', populate: { path: 'profileImage' } })
      .sort({ createdAt: -1 })
      .skip(historySkip)
      .limit(limit);

    const incomeAgg = await CoinHistory.aggregate([
      { $match: { ...coinTraderFilter, amount: { $gt: 0 } } },
      { $group: { _id: null, total: { $sum: '$amount' } } },
    ]);
    const outgoingAgg = await CoinHistory.aggregate([
      { $match: { ...coinTraderFilter, amount: { $lt: 0 } } },
      { $group: { _id: null, total: { $sum: { $abs: '$amount' } } } },
    ]);

    const totalIncome = incomeAgg[0]?.total || 0;
    const totalOutgoing = outgoingAgg[0]?.total || 0;

    return {
      user: {
        _id: user._id,
        userId: user.userId,
        name: user.name || 'Trader',
        email: user.email || '',
        mobile: user.mobile || '',
        whatsapp: user.whatsapp || '',
        gender: user.gender || 'Male',
        dob: user.dob,
        age: ageFromDob(user.dob),
        profileImage: user.profileImage,
        isBlocked: user.isBlocked,
        isVerified: user.isVerified,
        isCoinseller: user.isCoinseller,
        isCoinsellerActive: user.isCoinsellerActive !== false,
        coinSellerCoins: user.coinSellerCoins || 0,
        securityDeposit: user.securityDeposit || 0,
        createdAt: user.createdAt,
        country: country || null,
        countryId: country || null,
        countryObject: country,
        countryCode: country?.code ?? null,
        country_flag: country?.flag ?? null,
        audioCallPrice: user.audioCallChargePerMinute || user.voiceCallPrice || 25,
        videoCallPrice: user.videoCallChargePerMinute || user.videoCallPrice || 50,
        loginType: user.email ? 'Email' : 'Mobile',
        identityDeviceId: user._id.toString().toUpperCase(),
      },
      stats: {
        coins: user.coins || 0,
        coinSellerCoins: user.coinSellerCoins || 0,
        topUpCoins,
        spentCoins,
        receivedCoins,
        totalDeals,
        totalBuyers,
        securityDeposit: user.securityDeposit || 0,
      },
      level: {
        name: typeof levelInfo?.name === 'string' ? levelInfo.name : (typeof levelInfo?.name === 'object' ? (levelInfo.name.en || 'Sapphire Visionary') : (levelInfo?.levelName || 'Sapphire Visionary')),
        levelNumber: typeof level === 'number' ? level : 7,
        currentCoins: user.wealthCoins || user.coins || 0,
        nextThreshold: 5599,
        progressText: `${user.wealthCoins || user.coins || 0} / 5599`,
        permissions: ['Live Streaming', 'Free Call', 'Redeem Cashout', 'Upload Social Post', 'Upload Video'],
      },
      historySummary: {
        totalTransactions: historyTotal,
        totalIncome,
        totalOutgoing,
        transactions,
        pagination: {
          total: historyTotal,
          page,
          limit,
          totalPages: Math.ceil(historyTotal / limit),
        },
      },
    };
  }

  public async getCoinTradersCoinHistory(params: {
    page?: number;
    limit?: number;
    search?: string;
    traderId?: string;
    startDate?: string;
    endDate?: string;
  }) {
    const page = Math.max(1, params.page || 1);
    const limit = Math.max(1, Math.min(100, params.limit || 10));
    const skip = (page - 1) * limit;

    const traderQuery: any = { isCoinseller: true };
    if (params.traderId) {
      if (mongoose.Types.ObjectId.isValid(params.traderId)) {
        traderQuery._id = params.traderId;
      } else {
        const numericId = Number(params.traderId);
        if (!Number.isNaN(numericId)) {
          traderQuery.userId = numericId;
        }
      }
    }

    const traders = await User.find(traderQuery).select('_id');
    const traderIds = traders.map((trader) => trader._id);

    const query: any = {
      userId: { $in: traderIds },
      wallet: { $nin: ['beans', 'coins'] },
      status: { $nin: NON_COMPLETED_COIN_STATUSES },
      type: {
        $nin: [
          'gift_received',
          'gift_sent',
          'call_income',
          'call_spent',
          'cash_out',
          'charm_received',
          'coins_to_beans',
          'family_creation',
          'agency_commission',
          'referral_reward',
        ],
      },
      $or: [
        { wallet: 'coinSellerCoins' },
        { paymentGateway: 'CoinSeller' },
        { transferTarget: { $in: ['coinseller', 'user'] } },
        { description: { $regex: /coinseller|coin seller|trader|stock/i } },
      ],
    };

    if (params.startDate || params.endDate) {
      query.createdAt = {};
      if (params.startDate) query.createdAt.$gte = new Date(params.startDate);
      if (params.endDate) {
        const end = new Date(params.endDate);
        end.setHours(23, 59, 59, 999);
        query.createdAt.$lte = end;
      }
    }

    if (params.search && params.search.trim() !== '') {
      const escapedSearch = params.search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const searchRegex = new RegExp(escapedSearch, 'i');
      query.$and = [
        ...(query.$and || []),
        {
          $or: [
            { description: searchRegex },
            { transactionId: searchRegex },
            { razorpayOrderId: searchRegex },
            { razorpayPaymentId: searchRegex },
            { receipt: searchRegex },
          ],
        },
      ];
    }

    const [total, addedAgg, deductedAgg, items] = await Promise.all([
      CoinHistory.countDocuments(query),
      CoinHistory.aggregate([
        { $match: { ...query, amount: { $gt: 0 } } },
        { $group: { _id: null, total: { $sum: '$amount' } } },
      ]),
      CoinHistory.aggregate([
        { $match: { ...query, amount: { $lt: 0 } } },
        { $group: { _id: null, total: { $sum: { $abs: '$amount' } } } },
      ]),
      CoinHistory.find(query)
        .populate({
          path: 'userId',
          select: 'userId name email mobile whatsapp coinSellerCoins profileImage',
          populate: { path: 'profileImage' },
        })
        .populate({ path: 'relatedUserId', select: 'userId name' })
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
    ]);

    return {
      history: items,
      summary: {
        totalTransactions: total,
        totalAdded: addedAgg[0]?.total || 0,
        totalDeducted: deductedAgg[0]?.total || 0,
      },
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }
}


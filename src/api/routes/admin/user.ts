import { Router, Response } from 'express';
import mongoose from 'mongoose';
import Container from 'typedi';
import User from '../../../models/User';
import Follow from '../../../models/Follow';
import UserVisitor from '../../../models/UserVisitor';
import Block from '../../../models/Block';
import Agency from '../../../models/Agency';
import FamilyMember from '../../../models/FamilyMember';
import Story from '../../../models/Story';
import CoinHistory from '../../../models/CoinHistory';
import { ResponseWrapper } from '../../responseWrapper';
import { LevelService } from '../../../services/app/LevelService';
import { UserService } from '../../../services/admin/UserService';
import { LiveDataService } from '../../../services/app/LiveDataService';
import { ChatService } from '../../../services/app/ChatService';
import upload from '../../middleware/upload';
import { CloudinaryService } from '../../../services/common/CloudinaryService';
import { MediaService } from '../../../services/common/MediaService';
import { resolveMediaType } from '../../../utils/mediaType';
import { withDefaultAlbum } from '../../../services/app/profileDefaults';
import { attachUserCountryAndAge } from '../../../utils/userLookup';

export default (router: Router) => {
  const userRouter = Router();
  const userService = Container.get(UserService);

  router.use('/users', userRouter);
  router.use('/admin/users', userRouter);

  userRouter.get('/management/list', async (req: any, res: Response) => {
    try {
      const page = parseInt(req.query.page?.toString() || '1');
      const limit = parseInt(req.query.limit?.toString() || '10');
      const search = req.query.search?.toString();
      const category = req.query.category?.toString();
      const gender = req.query.gender?.toString();
      const country = req.query.country?.toString();
      const status = req.query.status?.toString();
      const role = req.query.role?.toString();
      const authProvider = req.query.authProvider?.toString();
      const startDate = req.query.startDate?.toString();
      const endDate = req.query.endDate?.toString();

      const result = await userService.getUsersManagementList({
        page,
        limit,
        search,
        category,
        gender,
        country,
        status,
        role,
        authProvider,
        startDate,
        endDate,
      });

      return ResponseWrapper.success(res, result, 'User management list fetched successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  userRouter.put('/:id/profile', upload.single('profileImage'), async (req: any, res: Response) => {
    try {
      const userId = req.params.id;
      let updateData = { ...req.body };
      const cloudinaryService = Container.get(CloudinaryService);
      const mediaService = Container.get(MediaService);

      if (req.file) {
        const mediaType = resolveMediaType(req.file);
        const uploadResults = await cloudinaryService.uploadMedia(mediaType, [req.file], 'profiles');
        if (uploadResults.length > 0) {
          const media = await mediaService.createMedia({ ...uploadResults[0] });
          updateData.profileImage = media._id;
        }
      }

      const user = await userService.updateUserProfile(userId, updateData);
      return ResponseWrapper.success(res, user, 'User profile updated successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * Delete / Remove User Profile Image
   */
  userRouter.delete('/:id/profile-image', async (req: any, res: Response) => {
    try {
      const result = await userService.deleteUserProfileImage(req.params.id);
      return ResponseWrapper.success(res, result, 'Profile image removed successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * Delete / Remove Album Photo
   */
  userRouter.delete('/:id/album/:photoId', async (req: any, res: Response) => {
    try {
      const result = await userService.deleteUserAlbumPhoto(req.params.id, req.params.photoId);
      return ResponseWrapper.success(res, result, 'Album photo deleted successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * Delete User (Soft Delete or Permanent)
   */
  userRouter.delete('/:id', async (req: any, res: Response) => {
    try {
      const permanent = req.query.permanent === 'true' || req.body?.permanent === true;
      const result = await userService.deleteUser(req.params.id, permanent);
      return ResponseWrapper.success(res, result, result.message);
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  userRouter.put('/:id/block-duration', async (req: any, res: Response) => {
    try {
      const userId = req.params.id;
      const { blockType, durationHours, reason } = req.body;
      const result = await userService.blockUserWithDuration(userId, {
        blockType,
        durationHours: Number(durationHours),
        reason,
      });
      return ResponseWrapper.success(res, result, 'User blocked and notified successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  userRouter.put('/:id/unblock', async (req: any, res: Response) => {
    try {
      const userId = req.params.id;
      const result = await userService.unblockUser(userId);
      return ResponseWrapper.success(res, result, 'User unblocked and notified successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  userRouter.put('/:id/instant-block', async (req: any, res: Response) => {
    try {
      const userId = req.params.id;
      const result = await userService.toggleInstantBlock(userId);
      return ResponseWrapper.success(
        res,
        result,
        result.restriction.isBlocked
          ? 'User instant-blocked and notified successfully'
          : 'Instant block removed successfully'
      );
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  userRouter.put('/:id/device-ban', async (req: any, res: Response) => {
    try {
      const userId = req.params.id;
      const result = await userService.toggleDeviceBan(userId);
      return ResponseWrapper.success(
        res,
        result,
        result.restriction.isBlocked
          ? 'User device-banned and notified successfully'
          : 'Device ban removed successfully'
      );
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  userRouter.get('/banned-devices', async (req: any, res: Response) => {
    try {
      const devices = await userService.getBannedDevices();
      return ResponseWrapper.success(res, devices, 'Banned devices fetched successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  userRouter.post('/banned-devices', async (req: any, res: Response) => {
    try {
      const { deviceId, reason } = req.body;
      const result = await userService.banDeviceDirectly(deviceId, reason);
      return ResponseWrapper.success(res, result, 'Device banned successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  userRouter.delete('/banned-devices/:deviceId', async (req: any, res: Response) => {
    try {
      const { deviceId } = req.params;
      const result = await userService.unbanDeviceDirectly(deviceId);
      return ResponseWrapper.success(res, result, 'Device unbanned successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  userRouter.post('/:id/send-notification', async (req: any, res: Response) => {
    try {
      const userId = req.params.id;
      const { title, message } = req.body;
      return ResponseWrapper.success(res, { userId, title, message, sent: true }, 'Notification sent successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  userRouter.post('/:id/send-announcement', async (req: any, res: Response) => {
    try {
      const userId = req.params.id;
      const { title, message } = req.body;
      if (!title || !message) {
        return ResponseWrapper.error(res, new Error('Title and message are required'), 400);
      }
      const chatService = Container.get(ChatService);
      const result = await chatService.sendSystemMessage(userId, title, message, {
        isAnnouncement: true,
        sentByAdmin: true
      });
      return ResponseWrapper.success(res, { userId, title, message, sent: true, result }, 'System message sent successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  userRouter.put('/:id/adjust-coins', async (req: any, res: Response) => {
    try {
      const userId = req.params.id;
      const { amount, description, wallet, isBonus, type } = req.body;
      const targetWallet = wallet || req.query.wallet;
      let user;
      if (targetWallet === 'coinSellerCoins' || targetWallet === 'coinseller' || targetWallet === 'trader') {
        user = await userService.adjustCoinsellerCoins(userId, Number(amount), description);
      } else {
        user = await userService.adjustUserCoins(userId, Number(amount), description, {
          isBonus: Boolean(isBonus),
          type,
        });
      }
      return ResponseWrapper.success(res, user, 'User coins adjusted successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  userRouter.put('/:id/adjust-beans', async (req: any, res: Response) => {
    try {
      const userId = req.params.id;
      const { amount, description } = req.body;
      const user = await userService.adjustUserBeans(userId, Number(amount), description);
      return ResponseWrapper.success(res, user, 'User beans adjusted successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * @swagger
   * /admin/users:
   *   get:
   *     summary: Get all users (Admin)
   *     tags: [Admin - Users]
   *     parameters:
   *       - in: query
   *         name: page
   *         schema: { type: integer }
   *       - in: query
   *         name: limit
   *         schema: { type: integer }
   *       - in: query
   *         name: search
   *         schema: { type: string }
   *     responses:
   *       200:
   *         description: Users list fetched successfully
   */
  userRouter.get('/', async (req: any, res: Response) => {
    try {
      const page = parseInt(req.query.page?.toString() || '1');
      const limit = parseInt(req.query.limit?.toString() || '10');
      const search = req.query.search?.toString() || '';

      const query: any = { userRole: 'user' };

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

      const rawUsers = await User.find(query)
        .populate('profileImage')
        .populate('countryId')
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean();

      const users = await Promise.all(rawUsers.map((u: any) => attachUserCountryAndAge(u)));

      const total = await User.countDocuments(query);

      return ResponseWrapper.success(res, {
        users,
        pagination: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit)
        }
      }, 'Users fetched successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * @swagger
   * /admin/users/{id}/details:
   *   get:
   *     summary: Get user details for admin tab panels
   *     tags: [Admin - Users]
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema: { type: string }
   *     responses:
   *       200:
   *         description: User details fetched successfully
   */
  userRouter.get('/:id/live-data', async (req: any, res: Response) => {
    try {
      const userId = req.params.id;
      if (!mongoose.Types.ObjectId.isValid(userId)) {
        throw new Error('Invalid user ID');
      }
      const type = (req.query.type as 'daily' | 'monthly') || 'daily';
      const date = req.query.date?.toString();
      const liveDataService = Container.get(LiveDataService);
      const data = await liveDataService.getLiveData(userId, date, type);
      return ResponseWrapper.success(res, data, 'User Live Data fetched successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  userRouter.get('/:id/details', async (req: any, res: Response) => {
    try {
      const userId = req.params.id;
      if (!mongoose.Types.ObjectId.isValid(userId)) {
        throw new Error('Invalid user ID');
      }

      const user = await User.findById(userId)
        .populate('profileImage')
        .populate('album')
        .populate('careerId')
        .populate('hobbies')
        .populate('countryId')
        .populate('videoVerificationVideo');

      if (!user) {
        throw new Error('User not found');
      }

      // 1. Followers
      const followers = await Follow.find({ followingId: userId, status: 'accepted' })
        .populate({
          path: 'followerId',
          select: 'name email profileImage bio isPremium location country countryId isBlocked dob',
          populate: [{ path: 'profileImage' }, { path: 'countryId' }]
        });

      // 2. Followings
      const followings = await Follow.find({ followerId: userId, status: 'accepted' })
        .populate({
          path: 'followingId',
          select: 'name email profileImage bio isPremium location country countryId isBlocked dob',
          populate: [{ path: 'profileImage' }, { path: 'countryId' }]
        });

      // 3. Friends (mutual followers)
      const followingIds = followings.map(f => f.followingId ? ((f.followingId as any)._id || f.followingId) : null).filter(Boolean);
      const friends = await Follow.find({
        followingId: userId,
        followerId: { $in: followingIds },
        status: 'accepted'
      }).populate({
        path: 'followerId',
        select: 'name email profileImage bio isPremium location country countryId isBlocked dob',
        populate: [{ path: 'profileImage' }, { path: 'countryId' }]
      });

      // 4. Visitors
      const visitors = await UserVisitor.find({ userId })
        .populate({
          path: 'visitorId',
          select: 'name email profileImage bio isPremium location country countryId isBlocked dob',
          populate: [{ path: 'profileImage' }, { path: 'countryId' }]
        })
        .sort({ visitedAt: -1 });

      // 5. Block to Block by
      const blockedByThisUser = await Block.find({ blockerId: userId })
        .populate({
          path: 'blockedId',
          select: 'name email profileImage bio isPremium location country countryId isBlocked dob',
          populate: [{ path: 'profileImage' }, { path: 'countryId' }]
        });

      const blockersOfThisUser = await Block.find({ blockedId: userId })
        .populate({
          path: 'blockerId',
          select: 'name email profileImage bio isPremium location country countryId isBlocked dob',
          populate: [{ path: 'profileImage' }, { path: 'countryId' }]
        });

      // 6. Agents (Agencies created by this user)
      const agencies = await Agency.find({ creatorId: userId })
        .populate('countryId');

      // 7. Family Memberships
      const familyMemberships = await FamilyMember.find({ userId })
        .populate({
          path: 'familyId',
          populate: [
            { path: 'creatorId', select: 'name email profileImage' },
            { path: 'image' }
          ]
        });

      // 8. Stories
      const stories = await Story.find({ userId })
        .populate('images')
        .populate('mentions', 'name email profileImage');

      // 9. Recharge History
      const rechargeHistory = await CoinHistory.find({
        userId,
        $or: [
          { type: 'recharge' },
          { paymentGateway: 'Admin', wallet: 'coins' },
        ],
      })
        .populate('packageId', 'name coins price currency')
        .sort({ createdAt: -1 });

      const levelService = Container.get(LevelService);
      const richCoins = await levelService.resolveUserWealthCoins(user._id.toString(), user.wealthCoins);
      const charmCoins = user.charmCoins || 0;
      const richLevelInfo = await levelService.getLevelInfoForCoins(richCoins, 'rich');
      const charmLevelInfo = await levelService.getLevelInfoForCoins(charmCoins, 'charm');

      const richLevelNum = richLevelInfo?.currentLevel?.levelNumber || 1;
      const richName = richLevelInfo?.currentLevel?.name || 'Bronze Explorer';
      const charmLevelNum = charmLevelInfo?.currentLevel?.levelNumber || 1;
      const charmName = charmLevelInfo?.currentLevel?.name || 'Rising Star';

      const userObj = await attachUserCountryAndAge({
        ...user.toObject(),
        levelInfo: richLevelInfo,
        richLevelInfo,
        charmLevelInfo,
        wealthCoins: richCoins,
        charmCoins,
        wealthLevel: {
          levelNumber: richLevelNum,
          name: typeof richName === 'string' ? richName : ((richName as any)?.en || 'Bronze Explorer'),
          minCoins: richLevelInfo?.currentLevel?.minCoins ?? 0,
          maxCoins: richLevelInfo?.currentLevel?.maxCoins ?? 0,
          color: richLevelInfo?.currentLevel?.color ?? '#CD7F32',
          progressPercentage: richLevelInfo?.progressPercentage ?? 0,
        },
        charmLevel: {
          levelNumber: charmLevelNum,
          name: typeof charmName === 'string' ? charmName : ((charmName as any)?.en || 'Rising Star'),
          minCoins: charmLevelInfo?.currentLevel?.minCoins ?? 0,
          maxCoins: charmLevelInfo?.currentLevel?.maxCoins ?? 0,
          color: charmLevelInfo?.currentLevel?.color ?? '#FF1F65',
          progressPercentage: charmLevelInfo?.progressPercentage ?? 0,
        },
      });
      userObj.album = await withDefaultAlbum(userObj.album || []);
      (userObj as any).hasPassword = Boolean(user.password && user.password.length > 0);
      delete (userObj as any).password;

      return ResponseWrapper.success(res, {
        user: userObj,
        followers,
        followings,
        friends,
        visitors,
        blocks: {
          blockedByThisUser,
          blockersOfThisUser
        },
        agencies,
        familyMemberships,
        stories,
        rechargeHistory
      }, 'User full details fetched successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * @swagger
   * /admin/users/{id}/block:
   *   put:
   *     summary: Toggle user block status (Admin)
   *     tags: [Admin - Users]
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema: { type: string }
   *     responses:
   *       200:
   *         description: User block status toggled
   */
  userRouter.put('/:id/block', async (req: any, res: Response) => {
    try {
      const userId = req.params.id;
      const result = await userService.toggleUserBlock(userId);
      return ResponseWrapper.success(
        res,
        result,
        result.restriction.isBlocked
          ? 'User blocked and notified successfully'
          : 'User unblocked and notified successfully'
      );
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * @swagger
   * /admin/users/{id}/adjust-balance:
   *   put:
   *     summary: Adjust user coins or beans balance (Admin)
   *     tags: [Admin - Users]
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema: { type: string }
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             properties:
   *               type:
   *                 type: string
   *                 enum: [coins, beans]
   *               amount:
   *                 type: integer
   *     responses:
   *       200:
   *         description: Balance updated successfully
   */
  userRouter.put('/:id/adjust-balance', async (req: any, res: Response) => {
    try {
      const userId = req.params.id;
      const { type, amount, description } = req.body;

      if (!['coins', 'beans', 'coinSellerCoins', 'coinseller'].includes(type)) {
        throw new Error('Invalid balance type specified. Must be coins or beans.');
      }
      if (typeof amount !== 'number') {
        throw new Error('Amount must be a number.');
      }

      let user;
      if (type === 'coinSellerCoins' || type === 'coinseller' || req.body.wallet === 'coinSellerCoins' || req.body.wallet === 'seller') {
        user = await userService.adjustCoinsellerCoins(userId, amount, description);
      } else if (type === 'coins') {
        user = await userService.adjustUserCoins(userId, amount, description, {
          isBonus: Boolean(req.body.isBonus),
          type: req.body.historyType,
        });
      } else {
        user = await userService.adjustUserBeans(userId, amount, description);
      }

      return ResponseWrapper.success(res, user, `${type} balance updated successfully`);
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * @swagger
   * /admin/users/coinsellers/list:
   *   get:
   *     summary: Get all coin sellers
   *     tags: [Admin - Users]
   *     parameters:
   *       - in: query
   *         name: page
   *         schema: { type: integer }
   *       - in: query
   *         name: limit
   *         schema: { type: integer }
   *     responses:
   *       200:
   *         description: Coin sellers fetched successfully
   */
  userRouter.get('/coinsellers/list', async (req: any, res: Response) => {
    try {
      const page = parseInt(req.query.page?.toString() || '1');
      const limit = parseInt(req.query.limit?.toString() || '10');
      const search = req.query.search?.toString();
      const status = req.query.status?.toString() as any;
      const startDate = req.query.startDate?.toString();
      const endDate = req.query.endDate?.toString();

      const result = await userService.getCoinTradersList({
        page,
        limit,
        search,
        status,
        startDate,
        endDate,
      });

      return ResponseWrapper.success(res, result, 'Coin traders fetched successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * @swagger
   * /admin/users/coinsellers/coin-history:
   *   get:
   *     summary: Get coin trader wallet history for coin management
   *     tags: [Admin - Users]
   */
  userRouter.get('/coinsellers/coin-history', async (req: any, res: Response) => {
    try {
      const page = parseInt(req.query.page?.toString() || '1');
      const limit = parseInt(req.query.limit?.toString() || '10');
      const search = req.query.search?.toString();
      const traderId = req.query.traderId?.toString();
      const startDate = req.query.startDate?.toString();
      const endDate = req.query.endDate?.toString();

      const result = await userService.getCoinTradersCoinHistory({
        page,
        limit,
        search,
        traderId,
        startDate,
        endDate,
      });

      return ResponseWrapper.success(res, result, 'Coin trader history fetched successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * @swagger
   * /admin/users/coinsellers/{id}/detail:
   *   get:
   *     summary: Get detailed coin trader profile, stats, levels and transaction history
   *     tags: [Admin - Users]
   */
  userRouter.get('/coinsellers/:id/detail', async (req: any, res: Response) => {
    try {
      const userId = req.params.id;
      const page = parseInt(req.query.page?.toString() || '1');
      const limit = parseInt(req.query.limit?.toString() || '20');

      const result = await userService.getCoinTraderDetails(userId, page, limit);
      return ResponseWrapper.success(res, result, 'Coin trader details fetched successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * @swagger
   * /admin/users/coinsellers/add:
   *   post:
   *     summary: Add user as a Coin Trader by 10-digit userId or ID
   *     tags: [Admin - Users]
   */
  userRouter.post('/coinsellers/add', async (req: any, res: Response) => {
    try {
      const {
        identifier,
        whatsapp,
        whatsappCountryCode,
        initialCoins,
        countryId,
        countryCode,
        countries,
        countryIds,
        securityDeposit,
      } = req.body;
      if (!identifier || String(identifier).trim() === '') {
        throw new Error('User identifier is required');
      }

      const trimmedWhatsapp = typeof whatsapp === 'string' ? whatsapp.trim() : '';
      if (!trimmedWhatsapp) {
        throw new Error('WhatsApp number is required');
      }

      if (!countryId && !countryCode && (!countries || !countries.length) && (!countryIds || !countryIds.length)) {
        throw new Error('Country is required');
      }

      const coins = Number(initialCoins);
      if (initialCoins !== undefined && initialCoins !== null && initialCoins !== '' && (Number.isNaN(coins) || coins < 0)) {
        throw new Error('Initial coins must be a number greater than or equal to zero');
      }

      let query: any = {};
      if (mongoose.Types.ObjectId.isValid(identifier)) {
        query = { _id: identifier };
      } else {
        const num = Number(identifier);
        if (!isNaN(num)) {
          query = { userId: num };
        } else {
          query = { $or: [{ email: identifier }, { mobile: identifier }] };
        }
      }

      const user = await User.findOne(query);
      if (!user) {
        throw new Error('User not found with specified ID or details');
      }

      const result = await userService.setCoinsellerAndRemoveFromAgencies(user._id.toString(), true, {
        whatsapp: trimmedWhatsapp,
        whatsappCountryCode: typeof whatsappCountryCode === 'string' ? whatsappCountryCode.trim() : undefined,
        initialCoins: Number.isNaN(coins) ? 0 : coins,
        securityDeposit: securityDeposit !== undefined && securityDeposit !== null && securityDeposit !== '' ? Number(securityDeposit) : undefined,
        countryId,
        countryCode,
        countries: Array.isArray(countries) ? countries : undefined,
        countryIds: Array.isArray(countryIds) ? countryIds : undefined,
      });
      return ResponseWrapper.success(res, result, 'User added as Coin Trader successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * @swagger
   * /admin/users/coinsellers/{id}:
   *   put:
   *     summary: Update Coin Trader details (WhatsApp, mobile, name, country)
   *     tags: [Admin - Users]
   */
  userRouter.put('/coinsellers/:id', async (req: any, res: Response) => {
    try {
      const rawId = req.params.id;
      let targetUser = null;
      if (mongoose.Types.ObjectId.isValid(rawId)) {
        targetUser = await User.findById(rawId);
      }
      if (!targetUser) {
        const num = Number(rawId);
        if (!isNaN(num)) {
          targetUser = await User.findOne({ userId: num });
        }
      }
      if (!targetUser) {
        throw new Error('Coin Trader not found');
      }

      const {
        whatsapp,
        whatsappCountryCode,
        mobile,
        name,
        countryId,
        countryCode,
        country,
        countries,
        countryIds,
        securityDeposit,
      } = req.body;
      const updateData: any = {};
      if (whatsapp !== undefined) updateData.whatsapp = typeof whatsapp === 'string' ? whatsapp.trim() : whatsapp;
      if (whatsappCountryCode !== undefined) updateData.whatsappCountryCode = typeof whatsappCountryCode === 'string' ? whatsappCountryCode.trim() : whatsappCountryCode;
      if (mobile !== undefined) updateData.mobile = typeof mobile === 'string' ? mobile.trim() : mobile;
      if (name !== undefined) updateData.name = typeof name === 'string' ? name.trim() : name;
      if (countryId !== undefined) updateData.countryId = countryId;
      if (countryCode !== undefined) updateData.countryCode = countryCode;
      if (country !== undefined) updateData.country = country;
      if (countries !== undefined) updateData.coinsellerCountries = Array.isArray(countries) ? countries : [];
      if (countryIds !== undefined) updateData.coinsellerCountryIds = Array.isArray(countryIds) ? countryIds : [];
      if (securityDeposit !== undefined && securityDeposit !== null && securityDeposit !== '') {
        const depNum = Number(securityDeposit);
        if (!isNaN(depNum) && depNum >= 0) {
          updateData.securityDeposit = depNum;
        }
      }

      const user = await userService.updateUserProfile(targetUser._id.toString(), updateData);
      return ResponseWrapper.success(res, user, 'Coin Trader updated successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * @swagger
   * /admin/users/{id}/coinseller:
   *   put:
   *     summary: Toggle coin seller status
   *     tags: [Admin - Users]
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema: { type: string }
   *     responses:
   *       200:
   *         description: User coin seller status toggled
   */
  userRouter.put('/:id/coinseller', async (req: any, res: Response) => {
    try {
      const userId = req.params.id;
      const user = await userService.toggleCoinseller(userId);
      return ResponseWrapper.success(res, user, `User coin seller status toggled successfully`);
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * @swagger
   * /admin/users/{id}/coinseller-active:
   *   put:
   *     summary: Toggle coin trader active/inactive without removing the role
   *     tags: [Admin - Users]
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema: { type: string }
   *     responses:
   *       200:
   *         description: Coin trader active status toggled
   */
  userRouter.put('/:id/coinseller-active', async (req: any, res: Response) => {
    try {
      const userId = req.params.id;
      const user = await userService.toggleCoinsellerActive(userId);
      return ResponseWrapper.success(
        res,
        user,
        user.isCoinsellerActive
          ? 'Coin trader activated successfully'
          : 'Coin trader deactivated successfully'
      );
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * @swagger
   * /admin/users/{id}/coinseller-promote:
   *   put:
   *     summary: Set user as coin seller and remove from all agency host links
   *     tags: [Admin - Users]
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema: { type: string }
   *     responses:
   *       200:
   *         description: Coin seller set and agency host links removed
   */
  userRouter.put('/:id/coinseller-promote', async (req: any, res: Response) => {
    try {
      const userId = req.params.id;
      const result = await userService.setCoinsellerAndRemoveFromAgencies(userId, true);
      return ResponseWrapper.success(
        res,
        result,
        `User set as coin seller. Removed ${result.agencyHostsRemoved} agency host link(s).`
      );
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * @swagger
   * /admin/users/{id}/coinseller-coins:
   *   put:
   *     summary: Adjust user coinseller coins balance
   *     tags: [Admin - Users]
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema: { type: string }
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             properties:
   *               amount:
   *                 type: integer
   *               description:
   *                 type: string
   *     responses:
   *       200:
   *         description: Coinseller balance updated successfully
   */
  userRouter.put('/:id/coinseller-coins', async (req: any, res: Response) => {
    try {
      const userId = req.params.id;
      const { amount, description } = req.body;
      const user = await userService.adjustCoinsellerCoins(userId, Number(amount), description);
      return ResponseWrapper.success(res, user, `Coinseller balance updated successfully`);
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });


  /**
   * @swagger
   * /admin/users/{id}/video-verification:
   *   put:
   *     summary: Approve or reject user video verification
   *     tags: [Admin - Users]
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema: { type: string }
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             properties:
   *               status:
   *                 type: string
   *                 enum: [approved, rejected]
   *     responses:
   *       200:
   *         description: Video verification status updated
   */
  userRouter.put('/:id/video-verification', async (req: any, res: Response) => {
    try {
      const userId = req.params.id;
      const { status, reason, notes } = req.body;
      if (!['approved', 'rejected'].includes(status)) {
        throw new Error('Status must be approved or rejected');
      }
      const user = await userService.updateVideoVerificationStatus(userId, status, reason, notes);
      return ResponseWrapper.success(res, user, `Video verification status updated to ${status}`);
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * @swagger
   * /admin/users/video-verifications:
   *   get:
   *     summary: Get all users with pending video verifications
   *     tags: [Admin - Users]
   *     parameters:
   *       - in: query
   *         name: page
   *         schema: { type: integer }
   *       - in: query
   *         name: limit
   *         schema: { type: integer }
   *       - in: query
   *         name: status
   *         schema: { type: string, enum: [pending, approved, rejected, all] }
   *     responses:
   *       200:
   *         description: Video verifications fetched successfully
   */
  userRouter.get('/video-verifications', async (req: any, res: Response) => {
    try {
      const page = parseInt(req.query.page?.toString() || '1');
      const limit = parseInt(req.query.limit?.toString() || '10');
      const status = req.query.status?.toString() || 'pending';

      let query: any = {};

      if (status === 'pending') {
        query = {
          $or: [
            { videoVerificationStatus: 'pending' },
            {
              videoVerificationVideo: { $exists: true, $ne: null },
              videoVerificationStatus: { $nin: ['approved', 'rejected'] }
            }
          ]
        };
      } else if (status !== 'all') {
        query.videoVerificationStatus = status;
      } else {
        query = {
          $or: [
            { videoVerificationStatus: { $in: ['pending', 'approved', 'rejected'] } },
            { videoVerificationVideo: { $exists: true, $ne: null } }
          ]
        };
      }

      const rawUsers = await User.find(query)
        .populate('profileImage')
        .populate('countryId')
        .populate('videoVerificationVideo')
        .populate('verificationDocumentPhoto')
        .sort({ updatedAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean();

      const users = await Promise.all(rawUsers.map((u: any) => attachUserCountryAndAge(u)));

      const total = await User.countDocuments(query);

      return ResponseWrapper.success(res, {
        users,
        pagination: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit)
        }
      }, 'Video verifications fetched successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });
};

import { Router, Response } from 'express';
import Container from 'typedi';
import { CoinSellerService } from '../../../services/app/CoinSellerService';
import { LevelService } from '../../../services/app/LevelService';
import { AppSettingService } from '../../../services/common/AppSettingService';
import User from '../../../models/User';
import { ResponseWrapper } from '../../responseWrapper';
import { appAuthMiddleware } from '../../middleware/appAuthMiddleware';
import upload from '../../middleware/upload';

export default (router: Router) => {
  const coinSellerService = Container.get(CoinSellerService);
  const sellerRouter = Router();

  router.use('/coin-seller', appAuthMiddleware, sellerRouter);

  /**
   * @swagger
   * /app/coin-seller/transfer:
   *   post:
   *     summary: Transfer coins to another user by their 10-digit unique userId
   *     tags: [Coin Seller]
   *     security:
   *       - bearerAuth: []
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             required:
   *               - targetUserId
   *               - amount
   *             properties:
   *               targetUserId:
   *                 type: integer
   *                 description: The 10-digit unique userId integer of the recipient
   *               amount:
   *                 type: integer
   *                 description: The number of coins to transfer
   *     responses:
   *       200:
   *         description: Coins transferred successfully
   */
  sellerRouter.post('/transfer', async (req: any, res: Response) => {
    try {
      const { targetUserId, amount, salesMethod } = req.body;
      const result = await coinSellerService.transferCoins(
        req.user.id,
        Number(targetUserId),
        Number(amount),
        salesMethod
      );
      return ResponseWrapper.success(res, result, result.message || 'Coins transferred successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * @swagger
   * /app/coin-seller/sales:
   *   get:
   *     summary: Get coin seller statistics and transfer/sales history
   *     tags: [Coin Seller]
   *     security:
   *       - bearerAuth: []
   *     parameters:
   *       - in: query
   *         name: page
   *         schema:
   *           type: integer
   *           default: 1
   *       - in: query
   *         name: limit
   *         schema:
   *           type: integer
   *           default: 20
   *     responses:
   *       200:
   *         description: Sales stats and paginated buyer history list fetched successfully
   */
  sellerRouter.get('/sales', async (req: any, res: Response) => {
    try {
      const page = parseInt(req.query.page?.toString() || '1');
      const limit = parseInt(req.query.limit?.toString() || '20');
      const result = await coinSellerService.getSellerSalesHistory(req.user.id, page, limit);
      return ResponseWrapper.success(res, result, 'Sales history fetched successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * @swagger
   * /app/coin-seller/dashboard:
   *   get:
   *     summary: Get coin seller dashboard data
   *     tags: [Coin Seller]
   *     security:
   *       - bearerAuth: []
   *     responses:
   *       200:
   *         description: Coin seller dashboard statistics retrieved successfully
   */
  sellerRouter.get('/dashboard', async (req: any, res: Response) => {
    try {
      const result = await coinSellerService.getSellerDashboard(req.user.id);
      return ResponseWrapper.success(res, result, 'Dashboard data fetched successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * @swagger
   * /app/coin-seller/check-user/{userId}:
   *   get:
   *     summary: Check user details by 10-digit numeric userId
   *     tags: [Coin Seller]
   *     security:
   *       - bearerAuth: []
   *     parameters:
   *       - in: path
   *         name: userId
   *         required: true
   *         schema:
   *           type: integer
   *     responses:
   *       200:
   *         description: User details retrieved successfully with country and level objects
   */
  sellerRouter.get('/check-user/:userId', async (req: any, res: Response) => {
    try {
      const { userId } = req.params;
      const result = await coinSellerService.checkUser(Number(userId));
      return ResponseWrapper.success(res, result, 'User details fetched successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * @swagger
   * /app/coin-seller/convert-beans-to-coins:
   *   post:
   *     summary: Convert user beans to coins with optional direct transfer to user or coin seller
   *     tags: [Coin Seller]
   *     security:
   *       - bearerAuth: []
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             required:
   *               - beansAmount
   *             properties:
   *               beansAmount:
   *                 type: integer
   *                 description: Amount of beans to convert
   *               targetUserId:
   *                 type: integer
   *                 description: Optional 10-digit numeric ID of recipient user for direct transfer (omit for self conversion)
   *     responses:
   *       200:
   *         description: Beans converted to coins successfully
   */
  sellerRouter.post('/convert-beans-to-coins', async (req: any, res: Response) => {
    try {
      const { beansAmount } = req.body;
      const targetId = req.body.targetUserId || req.body.userId;
      const result = await coinSellerService.convertBeansToCoins(
        req.user.id,
        Number(beansAmount),
        targetId ? (!isNaN(Number(targetId)) ? Number(targetId) : String(targetId)) : undefined
      );
      return ResponseWrapper.success(res, result, result.message || 'Beans converted to coins successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * @swagger
   * /app/coin-seller/convert-coins-to-beans:
   *   post:
   *     summary: Convert user coins to beans
   *     tags: [Coin Seller]
   *     security:
   *       - bearerAuth: []
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             required:
   *               - coinsAmount
   *             properties:
   *               coinsAmount:
   *                 type: integer
   *     responses:
   *       200:
   *         description: Coins converted to beans successfully
   */
  sellerRouter.post('/convert-coins-to-beans', async (req: any, res: Response) => {
    try {
      const { coinsAmount } = req.body;
      const result = await coinSellerService.convertCoinsToBeans(req.user.id, Number(coinsAmount));
      return ResponseWrapper.success(res, result, 'Coins converted to beans successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * @swagger
   * /app/coin-seller/list:
   *   get:
   *     summary: Get public list of active coin sellers for Recharge Service with pagination & filters
   *     tags: [Coin Seller]
   *     security:
   *       - bearerAuth: []
   *     parameters:
   *       - in: query
   *         name: page
   *         schema:
   *           type: integer
   *           default: 1
   *       - in: query
   *         name: limit
   *         schema:
   *           type: integer
   *           default: 20
   *       - in: query
   *         name: country
   *         schema:
   *           type: string
   *         description: Filter by country code or name (e.g. IND, India)
   *       - in: query
   *         name: search
   *         schema:
   *           type: string
   *         description: Search by seller name or 10-digit userId
   *     responses:
   *       200:
   *         description: Public list of coin sellers fetched successfully
   */
  sellerRouter.get('/list', async (req: any, res: Response) => {
    try {
      res.set('Cache-Control', 'no-store');
      const currentUserId = req.user?.id || req.user?._id;
      const page = parseInt(req.query.page?.toString() || '1');
      const limit = parseInt(req.query.limit?.toString() || '20');
      const country = req.query.country?.toString();
      const search = req.query.search?.toString();
      const category = (req.query.category?.toString() || 'recharge_service') as any;

      // Policy & Level gating check: Configured dynamically via Admin (default 2, 0 means unlocked for all)
      const appSettingService = Container.get(AppSettingService);
      const minLevelSetting = await appSettingService.getSettingValue('recharge_service_min_level');
      const parsedMin = Number(minLevelSetting);
      const requiredLevel = minLevelSetting !== undefined && minLevelSetting !== null && Number.isFinite(parsedMin)
        ? Math.max(0, Math.floor(parsedMin))
        : 2;

      if (requiredLevel > 0 && currentUserId) {
        const caller = await User.findById(currentUserId).select('wealthCoins coins level wealthLevel').lean();
        if (caller) {
          const levelService = Container.get(LevelService);
          const callerWealth = await levelService.resolveUserWealthCoins(
            currentUserId,
            (caller as any).wealthCoins
          );
          const callerLevelInfo = await levelService.getLevelInfoForCoins(callerWealth, 'rich');
          const callerLevel = typeof callerLevelInfo?.currentLevel?.levelNumber === 'number'
            ? callerLevelInfo.currentLevel.levelNumber
            : Number((caller as any).wealthLevel ?? (caller as any).level ?? 0);
          if (callerLevel < requiredLevel) {
            return ResponseWrapper.success(res, {
              sellers: [],
              pagination: { total: 0, page: 1, limit, totalPages: 0 },
              isLocked: true,
              unlockLevel: requiredLevel,
              requiredLevel,
              message: `Recharge Service is unlocked for Level ${requiredLevel} and above`,
            }, `Recharge Service unlocks at Level ${requiredLevel}`);
          }
        }
      }

      const result = await coinSellerService.getPublicCoinSellersList({
        currentUserId,
        page,
        limit,
        country,
        category,
        search,
      });
      return ResponseWrapper.success(res, result, 'Coin sellers list fetched successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * @swagger
   * /app/coin-seller/ranking:
   *   get:
   *     summary: Get ranked coin sellers with period filters (daily, weekly, monthly, alltime)
   *     tags: [Coin Seller]
   *     security:
   *       - bearerAuth: []
   *     parameters:
   *       - in: query
   *         name: period
   *         schema:
   *           type: string
   *           enum: [daily, weekly, monthly, alltime]
   *           default: monthly
   *       - in: query
   *         name: country
   *         schema:
   *           type: string
   *       - in: query
   *         name: page
   *         schema:
   *           type: integer
   *           default: 1
   *       - in: query
   *         name: limit
   *         schema:
   *           type: integer
   *           default: 20
   *     responses:
   *       200:
   *         description: Coin sellers ranking fetched successfully
   */
  sellerRouter.get('/ranking', async (req: any, res: Response) => {
    try {
      const currentUserId = req.user?.id || req.user?._id;
      const period = req.query.period?.toString();
      const country = req.query.country?.toString();
      const page = parseInt(req.query.page?.toString() || '1');
      const limit = parseInt(req.query.limit?.toString() || '20');

      const result = await coinSellerService.getCoinSellerRanking({
        currentUserId,
        period,
        country,
        page,
        limit
      });
      return ResponseWrapper.success(res, result, 'Coin seller ranking fetched successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * @swagger
   * /app/coin-seller/packages:
   *   get:
   *     summary: Get active coin seller recharge plans/packages
   *     tags: [Coin Seller]
   *     security:
   *       - bearerAuth: []
   *     responses:
   *       200:
   *         description: List of active coin seller packages fetched successfully
   */
  sellerRouter.put('/whatsapp', async (req: any, res: Response) => {
    try {
      const result = await coinSellerService.updateWhatsapp(req.user.id, {
        whatsapp: req.body.whatsapp || req.body.number || req.body.phone,
        countryCode: req.body.countryCode,
        phoneCode: req.body.phoneCode,
      });
      return ResponseWrapper.success(res, result, 'WhatsApp number updated successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  sellerRouter.put('/payment-methods', upload.single('qrCode'), async (req: any, res: Response) => {
    try {
      const result = await coinSellerService.updatePaymentMethods(req.user.id, req.body, req.file);
      return ResponseWrapper.success(res, result, 'Payment methods updated successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  sellerRouter.get('/payment-methods', async (req: any, res: Response) => {
    try {
      const country = (req.query.country || req.query.countryCode)?.toString();
      const result = await coinSellerService.getPaymentMethods(req.user.id, country);
      return ResponseWrapper.success(res, result, 'Payment methods retrieved successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  sellerRouter.get('/payment-methods/:sellerId', async (req: any, res: Response) => {
    try {
      const { sellerId } = req.params;
      const country = (req.query.country || req.query.countryCode)?.toString();
      const result = await coinSellerService.getPaymentMethods(sellerId, country);
      return ResponseWrapper.success(res, result, 'Seller payment methods retrieved successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  sellerRouter.get('/detail/:sellerId', async (req: any, res: Response) => {
    try {
      const { sellerId } = req.params;
      const country = (req.query.country || req.query.countryCode)?.toString();
      const result = await coinSellerService.getPaymentMethods(sellerId, country);
      return ResponseWrapper.success(res, result, 'Seller details retrieved successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  sellerRouter.get('/profile/:sellerId', async (req: any, res: Response) => {
    try {
      const { sellerId } = req.params;
      const country = (req.query.country || req.query.countryCode)?.toString();
      const result = await coinSellerService.getPaymentMethods(sellerId, country);
      return ResponseWrapper.success(res, result, 'Seller profile retrieved successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  sellerRouter.get('/packages', async (req: any, res: Response) => {
    try {
      let countryId = (req.query.countryId || req.query.countryCode || req.headers['x-country-code'])?.toString();
      if (!countryId && req.user) {
        const user = await User.findById(req.user.id);
        const userMobile = ((user as any)?.mobile || (user as any)?.phoneNumber || (user as any)?.phone || '').toString();
        const userCountryStr = (user?.country || '').toString();
        const userCountryCode = (user?.countryCode || '').toString();
        const userNationality = ((user as any)?.nationality || '').toString();

        if (user?.countryId) countryId = user.countryId.toString();
        else if (userCountryCode) countryId = userCountryCode;
        else if (userCountryStr) countryId = userCountryStr;
        else if (userNationality) countryId = userNationality;
        else if (userMobile.startsWith('+92') || userMobile.startsWith('92')) countryId = 'PK';
        else if (userMobile.startsWith('+880') || userMobile.startsWith('880')) countryId = 'BD';
        else if (userMobile.startsWith('+971') || userMobile.startsWith('971')) countryId = 'AE';
        else if (userMobile.startsWith('+93') || userMobile.startsWith('93')) countryId = 'AF';
        else if (userMobile.startsWith('+966') || userMobile.startsWith('966')) countryId = 'SA';
        else if (userMobile.startsWith('+977') || userMobile.startsWith('977')) countryId = 'NP';
        else if (userMobile.startsWith('+1') || userMobile.startsWith('1')) countryId = 'US';
        else if (userMobile.startsWith('+44') || userMobile.startsWith('44')) countryId = 'GB';
        else if (userMobile.startsWith('+91') || userMobile.startsWith('91')) countryId = 'IN';
      }
      const result = await coinSellerService.getCoinSellerPackages(countryId);
      return ResponseWrapper.success(res, result, 'Coin seller packages fetched successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

};


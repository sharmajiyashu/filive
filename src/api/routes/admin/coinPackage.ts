import { Router, Response } from 'express';
import mongoose from 'mongoose';
import CoinPackage from '../../../models/CoinPackage';
import CoinHistory, { NON_COMPLETED_COIN_STATUSES } from '../../../models/CoinHistory';
import { ResponseWrapper } from '../../responseWrapper';
import { adminAuthMiddleware } from '../../middleware/adminAuthMiddleware';
import { assertAdminAnyPermission, PermissionRequirement } from '../../middleware/checkPermission';

function packagePermissionRequirements(
  audience: string | undefined,
  action: 'view' | 'create' | 'edit' | 'delete'
): PermissionRequirement[] {
  const reqs: PermissionRequirement[] = [
    { moduleName: 'Recharge & Coin Packages', featureKey: `plans:${action}` },
  ];
  if ((audience || '').trim().toLowerCase() === 'website') {
    reqs.push({ moduleName: 'Website Management', featureKey: `websitePackages:${action}` });
  }
  return reqs;
}

export default (router: Router) => {
  const coinPackageRouter = Router();

  router.use('/coin-package', adminAuthMiddleware, coinPackageRouter);

  coinPackageRouter.get('/', async (req: any, res: Response) => {
    try {
      const audience = req.query.audience?.toString();
      await assertAdminAnyPermission(
        req.user?.id,
        packagePermissionRequirements(audience, 'view')
      );
      const query: any = {};
      if (audience === 'user' || audience === 'seller') {
        // Include legacy 'all' packages in both modules until migrated
        query.targetAudience = { $in: [audience, 'all'] };
      } else if (audience === 'website') {
        query.targetAudience = { $in: ['website', 'all'] };
      } else if (audience === 'all') {
        query.targetAudience = 'all';
      }

      const packages = await CoinPackage.find(query).sort({ coins: 1 });

      // Calculate monthly date range (start of current month)
      const now = new Date();
      const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

      // Aggregate all completed recharge transactions for current month
      const monthlyRechargeHistory = await CoinHistory.find({
        type: 'recharge',
        status: { $nin: NON_COMPLETED_COIN_STATUSES },
        createdAt: { $gte: startOfMonth },
      });

      // Calculate total statistics
      const totalMonthlyCoins = monthlyRechargeHistory.reduce((acc, curr) => acc + (curr.amount || 0), 0);

      // Calculate package specific sales metrics
      const packageStatsMap: Record<string, { totalOrders: number; totalCoins: number; totalRevenue: number }> = {};

      packages.forEach(pkg => {
        packageStatsMap[pkg._id.toString()] = { totalOrders: 0, totalCoins: 0, totalRevenue: 0 };
      });

      monthlyRechargeHistory.forEach(history => {
        if (history.packageId && packageStatsMap[history.packageId.toString()]) {
          packageStatsMap[history.packageId.toString()].totalOrders += 1;
          packageStatsMap[history.packageId.toString()].totalCoins += history.amount || 0;
        }
      });

      // Calculate revenue per package
      let totalMonthlyRevenueUsd = 0;
      const packagesWithStats = packages.map(pkg => {
        const pkgObj = pkg.toObject();
        const stats = packageStatsMap[pkg._id.toString()] || { totalOrders: 0, totalCoins: 0, totalRevenue: 0 };
        const totalRevenue = stats.totalOrders * pkg.price;
        totalMonthlyRevenueUsd += totalRevenue;

        return {
          ...pkgObj,
          monthlyStats: {
            totalOrders: stats.totalOrders,
            totalCoins: stats.totalCoins,
            totalRevenueUsd: totalRevenue,
          }
        };
      });

      return ResponseWrapper.success(res, {
        packages: packagesWithStats,
        summary: {
          monthlyRechargeCoins: totalMonthlyCoins,
          monthlyRevenueUsd: totalMonthlyRevenueUsd,
          monthlyTotalOrders: monthlyRechargeHistory.length,
          monthName: startOfMonth.toLocaleString('default', { month: 'long', year: 'numeric' }),
        }
      }, 'Coin packages with monthly statistics fetched successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error, error?.status || 400);
    }
  });

  coinPackageRouter.post('/', async (req: any, res: Response) => {
    try {
      const body = { ...req.body };
      if (body.targetAudience && !['user', 'seller', 'website', 'all'].includes(body.targetAudience)) {
        return ResponseWrapper.error(res, new Error("targetAudience must be 'user', 'seller', 'website', or 'all'"), 400);
      }
      await assertAdminAnyPermission(
        req.user?.id,
        packagePermissionRequirements(body.targetAudience, 'create')
      );
      const pkg = await CoinPackage.create(body);
      return ResponseWrapper.success(res, pkg, 'Coin package created successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error, error?.status || 400);
    }
  });

  coinPackageRouter.put('/:id', async (req: any, res: Response) => {
    try {
      const body = { ...req.body };
      if (body.targetAudience && !['user', 'seller', 'website', 'all'].includes(body.targetAudience)) {
        return ResponseWrapper.error(res, new Error("targetAudience must be 'user', 'seller', 'website', or 'all'"), 400);
      }
      const existing = await CoinPackage.findById(req.params.id);
      if (!existing) {
        return ResponseWrapper.error(res, new Error('Coin package not found'), 404);
      }
      const effectiveAudience =
        existing.targetAudience === 'website' && (!body.targetAudience || body.targetAudience === 'website')
          ? 'website'
          : (body.targetAudience || existing.targetAudience);
      await assertAdminAnyPermission(
        req.user?.id,
        packagePermissionRequirements(effectiveAudience, 'edit')
      );
      const pkg = await CoinPackage.findByIdAndUpdate(req.params.id, body, { new: true });
      return ResponseWrapper.success(res, pkg, 'Coin package updated successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error, error?.status || 400);
    }
  });

  coinPackageRouter.delete('/:id', async (req: any, res: Response) => {
    try {
      const existing = await CoinPackage.findById(req.params.id);
      if (!existing) {
        return ResponseWrapper.error(res, new Error('Coin package not found'), 404);
      }
      await assertAdminAnyPermission(
        req.user?.id,
        packagePermissionRequirements(existing.targetAudience, 'delete')
      );
      await CoinPackage.findByIdAndDelete(req.params.id);
      return ResponseWrapper.success(res, null, 'Coin package deleted successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error, error?.status || 400);
    }
  });

  /**
   * @swagger
   * /admin/coin-package/recharge-history:
   *   get:
   *     summary: Get coin recharge history list with pagination and payment gateway filters (Admin)
   *     tags: [Admin - Coin Packages]
   */
  coinPackageRouter.get('/recharge-history', async (req: any, res: Response) => {
    try {
      const page = parseInt(req.query.page?.toString() || '1');
      const limit = parseInt(req.query.limit?.toString() || '10');
      const search = req.query.search?.toString();
      const gateway = req.query.gateway?.toString(); // 'all', 'razorpay', 'pandapay', 'cashfree', 'nekpay'
      const status = req.query.status?.toString();

      const query: any = {
        type: { $in: ['recharge', 'recharge_bonus'] },
        status: { $nin: NON_COMPLETED_COIN_STATUSES },
      };

      if (status && status !== 'all' && status !== 'completed') {
        // Failed/pending recharges are excluded from recharge history by design
        query.status = '__exclude_non_completed_recharges__';
      }

      // Gateway filter
      if (gateway && gateway !== 'all') {
        const gwLower = gateway.toLowerCase();
        if (gwLower === 'razorpay') {
          query.$or = [
            { paymentGateway: /razorpay/i },
            { description: /razorpay/i },
            { razorpayOrderId: { $exists: true, $ne: null } },
            { transactionId: /^(pay|order)_/i },
          ];
        } else if (gwLower === 'pandapay') {
          query.$or = [
            { paymentGateway: /pandapay/i },
            { description: /pandapay/i },
            { transactionId: /^PANDA_/i },
          ];
        } else if (gwLower === 'cashfree') {
          query.$or = [
            { paymentGateway: /cashfree/i },
            { description: /cashfree/i },
            { transactionId: /^CF_/i },
          ];
        } else if (gwLower === 'nekpay') {
          query.$or = [
            { paymentGateway: /nekpay/i },
            { description: /nekpay/i },
            { transactionId: /^NEK_/i },
          ];
        } else if (gwLower === 'googleplay') {
          query.$or = [
            { paymentGateway: /googleplay|google play/i },
            { description: /google play/i },
            { transactionId: /^GPA\./i },
          ];
        } else if (gwLower === 'applepay') {
          query.$or = [
            { paymentGateway: /applepay|apple pay/i },
            { description: /apple pay/i },
          ];
        } else {
          const escapedGw = gateway.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          query.paymentGateway = new RegExp(escapedGw, 'i');
        }
      }

      // Search filter (Transaction ID, Razorpay Payment/Order ID, Receipt, Description, or User)
      if (search && search.trim() !== '') {
        const trimmedSearch = search.trim();
        const escapedSearch = trimmedSearch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const searchRegex = new RegExp(escapedSearch, 'i');
        const numSearch = Number(trimmedSearch);

        // Find matching users first
        const User = (await import('../../../models/User')).default;
        const matchingUsers = await User.find({
          $or: [
            { name: searchRegex },
            { email: searchRegex },
            { mobile: searchRegex },
            ...(!isNaN(numSearch) ? [{ userId: numSearch }] : [])
          ]
        }).select('_id');
        const matchingUserIds = matchingUsers.map((u: any) => u._id);

        const searchConditions: any[] = [
          { transactionId: searchRegex },
          { razorpayOrderId: searchRegex },
          { razorpayPaymentId: searchRegex },
          { receipt: searchRegex },
          { description: searchRegex },
        ];

        if (mongoose.Types.ObjectId.isValid(trimmedSearch)) {
          searchConditions.push({ _id: new mongoose.Types.ObjectId(trimmedSearch) });
        }

        if (matchingUserIds.length > 0) {
          searchConditions.push({ userId: { $in: matchingUserIds } });
        }

        if (query.$or) {
          query.$and = [
            { $or: query.$or },
            { $or: searchConditions }
          ];
          delete query.$or;
        } else {
          query.$or = searchConditions;
        }
      }

      const total = await CoinHistory.countDocuments(query);
      const history = await CoinHistory.find(query)
        .populate({
          path: 'userId',
          select: 'userId name email profileImage mobile',
          populate: { path: 'profileImage' }
        })
        .populate('packageId')
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit);

      // Enhance history items with detected gateway name
      const historyWithGateway = history.map((item: any) => {
        const itemObj = item.toObject();
        let gatewayName = item.paymentGateway || '';
        const desc = (item.description || '').toLowerCase();
        const txId = item.transactionId || '';

        if (!gatewayName) {
          if (desc.includes('razorpay') || txId.startsWith('pay_')) {
            gatewayName = 'Razorpay';
          } else if (desc.includes('pandapay') || txId.startsWith('PANDA_')) {
            gatewayName = 'PandaPay';
          } else if (desc.includes('cashfree') || txId.startsWith('CF_')) {
            gatewayName = 'Cashfree';
          } else if (desc.includes('nekpay') || txId.startsWith('NEK_')) {
            gatewayName = 'NEKpay';
          } else if (txId) {
            gatewayName = 'Online Gateway';
          } else {
            gatewayName = 'PandaPay';
          }
        }

        return {
          ...itemObj,
          gatewayName,
          bonusCoins: itemObj.bonusCoins ?? itemObj.packageId?.bonus ?? 0,
        };
      });

      return ResponseWrapper.success(res, {
        history: historyWithGateway,
        pagination: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit)
        }
      }, 'Recharge history fetched successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });
};

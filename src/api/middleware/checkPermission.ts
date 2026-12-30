import { Request, Response, NextFunction } from 'express';
import User from '../../models/User';
import { ForbiddenError, UnauthorizedError } from './errors';
import { isMasterSuperAdminEmail } from '../../constants/adminAccounts';

const ROUTE_MODULE_PREFIXES: Array<{ prefix: string; moduleName: string }> = [
  // User Management
  { prefix: '/user', moduleName: 'User Management' },
  { prefix: '/verified-user', moduleName: 'Verified Users' },
  { prefix: '/video-verification', moduleName: 'Video Verifications' },
  { prefix: '/coin-trader', moduleName: 'Coin Trader' },
  { prefix: '/coinseller', moduleName: 'Coin Trader' },

  // Profile Management
  { prefix: '/career', moduleName: 'Profile Management' },
  { prefix: '/hobby', moduleName: 'Profile Management' },

  // Support & Reports
  { prefix: '/support', moduleName: 'Support Chat' },
  { prefix: '/report', moduleName: 'Reports Management' },

  // Beans, Coins & Payout
  { prefix: '/bean', moduleName: 'Beans Management' },
  { prefix: '/coins', moduleName: 'Coins Management' },
  { prefix: '/payout', moduleName: 'Payout Management' },

  // Stores & Catalog
  { prefix: '/store', moduleName: 'Stores Management' },
  { prefix: '/gift', moduleName: 'Gifts Management' },
  { prefix: '/reaction', moduleName: 'Reactions Management' },
  { prefix: '/game', moduleName: 'Games Management' },
  { prefix: '/music', moduleName: 'Music Management' },
  { prefix: '/roomtheme', moduleName: 'Room Themes' },
  { prefix: '/room-theme', moduleName: 'Room Themes' },

  // Live & Audio & Calls
  { prefix: '/live', moduleName: 'Live Content' },
  { prefix: '/call', moduleName: 'Call Management' },
  { prefix: '/room', moduleName: 'Rooms' },
  { prefix: '/famil', moduleName: 'Families' },

  // Content & Gamification
  { prefix: '/level', moduleName: 'Levels' },
  { prefix: '/stor', moduleName: 'Stories' },
  { prefix: '/hashtag', moduleName: 'Hashtags Management' },
  { prefix: '/announcement', moduleName: 'Announcements' },
  { prefix: '/banner', moduleName: 'Banner Management' },

  // Agencies & Feedback
  { prefix: '/agenc', moduleName: 'Agencies Management' },
  { prefix: '/help', moduleName: 'Help & Feedback' },

  // Recharge & VIP
  { prefix: '/coinpackage', moduleName: 'Recharge & Coin Packages' },
  { prefix: '/coin-package', moduleName: 'Recharge & Coin Packages' },
  { prefix: '/user-recharge-plan', moduleName: 'Recharge & Coin Packages' },
  { prefix: '/seller-recharge-plan', moduleName: 'Recharge & Coin Packages' },
  { prefix: '/vip', moduleName: 'VIP Plans' },

  // Website
  { prefix: '/website', moduleName: 'Website Management' },
  { prefix: '/teamapplication', moduleName: 'Website Management' },
  { prefix: '/team-application', moduleName: 'Website Management' },
  { prefix: '/contactmessage', moduleName: 'Website Management' },
  { prefix: '/contact-message', moduleName: 'Website Management' },

  // Roles & Staff Administration
  { prefix: '/role', moduleName: 'Roles & Permissions' },
  { prefix: '/adminuser', moduleName: 'Admin Users & Staff' },
  { prefix: '/admin-user', moduleName: 'Admin Users & Staff' },
  { prefix: '/adminusers', moduleName: 'Admin Users & Staff' },
  { prefix: '/admin-users', moduleName: 'Admin Users & Staff' },

  // Settings & Gateways
  { prefix: '/daily-reward', moduleName: 'Daily Rewards' },
  { prefix: '/app-setting', moduleName: 'App Settings & Gateways' },
  { prefix: '/appsetting', moduleName: 'App Settings & Gateways' },
  { prefix: '/paymentmethod', moduleName: 'App Settings & Gateways' },
  { prefix: '/payment-method', moduleName: 'App Settings & Gateways' },
  { prefix: '/country', moduleName: 'App Settings & Gateways' },
  { prefix: '/sociallink', moduleName: 'App Settings & Gateways' },
  { prefix: '/social-link', moduleName: 'App Settings & Gateways' },

  // Dashboard
  { prefix: '/dashboard', moduleName: 'Dashboard' },
];

const UNRESTRICTED_ADMIN_PATHS = ['/login', '/logout', '/me', '/auth/me', '/2fa', '/change-password', '/auth/change-password', '/health', '/notifications', '/notification', '/country'];

export async function adminPermissionMiddleware(req: Request, _res: Response, next: NextFunction) {
  try {
    const rawPath = (req.path || '').toLowerCase();
    const originalUrl = (req.originalUrl || '').toLowerCase();
    const checkPath = `${rawPath} ${originalUrl}`;

    if (UNRESTRICTED_ADMIN_PATHS.some((p) => rawPath === p || rawPath.startsWith(p + '/'))) {
      return next();
    }

    const userId = req.user?.id;
    if (!userId) {
      return next(new UnauthorizedError(new Error('Authentication required')));
    }

    const user = await User.findById(userId).populate('adminRoleId').lean();
    if (!user || user.userRole !== 'admin') {
      return next(new ForbiddenError(new Error('Access denied: Administrators only')));
    }

    // Disabled staff check
    const isDeactivated = user.isBlocked === true || (user as any).isActive === false || (user as any).status === 'inactive' || (user as any).status === 'disabled' || (user as any).status === 'suspended';
    if (isDeactivated) {
      return next(
        new UnauthorizedError(new Error('ACCOUNT_DISABLED: Your staff account has been deactivated or disabled'))
      );
    }

    // Master Super Admins always bypass checks
    const callerEmail = (user.email || '').trim().toLowerCase();
    const roleName = ((user.adminRoleId as any)?.name || '').trim().toUpperCase().replace(/[\s_-]+/g, '');
    const isRoleSuperAdmin = (user.adminRoleId as any)?.isSuperAdmin === true || roleName === 'SUPERADMIN' || roleName.includes('ADMIN');
    const isMasterSuperAdmin = isMasterSuperAdminEmail(callerEmail) || !user.adminRoleId;
    const isSuperAdmin = isMasterSuperAdmin || isRoleSuperAdmin;

    if (isSuperAdmin) {
      return next();
    }

    const role = user.adminRoleId as any;
    if (!role || role.isActive === false) {
      return next(new ForbiddenError(new Error('No active administrative role assigned to this staff account')));
    }

    // Match route to required module(s) with specific contextual overrides
    let requiredModules: string[] = [];

    if (
      checkPath.includes('coinseller') ||
      checkPath.includes('coin-trader') ||
      checkPath.includes('coin-seller')
    ) {
      requiredModules = ['Coin Trader'];
    } else if (checkPath.includes('video-verification')) {
      requiredModules = ['Video Verifications'];
    } else if (
      checkPath.includes('verified-user') ||
      checkPath.includes('/users/verified') ||
      checkPath.includes('/user/verified')
    ) {
      requiredModules = ['Verified Users'];
    } else if (
      rawPath.startsWith('/coin-package') ||
      rawPath.startsWith('/coinpackage')
    ) {
      const reqAudience = String(req.query?.audience || req.body?.targetAudience || '')
        .trim()
        .toLowerCase();
      // For website packages or :id updates/deletes (verified in route), allow Website Management or Recharge & Coin Packages
      if (reqAudience === 'website' || /^\/coin-?package\/[^/]+/.test(rawPath)) {
        requiredModules = ['Recharge & Coin Packages', 'Website Management'];
      } else {
        requiredModules = ['Recharge & Coin Packages'];
      }
    } else {
      // Find matching prefix with longest prefix first
      const sortedPrefixes = [...ROUTE_MODULE_PREFIXES].sort((a, b) => b.prefix.length - a.prefix.length);
      const matched = sortedPrefixes.find((item) => rawPath.startsWith(item.prefix.toLowerCase()));
      if (matched) {
        requiredModules = [matched.moduleName];
      }
    }

    if (requiredModules.length === 0) {
      // If not specifically mapped to a restricted module, allow
      return next();
    }

    const permissions: any[] = role.permissions || [];
    const hasAnyModulePerm = requiredModules.some((modName) => {
      const modulePerm = permissions.find(
        (m: any) => (m.moduleName || '').trim().toLowerCase() === modName.toLowerCase()
      );
      return Boolean(modulePerm && modulePerm.enabled !== false);
    });

    if (!hasAnyModulePerm) {
      return next(
        new ForbiddenError(
          new Error(`Access denied: You do not have permission for module "${requiredModules.join('" or "')}"`)
        )
      );
    }

    next();
  } catch (err: any) {
    next(err);
  }
}

export interface PermissionRequirement {
  moduleName: string;
  featureKey?: string;
}

export async function assertAdminAnyPermission(
  userId: string | undefined,
  requirements: PermissionRequirement[]
): Promise<void> {
  if (!userId) {
    throw new UnauthorizedError(new Error('Authentication required'));
  }

  const user = await User.findById(userId).populate('adminRoleId');
  if (!user || user.userRole !== 'admin') {
    throw new ForbiddenError(new Error('Access denied: Administrators only'));
  }

  if (user.isBlocked) {
    throw new UnauthorizedError(
      new Error('ACCOUNT_DISABLED: Your staff account has been deactivated or disabled')
    );
  }

  // Master Super Admins and Super Admin role always bypass granular checks
  const role = user.adminRoleId as any;
  const roleName = (role?.name || '').trim().toUpperCase().replace(/[\s_-]+/g, '');
  if (
    isMasterSuperAdminEmail(user.email) ||
    role?.isSuperAdmin === true ||
    roleName === 'SUPERADMIN' ||
    (!user.adminRoleId && user.userRole === 'admin')
  ) {
    return;
  }

  if (!role || role.isActive === false) {
    throw new ForbiddenError(new Error('No active role assigned to this staff account'));
  }

  const permissions: any[] = role.permissions || [];
  const satisfied = requirements.some(({ moduleName, featureKey }) => {
    const matchedModule = permissions.find(
      (m: any) => m.moduleName?.toLowerCase() === moduleName.toLowerCase()
    );
    if (!matchedModule || matchedModule.enabled === false) {
      return false;
    }
    if (featureKey && matchedModule.features) {
      const feature = matchedModule.features[featureKey];
      if (feature && feature.enabled === false) {
        return false;
      }
    }
    return true;
  });

  if (!satisfied) {
    const labels = requirements.map((r) => `"${r.moduleName}"`).join(' or ');
    throw new ForbiddenError(
      new Error(`Access denied: You do not have permission for module ${labels}`)
    );
  }
}

export function checkPermission(moduleName: string, featureKey?: string) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    try {
      await assertAdminAnyPermission(req.user?.id, [{ moduleName, featureKey }]);
      next();
    } catch (err: any) {
      next(err);
    }
  };
}

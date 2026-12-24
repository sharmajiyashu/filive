import User from '../models/User';
import * as bcrypt from 'bcrypt';
import { superAdminRoleSeed } from './superAdminRoleSeed';
import AppLogger from '../api/loaders/logger';
import {
  LEGACY_MASTER_ADMIN_EMAILS,
  PRIMARY_SUPER_ADMIN_EMAIL,
  PRIMARY_WEBSITE_ADMIN_EMAIL,
} from '../constants/adminAccounts';

export async function adminSeed() {
  try {
    const superAdminRole = await superAdminRoleSeed();

    const superPassword =
      process.env.SUPER_ADMIN_PASSWORD || process.env.ADMIN_PASSWORD || '';
    const existingSuper = await User.findOne({ email: PRIMARY_SUPER_ADMIN_EMAIL });

    if (existingSuper) {
      existingSuper.name = existingSuper.name || 'Super Admin';
      existingSuper.userRole = 'admin';
      existingSuper.isBlocked = false;
      existingSuper.isActive = true;
      existingSuper.status = 'active';
      if (superAdminRole) {
        existingSuper.adminRoleId = superAdminRole._id as any;
      }
      if (superPassword) {
        existingSuper.password = await bcrypt.hash(superPassword, 12);
      }
      existingSuper.updatedAt = new Date();
      await existingSuper.save();
      AppLogger.info(`✅ Super Admin ensured: ${PRIMARY_SUPER_ADMIN_EMAIL}`);
    } else if (superPassword) {
      const hashedPassword = await bcrypt.hash(superPassword, 12);
      await User.create({
        userRole: 'admin',
        email: PRIMARY_SUPER_ADMIN_EMAIL,
        password: hashedPassword,
        name: 'Super Admin',
        adminRoleId: superAdminRole?._id,
        isBlocked: false,
        isActive: true,
        status: 'active',
      });
      AppLogger.info(`✅ Super Admin created: ${PRIMARY_SUPER_ADMIN_EMAIL}`);
    } else {
      AppLogger.warn(
        `⚠️ Skipping creation of ${PRIMARY_SUPER_ADMIN_EMAIL}: set SUPER_ADMIN_PASSWORD to create.`
      );
    }

    const webPassword =
      process.env.WEBSITE_ADMIN_PASSWORD || process.env.FILIVE_ADMIN_PASSWORD || '';
    const existingWeb = await User.findOne({ email: PRIMARY_WEBSITE_ADMIN_EMAIL });

    if (existingWeb) {
      existingWeb.name = existingWeb.name || 'FiLive Website Admin';
      existingWeb.userRole = 'admin';
      existingWeb.isBlocked = false;
      existingWeb.isActive = true;
      existingWeb.status = 'active';
      if (superAdminRole && !existingWeb.adminRoleId) {
        existingWeb.adminRoleId = superAdminRole._id as any;
      }
      if (webPassword) {
        existingWeb.password = await bcrypt.hash(webPassword, 12);
      }
      await existingWeb.save();
      AppLogger.info(`✅ Website Admin ensured: ${PRIMARY_WEBSITE_ADMIN_EMAIL}`);
    } else if (webPassword) {
      const webHashed = await bcrypt.hash(webPassword, 12);
      await User.create({
        userRole: 'admin',
        email: PRIMARY_WEBSITE_ADMIN_EMAIL,
        password: webHashed,
        name: 'FiLive Website Admin',
        adminRoleId: superAdminRole?._id,
        isBlocked: false,
        isActive: true,
        status: 'active',
      });
      AppLogger.info(`✅ Website Admin created: ${PRIMARY_WEBSITE_ADMIN_EMAIL}`);
    } else {
      AppLogger.warn(
        `⚠️ Skipping creation of ${PRIMARY_WEBSITE_ADMIN_EMAIL}: set WEBSITE_ADMIN_PASSWORD to create.`
      );
    }

    await User.updateMany(
      { email: { $in: [...LEGACY_MASTER_ADMIN_EMAILS] } },
      {
        $set: {
          isBlocked: true,
          isActive: false,
          status: 'disabled',
        },
        $unset: {
          currentAuthToken: 1,
        },
      }
    );
  } catch (error) {
    AppLogger.error('❌ Admin seeder failed', error);
  }
}

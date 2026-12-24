import dotenv from 'dotenv';
import path from 'path';
import dns from 'node:dns';
import bcrypt from 'bcrypt';

dns.setDefaultResultOrder('ipv4first');
try {
  dns.setServers(['8.8.8.8', '8.8.4.4']);
} catch {
  // Ignore DNS override failures on restricted environments
}

dotenv.config({ path: path.join(process.cwd(), '.env') });

function getArgValue(flag: string): string | undefined {
  const prefix = `${flag}=`;
  const match = process.argv.find((arg) => arg.startsWith(prefix));
  return match ? match.slice(prefix.length).trim() : undefined;
}

const cliMongoUri = getArgValue('--mongo-uri') || process.env.TARGET_MONGODB_URI;
if (cliMongoUri) {
  process.env.MONGODB_URI = cliMongoUri;
}

const DRY_RUN = process.argv.includes('--dry-run');

async function main() {
  const { default: createDbConnection } = await import('../api/loaders/db');
  const { default: AppLogger } = await import('../api/loaders/logger');
  const { default: User } = await import('../models/User');
  const { default: AppSetting } = await import('../models/AppSetting');
  const { superAdminRoleSeed } = await import('./superAdminRoleSeed');
  const { validateStrongAdminPassword } = await import('../utils/passwordPolicy');
  const {
    LEGACY_MASTER_ADMIN_EMAILS,
    PRIMARY_SUPER_ADMIN_EMAIL,
    PRIMARY_WEBSITE_ADMIN_EMAIL,
  } = await import('../constants/adminAccounts');

  const superEmail = (
    getArgValue('--super-email') ||
    process.env.SUPER_ADMIN_EMAIL ||
    PRIMARY_SUPER_ADMIN_EMAIL
  )
    .trim()
    .toLowerCase();
  const webEmail = (
    getArgValue('--web-email') ||
    process.env.WEBSITE_ADMIN_EMAIL ||
    PRIMARY_WEBSITE_ADMIN_EMAIL
  )
    .trim()
    .toLowerCase();

  const superPassword = (
    getArgValue('--super-password') ||
    process.env.SUPER_ADMIN_PASSWORD ||
    ''
  ).trim();
  const webPassword = (
    getArgValue('--web-password') ||
    process.env.WEBSITE_ADMIN_PASSWORD ||
    ''
  ).trim();

  if (!superPassword || !webPassword) {
    AppLogger.error(
      '❌ Missing credentials. Provide --super-password=... and --web-password=... (or set SUPER_ADMIN_PASSWORD & WEBSITE_ADMIN_PASSWORD in env).'
    );
    process.exit(1);
  }

  const superPwdErr = validateStrongAdminPassword(superPassword);
  if (superPwdErr) {
    AppLogger.error(`❌ Invalid super admin password: ${superPwdErr}`);
    process.exit(1);
  }

  const webPwdErr = validateStrongAdminPassword(webPassword);
  if (webPwdErr) {
    AppLogger.error(`❌ Invalid website admin password: ${webPwdErr}`);
    process.exit(1);
  }

  try {
    await createDbConnection();

    AppLogger.info(
      `🔐 Running Production Admins Setup${DRY_RUN ? ' (DRY RUN)' : ''} | Super=${superEmail} | Web=${webEmail}`
    );

    if (DRY_RUN) {
      const legacyCount = await User.countDocuments({
        email: { $in: [...LEGACY_MASTER_ADMIN_EMAILS] },
      });
      AppLogger.info(
        `ℹ️ [DRY RUN] Would upsert ${superEmail} & ${webEmail}, update website settings, and disable ${legacyCount} legacy admin account(s).`
      );
      process.exit(0);
    }

    const superAdminRole = await superAdminRoleSeed();
    const superHash = await bcrypt.hash(superPassword, 12);
    const webHash = await bcrypt.hash(webPassword, 12);

    const upsertAdmin = async (email: string, name: string, passwordHash: string) => {
      const existing = await User.findOne({ email });
      if (existing) {
        existing.userRole = 'admin';
        existing.name = name;
        existing.password = passwordHash;
        existing.adminRoleId = superAdminRole._id as any;
        existing.isBlocked = false;
        existing.isActive = true;
        existing.status = 'active';
        existing.failedLoginAttempts = 0;
        existing.loginLockedUntil = undefined;
        existing.currentAuthToken = undefined;
        await existing.save();
        return 'updated';
      }

      await User.create({
        userRole: 'admin',
        email,
        name,
        password: passwordHash,
        adminRoleId: superAdminRole._id,
        isBlocked: false,
        isActive: true,
        status: 'active',
      });
      return 'created';
    };

    const superStatus = await upsertAdmin(superEmail, 'Super Admin', superHash);
    const webStatus = await upsertAdmin(webEmail, 'FiLive Website Admin', webHash);

    await AppSetting.findOneAndUpdate(
      { key: 'website_enquiry_email' },
      { $set: { key: 'website_enquiry_email', value: webEmail } },
      { upsert: true }
    );
    await AppSetting.findOneAndUpdate(
      { key: 'website_permission_emails' },
      { $set: { key: 'website_permission_emails', value: [webEmail] } },
      { upsert: true }
    );

    const legacyEmailsToDisable = LEGACY_MASTER_ADMIN_EMAILS.filter(
      (e) => e !== superEmail && e !== webEmail
    );
    let disabledCount = 0;
    if (legacyEmailsToDisable.length > 0) {
      const disableRes = await User.updateMany(
        { email: { $in: legacyEmailsToDisable } },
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
      disabledCount = disableRes.modifiedCount;
    }

    AppLogger.info(
      `✅ Admins ready: ${superEmail} (${superStatus}), ${webEmail} (${webStatus}), legacy disabled=${disabledCount}`
    );
    process.exit(0);
  } catch (error) {
    AppLogger.error('❌ Production admins setup failed:', error);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

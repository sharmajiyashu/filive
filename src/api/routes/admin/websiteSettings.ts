import { Router, Response } from 'express';
import Container from 'typedi';
import { AppSettingService } from '../../../services/common/AppSettingService';
import { EmailService } from '../../../services/common/emailService';
import CoinPackage from '../../../models/CoinPackage';
import ContactMessage from '../../../models/ContactMessage';
import TeamApplication from '../../../models/TeamApplication';
import User from '../../../models/User';
import { ResponseWrapper } from '../../responseWrapper';
import { adminAuthMiddleware } from '../../middleware/adminAuthMiddleware';
import {
  PRIMARY_WEBSITE_ADMIN_EMAIL,
  isPrimaryWebsiteAdminEmail,
  isWebsiteAdminEmail,
} from '../../../constants/adminAccounts';

export default (router: Router) => {
  const websiteRouter = Router();
  const appSettingService = Container.get(AppSettingService);
  const emailService = Container.get(EmailService);

  router.use('/website-settings', adminAuthMiddleware, websiteRouter);

  /**
   * Helper: check if authenticated admin has website permission
   */
  async function resolveAdminEmailAndPermission(userId: string) {
    const user = await User.findById(userId).select('email userRole name');
    const userEmail = (user?.email || '').trim().toLowerCase();

    const hasPermission = isWebsiteAdminEmail(userEmail);

    return {
      user,
      userEmail,
      allowedEmails: [PRIMARY_WEBSITE_ADMIN_EMAIL],
      hasPermission,
    };
  }

  /**
   * GET /v1/api/admin/website-settings
   * Fetch current website settings, permission list, and quick stats
   */
  websiteRouter.get('/', async (req: any, res: Response) => {
    try {
      const { userEmail, allowedEmails, hasPermission } =
        await resolveAdminEmailAndPermission(req.user?.id);

      if (!hasPermission) {
        return ResponseWrapper.error(
          res,
          new Error(`Access denied. Website management is strictly reserved for ${PRIMARY_WEBSITE_ADMIN_EMAIL}`),
          403
        );
      }

      const settings = await appSettingService.getSettings();

      const [
        websitePackagesCount,
        activeWebsitePackagesCount,
        totalContactMessages,
        pendingContactMessages,
        totalTeamApplications,
        pendingTeamApplications,
      ] = await Promise.all([
        CoinPackage.countDocuments({ targetAudience: 'website' }),
        CoinPackage.countDocuments({ targetAudience: 'website', isActive: true }),
        ContactMessage.countDocuments(),
        ContactMessage.countDocuments({ status: 'pending' }),
        TeamApplication.countDocuments(),
        TeamApplication.countDocuments({ status: 'pending' }),
      ]);

      const enquiryEmail = settings.website_enquiry_email || PRIMARY_WEBSITE_ADMIN_EMAIL;
      const rechargeEnabled = settings.website_recharge_enabled !== false;
      const notificationsEnabled = settings.website_contact_notifications_enabled !== false;
      const playStoreUrl =
        settings.play_store_url ??
        'https://play.google.com/store/apps/details?id=com.app.filive&pcampaignid=web_share';
      const appStoreUrl = settings.app_store_url ?? '';
      const appgalleryUrl = settings.appgallery_url ?? '';
      const rechargePromoEnabled = settings.recharge_promo_enabled !== false;
      const rechargePromoTitle = settings.recharge_promo_title ?? 'Official Website Recharge';
      const rechargePromoSubtitle =
        settings.recharge_promo_subtitle ?? 'Extra savings & instant coins via website link';
      const rechargePromoBadge = settings.recharge_promo_badge ?? '2-4% OFF';
      const rechargePromoUrl = settings.recharge_promo_url ?? 'https://filive.in/wallet';

      return ResponseWrapper.success(
        res,
        {
          settings: {
            website_enquiry_email: enquiryEmail,
            website_permission_emails: allowedEmails,
            website_recharge_enabled: rechargeEnabled,
            website_contact_notifications_enabled: notificationsEnabled,
            play_store_url: playStoreUrl,
            app_store_url: appStoreUrl,
            appgallery_url: appgalleryUrl,
            recharge_promo_enabled: rechargePromoEnabled,
            recharge_promo_title: rechargePromoTitle,
            recharge_promo_subtitle: rechargePromoSubtitle,
            recharge_promo_badge: rechargePromoBadge,
            recharge_promo_url: rechargePromoUrl,
          },
          currentUser: {
            email: userEmail,
            hasPermission,
            isPrimaryWebAdmin: isPrimaryWebsiteAdminEmail(userEmail),
          },
          stats: {
            websitePackagesCount,
            activeWebsitePackagesCount,
            totalContactMessages,
            pendingContactMessages,
            totalTeamApplications,
            pendingTeamApplications,
          },
        },
        'Website settings fetched successfully'
      );
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * PUT /v1/api/admin/website-settings
   * Update enquiry email and website toggles
   */
  websiteRouter.put('/', async (req: any, res: Response) => {
    try {
      const { userEmail, allowedEmails, hasPermission } =
        await resolveAdminEmailAndPermission(req.user?.id);

      if (!hasPermission) {
        return ResponseWrapper.error(
          res,
          new Error(`Access denied. Website management is strictly reserved for ${PRIMARY_WEBSITE_ADMIN_EMAIL}`),
          403
        );
      }

      const {
        website_enquiry_email,
        website_recharge_enabled,
        website_contact_notifications_enabled,
        website_permission_emails,
        play_store_url,
        app_store_url,
        appgallery_url,
        recharge_promo_enabled,
        recharge_promo_title,
        recharge_promo_subtitle,
        recharge_promo_badge,
        recharge_promo_url,
      } = req.body;

      const storeLinks: Array<[string, any]> = [
        ['play_store_url', play_store_url],
        ['app_store_url', app_store_url],
        ['appgallery_url', appgallery_url],
        ['recharge_promo_url', recharge_promo_url],
      ];
      for (const [key, rawVal] of storeLinks) {
        if (rawVal === undefined) continue;
        const trimmed = String(rawVal).trim();
        if (trimmed && !/^https?:\/\//i.test(trimmed)) {
          return ResponseWrapper.error(res, new Error(`${key} must start with http:// or https://`), 400);
        }
        await appSettingService.updateSetting(key, trimmed);
      }

      if (website_enquiry_email !== undefined) {
        const cleanEmail = String(website_enquiry_email).trim().toLowerCase();
        if (!cleanEmail || !cleanEmail.includes('@')) {
          return ResponseWrapper.error(res, new Error('Valid enquiry email address is required'), 400);
        }
        await appSettingService.updateSetting('website_enquiry_email', cleanEmail);
      }

      if (website_recharge_enabled !== undefined) {
        await appSettingService.updateSetting(
          'website_recharge_enabled',
          Boolean(website_recharge_enabled)
        );
      }

      if (website_contact_notifications_enabled !== undefined) {
        await appSettingService.updateSetting(
          'website_contact_notifications_enabled',
          Boolean(website_contact_notifications_enabled)
        );
      }

      if (recharge_promo_enabled !== undefined) {
        const promoBool =
          typeof recharge_promo_enabled === 'string'
            ? recharge_promo_enabled.trim().toLowerCase() === 'true' ||
              recharge_promo_enabled.trim() === '1'
            : Boolean(recharge_promo_enabled);
        await appSettingService.updateSetting('recharge_promo_enabled', promoBool);
      }

      const promoTextUpdates: Array<[string, any]> = [
        ['recharge_promo_title', recharge_promo_title],
        ['recharge_promo_subtitle', recharge_promo_subtitle],
        ['recharge_promo_badge', recharge_promo_badge],
      ];
      for (const [key, rawVal] of promoTextUpdates) {
        if (rawVal === undefined) continue;
        await appSettingService.updateSetting(key, String(rawVal).trim());
      }

      if (Array.isArray(website_permission_emails)) {
        const cleaned = Array.from(
          new Set(
            website_permission_emails
              .map((e: any) => String(e).trim().toLowerCase())
              .filter((e: string) => e.length > 0 && e.includes('@'))
          )
        );
        if (!cleaned.includes(PRIMARY_WEBSITE_ADMIN_EMAIL)) {
          cleaned.unshift(PRIMARY_WEBSITE_ADMIN_EMAIL);
        }
        await appSettingService.updateSetting('website_permission_emails', cleaned);
      }

      const updated = await appSettingService.getSettings();

      return ResponseWrapper.success(
        res,
        {
          website_enquiry_email: updated.website_enquiry_email || PRIMARY_WEBSITE_ADMIN_EMAIL,
          website_permission_emails: updated.website_permission_emails || [PRIMARY_WEBSITE_ADMIN_EMAIL],
          website_recharge_enabled: updated.website_recharge_enabled !== false,
          website_contact_notifications_enabled:
            updated.website_contact_notifications_enabled !== false,
          play_store_url: updated.play_store_url ?? '',
          app_store_url: updated.app_store_url ?? '',
          appgallery_url: updated.appgallery_url ?? '',
          recharge_promo_enabled: updated.recharge_promo_enabled !== false,
          recharge_promo_title: updated.recharge_promo_title ?? 'Official Website Recharge',
          recharge_promo_subtitle:
            updated.recharge_promo_subtitle ?? 'Extra savings & instant coins via website link',
          recharge_promo_badge: updated.recharge_promo_badge ?? '2-4% OFF',
          recharge_promo_url: updated.recharge_promo_url ?? 'https://filive.in/wallet',
        },
        'Website settings updated successfully'
      );
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * POST /v1/api/admin/website-settings/permissions/add
   * Add a user email to website management permissions
   */
  websiteRouter.post('/permissions/add', async (req: any, res: Response) => {
    try {
      const { hasPermission } = await resolveAdminEmailAndPermission(req.user?.id);
      if (!hasPermission) {
        return ResponseWrapper.error(
          res,
          new Error(`Access denied. Website management is strictly reserved for ${PRIMARY_WEBSITE_ADMIN_EMAIL}`),
          403
        );
      }

      const emailToAdd = String(req.body.email || '').trim().toLowerCase();
      if (!emailToAdd || !emailToAdd.includes('@')) {
        return ResponseWrapper.error(res, new Error('Please enter a valid email address'), 400);
      }

      const settings = await appSettingService.getSettings();
      const currentList: string[] = Array.isArray(settings.website_permission_emails)
        ? [...settings.website_permission_emails]
        : [PRIMARY_WEBSITE_ADMIN_EMAIL];

      if (!currentList.includes(PRIMARY_WEBSITE_ADMIN_EMAIL)) {
        currentList.push(PRIMARY_WEBSITE_ADMIN_EMAIL);
      }

      if (!currentList.includes(emailToAdd)) {
        currentList.push(emailToAdd);
        await appSettingService.updateSetting('website_permission_emails', currentList);
      }

      return ResponseWrapper.success(
        res,
        { website_permission_emails: currentList },
        `Website permission granted to ${emailToAdd}`
      );
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * POST /v1/api/admin/website-settings/permissions/remove
   * Remove a user email from website management permissions
   */
  websiteRouter.post('/permissions/remove', async (req: any, res: Response) => {
    try {
      const { hasPermission } = await resolveAdminEmailAndPermission(req.user?.id);
      if (!hasPermission) {
        return ResponseWrapper.error(
          res,
          new Error(`Access denied. Website management is strictly reserved for ${PRIMARY_WEBSITE_ADMIN_EMAIL}`),
          403
        );
      }

      const emailToRemove = String(req.body.email || '').trim().toLowerCase();
      if (!emailToRemove) {
        return ResponseWrapper.error(res, new Error('Email is required'), 400);
      }

      if (emailToRemove === PRIMARY_WEBSITE_ADMIN_EMAIL) {
        return ResponseWrapper.error(
          res,
          new Error(`${PRIMARY_WEBSITE_ADMIN_EMAIL} is the primary website administrator and cannot be removed`),
          400
        );
      }

      const settings = await appSettingService.getSettings();
      const currentList: string[] = Array.isArray(settings.website_permission_emails)
        ? settings.website_permission_emails.map((e: string) => e.trim().toLowerCase())
        : [PRIMARY_WEBSITE_ADMIN_EMAIL];

      const updated = currentList.filter((e) => e !== emailToRemove);
      if (!updated.includes(PRIMARY_WEBSITE_ADMIN_EMAIL)) {
        updated.unshift(PRIMARY_WEBSITE_ADMIN_EMAIL);
      }

      await appSettingService.updateSetting('website_permission_emails', updated);

      return ResponseWrapper.success(
        res,
        { website_permission_emails: updated },
        `Website permission revoked for ${emailToRemove}`
      );
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * POST /v1/api/admin/website-settings/test-email
   * Send a test inquiry notification email to filive@gmail.com
   */
  websiteRouter.post('/test-email', async (req: any, res: Response) => {
    try {
      const { hasPermission } = await resolveAdminEmailAndPermission(req.user?.id);
      if (!hasPermission) {
        return ResponseWrapper.error(
          res,
          new Error(`Access denied. Website management is strictly reserved for ${PRIMARY_WEBSITE_ADMIN_EMAIL}`),
          403
        );
      }

      const settings = await appSettingService.getSettings();
      const targetEmail = settings.website_enquiry_email || PRIMARY_WEBSITE_ADMIN_EMAIL;

      await emailService.sendWebEnquiryEmail({
        to: targetEmail,
        type: 'contact',
        name: 'FiLive Verification Test',
        email: 'test@filive.app',
        subject: 'Test Notification Verification',
        message:
          'This is a test notification confirming that website enquiries are properly routed to this inbox in real-time.',
      });

      return ResponseWrapper.success(
        res,
        { targetEmail },
        `Test notification successfully dispatched to ${targetEmail}`
      );
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });
};

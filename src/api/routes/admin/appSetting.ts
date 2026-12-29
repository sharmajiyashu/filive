import { Router, Response } from 'express';
import Container from 'typedi';
import { AppSettingService } from '../../../services/common/AppSettingService';
import { CloudinaryService } from '../../../services/common/CloudinaryService';
import { MediaService } from '../../../services/common/MediaService';
import { ResponseWrapper } from '../../responseWrapper';
import upload from '../../middleware/upload';
import { resolveMediaType } from '../../../utils/mediaType';

export default (router: Router) => {
  const appSettingService = Container.get(AppSettingService);
  const settingsRouter = Router();

  router.use('/app-settings', settingsRouter);

  /**
   * @swagger
   * /admin/app-settings:
   *   get:
   *     summary: Get all app settings (Admin)
   *     tags: [Admin - Settings]
   *     responses:
   *       200:
   *         description: Settings list fetched successfully
   */
  settingsRouter.get('/', async (req: any, res: Response) => {
    try {
      res.set('Cache-Control', 'no-store');
      const result = await appSettingService.getSettings();
      result.call_price_tiers = appSettingService.normalizeCallPriceTiers(result.call_price_tiers);
      return ResponseWrapper.success(res, result, 'Settings fetched successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * @swagger
   * /admin/app-settings:
   *   put:
   *     summary: Update app settings (Admin)
   *     tags: [Admin - Settings]
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *     responses:
   *       200:
   *         description: Settings updated successfully
   */
  settingsRouter.put(
    '/',
    upload.fields([
      { name: 'home_banners', maxCount: 10 },
      { name: 'party_room_banners', maxCount: 10 },
      { name: 'recharge_offer_banners', maxCount: 10 },
      { name: 'default_album_image', maxCount: 1 },
      { name: 'host_role_image', maxCount: 1 },
      { name: 'agency_role_image', maxCount: 1 },
      { name: 'coin_trader_role_image', maxCount: 1 },
      { name: 'bd_role_image', maxCount: 1 },
      { name: 'cs_role_image', maxCount: 1 },
      { name: 'customer_service_role_image', maxCount: 1 },
    ]),
    async (req: any, res: Response) => {
      try {
        const payload = { ...req.body };
        const cloudinaryService = Container.get(CloudinaryService);
        const mediaService = Container.get(MediaService);

        // Helper to handle multiple banner file uploads
        const processBannerFiles = async (fieldName: string, existingKey: string) => {
          const hasFiles = Boolean(req.files && req.files[fieldName]?.length);
          const hasExistingKey = payload[existingKey] !== undefined;
          if (!hasFiles && !hasExistingKey) {
            return;
          }

          let currentList: string[] = [];
          if (payload[existingKey]) {
            try {
              currentList = typeof payload[existingKey] === 'string' ? JSON.parse(payload[existingKey]) : payload[existingKey];
            } catch (e) {
              currentList = [];
            }
          }

          if (req.files && req.files[fieldName]) {
            const files = req.files[fieldName];
            for (const file of files) {
              const mediaType = resolveMediaType(file);
              const uploadResults = await cloudinaryService.uploadMedia(mediaType, [file], 'banners');
              if (uploadResults.length > 0) {
                const media = await mediaService.createMedia({ ...uploadResults[0] });
                currentList.push(media.url);
              }
            }
          }
          payload[existingKey] = currentList;
          if (currentList.length > 0) {
            // Also maintain primary banner URL for single-banner fallback
            const singleKey = existingKey.replace('_banners', '_banner_image_url');
            payload[singleKey] = currentList[0];
          }
        };

        await processBannerFiles('home_banners', 'home_banners');
        await processBannerFiles('party_room_banners', 'party_room_banners');
        await processBannerFiles('recharge_offer_banners', 'recharge_offer_banners');

        const socialUrlKeys = [
          'social_facebook_url',
          'social_instagram_url',
          'social_youtube_url',
          'social_twitter_url',
          'social_telegram_url',
          'social_whatsapp_url',
          'social_tiktok_url',
          'play_store_url',
          'app_store_url',
          'appgallery_url',
        ];
        const isValidHttpUrl = (value: string) => {
          try {
            const parsed = new URL(value);
            return parsed.protocol === 'http:' || parsed.protocol === 'https:';
          } catch {
            return false;
          }
        };
        for (const key of socialUrlKeys) {
          if (payload[key] === undefined) continue;
          const trimmed = String(payload[key]).trim();
          payload[key] = trimmed;
          if (trimmed && !isValidHttpUrl(trimmed)) {
            return ResponseWrapper.error(
              res,
              `${key} must be a valid http(s) URL, or left empty to hide the platform`
            );
          }
        }

        const defaultAlbumFiles = req.files?.default_album_image;
        if (defaultAlbumFiles && defaultAlbumFiles.length > 0) {
          const file = defaultAlbumFiles[0];
          const mediaType = resolveMediaType(file);
          const uploadResults = await cloudinaryService.uploadMedia(mediaType, [file], 'defaults');
          if (uploadResults.length > 0) {
            const media = await mediaService.createMedia({ ...uploadResults[0] });
            payload.default_album_image_url = media.url;
          }
        }

        const roleImageFields = [
          'host_role_image',
          'agency_role_image',
          'coin_trader_role_image',
          'bd_role_image',
          'cs_role_image',
          'customer_service_role_image',
        ];
        for (const fieldName of roleImageFields) {
          const files = req.files?.[fieldName];
          if (files && files.length > 0) {
            const file = files[0];
            const mediaType = resolveMediaType(file);
            const uploadResults = await cloudinaryService.uploadMedia(mediaType, [file], 'role_tags');
            if (uploadResults.length > 0) {
              const media = await mediaService.createMedia({ ...uploadResults[0] });
              payload[fieldName] = media.url;
            }
          }
        }

        // Keep CS and legacy BD role image synchronized
        if (payload.cs_role_image) {
          payload.bd_role_image = payload.cs_role_image;
          payload.customer_service_role_image = payload.cs_role_image;
        } else if (payload.customer_service_role_image) {
          payload.cs_role_image = payload.customer_service_role_image;
          payload.bd_role_image = payload.customer_service_role_image;
        } else if (payload.bd_role_image) {
          payload.cs_role_image = payload.bd_role_image;
          payload.customer_service_role_image = payload.bd_role_image;
        }

        if (payload.call_price_tiers !== undefined) {
          if (typeof payload.call_price_tiers === 'string') {
            try {
              payload.call_price_tiers = JSON.parse(payload.call_price_tiers);
            } catch (e) {
              // fallback
            }
          }
          if (Array.isArray(payload.call_price_tiers)) {
            payload.call_price_tiers = appSettingService.normalizeCallPriceTiers(payload.call_price_tiers);
          }
        }

        if (payload.coin_to_bean_rate !== undefined) {
          payload.coin_to_bean_rate = Number(payload.coin_to_bean_rate);
        }
        if (payload.bean_to_coin_rate_other !== undefined) {
          payload.bean_to_coin_rate_other = Number(payload.bean_to_coin_rate_other);
        }
        if (payload.min_coin_to_bean_transfer !== undefined) {
          payload.min_coin_to_bean_transfer = Number(payload.min_coin_to_bean_transfer);
        }
        if (payload.exchange_rate_base_beans !== undefined) {
          payload.exchange_rate_base_beans = Number(payload.exchange_rate_base_beans);
        }
        if (payload.gift_commission_percent !== undefined) {
          payload.gift_commission_percent = Number(payload.gift_commission_percent);
        }
        if (payload.call_platform_fee_percent !== undefined) {
          const parsedFee = Number(payload.call_platform_fee_percent);
          if (Number.isFinite(parsedFee)) payload.call_platform_fee_percent = parsedFee;
        }
        if (payload.invite_reward_coins !== undefined) {
          const parsedInvite = Number(payload.invite_reward_coins);
          if (Number.isFinite(parsedInvite)) payload.invite_reward_coins = parsedInvite;
        }
        if (payload.family_creation_charge !== undefined) {
          const parsedFamily = Number(payload.family_creation_charge);
          if (Number.isFinite(parsedFamily)) payload.family_creation_charge = parsedFamily;
        }
        if (payload.agency_global_commission_rate !== undefined) {
          const parsedAgencyRate = Number(payload.agency_global_commission_rate);
          if (Number.isFinite(parsedAgencyRate)) payload.agency_global_commission_rate = parsedAgencyRate;
        }
        if (payload.agency_settlement_day !== undefined) {
          const parsedSettlementDay = Number(payload.agency_settlement_day);
          if (Number.isFinite(parsedSettlementDay)) payload.agency_settlement_day = parsedSettlementDay;
        }
        if (payload.e_day_min_hours !== undefined) {
          const parsedEDay = Number(payload.e_day_min_hours);
          if (Number.isFinite(parsedEDay)) payload.e_day_min_hours = parsedEDay;
        }
        if (payload.msg91_otp_length !== undefined) {
          const parsedOtpLen = Number(payload.msg91_otp_length);
          if (Number.isFinite(parsedOtpLen)) payload.msg91_otp_length = parsedOtpLen;
        }
        if (payload.recharge_service_min_level !== undefined) {
          const parsedMinLevel = Number(payload.recharge_service_min_level);
          payload.recharge_service_min_level = Number.isFinite(parsedMinLevel)
            ? Math.max(0, Math.floor(parsedMinLevel))
            : 2;
        }
        if (payload.beans_per_usd !== undefined) {
          payload.beans_per_usd = Number(payload.beans_per_usd);
        }
        if (payload.usd_to_inr_exchange_rate !== undefined) {
          payload.usd_to_inr_exchange_rate = Number(payload.usd_to_inr_exchange_rate);
        }
        if (payload.cashout_enabled !== undefined) {
          payload.cashout_enabled = payload.cashout_enabled === true || payload.cashout_enabled === 'true' || payload.cashout_enabled === 1 || payload.cashout_enabled === '1';
        }
        if (payload.cashout_fee_value !== undefined) {
          payload.cashout_fee_value = Number(payload.cashout_fee_value);
        }
        if (payload.cashout_fee_type !== undefined) {
          payload.cashout_fee_type = payload.cashout_fee_type === 'fixed' ? 'fixed' : 'percentage';
        }
        if (payload.cashout_disabled_message !== undefined) {
          payload.cashout_disabled_message = String(payload.cashout_disabled_message);
        }
        if (payload.auto_translate_chat_enabled !== undefined) {
          payload.auto_translate_chat_enabled = payload.auto_translate_chat_enabled === true || payload.auto_translate_chat_enabled === 'true';
        }
        if (payload.google_translate_api_key !== undefined) {
          payload.google_translate_api_key = String(payload.google_translate_api_key).trim();
        }

        const clampInt = (val: any, min: number, max: number, fallback: number) => {
          const n = Number(val);
          if (!Number.isFinite(n)) return fallback;
          return Math.min(max, Math.max(min, Math.round(n)));
        };
        const normalizeDegradation = (val: any) => {
          const s = String(val || '').trim().toLowerCase();
          if (s === 'maintain_framerate' || s === 'maintain_balanced') return s;
          return 'maintain_quality';
        };
        if (payload.agora_live_video_width !== undefined) {
          payload.agora_live_video_width = clampInt(payload.agora_live_video_width, 160, 1920, 720);
        }
        if (payload.agora_live_video_height !== undefined) {
          payload.agora_live_video_height = clampInt(payload.agora_live_video_height, 160, 1920, 1280);
        }
        if (payload.agora_live_video_fps !== undefined) {
          payload.agora_live_video_fps = clampInt(payload.agora_live_video_fps, 10, 60, 30);
        }
        if (payload.agora_live_video_bitrate !== undefined) {
          payload.agora_live_video_bitrate = clampInt(payload.agora_live_video_bitrate, 0, 10000, 0);
        }
        if (payload.agora_live_video_min_bitrate !== undefined) {
          payload.agora_live_video_min_bitrate = clampInt(payload.agora_live_video_min_bitrate, -1, 5000, -1);
        }
        if (payload.agora_live_viewer_stream_type !== undefined) {
          payload.agora_live_viewer_stream_type =
            String(payload.agora_live_viewer_stream_type).trim().toLowerCase() === 'low' ? 'low' : 'high';
        }
        if (payload.agora_live_degradation_preference !== undefined) {
          payload.agora_live_degradation_preference = normalizeDegradation(payload.agora_live_degradation_preference);
        }
        if (payload.agora_call_video_width !== undefined) {
          payload.agora_call_video_width = clampInt(payload.agora_call_video_width, 160, 1920, 720);
        }
        if (payload.agora_call_video_height !== undefined) {
          payload.agora_call_video_height = clampInt(payload.agora_call_video_height, 160, 1920, 1280);
        }
        if (payload.agora_call_video_fps !== undefined) {
          payload.agora_call_video_fps = clampInt(payload.agora_call_video_fps, 10, 60, 30);
        }
        if (payload.agora_call_video_bitrate !== undefined) {
          payload.agora_call_video_bitrate = clampInt(payload.agora_call_video_bitrate, 0, 10000, 0);
        }
        if (payload.agora_call_video_min_bitrate !== undefined) {
          payload.agora_call_video_min_bitrate = clampInt(payload.agora_call_video_min_bitrate, -1, 5000, -1);
        }
        if (payload.agora_call_degradation_preference !== undefined) {
          payload.agora_call_degradation_preference = normalizeDegradation(payload.agora_call_degradation_preference);
        }

        const parseArraySetting = (key: string) => {
          if (payload[key] !== undefined) {
            if (typeof payload[key] === 'string') {
              try {
                payload[key] = JSON.parse(payload[key]);
              } catch (e) {
                payload[key] = payload[key].split(',').map((s: string) => s.trim()).filter(Boolean);
              }
            }
            if (!Array.isArray(payload[key])) {
              payload[key] = [];
            }
          }
        };

        parseArraySetting('marital_statuses');
        parseArraySetting('height_options');
        parseArraySetting('weight_options');
        parseArraySetting('cashout_allowed_days');
        parseArraySetting('payment_gateway_nekpay_country_configs');

        const parseBoolSetting = (key: string) => {
          if (payload[key] !== undefined && typeof payload[key] === 'string') {
            const v = payload[key].trim().toLowerCase();
            payload[key] = v === 'true' || v === '1';
          }
        };
        parseBoolSetting('payment_gateway_nekpay_enabled');
        parseBoolSetting('payment_gateway_nekpay_verify_callback_ip');
        parseBoolSetting('payment_gateway_cashfree_enabled');
        parseBoolSetting('payment_gateway_razorpay_enabled');
        parseBoolSetting('payment_gateway_googleplay_enabled');
        parseBoolSetting('payment_gateway_googleplay_strict_verify');
        parseBoolSetting('payment_gateway_applepay_enabled');
        parseBoolSetting('recharge_promo_enabled');
        parseBoolSetting('home_live_tab_enabled');

        const promoTextKeys = [
          'recharge_promo_title',
          'recharge_promo_subtitle',
          'recharge_promo_badge',
        ];
        for (const key of promoTextKeys) {
          if (payload[key] !== undefined) {
            payload[key] = String(payload[key]).trim();
          }
        }
        if (payload.recharge_promo_url !== undefined) {
          const trimmedPromoUrl = String(payload.recharge_promo_url).trim();
          payload.recharge_promo_url = trimmedPromoUrl;
          if (trimmedPromoUrl && !isValidHttpUrl(trimmedPromoUrl)) {
            return ResponseWrapper.error(
              res,
              'recharge_promo_url must be a valid http(s) URL, or left empty'
            );
          }
        }

        const result = await appSettingService.updateSettings(payload);
        return ResponseWrapper.success(res, result, 'Settings updated successfully');
      } catch (error: any) {
        return ResponseWrapper.error(res, error);
      }
    }
  );

  /**
   * @swagger
   * /admin/app-settings/invite-reward:
   *   get:
   *     summary: Get Invite Reward setting and DeepLink base URL (Admin)
   *     tags: [Admin - Settings]
   *     responses:
   *       200:
   *         description: Invite reward settings fetched successfully
   */
  settingsRouter.get('/invite-reward', async (req: any, res: Response) => {
    try {
      const inviteRewardCoins = await appSettingService.getSettingValue('invite_reward_coins');
      const deepLinkBaseUrl = await appSettingService.getSettingValue('deep_link_base_url');
      return ResponseWrapper.success(res, {
        invite_reward_coins: Number(inviteRewardCoins || 2000),
        deep_link_base_url: deepLinkBaseUrl || 'https://filive.in/invite'
      }, 'Invite reward settings fetched successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * @swagger
   * /admin/app-settings/invite-reward:
   *   put:
   *     summary: Set Invite Rewards (e.g., 2,000 Coins per invite) and DeepLink base URL (Admin)
   *     tags: [Admin - Settings]
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             properties:
   *               invite_reward_coins:
   *                 type: number
   *                 example: 2000
   *               deep_link_base_url:
   *                 type: string
   *                 example: https://filive.in/invite
   *     responses:
   *       200:
   *         description: Invite reward settings updated successfully
   */
  settingsRouter.put('/invite-reward', async (req: any, res: Response) => {
    try {
      const { invite_reward_coins, deep_link_base_url } = req.body;
      const updatePayload: any = {};
      if (invite_reward_coins !== undefined) {
        updatePayload.invite_reward_coins = Number(invite_reward_coins);
      }
      if (deep_link_base_url !== undefined) {
        updatePayload.deep_link_base_url = String(deep_link_base_url);
      }
      await appSettingService.updateSettings(updatePayload);
      const updatedCoins = await appSettingService.getSettingValue('invite_reward_coins');
      const updatedBaseUrl = await appSettingService.getSettingValue('deep_link_base_url');
      return ResponseWrapper.success(res, {
        invite_reward_coins: Number(updatedCoins),
        deep_link_base_url: updatedBaseUrl
      }, 'Invite reward settings updated successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });
};

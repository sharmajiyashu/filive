import { Router, Response } from 'express';
import Container from 'typedi';
import { DailyRewardService } from '../../../services/app/DailyRewardService';
import { CloudinaryService } from '../../../services/common/CloudinaryService';
import { MediaService } from '../../../services/common/MediaService';
import { ResponseWrapper } from '../../responseWrapper';
import upload from '../../middleware/upload';
import { resolveMediaType } from '../../../utils/mediaType';

export default (router: Router) => {
  const dailyRewardService = Container.get(DailyRewardService);
  const cloudinaryService = Container.get(CloudinaryService);
  const mediaService = Container.get(MediaService);
  const dailyRewardsRouter = Router();

  router.use('/daily-rewards', dailyRewardsRouter);

  /**
   * GET /api/admin/daily-rewards/config
   */
  dailyRewardsRouter.get('/config', async (_req: any, res: Response) => {
    try {
      res.set('Cache-Control', 'no-store');
      const result = await dailyRewardService.getAdminConfig();
      return ResponseWrapper.success(res, result, 'Daily Rewards config fetched successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * PUT /api/admin/daily-rewards/config
   */
  dailyRewardsRouter.put('/config', async (req: any, res: Response) => {
    try {
      const result = await dailyRewardService.updateAdminConfig(req.body || {});
      return ResponseWrapper.success(res, result, 'Daily Rewards config updated successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * POST /api/admin/daily-rewards/banner
   * Uploads a custom Daily Rewards Home Carousel banner image and saves its URL in AppSettings.
   */
  dailyRewardsRouter.post('/banner', upload.single('image'), async (req: any, res: Response) => {
    try {
      if (!req.file) {
        throw new Error('Please upload a banner image file');
      }
      const mediaType = resolveMediaType(req.file);
      if (String(mediaType) === 'video' || String(mediaType) === 'audio' || String(mediaType) === 'document') {
        throw new Error('Video, audio, and document files are not allowed for banners');
      }
      const uploadResults = await cloudinaryService.uploadMedia(mediaType, [req.file], 'banners');
      if (!uploadResults[0]) {
        throw new Error('Failed to upload Daily Rewards banner image');
      }
      const media = await mediaService.createMedia({ ...uploadResults[0] });
      const result = await dailyRewardService.updateAdminConfig({ bannerImageUrl: media.url });
      return ResponseWrapper.success(res, result, 'Daily Rewards banner image uploaded successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * GET /api/admin/daily-rewards/participants
   */
  dailyRewardsRouter.get('/participants', async (req: any, res: Response) => {
    try {
      res.set('Cache-Control', 'no-store');
      const result = await dailyRewardService.getAdminParticipantsAndStats({
        page: parseInt(req.query.page?.toString() || '1', 10),
        limit: parseInt(req.query.limit?.toString() || '20', 10),
        search: req.query.search?.toString(),
        date: req.query.date?.toString(),
        startDate: req.query.startDate?.toString(),
        endDate: req.query.endDate?.toString(),
        gender: req.query.gender?.toString(),
      });
      return ResponseWrapper.success(res, result, 'Daily Rewards participants fetched successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });
};

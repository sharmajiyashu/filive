import { Service, Inject } from 'typedi';
import mongoose from 'mongoose';
import User from '../../models/User';
import Call from '../../models/Call';
import CoinHistory from '../../models/CoinHistory';
import DailyRewardProgress, { DailyRewardActivityMode } from '../../models/DailyRewardProgress';
import { AppSettingService } from '../common/AppSettingService';
import { istYmd, startOfIstDay, endOfIstDay, parseIstYmd } from '../../utils/istTime';

export interface DailyRewardMilestoneConfig {
  id: string;
  label: string;
  hours: number;
  targetSeconds: number;
  femaleCoins: number;
  maleCoins: number;
}

export interface DailyRewardConfigDto {
  enabled: boolean;
  startDate: string;
  endDate: string;
  missedCallLimit: number;
  requireFaceVerification: boolean;
  bannerImageUrl: string;
  milestones: DailyRewardMilestoneConfig[];
  todayDate: string;
  campaignStatus: 'Ongoing' | 'Upcoming' | 'Ended' | 'Disabled';
  isCampaignActive: boolean;
}

@Service()
export class DailyRewardService {
  constructor(@Inject() private appSettingService: AppSettingService) {}

  private normalizeGender(gender?: string | null): 'Female' | 'Male' | null {
    const g = String(gender || '').trim().toLowerCase();
    if (g === 'female') return 'Female';
    if (g === 'male') return 'Male';
    return null;
  }

  public async getConfig(now: Date = new Date()): Promise<DailyRewardConfigDto> {
    const settings = await this.appSettingService.getSettings();
    const enabled = settings.daily_rewards_enabled !== false && settings.daily_rewards_enabled !== 'false';
    const startDate = typeof settings.daily_rewards_start_date === 'string' ? settings.daily_rewards_start_date.trim() : '';
    const endDate = typeof settings.daily_rewards_end_date === 'string' ? settings.daily_rewards_end_date.trim() : '';
    const missedCallLimit = Math.max(0, Math.floor(Number(settings.daily_rewards_missed_call_limit ?? 3) || 0));
    const requireFaceVerification =
      settings.daily_rewards_require_face_verification !== false &&
      settings.daily_rewards_require_face_verification !== 'false';
    const bannerImageUrl =
      typeof settings.daily_rewards_banner_image_url === 'string'
        ? settings.daily_rewards_banner_image_url.trim()
        : '';
    const milestones = this.appSettingService.normalizeDailyRewardMilestones(settings.daily_rewards_milestones);

    const todayDate = istYmd(now);
    let campaignStatus: 'Ongoing' | 'Upcoming' | 'Ended' | 'Disabled' = 'Ongoing';
    if (!enabled) {
      campaignStatus = 'Disabled';
    } else if (startDate && todayDate < startDate) {
      campaignStatus = 'Upcoming';
    } else if (endDate && todayDate > endDate) {
      campaignStatus = 'Ended';
    }

    return {
      enabled,
      startDate,
      endDate,
      missedCallLimit,
      requireFaceVerification,
      bannerImageUrl,
      milestones,
      todayDate,
      campaignStatus,
      isCampaignActive: campaignStatus === 'Ongoing',
    };
  }

  public async countMissedIncomingCallsForDate(
    userId: string | mongoose.Types.ObjectId,
    date: Date = new Date()
  ): Promise<number> {
    const uid = typeof userId === 'string' ? new mongoose.Types.ObjectId(userId) : userId;
    const dayStart = startOfIstDay(date);
    const dayEnd = endOfIstDay(date);

    return Call.countDocuments({
      receiverId: uid,
      status: 'missed',
      $or: [
        { endedAt: { $gte: dayStart, $lte: dayEnd } },
        { endedAt: null, createdAt: { $gte: dayStart, $lte: dayEnd } },
        { endedAt: { $exists: false }, createdAt: { $gte: dayStart, $lte: dayEnd } },
      ],
    });
  }

  private async resolveEligibility(user: any, config: DailyRewardConfigDto, now: Date = new Date()) {
    const gender = this.normalizeGender(user?.gender);
    const videoVerificationStatus = user?.videoVerificationStatus || 'none';
    const isFaceVerified = videoVerificationStatus === 'approved';
    const missedCallsToday =
      gender === 'Female'
        ? await this.countMissedIncomingCallsForDate(user._id, now)
        : 0;
    const missedCallDisqualified = gender === 'Female' && missedCallsToday > config.missedCallLimit;

    let blockReason: string | null = null;
    if (!config.enabled) {
      blockReason = 'Daily Rewards is currently disabled by Admin.';
    } else if (config.campaignStatus === 'Upcoming') {
      blockReason = `Daily Rewards campaign starts on ${config.startDate}.`;
    } else if (config.campaignStatus === 'Ended') {
      blockReason = `Daily Rewards campaign ended on ${config.endDate}.`;
    } else if (config.requireFaceVerification && !isFaceVerified) {
      blockReason = 'Face Verification must be completed to participate in Daily Rewards.';
    } else if (!gender) {
      blockReason = 'Please set your profile gender (Female or Male) to participate in Daily Rewards.';
    } else if (missedCallDisqualified) {
      blockReason = `You have ${missedCallsToday} missed incoming calls today (limit: ${config.missedCallLimit}). No Daily Rewards can be collected today.`;
    }

    return {
      gender,
      isFaceVerified,
      videoVerificationStatus,
      missedCallsToday,
      missedCallLimit: config.missedCallLimit,
      missedCallDisqualified,
      canParticipate:
        config.isCampaignActive &&
        (!config.requireFaceVerification || isFaceVerified) &&
        Boolean(gender),
      canCollectToday:
        config.isCampaignActive &&
        (!config.requireFaceVerification || isFaceVerified) &&
        Boolean(gender) &&
        !missedCallDisqualified,
      blockReason,
    };
  }

  public async recordActivityPing(
    userId: string,
    mode: DailyRewardActivityMode = 'app',
    clientDeltaSeconds: number = 0,
    isResuming: boolean = false
  ) {
    if (!mongoose.Types.ObjectId.isValid(userId)) {
      throw new Error('Invalid user ID');
    }

    const now = new Date();
    const config = await this.getConfig(now);
    const user = await User.findById(userId)
      .select('gender videoVerificationStatus isBlocked isDeleted')
      .lean();
    if (!user || user.isBlocked || user.isDeleted) {
      throw new Error('User not eligible');
    }

    const eligibility = await this.resolveEligibility(user, config, now);
    const validMode: DailyRewardActivityMode =
      mode === 'live_room' || mode === 'party_room' ? mode : 'app';

    if (!config.isCampaignActive || !eligibility.canParticipate) {
      const existing = await DailyRewardProgress.findOne({
        userId: new mongoose.Types.ObjectId(userId),
        date: config.todayDate,
      }).lean();

      return {
        counted: false,
        reason: eligibility.blockReason || 'Not eligible',
        date: config.todayDate,
        totalActiveSeconds: existing?.totalActiveSeconds || 0,
        activeAppSeconds: existing?.activeAppSeconds || 0,
        liveRoomSeconds: existing?.liveRoomSeconds || 0,
        partyRoomSeconds: existing?.partyRoomSeconds || 0,
      };
    }

    const uid = new mongoose.Types.ObjectId(userId);
    const existing = await DailyRewardProgress.findOne({ userId: uid, date: config.todayDate });

    let creditSeconds = 0;
    if (!isResuming) {
      if (existing?.lastActivityPingAt) {
        const elapsedSec = Math.floor((now.getTime() - new Date(existing.lastActivityPingAt).getTime()) / 1000);
        if (elapsedSec > 0 && elapsedSec <= 90) {
          // Enforce real wall-clock ceiling so client pings cannot speed up timer
          creditSeconds = Math.min(elapsedSec, 45);
        } else if (elapsedSec > 90) {
          // Gap > 90s indicates background/idle pause; only count current active slice up to 30s
          creditSeconds = Math.min(Math.max(Math.floor(Number(clientDeltaSeconds) || 0), 0), 30);
        }
      } else {
        creditSeconds = Math.min(Math.max(Math.floor(Number(clientDeltaSeconds) || 0), 0), 30);
      }
    }

    // Sanity cap: max 86400 seconds per IST day
    const currentTotal = existing?.totalActiveSeconds || 0;
    if (currentTotal + creditSeconds > 86400) {
      creditSeconds = Math.max(0, 86400 - currentTotal);
    }

    const incFields: Record<string, number> = {};
    if (creditSeconds > 0) {
      incFields.totalActiveSeconds = creditSeconds;
      if (validMode === 'live_room') {
        incFields.liveRoomSeconds = creditSeconds;
      } else if (validMode === 'party_room') {
        incFields.partyRoomSeconds = creditSeconds;
      } else {
        incFields.activeAppSeconds = creditSeconds;
      }
    }

    const updateDoc: any = {
      $set: {
        lastActivityPingAt: now,
        lastActivityMode: validMode,
      },
      $setOnInsert: {
        userId: uid,
        date: config.todayDate,
      },
    };
    if (Object.keys(incFields).length > 0) {
      updateDoc.$inc = incFields;
    }

    const updated = await DailyRewardProgress.findOneAndUpdate(
      { userId: uid, date: config.todayDate },
      updateDoc,
      { upsert: true, new: true }
    ).lean();

    return {
      counted: creditSeconds > 0,
      creditedSeconds: creditSeconds,
      mode: validMode,
      date: config.todayDate,
      totalActiveSeconds: updated?.totalActiveSeconds || 0,
      activeAppSeconds: updated?.activeAppSeconds || 0,
      liveRoomSeconds: updated?.liveRoomSeconds || 0,
      partyRoomSeconds: updated?.partyRoomSeconds || 0,
    };
  }

  public async getDailyRewardDashboard(userId: string) {
    if (!mongoose.Types.ObjectId.isValid(userId)) {
      throw new Error('Invalid user ID');
    }

    const now = new Date();
    const uid = new mongoose.Types.ObjectId(userId);
    const [config, user] = await Promise.all([
      this.getConfig(now),
      User.findById(uid).select('name userId gender coins videoVerificationStatus profileImage').lean(),
    ]);

    if (!user) {
      throw new Error('User not found');
    }

    const [eligibility, todayProgress, recentDays] = await Promise.all([
      this.resolveEligibility(user, config, now),
      DailyRewardProgress.findOne({ userId: uid, date: config.todayDate }).lean(),
      DailyRewardProgress.find({ userId: uid, 'claims.0': { $exists: true } })
        .sort({ date: -1 })
        .limit(30)
        .lean(),
    ]);

    const totalActiveSeconds = todayProgress?.totalActiveSeconds || 0;
    const activeAppSeconds = todayProgress?.activeAppSeconds || 0;
    const liveRoomSeconds = todayProgress?.liveRoomSeconds || 0;
    const partyRoomSeconds = todayProgress?.partyRoomSeconds || 0;
    const claimsMap = new Map<string, any>();
    for (const c of todayProgress?.claims || []) {
      claimsMap.set(String(c.milestoneKey), c);
    }

    let nextMilestone: any = null;
    let collectableCount = 0;

    const milestones = config.milestones.map((m) => {
      const claim = claimsMap.get(m.id);
      const rewardCoins = eligibility.gender === 'Female' ? m.femaleCoins : m.maleCoins;
      const isReached = totalActiveSeconds >= m.targetSeconds;

      let status: 'collected' | 'ready' | 'in_progress' | 'locked' | 'disqualified' = 'locked';
      if (claim) {
        status = 'collected';
      } else if (eligibility.missedCallDisqualified) {
        status = 'disqualified';
      } else if (isReached && eligibility.canCollectToday) {
        status = 'ready';
        collectableCount++;
      } else if (isReached) {
        status = 'locked';
      } else if (!nextMilestone) {
        status = 'in_progress';
      } else {
        status = 'locked';
      }

      const item = {
        id: m.id,
        label: m.label,
        hours: m.hours,
        targetSeconds: m.targetSeconds,
        rewardCoins,
        femaleCoins: m.femaleCoins,
        maleCoins: m.maleCoins,
        rewardType: 'coins',
        status,
        canCollect: status === 'ready',
        isCompleted: isReached,
        isCollected: Boolean(claim),
        coinsAwarded: claim?.coinsAwarded ?? null,
        claimedAt: claim?.claimedAt ?? null,
      };

      if (!claim && !nextMilestone) {
        nextMilestone = item;
      }

      return item;
    });

    const collectionHistory: any[] = [];
    for (const dayDoc of recentDays) {
      const sortedClaims = [...(dayDoc.claims || [])].sort(
        (a, b) => new Date(b.claimedAt).getTime() - new Date(a.claimedAt).getTime()
      );
      for (const c of sortedClaims) {
        collectionHistory.push({
          date: dayDoc.date,
          milestoneId: c.milestoneKey,
          label: c.label,
          targetHours: c.targetHours,
          coinsAwarded: c.coinsAwarded,
          gender: c.gender,
          claimedAt: c.claimedAt,
        });
      }
    }

    return {
      config: {
        enabled: config.enabled,
        startDate: config.startDate,
        endDate: config.endDate,
        missedCallLimit: config.missedCallLimit,
        requireFaceVerification: config.requireFaceVerification,
        bannerImageUrl: config.bannerImageUrl,
        campaignStatus: config.campaignStatus,
        isCampaignActive: config.isCampaignActive,
        todayDate: config.todayDate,
      },
      wallet: {
        coins: Number(user.coins || 0),
      },
      eligibility,
      today: {
        date: config.todayDate,
        totalActiveSeconds,
        activeAppSeconds,
        liveRoomSeconds,
        partyRoomSeconds,
        totalCoinsClaimedToday: todayProgress?.totalCoinsClaimed || 0,
        collectableCount,
        nextMilestone,
      },
      milestones,
      history: collectionHistory,
    };
  }

  public async collectMilestoneReward(userId: string, milestoneId: string) {
    if (!mongoose.Types.ObjectId.isValid(userId)) {
      throw new Error('Invalid user ID');
    }
    const cleanMilestoneId = String(milestoneId || '').trim();
    if (!cleanMilestoneId) {
      throw new Error('Milestone ID is required');
    }

    const now = new Date();
    const uid = new mongoose.Types.ObjectId(userId);
    const [config, user] = await Promise.all([
      this.getConfig(now),
      User.findById(uid).select('name userId gender coins videoVerificationStatus isBlocked isDeleted').lean(),
    ]);

    if (!user || user.isBlocked || user.isDeleted) {
      throw new Error('User not found or blocked');
    }

    const eligibility = await this.resolveEligibility(user, config, now);
    if (!eligibility.canCollectToday || !eligibility.gender) {
      throw new Error(eligibility.blockReason || 'You are not eligible to collect Daily Rewards today.');
    }

    const milestone = config.milestones.find((m) => m.id === cleanMilestoneId);
    if (!milestone) {
      throw new Error('Daily Reward milestone not found');
    }

    const rewardCoins = eligibility.gender === 'Female' ? milestone.femaleCoins : milestone.maleCoins;
    if (rewardCoins <= 0) {
      throw new Error('No coin reward is configured for this milestone');
    }

    const claimEntry = {
      milestoneKey: milestone.id,
      label: milestone.label,
      targetHours: milestone.hours,
      targetSeconds: milestone.targetSeconds,
      coinsAwarded: rewardCoins,
      gender: eligibility.gender,
      claimedAt: now,
    };

    // Atomically lock and record claim only if milestone target is reached AND not already claimed today
    const updatedProgress = await DailyRewardProgress.findOneAndUpdate(
      {
        userId: uid,
        date: config.todayDate,
        totalActiveSeconds: { $gte: milestone.targetSeconds },
        'claims.milestoneKey': { $ne: milestone.id },
      },
      {
        $push: { claims: claimEntry },
        $inc: { totalCoinsClaimed: rewardCoins },
      },
      { new: true }
    );

    if (!updatedProgress) {
      const currentDoc = await DailyRewardProgress.findOne({ userId: uid, date: config.todayDate }).lean();
      const alreadyClaimed = (currentDoc?.claims || []).some((c) => c.milestoneKey === milestone.id);
      if (alreadyClaimed) {
        throw new Error(`You have already collected the ${milestone.label} reward today.`);
      }
      const currentSecs = currentDoc?.totalActiveSeconds || 0;
      const remainingMins = Math.max(1, Math.ceil((milestone.targetSeconds - currentSecs) / 60));
      throw new Error(`Milestone not yet completed. ${remainingMins} minute(s) of active time remaining.`);
    }

    // Credit Coins ONLY to user wallet & create CoinHistory ledger record
    const [updatedUser, coinHistory] = await Promise.all([
      User.findByIdAndUpdate(
        uid,
        { $inc: { coins: rewardCoins, wealthCoins: rewardCoins } },
        { new: true }
      )
        .select('coins')
        .lean(),
      CoinHistory.create({
        userId: uid,
        amount: rewardCoins,
        baseCoins: rewardCoins,
        bonusCoins: 0,
        type: 'daily_reward',
        wallet: 'coins',
        status: 'completed',
        paymentGateway: 'DailyRewards',
        description: `Daily Rewards (${milestone.label} - ${eligibility.gender} Host)`,
      }),
    ]);

    await DailyRewardProgress.updateOne(
      { _id: updatedProgress._id, 'claims.milestoneKey': milestone.id },
      { $set: { 'claims.$.coinHistoryId': coinHistory._id } }
    ).catch(() => {});

    const dashboard = await this.getDailyRewardDashboard(userId);
    return {
      collected: {
        milestoneId: milestone.id,
        label: milestone.label,
        coinsAwarded: rewardCoins,
        newBalance: Number(updatedUser?.coins ?? dashboard.wallet.coins),
        claimedAt: now,
      },
      dashboard,
    };
  }

  // ===================== ADMIN METHODS =====================

  public async getAdminConfig() {
    const config = await this.getConfig();
    return config;
  }

  public async updateAdminConfig(body: any) {
    const updates: Record<string, any> = {};

    if (body.enabled !== undefined) {
      updates.daily_rewards_enabled = body.enabled === true || body.enabled === 'true';
    }
    if (body.startDate !== undefined) {
      const val = String(body.startDate || '').trim();
      if (val && !/^\d{4}-\d{2}-\d{2}$/.test(val)) {
        throw new Error('startDate must be YYYY-MM-DD or empty');
      }
      updates.daily_rewards_start_date = val;
    }
    if (body.endDate !== undefined) {
      const val = String(body.endDate || '').trim();
      if (val && !/^\d{4}-\d{2}-\d{2}$/.test(val)) {
        throw new Error('endDate must be YYYY-MM-DD or empty');
      }
      updates.daily_rewards_end_date = val;
    }
    const nextStart = updates.daily_rewards_start_date ?? (await this.appSettingService.getSettingValue('daily_rewards_start_date')) ?? '';
    const nextEnd = updates.daily_rewards_end_date ?? (await this.appSettingService.getSettingValue('daily_rewards_end_date')) ?? '';
    if (nextStart && nextEnd && nextStart > nextEnd) {
      throw new Error('Campaign Start Date cannot be after End Date');
    }

    if (body.missedCallLimit !== undefined) {
      const limit = Math.floor(Number(body.missedCallLimit));
      if (!Number.isFinite(limit) || limit < 0 || limit > 100) {
        throw new Error('missedCallLimit must be between 0 and 100');
      }
      updates.daily_rewards_missed_call_limit = limit;
    }
    if (body.requireFaceVerification !== undefined) {
      updates.daily_rewards_require_face_verification =
        body.requireFaceVerification === true || body.requireFaceVerification === 'true';
    }
    if (body.bannerImageUrl !== undefined) {
      updates.daily_rewards_banner_image_url = String(body.bannerImageUrl || '').trim();
    }
    if (Array.isArray(body.milestones)) {
      if (body.milestones.length === 0) {
        throw new Error('At least one milestone is required');
      }
      updates.daily_rewards_milestones = this.appSettingService.normalizeDailyRewardMilestones(body.milestones);
    }

    if (Object.keys(updates).length > 0) {
      await this.appSettingService.updateSettings(updates);
    }

    return this.getConfig();
  }

  public async getAdminParticipantsAndStats(params: {
    page?: number;
    limit?: number;
    search?: string;
    date?: string;
    startDate?: string;
    endDate?: string;
    gender?: string;
  }) {
    const page = Math.max(1, Number(params.page) || 1);
    const limit = Math.max(1, Math.min(100, Number(params.limit) || 20));
    const skip = (page - 1) * limit;

    const now = new Date();
    const todayDate = istYmd(now);
    const config = await this.getConfig(now);

    const match: Record<string, any> = {};
    if (params.date && /^\d{4}-\d{2}-\d{2}$/.test(params.date.trim())) {
      match.date = params.date.trim();
    } else if (params.startDate || params.endDate) {
      match.date = {};
      if (params.startDate && /^\d{4}-\d{2}-\d{2}$/.test(params.startDate.trim())) {
        match.date.$gte = params.startDate.trim();
      }
      if (params.endDate && /^\d{4}-\d{2}-\d{2}$/.test(params.endDate.trim())) {
        match.date.$lte = params.endDate.trim();
      }
      if (Object.keys(match.date).length === 0) delete match.date;
    }

    // Optional user search & gender filter
    const userMatch: Record<string, any> = {};
    const genderFilter = String(params.gender || '').trim().toLowerCase();
    if (genderFilter === 'female') userMatch.gender = 'Female';
    else if (genderFilter === 'male') userMatch.gender = 'Male';

    if (params.search && params.search.trim()) {
      const s = params.search.trim();
      const orClauses: any[] = [
        { name: { $regex: s, $options: 'i' } },
        { email: { $regex: s, $options: 'i' } },
      ];
      if (/^\d+$/.test(s)) {
        orClauses.push({ userId: Number(s) });
      }
      if (mongoose.Types.ObjectId.isValid(s)) {
        orClauses.push({ _id: new mongoose.Types.ObjectId(s) });
      }
      userMatch.$or = orClauses;
    }

    if (Object.keys(userMatch).length > 0) {
      const matchedUsers = await User.find(userMatch).select('_id').lean();
      match.userId = { $in: matchedUsers.map((u) => u._id) };
    }

    const [
      overallCoinsAgg,
      todayCoinsAgg,
      uniqueParticipantsAgg,
      todayParticipantsCount,
      femaleCoinsAgg,
      maleCoinsAgg,
      totalRows,
      rows,
    ] = await Promise.all([
      DailyRewardProgress.aggregate([
        { $group: { _id: null, totalCoins: { $sum: '$totalCoinsClaimed' }, totalClaims: { $sum: { $size: '$claims' } } } },
      ]),
      DailyRewardProgress.aggregate([
        { $match: { date: todayDate } },
        { $group: { _id: null, totalCoins: { $sum: '$totalCoinsClaimed' }, totalClaims: { $sum: { $size: '$claims' } } } },
      ]),
      DailyRewardProgress.distinct('userId'),
      DailyRewardProgress.countDocuments({ date: todayDate }),
      DailyRewardProgress.aggregate([
        { $unwind: '$claims' },
        { $match: { 'claims.gender': 'Female' } },
        { $group: { _id: null, totalCoins: { $sum: '$claims.coinsAwarded' } } },
      ]),
      DailyRewardProgress.aggregate([
        { $unwind: '$claims' },
        { $match: { 'claims.gender': 'Male' } },
        { $group: { _id: null, totalCoins: { $sum: '$claims.coinsAwarded' } } },
      ]),
      DailyRewardProgress.countDocuments(match),
      DailyRewardProgress.find(match)
        .populate({
          path: 'userId',
          select: 'userId name email mobile gender videoVerificationStatus coins profileImage',
          populate: { path: 'profileImage' },
        })
        .sort({ date: -1, totalCoinsClaimed: -1, totalActiveSeconds: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
    ]);

    // Enrich rows with missed incoming calls count for each row's date
    const enrichedRows = await Promise.all(
      rows.map(async (row: any) => {
        const u = row.userId || {};
        const rowUid = u._id || row.userId;
        const parsedDay = parseIstYmd(row.date) || now;
        const missedCallsCount =
          rowUid && this.normalizeGender(u.gender) === 'Female'
            ? await this.countMissedIncomingCallsForDate(rowUid, parsedDay)
            : 0;

        return {
          _id: row._id,
          date: row.date,
          user: {
            _id: u._id || null,
            userId: u.userId ?? null,
            name: u.name || 'User',
            email: u.email || '',
            gender: u.gender || 'Other',
            isFaceVerified: u.videoVerificationStatus === 'approved',
            videoVerificationStatus: u.videoVerificationStatus || 'none',
            profileImage:
              typeof u.profileImage === 'string'
                ? u.profileImage
                : u.profileImage?.url || null,
            coins: Number(u.coins || 0),
          },
          activeAppSeconds: row.activeAppSeconds || 0,
          liveRoomSeconds: row.liveRoomSeconds || 0,
          partyRoomSeconds: row.partyRoomSeconds || 0,
          totalActiveSeconds: row.totalActiveSeconds || 0,
          missedCallsCount,
          missedCallDisqualified:
            this.normalizeGender(u.gender) === 'Female' && missedCallsCount > config.missedCallLimit,
          claims: row.claims || [],
          totalCoinsClaimed: row.totalCoinsClaimed || 0,
          lastActivityAt: row.lastActivityPingAt || row.updatedAt,
        };
      })
    );

    return {
      summary: {
        totalCoinsDistributed: overallCoinsAgg[0]?.totalCoins || 0,
        totalClaims: overallCoinsAgg[0]?.totalClaims || 0,
        totalParticipants: Array.isArray(uniqueParticipantsAgg) ? uniqueParticipantsAgg.length : 0,
        todayParticipants: todayParticipantsCount || 0,
        todayCoinsDistributed: todayCoinsAgg[0]?.totalCoins || 0,
        femaleCoinsDistributed: femaleCoinsAgg[0]?.totalCoins || 0,
        maleCoinsDistributed: maleCoinsAgg[0]?.totalCoins || 0,
        missedCallLimit: config.missedCallLimit,
      },
      participants: enrichedRows,
      pagination: {
        total: totalRows,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(totalRows / limit)),
      },
    };
  }
}

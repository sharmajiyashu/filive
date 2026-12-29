import { Service, Inject, Container } from 'typedi';
import Agency from '../../models/Agency';
import AgencyHost from '../../models/AgencyHost';
import Room from '../../models/Room';
import Message from '../../models/Message';
import User from '../../models/User';
import { subDays, subMonths } from 'date-fns';
import { getUserCountryAndLevels, toPlainObject } from '../../utils/userLookup';
import {
  endOfIstDay,
  endOfIstMonth,
  istYmd,
  last7IstDays,
  lastCompletedAgencyWeek,
  parseIstYmd,
  startOfIstDay,
  startOfIstMonth,
  startOfIstWeek,
} from '../../utils/istTime';
import AppLogger from '../../api/loaders/logger';
import mongoose from 'mongoose';
import { ChatService } from './ChatService';
import { ChatMessageService } from './ChatMessageService';
import { LevelService } from './LevelService';
import { AgencyCommissionService } from './AgencyCommissionService';

export interface IAgencyHostDetail {
  id: string;
  agencyId: string;
  status: string;
  requestedBy: string;
  messageId?: string;
  chatId?: string;
  isOpened: boolean;
  isVerified: boolean;
  openedAt?: Date;
  verifiedAt?: Date;
  createdAt: Date;
  agency?: any;
  message?: any;
  user: {
    id: string;
    userId: number;
    name: string;
    profileImage: any;
    email: string;
    mobile: string;
    countryId: string;
    isPremium: boolean;
    levelInfo?: any;
    richLevelInfo?: any;
    charmLevelInfo?: any;
  } | null;
}

@Service()
export class AgencyService {
  private readonly hostUserPopulate = {
    path: 'userId',
    populate: { path: 'profileImage' },
  };

  constructor(
    @Inject() private chatService: ChatService,
    @Inject() private chatMessageService: ChatMessageService,
    @Inject() private levelService: LevelService,
    @Inject() private agencyCommissionService: AgencyCommissionService,
  ) { }

  private async findAgencyByIdentifier(identifier: string) {
    if (mongoose.Types.ObjectId.isValid(identifier)) {
      const agencyById = await Agency.findById(identifier);
      if (agencyById) return agencyById;

      const agencyByCreator = await Agency.findOne({
        creatorId: identifier,
        status: { $ne: 'rejected' },
      }).sort({ createdAt: -1 });
      if (agencyByCreator) return agencyByCreator;
    }

    const numericId = Number(identifier);
    if (!Number.isNaN(numericId)) {
      const owner = await User.findOne({ userId: numericId });
      if (owner) {
        const agency = await Agency.findOne({
          creatorId: owner._id,
          status: { $ne: 'rejected' },
        }).sort({ createdAt: -1 });
        if (agency) return agency;
      }
    }

    return null;
  }

  private resolveAgencyDataRange(filters?: {
    range?: string;
    startDate?: string;
    endDate?: string;
  }) {
    const now = new Date();
    const customStart = parseIstYmd(filters?.startDate);
    const customEnd = parseIstYmd(filters?.endDate);
    if (customStart && customEnd) {
      if (customStart > customEnd) {
        throw new Error('start_date cannot be after end_date');
      }
      return {
        range: 'custom',
        start: startOfIstDay(customStart),
        end: endOfIstDay(customEnd),
        start_date: istYmd(customStart),
        end_date: istYmd(customEnd),
      };
    }

    const rawRange = (filters?.range || 'last_30_days').trim().toLowerCase();
    let start = startOfIstDay(subDays(now, 29));
    let end = endOfIstDay(now);
    let range = rawRange || 'last_30_days';

    if (range === 'last_7_days') {
      const seven = last7IstDays(now);
      start = seven.start;
      end = seven.end;
    } else if (range === 'this_week') {
      start = startOfIstWeek(now);
      end = endOfIstDay(now);
    } else if (range === 'last_week') {
      const completed = lastCompletedAgencyWeek(now);
      start = completed.start;
      end = completed.end;
    } else if (range === 'this_month') {
      start = startOfIstMonth(now);
      end = endOfIstMonth(now);
    } else if (range === 'last_month') {
      const prevMonth = subMonths(now, 1);
      start = startOfIstMonth(prevMonth);
      end = endOfIstMonth(prevMonth);
    } else if (range === 'last_90_days') {
      start = startOfIstDay(subDays(now, 89));
      end = endOfIstDay(now);
    } else {
      range = 'last_30_days';
      start = startOfIstDay(subDays(now, 29));
      end = endOfIstDay(now);
    }

    return {
      range,
      start,
      end,
      start_date: istYmd(start),
      end_date: istYmd(end),
    };
  }

  private async getCommissionDetails(
    agency: InstanceType<typeof Agency>,
    filters?: { range?: string; startDate?: string; endDate?: string }
  ) {
    const ownerId = (agency.creatorId as any)._id?.toString() || agency.creatorId.toString();
    const dashboard = await this.agencyCommissionService.getDashboardStats(
      agency._id.toString(),
      ownerId
    );

    const resolvedRange = this.resolveAgencyDataRange(filters);
    const { range, start, end, start_date, end_date } = resolvedRange;

    const [periodBreakdown, hostIds] = await Promise.all([
      this.agencyCommissionService.getAgencyHostEarningBreakdown(
        agency._id.toString(),
        start,
        end
      ),
      AgencyHost.find({
        agencyId: agency._id,
        status: 'ACCEPTED',
      }).distinct('userId'),
    ]);

    const memberIds = Array.from(
      new Set([ownerId, ...hostIds.map((id) => id.toString())])
    ).map((id) => new mongoose.Types.ObjectId(id));

    const rooms = await Room.find({
      hostId: { $in: memberIds },
      startedAt: { $lte: end },
      $or: [{ endedAt: { $gte: start } }, { status: 'live' }],
    }).select('startedAt endedAt status');

    let totalLiveDurationSeconds = 0;
    const nowMs = Date.now();
    rooms.forEach((room) => {
      const sessionStart = room.startedAt.getTime();
      const sessionEnd = (room.status === 'live' ? new Date(nowMs) : room.endedAt || room.startedAt).getTime();
      const clippedStart = Math.max(sessionStart, start.getTime());
      const clippedEnd = Math.min(sessionEnd, end.getTime());
      totalLiveDurationSeconds += Math.max(0, Math.round((clippedEnd - clippedStart) / 1000));
    });

    const hours = Math.floor(totalLiveDurationSeconds / 3600);
    const minutes = Math.floor((totalLiveDurationSeconds % 3600) / 60);
    const secs = totalLiveDurationSeconds % 60;
    const pad = (n: number) => n.toString().padStart(2, '0');

    const effectiveRate =
      dashboard.slabProgress?.currentCommissionRate ??
      dashboard.currentCommissionRate ??
      agency.commissionRate ??
      10;

    const includesCurrentWeek =
      end.getTime() >= (dashboard.currentCycleStart ? new Date(dashboard.currentCycleStart).getTime() : 0);
    const periodHostEarnings = Math.max(
      periodBreakdown.totalEligibleBeans || 0,
      includesCurrentWeek ? (agency.thisWeekHostEarnings || 0) : 0
    );
    const periodCommission =
      effectiveRate > 0
        ? Math.round(((periodHostEarnings * effectiveRate) / 100) * 100) / 100
        : 0;
    const periodEarningHostNo = periodBreakdown.hosts.filter((h) => h.netEligibleBeans > 0).length;
    const effectiveActiveHosts =
      periodEarningHostNo > 0 ? periodEarningHostNo : dashboard.activeHosts;

    return {
      ...dashboard,
      commissionRate: effectiveRate,
      currentCommissionRate: effectiveRate,
      last7DaysCommission: periodCommission,
      last30DaysCommission: periodCommission,
      totalEarnings: periodHostEarnings,
      hostEarnings: periodHostEarnings,
      totalHostEarnings: periodHostEarnings,
      myCommission: periodCommission,
      last7DaysEarnings: periodHostEarnings,
      last30DaysEarnings: periodHostEarnings,
      earningHostNo: periodEarningHostNo,
      activeHosts: effectiveActiveHosts,
      totalHosts: dashboard.totalHosts,
      inviteAgencyEarning: 0,
      inviteAgencyWithEarning: 0,
      inviteCommission: 0,
      totalLiveDurationSeconds,
      totalLiveDuration: `${pad(hours)}:${pad(minutes)}:${pad(secs)}`,
      range,
      startDate: start_date,
      endDate: end_date,
      slabProgress: dashboard.slabProgress,
    };
  } /*

    return {
      ...dashboard,
      commissionRate: period.commissionRate,
      last7DaysCommission: period.last7DaysCommission,
      last30DaysCommission: period.last7DaysCommission,
      totalEarnings: period.last7DaysEarnings,
      hostEarnings: period.last7DaysEarnings,
      myCommission: period.myCommission,
      last7DaysEarnings: period.last7DaysEarnings,
      last30DaysEarnings: period.last7DaysEarnings,
      earningHostNo: period.earningHostNo,
      activeHosts: dashboard.activeHosts,
      inviteAgencyEarning: 0,
      inviteAgencyWithEarning: 0,
      inviteCommission: 0,
      totalLiveDurationSeconds,
      totalLiveDuration: `${pad(hours)}:${pad(minutes)}:${pad(secs)}`,
      slabProgress: period.slabProgress,
    };
  }

  */ public async getAgencyDashboard(userId: string) {
    let agency = await Agency.findOne({
      creatorId: userId,
      status: { $ne: 'rejected' },
    }).sort({ createdAt: -1 });
    if (!agency) {
      const hostMembership = await AgencyHost.findOne({
        userId,
        status: { $in: ['ACCEPTED', 'approved'] }
      });
      if (hostMembership) {
        const candidate = await Agency.findById(hostMembership.agencyId);
        if (candidate && candidate.status !== 'rejected') {
          agency = candidate;
        }
      }
    }
    if (!agency) throw new Error('Agency not found for this user');
    return this.agencyCommissionService.getDashboardStats(agency._id.toString(), userId);
  }

  private async buildBecomeHostResult(host: any, agencyId: mongoose.Types.ObjectId) {
    const agency = await Agency.findById(agencyId).select('name');
    const populated = await host.populate('userId');
    const mapped = this.mapHostResponse(populated);
    return {
      ...mapped,
      isBecomeHost: true,
      becomeHostMessage: agency
        ? `You have successfully joined ${agency.name} as a host.`
        : 'You have successfully joined as an agency host.',
    };
  }

  private async acceptUserAsHost(userId: string, agencyId: mongoose.Types.ObjectId) {
    // Rule 8: Check if user is already a host in another agency
    const otherHost = await AgencyHost.findOne({
      userId: new mongoose.Types.ObjectId(userId),
      agencyId: { $ne: agencyId },
      status: { $in: ['ACCEPTED', 'approved'] },
    });
    if (otherHost) {
      throw new Error('You are already an active host in another agency.');
    }

    // Rule 8: Check if user is the owner of another agency
    const ownedAgency = await Agency.findOne({
      creatorId: new mongoose.Types.ObjectId(userId),
      status: { $in: ['pending', 'approved'] },
    });
    if (ownedAgency && ownedAgency._id.toString() !== agencyId.toString()) {
      throw new Error('Agency owners cannot join another agency as a host.');
    }

    const existing = await AgencyHost.findOne({ agencyId, userId });

    if (existing && existing.status === 'ACCEPTED') {
      throw new Error('You are already a host in this agency');
    }

    if (existing) {
      existing.status = 'ACCEPTED';
      existing.requestedBy = 'USER';
      await existing.save();
      return this.buildBecomeHostResult(existing, agencyId);
    }

    const host = await AgencyHost.create({
      agencyId,
      userId: new mongoose.Types.ObjectId(userId),
      status: 'ACCEPTED',
      requestedBy: 'USER',
    });

    return this.buildBecomeHostResult(host, agencyId);
  }

  private mapHostResponse(host: any, chatId?: string, agency?: any, message?: any): IAgencyHostDetail {
    return {
      id: host._id,
      agencyId: host.agencyId,
      status: host.status,
      requestedBy: host.requestedBy,
      messageId: host.messageId?.toString(),
      chatId,
      isOpened: host.isOpened ?? false,
      isVerified: host.isVerified ?? false,
      openedAt: host.openedAt,
      verifiedAt: host.verifiedAt,
      agency,
      message,
      createdAt: host.createdAt,
      user: host.userId ? {
        id: host.userId._id,
        userId: host.userId.userId,
        name: host.userId.name,
        profileImage: host.userId.profileImage,
        email: host.userId.email,
        mobile: host.userId.mobile,
        countryId: host.userId.countryId,
        isPremium: host.userId.isPremium,
      } : null
    };
  }

  private async mapHostResponseWithUser(host: any, chatId?: string, agency?: any, message?: any): Promise<IAgencyHostDetail> {
    const base = this.mapHostResponse(host, chatId, agency, message);

    if (!host.userId) {
      return base;
    }

    const user = host.userId;
    const richCoins = user.wealthCoins !== undefined ? user.wealthCoins : (user.coins || 0);
    const charmCoins = user.charmCoins || 0;
    const richLevelInfo = await this.levelService.getLevelInfoForCoins(richCoins, 'rich');
    const charmLevelInfo = await this.levelService.getLevelInfoForCoins(charmCoins, 'charm');

    base.user = {
      id: user._id,
      userId: user.userId,
      name: user.name,
      profileImage: user.profileImage,
      email: user.email,
      mobile: user.mobile,
      countryId: user.countryId,
      isPremium: user.isPremium,
      levelInfo: richLevelInfo,
      richLevelInfo,
      charmLevelInfo,
    };

    return base;
  }

  public async createAgency(userId: string, data: {
    name: string;
    countryId: string;
    mobile: string;
    email?: string;
    description?: string;
  }) {
    const userObjectId = new mongoose.Types.ObjectId(userId);
    const trimmedMobile = data.mobile?.trim() || '';

    // Rule 8: A user who is already a host in an active (non-rejected) agency cannot create an agency
    const existingHosts = await AgencyHost.find({
      userId: userObjectId,
      status: { $in: ['ACCEPTED', 'approved'] },
    }).select('agencyId');
    if (existingHosts.length > 0) {
      const activeAgencyExists = await Agency.exists({
        _id: { $in: existingHosts.map((h) => h.agencyId) },
        status: { $in: ['pending', 'approved'] },
      });
      if (activeAgencyExists) {
        throw new Error('You are already a host in an agency. You cannot create an agency.');
      }
    }

    // Rule 8: A user cannot own more than one active/pending agency (rejected agencies allow re-creation)
    const existingUserAgency = await Agency.findOne({
      creatorId: userObjectId,
      status: { $in: ['pending', 'approved'] },
    });
    if (existingUserAgency) {
      throw new Error('You already have an existing agency registered.');
    }

    // Only conflict with active/pending agencies on mobile; rejected agencies never block re-creation
    const existingMobileAgency = await Agency.findOne({
      mobile: trimmedMobile,
      status: { $in: ['pending', 'approved'] },
    });
    if (existingMobileAgency) {
      throw new Error('Agency with this mobile already exists.');
    }

    let agencyCode = `AG${Math.floor(100000 + Math.random() * 900000)}`;
    for (let i = 0; i < 5; i++) {
      const exists = await Agency.findOne({ agencyCode }).select('_id').lean();
      if (!exists) break;
      agencyCode = `AG${Math.floor(100000 + Math.random() * 900000)}`;
    }

    const agency = await Agency.create({
      name: data.name.trim(),
      countryId: new mongoose.Types.ObjectId(data.countryId),
      mobile: trimmedMobile,
      email: data.email?.trim() || '',
      description: data.description?.trim() || '',
      creatorId: userObjectId,
      agencyCode,
      status: 'approved',
      isVerified: true,
    });

    // Automatically add owner as accepted Self-Host so Agency Data works immediately
    await AgencyHost.findOneAndUpdate(
      { agencyId: agency._id, userId: userObjectId },
      {
        agencyId: agency._id,
        userId: userObjectId,
        status: 'ACCEPTED',
        requestedBy: 'AGENCY',
        isOpened: true,
        isVerified: true,
        verifiedAt: new Date(),
      },
      { upsert: true, new: true }
    );

    AppLogger.info(`Created and auto-approved agency ${agency._id} (${agencyCode}) for user ${userId}`);

    return {
      agencyId: agency._id,
      agency,
      status: agency.status,
      isVerified: true,
      message: 'Agency created and approved successfully',
    };
  }

  public async verifyAgency(agencyId: string, otp: string) {
    const agency = await Agency.findById(agencyId);
    if (!agency) {
      throw new Error('Agency not found');
    }
    if (agency.status === 'rejected') {
      throw new Error('This agency has been rejected');
    }
    if (agency.isVerified && agency.status === 'approved') {
      return agency;
    }

    if (!agency.otp || agency.otp !== otp || !agency.otpExpires || agency.otpExpires <= new Date()) {
      throw new Error('Invalid or expired OTP');
    }

    agency.isVerified = true;
    agency.status = 'approved';
    agency.otp = undefined;
    agency.otpExpires = undefined;
    await agency.save();

    return agency;
  }

  public async getAgencies(filter: any = {}) {
    return await Agency.find({ ...filter, isVerified: true, status: 'approved' }).populate('countryId').populate('creatorId', 'name profileImage');
  }

  public async getAgency(
    id: string,
    requesterId?: string,
    filters?: { range?: string; startDate?: string; endDate?: string }
  ) {
    const agency = await Agency.findById(id)
      .populate('countryId')
      .populate({ path: 'creatorId', select: 'name profileImage userId', populate: { path: 'profileImage' } });
    if (!agency) throw new Error('Agency not found');

    const result: any = agency.toObject();

    const creatorId = (agency.creatorId as any)?._id?.toString() || agency.creatorId?.toString();
    const isOwner = !requesterId || (creatorId === requesterId);
    const isHost = requesterId ? await AgencyHost.exists({ agencyId: agency._id, userId: requesterId, status: { $in: ['ACCEPTED', 'approved'] } }) : false;
    if (isOwner || isHost) {
      result.commissionDetails = await this.getCommissionDetails(agency, filters);
      result.commissionRate = result.commissionDetails.currentCommissionRate;
      result.totalEarnings = result.commissionDetails.totalEarnings;
    }

    return result;
  }

  public async getMyAgency(
    userId: string,
    filters?: { range?: string; startDate?: string; endDate?: string }
  ) {
    let agency = await Agency.findOne({
      creatorId: userId,
      status: { $ne: 'rejected' },
    })
      .sort({ createdAt: -1 })
      .populate('countryId')
      .populate({ path: 'creatorId', select: 'name profileImage userId', populate: { path: 'profileImage' } });

    if (!agency) {
      const hostMembership = await AgencyHost.findOne({
        userId,
        status: { $in: ['ACCEPTED', 'approved'] }
      });
      if (hostMembership) {
        const candidate = await Agency.findById(hostMembership.agencyId)
          .populate('countryId')
          .populate({ path: 'creatorId', select: 'name profileImage userId', populate: { path: 'profileImage' } });
        if (candidate && candidate.status !== 'rejected') {
          agency = candidate;
        }
      }
    }

    if (!agency) {
      throw new Error('Agency not found for this user');
    }

    const result: any = agency.toObject();
    result.commissionDetails = await this.getCommissionDetails(agency, filters);
    result.commissionRate = result.commissionDetails.currentCommissionRate;
    result.totalEarnings = result.commissionDetails.totalEarnings;
    return result;
  }

  public async requestToJoinAgency(userId: string, agencyId: string) {
    const existing = await AgencyHost.findOne({ agencyId, userId });
    if (existing) {
      if (existing.status === 'ACCEPTED') throw new Error('Already a host in this agency');
      existing.status = 'ACCEPTED';
      existing.requestedBy = 'USER';
      await existing.save();
      const popExisting = await existing.populate('userId');
      return this.mapHostResponse(popExisting);
    }

    const request = await AgencyHost.create({
      agencyId: new mongoose.Types.ObjectId(agencyId),
      userId: new mongoose.Types.ObjectId(userId),
      status: 'ACCEPTED',
      requestedBy: 'USER'
    });
    const populated = await request.populate('userId');
    return this.mapHostResponse(populated);
  }

  public async handleJoinRequest(agencyId: string, adminUserId: string, requestId: string, status: 'ACCEPTED' | 'REJECTED') {
    const agency = await Agency.findById(agencyId);
    if (!agency || agency.creatorId.toString() !== adminUserId) {
      throw new Error('Unauthorized or agency not found');
    }

    const request = await AgencyHost.findById(requestId);
    if (!request || request.agencyId.toString() !== agencyId) {
      throw new Error('Request not found');
    }

    request.status = status;
    await request.save();
    const populated = await request.populate('userId');
    return this.mapHostResponse(populated);
  }

  public async addHostToAgency(agencyId: string, adminUserId: string, targetUserId: string, verificationCode: string) {
    let agency = mongoose.Types.ObjectId.isValid(agencyId) ? await Agency.findById(agencyId) : null;
    if (!agency) {
      agency = await Agency.findOne({
        creatorId: adminUserId,
        status: { $ne: 'rejected' },
      }).sort({ createdAt: -1 });
    }
    if (!agency) {
      throw new Error('Agency not found');
    }
    const agencyCreatorId = (agency.creatorId as any)?._id?.toString() || agency.creatorId?.toString();
    if (agencyCreatorId !== adminUserId) {
      const isManager = await AgencyHost.exists({ agencyId: agency._id, userId: adminUserId, status: { $in: ['ACCEPTED', 'approved'] } });
      if (!isManager) {
        throw new Error('Unauthorized or agency not found');
      }
    }

    const numericUserId = Number(targetUserId);
    if (Number.isNaN(numericUserId)) {
      throw new Error('targetUserId must be a valid numeric user ID');
    }

    const targetUser = await User.findOne({ userId: numericUserId });
    if (!targetUser) {
      throw new Error('User not found');
    }
    const trimmedCode = (verificationCode || '').trim();
    if (!targetUser.hostVerificationCode) {
      targetUser.hostVerificationCode = trimmedCode || Math.random().toString(36).substring(2, 8).toUpperCase();
      await User.updateOne({ _id: targetUser._id }, { $set: { hostVerificationCode: targetUser.hostVerificationCode } });
    } else if (trimmedCode && targetUser.hostVerificationCode.trim().toUpperCase() !== trimmedCode.toUpperCase()) {
      throw new Error('Invalid host verification code');
    }

    const existing = await AgencyHost.findOne({ agencyId: agency._id, userId: targetUser._id });
    if (existing && existing.status === 'ACCEPTED') {
      throw new Error('User is already a host in this agency');
    }

    // Rule 8: Check if target user is an agency owner of another agency
    const targetOwnedAgency = await Agency.findOne({
      creatorId: targetUser._id,
      status: { $in: ['pending', 'approved'] },
    });
    if (targetOwnedAgency && targetOwnedAgency._id.toString() !== agency._id.toString()) {
      throw new Error('This user owns an agency and cannot be added as a host.');
    }

    // Rule 8: Check if target user is already a host in another agency
    const otherAgencyHost = await AgencyHost.findOne({
      userId: targetUser._id,
      agencyId: { $ne: agency._id },
      status: { $in: ['ACCEPTED', 'approved'] },
    });
    if (otherAgencyHost) {
      throw new Error('This user is already an active host in another agency.');
    }

    if (existing && existing.status === 'PENDING' && existing.requestedBy === 'AGENCY') {
      throw new Error('Host invite already pending for this user');
    }

    const chat = await this.chatService.getOrCreateSingleChat(adminUserId, targetUser._id.toString());
    if (!chat) {
      throw new Error('Failed to create chat with user');
    }
    const chatId = chat._id.toString();

    let hostRequest;
    if (existing) {
      existing.status = 'PENDING';
      existing.requestedBy = 'AGENCY';
      existing.messageId = undefined;
      existing.isOpened = false;
      existing.isVerified = false;
      existing.openedAt = undefined;
      existing.verifiedAt = undefined;
      await existing.save();
      hostRequest = existing;
    } else {
      hostRequest = await AgencyHost.create({
        agencyId: agency._id,
        userId: targetUser._id,
        status: 'PENDING',
        requestedBy: 'AGENCY',
        isOpened: false,
        isVerified: false,
      });
    }

    const inviteText = `${agency.name} has invited you to become a host. Please accept or reject this request.`;
    const message = await this.chatMessageService.createAgencyHostInviteMessage(
      adminUserId,
      chatId,
      {
        text: inviteText,
        agencyHostRequestId: hostRequest._id.toString(),
        agencyId: agency._id.toString(),
        agencyName: agency.name,
      }
    );

    hostRequest.messageId = message!._id;
    await hostRequest.save();

    const adminConfirmText = `Host invitation sent to ${targetUser.name || 'User'} (ID: ${targetUser.userId}). Waiting for their response.`;
    await this.chatMessageService.createSystemChatMessage(adminUserId, chatId, adminConfirmText);

    try {
      const io = Container.get('socket') as { to: (room: string) => { emit: (event: string, payload: unknown) => void } };
      io.to(`user_${targetUser._id.toString()}`).emit('chat_created', chat);
      io.to(`user_${adminUserId}`).emit('chat_created', chat);
    } catch {
      // Socket server not available
    }

    const populated = await hostRequest.populate('userId');
    return {
      ...this.mapHostResponse(populated, chatId),
      message,
      adminMessage: adminConfirmText,
    };
  }

  public async respondToHostInvite(userId: string, requestId: string, status: 'ACCEPTED' | 'REJECTED') {
    const request = await AgencyHost.findById(requestId);
    if (!request) {
      throw new Error('Host invite not found');
    }

    if (request.userId.toString() !== userId) {
      throw new Error('Unauthorized to respond to this invite');
    }

    if (request.requestedBy !== 'AGENCY') {
      throw new Error('This request cannot be responded from chat');
    }

    if (request.status !== 'PENDING') {
      throw new Error('Host invite already responded');
    }

    if (status === 'ACCEPTED') {
      // Rule 8: Check if user is an agency owner of another agency
      const userOwnedAgency = await Agency.findOne({
        creatorId: new mongoose.Types.ObjectId(userId),
        status: { $in: ['pending', 'approved'] },
      });
      if (userOwnedAgency && userOwnedAgency._id.toString() !== request.agencyId.toString()) {
        throw new Error('Agency owners cannot join another agency as a host.');
      }

      // Rule 8: Check if user is already a host in another agency
      const activeHost = await AgencyHost.findOne({
        userId: new mongoose.Types.ObjectId(userId),
        agencyId: { $ne: request.agencyId },
        status: { $in: ['ACCEPTED', 'approved'] },
      });
      if (activeHost) {
        throw new Error('You are already an active host in another agency.');
      }
    }

    const agency = await Agency.findById(request.agencyId).select('name');
    const agencyName = agency?.name || 'Agency';

    const inviteMessage = await this.chatMessageService.findAgencyHostInviteMessage(
      requestId,
      request.messageId?.toString()
    );

    if (!inviteMessage) {
      throw new Error('Host invite message not found in chat');
    }

    if (!request.messageId) {
      request.messageId = inviteMessage._id as mongoose.Types.ObjectId;
    }

    const responseText = status === 'ACCEPTED'
      ? `You accepted the host invitation from ${agencyName}.`
      : `You rejected the host invitation from ${agencyName}.`;

    const messageResult = await this.chatMessageService.updateAgencyHostInviteStatus(
      inviteMessage._id.toString(),
      status,
      responseText,
      userId
    );

    request.status = status;
    if (status === 'REJECTED') {
      request.messageId = undefined;
    }
    await request.save();

    const populated = await request.populate('userId');
    const mapped = this.mapHostResponse(populated);

    return {
      ...mapped,
      type: 'agency_host_invite',
      inviteStatus: status,
      flag: status === 'ACCEPTED' ? 'accept' : 'reject',
      messageAction: messageResult.action,
      messageId: inviteMessage._id.toString(),
      chatId: inviteMessage.chatId.toString(),
      message: messageResult.action === 'updated' ? messageResult.message : null,
    };
  }

  private async syncHostInviteFlags(
    request: InstanceType<typeof AgencyHost>,
    flags: { isOpened?: boolean; isVerified?: boolean }
  ) {
    if (flags.isOpened && !request.isOpened) {
      request.isOpened = true;
      request.openedAt = new Date();
    }

    if (flags.isVerified && !request.isVerified) {
      request.isVerified = true;
      request.verifiedAt = new Date();
    }

    await request.save();

    if (request.messageId) {
      await this.chatMessageService.syncAgencyHostInviteFlags(request.messageId.toString(), flags);
    }
  }

  public async deleteHostInvite(actorUserId: string, requestId: string) {
    const request = await AgencyHost.findById(requestId);
    if (!request) {
      throw new Error('Host invite not found');
    }

    if (request.requestedBy !== 'AGENCY') {
      throw new Error('Invalid host invite type');
    }

    if (request.status !== 'PENDING') {
      throw new Error('Only pending host invites can be deleted');
    }

    const agency = await Agency.findById(request.agencyId);
    if (!agency) {
      throw new Error('Agency not found');
    }

    const isInvitedUser = request.userId.toString() === actorUserId;
    const isAgencyAdmin = agency.creatorId.toString() === actorUserId;

    if (!isInvitedUser && !isAgencyAdmin) {
      throw new Error('Unauthorized to delete this invite');
    }

    const inviteMessage = await this.chatMessageService.findAgencyHostInviteMessage(
      requestId,
      request.messageId?.toString()
    );

    let messageResult: { action: 'deleted'; messageId: string; chatId: string } | null = null;
    if (inviteMessage) {
      messageResult = await this.chatMessageService.deleteAgencyHostInviteMessage(
        inviteMessage._id.toString(),
        actorUserId
      );
    }

    await AgencyHost.findByIdAndDelete(requestId);

    return {
      requestId,
      agencyId: request.agencyId.toString(),
      messageAction: messageResult?.action ?? 'none',
      messageId: inviteMessage?._id.toString() ?? null,
      chatId: inviteMessage?.chatId.toString() ?? null,
    };
  }

  public async getPendingHostInvites(userId: string, page: number = 1, limit: number = 10) {
    const skip = (page - 1) * limit;
    const userObjectId = new mongoose.Types.ObjectId(userId);

    const requests = await AgencyHost.find({
      userId: userObjectId,
      status: 'PENDING',
      requestedBy: 'AGENCY',
    })
      .populate('agencyId', 'name description email mobile isVerified status countryId')
      .populate('userId')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit);

    const total = await AgencyHost.countDocuments({
      userId: userObjectId,
      status: 'PENDING',
      requestedBy: 'AGENCY',
    });

    const chatIdMap = new Map<string, string>();
    for (const req of requests) {
      if (req.messageId) {
        const msg = await Message.findById(req.messageId).select('chatId');
        if (msg) chatIdMap.set(req._id.toString(), msg.chatId.toString());
      }
    }

    return {
      data: requests.map((r) => this.mapHostResponse(
        r,
        chatIdMap.get(r._id.toString()),
        r.agencyId,
      )),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  public async getHostInviteDetails(userId: string, requestId: string) {
    const request = await AgencyHost.findById(requestId)
      .populate('agencyId')
      .populate('userId');

    if (!request) {
      throw new Error('Host invite not found');
    }

    const inviteUserId = (request.userId as any)._id?.toString() || request.userId.toString();
    if (inviteUserId !== userId) {
      throw new Error('Unauthorized to view this invite');
    }

    let chatId: string | undefined;
    let message: any = null;

    if (request.messageId) {
      const msg = await Message.findById(request.messageId);
      if (msg) {
        chatId = msg.chatId.toString();
        message = msg;
      }
    }

    return this.mapHostResponse(request, chatId, request.agencyId, message);
  }

  public async markHostInviteOpened(userId: string, requestId: string) {
    const request = await AgencyHost.findById(requestId);
    if (!request) {
      throw new Error('Host invite not found');
    }

    if (request.userId.toString() !== userId) {
      throw new Error('Unauthorized to update this invite');
    }

    if (request.requestedBy !== 'AGENCY') {
      throw new Error('Invalid host invite type');
    }

    await this.syncHostInviteFlags(request, { isOpened: true });

    const populated = await AgencyHost.findById(requestId)
      .populate('agencyId')
      .populate('userId');

    let chatId: string | undefined;
    if (request.messageId) {
      const msg = await Message.findById(request.messageId);
      if (msg) chatId = msg.chatId.toString();
    }

    return this.mapHostResponse(populated!, chatId, populated!.agencyId);
  }

  public async markHostInviteVerified(userId: string, requestId: string) {
    const request = await AgencyHost.findById(requestId);
    if (!request) {
      throw new Error('Host invite not found');
    }

    if (request.userId.toString() !== userId) {
      throw new Error('Unauthorized to update this invite');
    }

    if (request.requestedBy !== 'AGENCY') {
      throw new Error('Invalid host invite type');
    }

    await this.syncHostInviteFlags(request, { isOpened: true, isVerified: true });

    const populated = await AgencyHost.findById(requestId)
      .populate('agencyId')
      .populate('userId');

    let chatId: string | undefined;
    if (request.messageId) {
      const msg = await Message.findById(request.messageId);
      if (msg) chatId = msg.chatId.toString();
    }

    return this.mapHostResponse(populated!, chatId, populated!.agencyId);
  }

  public async getAgencyHosts(agencyId: string, adminUserId: string, page: number = 1, limit: number = 10) {
    const agency = await Agency.findById(agencyId);
    if (!agency) {
      throw new Error('Agency not found');
    }
    const isOwner = agency.creatorId.toString() === adminUserId;
    const isHost = isOwner ? true : await AgencyHost.exists({ agencyId: agency._id, userId: adminUserId, status: { $in: ['ACCEPTED', 'approved'] } });
    if (!isOwner && !isHost) {
      throw new Error('Unauthorized or agency not found');
    }

    // Rule 5 & 6: Ensure owner is registered as a host in an approved agency
    if (agency.status === 'approved' && agency.creatorId) {
      await AgencyHost.findOneAndUpdate(
        { agencyId: agency._id, userId: agency.creatorId },
        {
          agencyId: agency._id,
          userId: agency.creatorId,
          status: 'ACCEPTED',
          requestedBy: 'AGENCY',
          isOpened: true,
          isVerified: true,
          verifiedAt: new Date(),
        },
        { upsert: true }
      );
    }

    const skip = (page - 1) * limit;
    const hosts = await AgencyHost.find({ agencyId, status: 'ACCEPTED' })
      .populate(this.hostUserPopulate)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit);

    const total = await AgencyHost.countDocuments({ agencyId, status: 'ACCEPTED' });

    return {
      data: await Promise.all(hosts.map((h) => this.mapHostResponseWithUser(h))),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit)
    };
  }

  public async getAgencyPendingRequests(agencyId: string, adminUserId: string, page: number = 1, limit: number = 10) {
    const agency = await Agency.findById(agencyId);
    if (!agency || agency.creatorId.toString() !== adminUserId) {
      throw new Error('Unauthorized or agency not found');
    }
    const skip = (page - 1) * limit;
    const requests = await AgencyHost.find({ agencyId, status: 'PENDING', requestedBy: 'USER' })
      .populate('userId')
      .skip(skip)
      .limit(limit);

    const total = await AgencyHost.countDocuments({ agencyId, status: 'PENDING', requestedBy: 'USER' });

    return {
      data: requests.map(r => this.mapHostResponse(r)),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit)
    };
  }

  public async getUserAgencyRequests(userId: string, page: number = 1, limit: number = 10) {
    const skip = (page - 1) * limit;
    const requests = await AgencyHost.find({ userId })
      .populate('agencyId', 'name description countryId isVerified')
      .populate('userId')
      .skip(skip)
      .limit(limit);

    const total = await AgencyHost.countDocuments({ userId });

    return {
      data: requests.map(r => {
        const mapped = this.mapHostResponse(r);
        (mapped as any).agency = r.agencyId; // Include agency details for user view
        return mapped;
      }),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit)
    };
  }

  public async verifyUserForHost(userId: number, adminUserId: string, agencyId?: string) {
    const targetUser = await User.findOne({ userId })
      .populate('profileImage')
      .populate('countryId');

    if (!targetUser) throw new Error('User not found');
    if (!targetUser.hostVerificationCode) {
      targetUser.hostVerificationCode = Math.random().toString(36).substring(2, 8).toUpperCase();
      await User.updateOne({ _id: targetUser._id }, { $set: { hostVerificationCode: targetUser.hostVerificationCode } });
    }

    const { country, countryId, level, levelInfo, richLevelInfo, charmLevel, charmLevelInfo } =
      await getUserCountryAndLevels(targetUser, this.levelService);

    let agency: any = null;
    let hostStatus = {
      canInvite: true,
      isAlreadyHost: false,
      isPending: false,
      message: 'User can be invited as host',
    };

    let resolvedAgencyId = agencyId;
    if (!resolvedAgencyId) {
      const owned = await Agency.findOne({
        creatorId: adminUserId,
        status: { $ne: 'rejected' },
      }).sort({ createdAt: -1 });
      if (owned) {
        resolvedAgencyId = owned._id.toString();
      } else {
        const joined = await AgencyHost.findOne({ userId: adminUserId, status: { $in: ['ACCEPTED', 'approved'] } });
        if (joined) resolvedAgencyId = joined.agencyId.toString();
      }
    }

    if (resolvedAgencyId) {
      const agencyQuery = mongoose.Types.ObjectId.isValid(resolvedAgencyId)
        ? { _id: resolvedAgencyId }
        : { creatorId: resolvedAgencyId, status: { $ne: 'rejected' } };
      const agencyDoc = await Agency.findOne(agencyQuery)
        .populate('countryId')
        .populate({ path: 'creatorId', select: 'name profileImage userId', populate: { path: 'profileImage' } });

      if (!agencyDoc) {
        throw new Error('Unauthorized or agency not found');
      }

      const agencyCreatorId = (agencyDoc.creatorId as any)._id?.toString() || agencyDoc.creatorId.toString();
      const isOwner = agencyCreatorId === adminUserId;
      const isHost = isOwner ? true : await AgencyHost.exists({ agencyId: agencyDoc._id, userId: adminUserId, status: { $in: ['ACCEPTED', 'approved'] } });
      if (!isOwner && !isHost) {
        throw new Error('Unauthorized or agency not found');
      }

      agency = agencyDoc;

      const existing = await AgencyHost.findOne({ agencyId: agencyDoc._id, userId: targetUser._id });
      if (existing?.status === 'ACCEPTED') {
        hostStatus = {
          canInvite: false,
          isAlreadyHost: true,
          isPending: false,
          message: 'User is already a host in this agency',
        };
      } else if (existing?.status === 'PENDING' && existing.requestedBy === 'AGENCY') {
        hostStatus = {
          canInvite: false,
          isAlreadyHost: false,
          isPending: true,
          message: 'Host invite already pending for this user',
        };
      }
    }

    return {
      id: targetUser._id,
      userId: targetUser.userId,
      name: targetUser.name,
      profileImage: toPlainObject(targetUser.profileImage),
      email: targetUser.email,
      mobile: targetUser.mobile,
      countryId,
      country,
      isPremium: targetUser.isPremium,
      hostVerificationCode: targetUser.hostVerificationCode,
      level,
      levelInfo,
      richLevelInfo,
      charmLevelInfo,
      charmLevel,
      agency: agency ? toPlainObject(agency) : null,
      hostStatus,
    };
  }

  public async getHostAddHistory(agencyId: string, adminUserId: string, page: number = 1, limit: number = 10) {
    const agency = await Agency.findById(agencyId);
    if (!agency) {
      throw new Error('Agency not found');
    }
    const isOwner = agency.creatorId.toString() === adminUserId;
    const isHost = isOwner ? true : await AgencyHost.exists({ agencyId: agency._id, userId: adminUserId, status: { $in: ['ACCEPTED', 'approved'] } });
    if (!isOwner && !isHost) {
      throw new Error('Unauthorized or agency not found');
    }

    const skip = (page - 1) * limit;
    const history = await AgencyHost.find({ agencyId, requestedBy: 'AGENCY' })
      .populate(this.hostUserPopulate)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit);

    const total = await AgencyHost.countDocuments({ agencyId, requestedBy: 'AGENCY' });

    return {
      data: await Promise.all(history.map((h) => this.mapHostResponseWithUser(h))),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  public async userJoinAgency(currentUserId: string, agentId: string) {
    const agency = await this.findAgencyByIdentifier(agentId);
    if (!agency) {
      throw new Error('Agency not found');
    }

    return this.acceptUserAsHost(currentUserId, agency._id);
  }

  public async verifyAgencyUserId(numericUserId: number) {
    const user = await User.findOne({ userId: numericUserId }).populate('profileImage');
    if (!user) {
      throw new Error('User not found');
    }

    const agency = await Agency.findOne({
      creatorId: user._id,
      status: { $ne: 'rejected' },
    })
      .sort({ createdAt: -1 })
      .populate('countryId')
      .populate('creatorId', 'name profileImage userId');

    const userInfo = {
      id: user._id,
      userId: user.userId,
      name: user.name,
      profileImage: user.profileImage,
    };

    if (!agency) {
      return {
        hasAgency: false,
        user: userInfo,
        agency: null,
      };
    }

    return {
      hasAgency: true,
      user: userInfo,
      agency,
      isVerified: agency.isVerified,
      isApproved: agency.status === 'approved',
    };
  }

  public async joinAgencyByUserId(currentUserId: string, agencyUserId: number) {
    const owner = await User.findOne({ userId: agencyUserId });
    if (!owner) {
      throw new Error('Agency user not found');
    }

    const agency = await Agency.findOne({
      creatorId: owner._id,
      status: { $ne: 'rejected' },
    }).sort({ createdAt: -1 });
    if (!agency) {
      throw new Error('No agency found for this user');
    }

    if (!agency.isVerified || agency.status !== 'approved') {
      throw new Error('Agency is not verified or approved yet');
    }

    return this.acceptUserAsHost(currentUserId, agency._id);
  }
}

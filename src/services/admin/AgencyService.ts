import { Service, Inject } from 'typedi';
import mongoose from 'mongoose';
import Agency from '../../models/Agency';
import AgencyHost from '../../models/AgencyHost';
import HostVerifiedEarning from '../../models/HostVerifiedEarning';
import Country from '../../models/Country';
import User from '../../models/User';
import { UserService } from './UserService';
import { AdminAgencyCommissionService } from './AgencyCommissionService';
import { AgencyCommissionService } from '../app/AgencyCommissionService';
import { FirebasePushService } from '../common/FirebasePushService';

@Service()
export class AgencyService {
  constructor(
    @Inject() private userService: UserService,
    @Inject() private commissionService: AdminAgencyCommissionService,
    @Inject() private appCommissionService: AgencyCommissionService,
    @Inject() private firebasePushService: FirebasePushService,
  ) { }

  private async generateAgencyCode(): Promise<string> {
    for (let i = 0; i < 10; i++) {
      const code = `AG${Math.floor(100000 + Math.random() * 900000)}`;
      const exists = await Agency.findOne({ agencyCode: code }).select('_id').lean();
      if (!exists) return code;
    }
    return `AG${Date.now().toString().slice(-8)}`;
  }

  private populateAgency(query: any) {
    return query
      .populate('countryId', 'name code flag')
      .populate('creatorId', 'name email profileImage userId mobile coins beans')
      .populate('bdId', 'name email profileImage userId mobile')
      .populate('logo');
  }

  private async enrichAgencyWithPerformance(
    agency: any,
    counts: { total: number; pending: number; active: number; suspended: number }
  ) {
    const plain = agency.toObject ? agency.toObject() : agency;

    const cycleStart = plain.currentCycleStart || this.appCommissionService.getCycleStart();
    const cycleEnd = plain.currentCycleStart
      ? this.appCommissionService.getCycleEnd(plain.currentCycleStart)
      : this.appCommissionService.getCycleEnd();

    let liveEligibleBeans = plain.thisWeekHostEarnings || 0;
    try {
      const weeklyEarning = await this.appCommissionService.calculateAgencyWeeklyEarnings(
        plain._id.toString(),
        cycleStart,
        cycleEnd
      );
      liveEligibleBeans = Math.max(liveEligibleBeans, weeklyEarning.totalEligibleBeans);
    } catch (_) {}

    const slabProgress = await this.appCommissionService.getSlabProgress(liveEligibleBeans, plain);
    const resolvedRate = slabProgress.currentCommissionRate;
    const estimatedCommission =
      resolvedRate > 0 ? Math.round(((liveEligibleBeans * resolvedRate) / 100) * 100) / 100 : 0;

    const lifetimeEarnings = plain.totalEarnings || 0;
    const netEarnings = Math.max(0, lifetimeEarnings - (plain.pendingCommission || 0));

    return {
      ...plain,
      commissionRate: resolvedRate,
      baseCommissionRate: plain.commissionRate ?? 0,
      useAgencyCommissionRate: Boolean(plain.useAgencyCommissionRate),
      currentSlabName: slabProgress.currentSlabName,
      slabProgress,
      estimatedCommission,
      hostCount: counts.total,
      hostCounts: counts,
      hostEarnings: liveEligibleBeans,
      thisWeekHostEarnings: liveEligibleBeans,
      lifetimeEarnings,
      netEarnings,
    };
  }

  public async getStats() {
    const [totalAgencies, activeAgencies, totalHosts, earningsAgg] = await Promise.all([
      Agency.countDocuments({}),
      Agency.countDocuments({ status: 'approved' }),
      AgencyHost.countDocuments({ status: { $in: ['ACCEPTED', 'PENDING', 'SUSPENDED'] } }),
      Agency.aggregate([
        { $group: { _id: null, total: { $sum: '$totalEarnings' } } },
      ]),
    ]);

    return {
      totalAgencies,
      activeAgencies,
      totalHosts,
      totalAgencyEarnings: earningsAgg[0]?.total ?? 0,
    };
  }

  public async getAgencies(
    pagination: { page: number; limit: number },
    filters: { status?: string; search?: string }
  ) {
    const { page, limit } = pagination;
    const { status, search } = filters;

    const query: any = {};

    if (status && status !== 'all') {
      query.status = status;
    }

    if (search) {
      const regex = { $regex: search, $options: 'i' };
      const or: any[] = [
        { name: regex },
        { email: regex },
        { mobile: regex },
        { agencyCode: regex },
      ];

      const [matchingCountries, matchingUsers] = await Promise.all([
        Country.find({ name: regex }).select('_id').lean(),
        User.find({
          $or: [
            { name: regex },
            { email: regex },
            { mobile: regex },
            ...(Number.isFinite(Number(search)) ? [{ userId: Number(search) }] : []),
          ],
        })
          .select('_id')
          .lean(),
      ]);

      if (matchingCountries.length) {
        or.push({ countryId: { $in: matchingCountries.map((c) => c._id) } });
      }
      if (matchingUsers.length) {
        const userIds = matchingUsers.map((u) => u._id);
        or.push({ creatorId: { $in: userIds } }, { bdId: { $in: userIds } });
      }

      query.$or = or;
    }

    const total = await Agency.countDocuments(query);
    const agencies = await this.populateAgency(
      Agency.find(query).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit)
    );

    const agencyIds = agencies.map((a: any) => a._id);
    const hostCounts = await AgencyHost.aggregate([
      { $match: { agencyId: { $in: agencyIds } } },
      {
        $group: {
          _id: '$agencyId',
          total: { $sum: 1 },
          pending: { $sum: { $cond: [{ $eq: ['$status', 'PENDING'] }, 1, 0] } },
          active: { $sum: { $cond: [{ $eq: ['$status', 'ACCEPTED'] }, 1, 0] } },
          suspended: { $sum: { $cond: [{ $eq: ['$status', 'SUSPENDED'] }, 1, 0] } },
        },
      },
    ]);

    const hostCountMap = new Map(hostCounts.map((h) => [h._id.toString(), h]));

    const enriched = await Promise.all(
      agencies.map((agency: any) => {
        const plainId = (agency._id || agency.id).toString();
        const counts = hostCountMap.get(plainId) || {
          total: 0,
          pending: 0,
          active: 0,
          suspended: 0,
        };
        return this.enrichAgencyWithPerformance(agency, {
          total: counts.total,
          pending: counts.pending,
          active: counts.active,
          suspended: counts.suspended,
        });
      })
    );

    return {
      agencies: enriched,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit) || 1,
      },
    };
  }

  public async getAgencyDetails(agencyId: string) {
    const agency = await this.populateAgency(Agency.findById(agencyId));

    if (!agency) {
      throw new Error('Agency not found');
    }

    const hostCounts = await AgencyHost.aggregate([
      { $match: { agencyId: new mongoose.Types.ObjectId(agencyId) } },
      {
        $group: {
          _id: null,
          total: { $sum: 1 },
          pending: { $sum: { $cond: [{ $eq: ['$status', 'PENDING'] }, 1, 0] } },
          active: { $sum: { $cond: [{ $eq: ['$status', 'ACCEPTED'] }, 1, 0] } },
          suspended: { $sum: { $cond: [{ $eq: ['$status', 'SUSPENDED'] }, 1, 0] } },
        },
      },
    ]);

    const counts = hostCounts[0] || { total: 0, pending: 0, active: 0, suspended: 0 };
    return this.enrichAgencyWithPerformance(agency, {
      total: counts.total,
      pending: counts.pending,
      active: counts.active,
      suspended: counts.suspended,
    });
  }

  public async createAgency(data: {
    creatorId: string;
    bdId?: string;
    name: string;
    email?: string;
    mobile: string;
    commissionRate?: number;
    useAgencyCommissionRate?: boolean;
    countryId: string;
    description?: string;
    logoId?: string;
  }) {
    if (!data.creatorId || !data.name || !data.mobile || !data.countryId) {
      throw new Error('creatorId, name, mobile, and countryId are required');
    }

    const creator = await User.findById(data.creatorId);
    if (!creator) throw new Error('Selected user not found');

    const existingAgency = await Agency.findOne({
      creatorId: data.creatorId,
      status: { $in: ['pending', 'approved'] },
    });
    if (existingAgency) {
      throw new Error('This user already has an active agency');
    }

    const country = await Country.findById(data.countryId);
    if (!country) throw new Error('Country not found');

    if (data.bdId) {
      const bd = await User.findById(data.bdId);
      if (!bd) throw new Error('Selected BD user not found');
      if (data.bdId === data.creatorId) {
        throw new Error('BD cannot be the same as the agency owner');
      }
    }

    const useCustomRate = data.useAgencyCommissionRate === true;
    const commissionRate = Number(data.commissionRate ?? 0);
    if (Number.isNaN(commissionRate) || commissionRate < 0) {
      throw new Error('Commission rate must be at least 0%');
    }

    const agencyCode = await this.generateAgencyCode();

    const agency = await Agency.create({
      name: data.name.trim(),
      email: data.email?.trim() || '',
      mobile: data.mobile.trim(),
      countryId: data.countryId,
      description: data.description?.trim() || '',
      creatorId: data.creatorId,
      bdId: data.bdId || undefined,
      logo: data.logoId || undefined,
      agencyCode,
      commissionRate,
      useAgencyCommissionRate: useCustomRate,
      status: 'approved',
      isVerified: true,
    });

    await AgencyHost.findOneAndUpdate(
      { agencyId: agency._id, userId: data.creatorId },
      {
        agencyId: agency._id,
        userId: data.creatorId,
        status: 'ACCEPTED',
        requestedBy: 'AGENCY',
        isOpened: true,
        isVerified: true,
        verifiedAt: new Date(),
      },
      { upsert: true, new: true }
    );

    return this.getAgencyDetails(agency._id.toString());
  }

  public async updateAgency(
    agencyId: string,
    data: {
      name?: string;
      email?: string;
      mobile?: string;
      commissionRate?: number;
      useAgencyCommissionRate?: boolean;
      countryId?: string;
      description?: string;
      logoId?: string;
    }
  ) {
    const agency = await Agency.findById(agencyId);
    if (!agency) throw new Error('Agency not found');

    if (data.name != null) agency.name = data.name.trim();
    if (data.email != null) agency.email = data.email.trim();
    if (data.mobile != null) agency.mobile = data.mobile.trim();
    if (data.description != null) agency.description = data.description.trim();

    if (data.countryId != null) {
      const country = await Country.findById(data.countryId);
      if (!country) throw new Error('Country not found');
      agency.countryId = new mongoose.Types.ObjectId(data.countryId);
    }

    if (data.useAgencyCommissionRate != null) {
      agency.useAgencyCommissionRate = Boolean(data.useAgencyCommissionRate);
    }

    if (data.commissionRate != null) {
      const commissionRate = Number(data.commissionRate);
      if (Number.isNaN(commissionRate) || commissionRate < 0) {
        throw new Error('Commission rate must be at least 0%');
      }
      agency.commissionRate = commissionRate;
      if (data.useAgencyCommissionRate == null) {
        agency.useAgencyCommissionRate = true;
      }
    }

    if (data.logoId) {
      agency.logo = new mongoose.Types.ObjectId(data.logoId);
    }

    await agency.save();
    return this.getAgencyDetails(agencyId);
  }

  public async updateAgencyStatus(agencyId: string, status: 'approved' | 'rejected') {
    const agency = await Agency.findById(agencyId);
    if (!agency) {
      throw new Error('Agency not found');
    }

    if (status === 'approved') {
      const otherActiveAgency = await Agency.findOne({
        creatorId: agency.creatorId,
        _id: { $ne: agency._id },
        status: { $in: ['pending', 'approved'] },
      });
      if (otherActiveAgency) {
        throw new Error('This user already owns another active agency');
      }

      agency.status = 'approved';
      agency.isVerified = true;
      if (!agency.agencyCode) {
        agency.agencyCode = await this.generateAgencyCode();
      }

      // Rule 5: Automatically add Agency Owner as an accepted Self-Host in the agency
      if (agency.creatorId) {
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
          { upsert: true, new: true }
        );
      }
    } else {
      agency.status = 'rejected';
      agency.isVerified = false;
      // Detach active/pending host links of the rejected agency so owner/hosts are not stuck
      await AgencyHost.updateMany(
        {
          agencyId: agency._id,
          status: { $in: ['ACCEPTED', 'PENDING', 'approved'] },
        },
        {
          $set: {
            status: 'REJECTED',
            isVerified: false,
          },
        }
      );
    }
    await agency.save();

    return this.getAgencyDetails(agencyId);
  }

  public async getAgencyHosts(
    agencyId: string,
    pagination: { page: number; limit: number },
    statusFilter: string = 'all'
  ) {
    const agency = await Agency.findById(agencyId).select('_id');
    if (!agency) throw new Error('Agency not found');

    const query: any = { agencyId };
    const statusMap: Record<string, string> = {
      pending: 'PENDING',
      active: 'ACCEPTED',
      suspended: 'SUSPENDED',
      rejected: 'REJECTED',
    };

    if (statusFilter && statusFilter !== 'all') {
      const mapped = statusMap[statusFilter.toLowerCase()];
      if (!mapped) throw new Error('Invalid host status filter');
      query.status = mapped;
    }

    const { page, limit } = pagination;
    const total = await AgencyHost.countDocuments(query);
    const hosts = await AgencyHost.find(query)
      .populate('userId', 'name email profileImage userId mobile coins isBlocked')
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit);

    const userIds = hosts.map((h: any) => h.userId?._id).filter(Boolean);
    const earningsAgg = await HostVerifiedEarning.aggregate([
      { $match: { agencyId: new mongoose.Types.ObjectId(agencyId), hostUserId: { $in: userIds }, isValid: true } },
      { $group: { _id: '$hostUserId', totalBeans: { $sum: '$beansAmount' } } },
    ]);
    const earningsMap = new Map(earningsAgg.map((e) => [e._id.toString(), e.totalBeans]));

    const enrichedHosts = hosts.map((h: any) => {
      const plain = h.toObject ? h.toObject() : h;
      const hostIdStr = plain.userId?._id?.toString() || '';
      return {
        ...plain,
        totalEarnings: earningsMap.get(hostIdStr) || 0,
      };
    });

    return {
      hosts: enrichedHosts,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit) || 1,
      },
    };
  }

  public async updateHostStatus(
    agencyId: string,
    hostId: string,
    status: 'ACCEPTED' | 'SUSPENDED' | 'REJECTED' | 'PENDING'
  ) {
    const host = await AgencyHost.findOne({ _id: hostId, agencyId });
    if (!host) throw new Error('Host not found for this agency');

    host.status = status;
    if (status === 'ACCEPTED') {
      host.isVerified = true;
      host.verifiedAt = new Date();
    }
    await host.save();

    return host.populate('userId', 'name email profileImage userId mobile coins isBlocked');
  }

  public async getTransactions(
    agencyId: string,
    page = 1,
    limit = 20,
    filters?: { type?: string; status?: string }
  ) {
    const agency = await Agency.findById(agencyId).select('_id');
    if (!agency) throw new Error('Agency not found');
    return this.commissionService.getCommissionLogs(agencyId, page, limit, filters);
  }

  public async adjustCoins(agencyId: string, amount: number, description?: string) {
    const agency = await Agency.findById(agencyId).select('creatorId name');
    if (!agency) throw new Error('Agency not found');

    // Agency adjustments must always credit/debit BEANS to the agency owner wallet, never normal coins
    const user = await this.userService.adjustUserBeans(
      agency.creatorId.toString(),
      amount,
      description || `Agency beans adjustment for ${agency.name}`
    );

    return {
      agencyId,
      creatorId: agency.creatorId,
      beans: user.beans,
      amount,
    };
  }

  public async sendNotification(
    agencyId: string,
    data: { title: string; message: string; imageUrl?: string }
  ) {
    const agency = await Agency.findById(agencyId)
      .populate('creatorId', 'name userId fcmTokens')
      .select('creatorId name');
    if (!agency) throw new Error('Agency not found');

    const creator: any = agency.creatorId;
    if (!creator?._id) throw new Error('Agency owner not found');

    if (!data.title?.trim() || !data.message?.trim()) {
      throw new Error('Title and message are required');
    }

    const pushData: Record<string, string> = {
      type: 'agency_admin_notification',
      agencyId: agencyId.toString(),
    };
    if (data.imageUrl) pushData.imageUrl = data.imageUrl;

    await this.firebasePushService.notifyUser(creator._id.toString(), {
      title: data.title.trim(),
      body: data.message.trim(),
      data: pushData,
    });

    return {
      agencyId,
      userId: creator._id,
      title: data.title.trim(),
      message: data.message.trim(),
      imageUrl: data.imageUrl || null,
      sent: true,
    };
  }
}

import { Service, Container } from 'typedi';
import mongoose from 'mongoose';
import { Server } from 'socket.io';
import Announcement, {
  ANNOUNCEMENT_AUDIENCE_TYPES,
  type AnnouncementAudienceType,
} from '../../models/Announcement';
import Agency from '../../models/Agency';
import AgencyHost from '../../models/AgencyHost';
import Media from '../../models/Media';
import User from '../../models/User';
import Message from '../../models/Message';
import Chat from '../../models/Chat';
import { ChatService } from '../app/ChatService';
import { FirebasePushService } from '../common/FirebasePushService';
import AppLogger from '../../api/loaders/logger';

@Service()
export class AnnouncementService {
  private chatService = Container.get(ChatService);
  private pushService = Container.get(FirebasePushService);

  private getSocketIo(): Server | null {
    try {
      return Container.get('socket') as Server;
    } catch {
      return null;
    }
  }

  private emitSocketEvent(event: string, room: string, payload: unknown) {
    const io = this.getSocketIo();
    if (!io) return;
    io.to(room).emit(event, payload);
  }

  /** Official sender for announcement chats — official system user. */
  private async resolveSystemSenderId(): Promise<string> {
    const sysUser = await this.chatService.resolveSystemUser();
    return sysUser._id.toString();
  }

  public normalizeAudienceType(raw?: string): AnnouncementAudienceType {
    const value = (raw || 'all').trim().toLowerCase() as AnnouncementAudienceType;
    if ((ANNOUNCEMENT_AUDIENCE_TYPES as readonly string[]).includes(value)) {
      return value;
    }
    throw new Error(`Invalid audienceType '${raw}'`);
  }

  public normalizeAudienceSelection(
    rawAudienceType?: string,
    rawAudienceTypes?: unknown
  ): { audienceType: AnnouncementAudienceType; audienceTypes: AnnouncementAudienceType[] } {
    let parsedList: string[] = [];

    if (Array.isArray(rawAudienceTypes)) {
      parsedList = rawAudienceTypes.map((v) => String(v));
    } else if (typeof rawAudienceTypes === 'string' && rawAudienceTypes.trim()) {
      const trimmed = rawAudienceTypes.trim();
      if (trimmed.startsWith('[')) {
        try {
          const arr = JSON.parse(trimmed);
          if (Array.isArray(arr)) parsedList = arr.map((v) => String(v));
        } catch {
          parsedList = trimmed.split(',');
        }
      } else {
        parsedList = trimmed.split(',');
      }
    } else if (rawAudienceType && rawAudienceType !== 'custom') {
      parsedList = [rawAudienceType];
    }

    const cleaned = Array.from(
      new Set(
        parsedList
          .map((item) => item.trim().toLowerCase())
          .filter(Boolean)
          .map((item) => this.normalizeAudienceType(item))
      )
    ).filter((item) => item !== 'custom');

    if (cleaned.includes('specific_user')) {
      return { audienceType: 'specific_user', audienceTypes: ['specific_user'] };
    }
    if (cleaned.length === 0 || cleaned.includes('all')) {
      return { audienceType: 'all', audienceTypes: ['all'] };
    }
    if (cleaned.length === 1) {
      return { audienceType: cleaned[0], audienceTypes: cleaned };
    }
    return { audienceType: 'custom', audienceTypes: cleaned };
  }

  private async buildAudienceUserQuery(
    audienceTypes: AnnouncementAudienceType[],
    userId?: string
  ): Promise<Record<string, any>> {
    const baseQuery: Record<string, any> = {
      userRole: 'user',
      isBlocked: { $ne: true },
      instantBlock: { $ne: true },
      deviceBan: { $ne: true },
      isDeleted: { $ne: true },
    };

    const selected = new Set(audienceTypes);
    if (selected.has('specific_user')) {
      if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
        throw new Error('userId is required for specific_user audience');
      }
      return {
        _id: new mongoose.Types.ObjectId(userId),
        isDeleted: { $ne: true },
      };
    }

    if (selected.size === 0 || selected.has('all')) {
      return baseQuery;
    }

    const andClauses: Record<string, any>[] = [baseQuery];

    // 1. Verification dimension (AND across dimensions; both checked = no restriction)
    const wantVerified = selected.has('verified');
    const wantUnverified = selected.has('unverified');
    if (wantVerified && !wantUnverified) {
      andClauses.push({
        $or: [{ videoVerificationStatus: 'approved' }, { isVerified: true }],
      });
    } else if (wantUnverified && !wantVerified) {
      andClauses.push({
        videoVerificationStatus: { $ne: 'approved' },
        isVerified: { $ne: true },
      });
    }

    // 2. Gender dimension (AND across dimensions; both checked = no restriction)
    const wantFemale = selected.has('female');
    const wantMale = selected.has('male');
    if (wantFemale && !wantMale) {
      andClauses.push({ gender: { $regex: /^female$/i } });
    } else if (wantMale && !wantFemale) {
      andClauses.push({ gender: { $regex: /^male$/i } });
    }

    // 3. Role / Account Type dimension (OR among selected roles, AND with Verification + Gender)
    const roleClauses: Record<string, any>[] = [];
    if (selected.has('host')) {
      const approvedAgencies = await Agency.find({ status: 'approved' })
        .select('_id')
        .lean();
      const approvedAgencyIds = approvedAgencies.map((a: any) => a._id);
      const hostDocs = await AgencyHost.find({
        agencyId: { $in: approvedAgencyIds },
        status: { $in: ['ACCEPTED', 'approved'] },
      })
        .select('userId')
        .lean();
      const hostUserIds = Array.from(
        new Set(hostDocs.map((h: any) => h.userId).filter(Boolean))
      );
      roleClauses.push({ _id: { $in: hostUserIds } });
    }

    if (selected.has('agency')) {
      const approvedAgencies = await Agency.find({ status: 'approved' })
        .select('creatorId')
        .lean();
      const agencyOwnerIds = Array.from(
        new Set(approvedAgencies.map((a: any) => a.creatorId).filter(Boolean))
      );
      roleClauses.push({ _id: { $in: agencyOwnerIds } });
    }

    if (selected.has('coinseller')) {
      roleClauses.push({
        isCoinseller: true,
        isCoinsellerActive: { $ne: false },
      });
    }

    if (roleClauses.length === 1) {
      andClauses.push(roleClauses[0]);
    } else if (roleClauses.length > 1) {
      andClauses.push({ $or: roleClauses });
    }

    return andClauses.length === 1 ? andClauses[0] : { $and: andClauses };
  }

  public async previewAudienceCount(
    rawAudienceType?: string,
    rawAudienceTypes?: unknown,
    userId?: string
  ) {
    const { audienceType, audienceTypes } = this.normalizeAudienceSelection(
      rawAudienceType,
      rawAudienceTypes
    );
    if (audienceType === 'specific_user' && (!userId || !mongoose.Types.ObjectId.isValid(userId))) {
      return { audienceType, audienceTypes, count: 0 };
    }
    const query = await this.buildAudienceUserQuery(audienceTypes, userId);
    const count = await User.countDocuments(query);
    return { audienceType, audienceTypes, count };
  }

  public async getSummary() {
    const [
      totalAnnouncement,
      active,
      inactive,
      allAudience,
      specificUser,
      targetedAudience,
      imageMedia,
      videoMedia,
      textOnly,
    ] = await Promise.all([
      Announcement.countDocuments({}),
      Announcement.countDocuments({ status: 'active' }),
      Announcement.countDocuments({ status: 'inactive' }),
      Announcement.countDocuments({ audienceType: 'all' }),
      Announcement.countDocuments({ audienceType: 'specific_user' }),
      Announcement.countDocuments({ audienceType: { $nin: ['all', 'specific_user'] } }),
      Announcement.countDocuments({ mediaType: 'image' }),
      Announcement.countDocuments({ mediaType: 'video' }),
      Announcement.countDocuments({ mediaType: 'none' }),
    ]);

    return {
      totalAnnouncement,
      active,
      inactive,
      allAudience,
      specificUser,
      targetedAudience,
      imageMedia,
      videoMedia,
      textOnly,
    };
  }

  public async list(opts: {
    page?: number;
    limit?: number;
    search?: string;
    status?: string;
    audienceType?: string;
  }) {
    const page = opts.page || 1;
    const limit = opts.limit || 10;
    const query: any = {};

    if (opts.status && opts.status !== 'all') {
      query.status = opts.status;
    }

    if (opts.audienceType && opts.audienceType !== 'all_types') {
      const filterVal = this.normalizeAudienceType(opts.audienceType);
      query.$and = query.$and || [];
      query.$and.push({
        $or: [{ audienceType: filterVal }, { audienceTypes: filterVal }],
      });
    }

    if (opts.search?.trim()) {
      const term = opts.search.trim();
      query.$or = [
        { title: { $regex: term, $options: 'i' } },
        { message: { $regex: term, $options: 'i' } },
      ];
    }

    const [items, total, summary] = await Promise.all([
      Announcement.find(query)
        .populate({
          path: 'userId',
          select: 'userId name email profileImage',
          populate: { path: 'profileImage' },
        })
        .populate('mediaId')
        .populate({ path: 'createdBy', select: 'name email userId' })
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit),
      Announcement.countDocuments(query),
      this.getSummary(),
    ]);

    return {
      announcements: items,
      summary,
      pagination: { total, page, limit, totalPages: Math.ceil(total / limit) || 1 },
    };
  }

  /** Normalize external/deep-link redirect URLs so mobile links launch reliably. */
  private normalizeRedirectUrl(raw?: string): string | undefined {
    const trimmed = raw?.trim();
    if (!trimmed) return undefined;
    if (/^(https?:\/\/|filive:\/\/)/i.test(trimmed)) {
      return trimmed;
    }
    return `https://${trimmed}`;
  }

  /** Append userId query parameter onto web redirect URLs per recipient when missing. */
  private appendUserIdToRedirectUrl(rawUrl: string | undefined, userIdentifier?: string | number): string {
    const clean = (rawUrl || '').trim();
    if (!clean || !userIdentifier) return clean;
    if (!/^https?:\/\//i.test(clean)) return clean;
    try {
      const parsed = new URL(clean);
      if (!parsed.searchParams.has('userId') && !parsed.searchParams.has('user_id') && !parsed.searchParams.has('uid')) {
        parsed.searchParams.set('userId', String(userIdentifier));
      }
      return parsed.toString();
    } catch {
      return clean;
    }
  }

  private async deliverToChat(
    announcement: any,
    targetUserIds: string[],
    systemSenderId: string
  ) {
    const mediaIds = announcement.mediaId ? [announcement.mediaId] : [];
    let resolvedMediaUrl = '';
    if (announcement.mediaId) {
      const mediaDoc = await Media.findById(announcement.mediaId).select('url').lean();
      resolvedMediaUrl = mediaDoc?.url || '';
    }
    const normalizedRedirectUrl = this.normalizeRedirectUrl(announcement.redirectUrl) || '';

    const recipientUsers = await User.find({ _id: { $in: targetUserIds } })
      .select('_id userId')
      .lean();
    const numericIdMap = new Map<string, string>(
      recipientUsers.map((u: any) => [
        u._id.toString(),
        u.userId ? String(u.userId) : u._id.toString(),
      ])
    );

    const batchSize = 50;
    for (let i = 0; i < targetUserIds.length; i += batchSize) {
      const batch = targetUserIds.slice(i, i + batchSize);
      await Promise.all(
        batch.map(async (targetUserId) => {
          try {
            if (targetUserId === systemSenderId) return;
            const chat = await this.chatService.getOrCreateSingleChat(systemSenderId, targetUserId);
            if (!chat) return;

            const userSpecificRedirectUrl = this.appendUserIdToRedirectUrl(
              normalizedRedirectUrl,
              numericIdMap.get(targetUserId) || targetUserId
            );

            const metadata = {
              type: 'announcement' as const,
              announcementId: announcement._id.toString(),
              title: announcement.title,
              redirectUrl: userSpecificRedirectUrl,
              buttonText: announcement.buttonText || '',
              mediaType: announcement.mediaType || 'none',
              mediaUrl: resolvedMediaUrl,
            };

            const message = await Message.create({
              chatId: chat._id,
              senderId: new mongoose.Types.ObjectId(systemSenderId),
              type: 'announcement',
              text: announcement.message,
              medias: mediaIds,
              metadata,
              seenBy: [{ userId: new mongoose.Types.ObjectId(systemSenderId), seenAt: new Date() }],
              reactions: [],
            });

            await Chat.findByIdAndUpdate(chat._id, { updatedAt: new Date() });

            const populated = await Message.findById(message._id)
              .populate({
                path: 'senderId',
                select: 'name email profileImage userRole userId',
                populate: { path: 'profileImage' },
              })
              .populate('medias');

            const payload = populated?.toObject ? populated.toObject() : populated;
            this.emitSocketEvent('new_message', `chat_${chat._id}`, payload);
            this.emitSocketEvent('new_message', `user_${targetUserId}`, payload);
          } catch (err: any) {
            AppLogger.warn(
              `[AnnouncementService] chat deliver failed for ${targetUserId}: ${err?.message}`
            );
          }
        })
      );
    }
  }

  public async create(opts: {
    title: string;
    message: string;
    redirectUrl?: string;
    buttonText?: string;
    audienceType?: string;
    audienceTypes?: unknown;
    userId?: string;
    mediaType?: 'image' | 'video' | 'none';
    mediaId?: string;
    createdBy: string;
  }) {
    if (!opts.title?.trim() || !opts.message?.trim()) {
      throw new Error('Title and message are required');
    }

    const { audienceType, audienceTypes } = this.normalizeAudienceSelection(
      opts.audienceType,
      opts.audienceTypes
    );

    if (audienceType === 'specific_user') {
      if (!opts.userId || !mongoose.Types.ObjectId.isValid(opts.userId)) {
        throw new Error('userId is required for specific_user audience');
      }
      const target = await User.findById(opts.userId).select('_id');
      if (!target) throw new Error('Target user not found');
    }

    let mediaType: 'image' | 'video' | 'none' = opts.mediaType || 'none';
    if (!opts.mediaId) mediaType = 'none';

    const targetQuery = await this.buildAudienceUserQuery(audienceTypes, opts.userId);
    const targetUsers = await User.find(targetQuery).select('_id').lean();
    const targetUserIds = targetUsers.map((u) => u._id.toString());

    const normalizedRedirectUrl = this.normalizeRedirectUrl(opts.redirectUrl);
    const announcement = await Announcement.create({
      title: opts.title.trim(),
      message: opts.message.trim(),
      redirectUrl: normalizedRedirectUrl,
      buttonText: opts.buttonText?.trim() || undefined,
      audienceType,
      audienceTypes,
      userId: audienceType === 'specific_user' ? opts.userId : undefined,
      targetCount: targetUserIds.length,
      mediaType,
      mediaId: opts.mediaId || undefined,
      status: 'active',
      createdBy: opts.createdBy,
    });

    const systemSenderId = await this.resolveSystemSenderId();

    // Deliver chat + push asynchronously so create response stays fast
    setImmediate(async () => {
      try {
        if (targetUserIds.length === 0) return;
        await this.deliverToChat(announcement, targetUserIds, systemSenderId);
        let pushRedirectUrl = announcement.redirectUrl || '';
        if (audienceType === 'specific_user' && targetUserIds.length === 1 && pushRedirectUrl) {
          const singleUser = await User.findById(targetUserIds[0]).select('userId').lean();
          pushRedirectUrl = this.appendUserIdToRedirectUrl(
            pushRedirectUrl,
            singleUser?.userId ? String(singleUser.userId) : targetUserIds[0]
          );
        }
        await this.pushService.notifyUsers(audienceType === 'all' ? 'all' : targetUserIds, {
          title: announcement.title,
          body: announcement.message,
          data: {
            type: 'announcement',
            announcementId: announcement._id.toString(),
            redirectUrl: pushRedirectUrl,
          },
        });
      } catch (err: any) {
        AppLogger.error(`[AnnouncementService] delivery failed: ${err?.message}`, err);
      }
    });

    return Announcement.findById(announcement._id)
      .populate({
        path: 'userId',
        select: 'userId name email profileImage',
        populate: { path: 'profileImage' },
      })
      .populate('mediaId')
      .populate({ path: 'createdBy', select: 'name email userId' });
  }

  public async update(
    id: string,
    data: {
      title?: string;
      message?: string;
      redirectUrl?: string;
      buttonText?: string;
      status?: 'active' | 'inactive';
      mediaType?: 'image' | 'video' | 'none';
      mediaId?: string;
    }
  ) {
    if (!mongoose.Types.ObjectId.isValid(id)) throw new Error('Invalid announcement ID');
    const announcement = await Announcement.findById(id);
    if (!announcement) throw new Error('Announcement not found');

    if (data.title !== undefined) announcement.title = data.title;
    if (data.message !== undefined) announcement.message = data.message;
    if (data.redirectUrl !== undefined) {
      announcement.redirectUrl = this.normalizeRedirectUrl(data.redirectUrl);
    }
    if (data.buttonText !== undefined) {
      announcement.buttonText = data.buttonText.trim() || undefined;
    }
    if (data.status === 'active' || data.status === 'inactive') announcement.status = data.status;
    if (data.mediaType) announcement.mediaType = data.mediaType;
    if (data.mediaId !== undefined) {
      announcement.mediaId = data.mediaId
        ? new mongoose.Types.ObjectId(data.mediaId)
        : undefined;
    }

    await announcement.save();
    return Announcement.findById(id)
      .populate({
        path: 'userId',
        select: 'userId name email profileImage',
        populate: { path: 'profileImage' },
      })
      .populate('mediaId')
      .populate({ path: 'createdBy', select: 'name email userId' });
  }

  public async delete(id: string) {
    if (!mongoose.Types.ObjectId.isValid(id)) throw new Error('Invalid announcement ID');
    const announcement = await Announcement.findByIdAndDelete(id);
    if (!announcement) throw new Error('Announcement not found');
    return { deleted: true };
  }
}

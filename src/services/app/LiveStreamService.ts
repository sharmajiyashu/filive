import { Service, Container, Inject } from 'typedi';
import mongoose from 'mongoose';
import { RtcTokenBuilder, RtcRole } from 'agora-token';
import Room from '../../models/Room';
import User from '../../models/User';
import RoomSetting from '../../models/RoomSetting';
import CoinHistory from '../../models/CoinHistory';
import Follow from '../../models/Follow';
import RoomFollow from '../../models/RoomFollow';
import Country from '../../models/Country';
import config from '../../config';
import AppLogger from '../../api/loaders/logger';
import { LevelService } from './LevelService';
import { attachUserCountryAndAge } from '../../utils/userLookup';
import { ACTIVE_STORE_POPULATE, formatUserActiveStoreItems } from '../../utils/activeStorePopulate';
import { PartyRoomRankingService } from './PartyRoomRankingService';
import { findOnlineFirstPaginated, partitionOnlineFirst } from '../../utils/onlineOrdering';
import { hasUserSocket } from '../../utils/roomPresence';

const HOST_SAFE_SELECT = '-password -fcmTokens -otp -mobile -email -whatsapp -hostVerificationCode -coinSellerCoins';

@Service()
export class LiveStreamService {
  private dailyCharmRankCache: { timestamp: number; earners: Map<string, number> } | null = null;
  private roomTokenRefreshedAt = new Map<string, number>();

  constructor(@Inject() private levelService: LevelService) { }

  private hostPopulate() {
    return {
      path: 'hostId',
      select: HOST_SAFE_SELECT,
      populate: [{ path: 'profileImage' }, { path: 'countryId' }, ...ACTIVE_STORE_POPULATE]
    };
  }

  private seatPopulate() {
    return {
      path: 'seats.userId',
      select: HOST_SAFE_SELECT,
      populate: [{ path: 'profileImage' }, { path: 'countryId' }, ...ACTIVE_STORE_POPULATE]
    };
  }

  private agoraUidFromUserId(userId: string): number {
    const hex = userId.replace(/[^a-fA-F0-9]/g, '').slice(-8);
    const parsed = parseInt(hex || '1', 16);
    return Number.isFinite(parsed) && parsed > 0 ? parsed % 2147483647 : 1;
  }

  public async ensureRoomId(room: any): Promise<number | null> {
    if (!room) return null;
    if (room.roomId) return room.roomId;
    if (!room._id) return null;
    const doc = typeof room.save === 'function' ? room : await Room.findById(room._id);
    if (!doc) return null;
    if (!doc.roomId) {
      await doc.save();
    }
    if (room !== doc) {
      room.roomId = doc.roomId;
    }
    return doc.roomId ?? null;
  }
  /**
   * Generates an Agora RTC Token for a channel
   */
  public generateAgoraToken(channelName: string, uid: number, role: 'publisher' | 'subscriber'): string {
    const appId = config.agora.appId;
    const appCertificate = config.agora.appCertificate;

    const rtcRole = role === 'publisher' ? RtcRole.PUBLISHER : RtcRole.SUBSCRIBER;

    // Set token expiration to 2 hours (7200 seconds)
    const expirationTimeInSeconds = 7200;
    const currentTimestamp = Math.floor(Date.now() / 1000);
    const privilegeExpiredTs = currentTimestamp + expirationTimeInSeconds;

    return RtcTokenBuilder.buildTokenWithUid(
      appId,
      appCertificate,
      channelName,
      uid,
      rtcRole,
      privilegeExpiredTs,
      privilegeExpiredTs
    );
  }

  /**
   * Ensures a live room always carries a fresh, non-expired Agora publisher token.
   */
  private async ensureFreshRoomToken(room: any, force = false): Promise<string> {
    if (!room || !room.channelName) return room?.token || '';
    const lastRefreshed = this.roomTokenRefreshedAt.get(room.channelName) || 0;
    const isStale = !room.token || force || Date.now() - lastRefreshed > 45 * 60 * 1000;
    if (!isStale) {
      return room.token;
    }
    try {
      const freshToken = this.generateAgoraToken(room.channelName, 0, 'publisher');
      room.token = freshToken;
      this.roomTokenRefreshedAt.set(room.channelName, Date.now());
      if (room._id) {
        await Room.updateOne({ _id: room._id }, { $set: { token: freshToken } }).catch(() => {});
      }
      return freshToken;
    } catch (e: any) {
      AppLogger.warn(`[LiveStreamService: ensureFreshRoomToken] Failed for ${room.channelName}: ${e?.message || e}`);
      return room.token || '';
    }
  }

  private normalizeChannelKey(channelName?: string): string {
    return (channelName || '').trim().replace(/^(live_|room_)+/, '');
  }

  private getChannelRoomVariants(channelName?: string): string[] {
    const raw = (channelName || '').trim();
    const clean = this.normalizeChannelKey(raw);
    return Array.from(
      new Set(
        [
          raw,
          clean,
          clean ? `live_${clean}` : '',
          clean ? `room_${clean}` : '',
          raw ? `live_${raw}` : '',
          raw ? `room_${raw}` : '',
        ].filter(Boolean)
      )
    );
  }

  public isUserInRoomSocket(userId: string, channelName: string): boolean {
    const io = this.getSocketIo();
    const roomsMap: Map<string, Set<string>> | undefined = io?.sockets?.adapter?.rooms;
    if (!roomsMap) return false;
    const userSockets = roomsMap.get(`user_${userId}`);
    if (!userSockets || userSockets.size === 0) return false;

    const variants = this.getChannelRoomVariants(channelName);
    for (const sid of userSockets) {
      for (const variant of variants) {
        if (roomsMap.get(variant)?.has(sid)) {
          return true;
        }
      }
    }
    return false;
  }

  private removeUserSocketsFromRoom(userId: string, channelName: string): void {
    const io = this.getSocketIo();
    if (!io) return;
    const userSockets: Set<string> | undefined = io.sockets?.adapter?.rooms?.get(`user_${userId}`);
    if (!userSockets || userSockets.size === 0) return;

    const variants = this.getChannelRoomVariants(channelName);
    for (const sid of userSockets) {
      const targetSocket = io.sockets?.sockets?.get(sid);
      if (!targetSocket) continue;
      for (const variant of variants) {
        targetSocket.leave(variant);
      }
    }
  }

  /**
   * Ensures a user is never left active (as viewer or seated occupant) in any
   * other live room/party room when entering or hosting another room.
   */
  public async leaveAllOtherLiveRoomsForUser(
    userId: string,
    excludeRoomId?: mongoose.Types.ObjectId | string,
    excludeChannelName?: string
  ): Promise<void> {
    if (!mongoose.Types.ObjectId.isValid(userId)) return;

    const userObjectId = new mongoose.Types.ObjectId(userId);
    const excludeClean = this.normalizeChannelKey(excludeChannelName);
    const excludeIdStr = excludeRoomId ? excludeRoomId.toString() : '';

    const query: any = {
      status: 'live',
      $or: [{ viewers: userObjectId }, { 'seats.userId': userObjectId }]
    };
    if (excludeIdStr && mongoose.Types.ObjectId.isValid(excludeIdStr)) {
      query._id = { $ne: new mongoose.Types.ObjectId(excludeIdStr) };
    }

    const candidateRooms = await Room.find(query);
    const otherRooms = candidateRooms.filter((r: any) => {
      if (excludeIdStr && r._id && r._id.toString() === excludeIdStr) return false;
      if (excludeClean && this.normalizeChannelKey(r.channelName) === excludeClean) return false;
      return true;
    });

    if (otherRooms.length === 0) return;

    const userObj = await User.findById(userId)
      .select('name userId profileImage')
      .populate('profileImage');
    const userJson = userObj ? (userObj.toObject ? userObj.toObject() : userObj) as any : null;
    if (userJson) {
      userJson.userId = userJson.userId ?? null;
      userJson.charmRankingDaily = await this.getHostDailyCharmRank(userId);
    }

    for (const otherRoom of otherRooms) {
      try {
        otherRoom.viewers = (otherRoom.viewers || []).filter((id: any) => id.toString() !== userId);
        otherRoom.viewerCount = otherRoom.viewers.length;

        let seatUpdated = false;
        const vacatedSeatIndices: number[] = [];
        if (Array.isArray(otherRoom.seats) && otherRoom.seats.length > 0) {
          for (const seat of otherRoom.seats) {
            const sUserId = seat.userId
              ? ((seat.userId as any)._id ? (seat.userId as any)._id.toString() : seat.userId.toString())
              : null;
            if (sUserId && sUserId === userId) {
              await this.flushSeatMicTime(otherRoom.hostId.toString(), seat);
              seat.userId = undefined;
              seat.status = 'open';
              seat.occupiedAt = undefined;
              seatUpdated = true;
              vacatedSeatIndices.push(seat.seatIndex);
            }
          }
        }

        if (seatUpdated) {
          otherRoom.markModified('seats');
        }

        try {
          await otherRoom.save();
        } catch (_) {
          await Room.updateOne(
            { _id: otherRoom._id },
            {
              $set: {
                viewers: otherRoom.viewers,
                viewerCount: otherRoom.viewerCount,
                seats: otherRoom.seats
              }
            }
          );
        }

        this.removeUserSocketsFromRoom(userId, otherRoom.channelName);

        const io = this.getSocketIo();
        if (io) {
          const leftPayload = {
            success: true,
            type: 'viewer_left',
            channelName: otherRoom.channelName,
            roomId: otherRoom.roomId ?? null,
            room_id: otherRoom.roomId ?? null,
            user: userJson || userObj,
            viewerCount: otherRoom.viewerCount,
            charmRankingDaily: userJson?.charmRankingDaily,
            totalGiftRevenue: otherRoom.totalGiftRevenue || 0,
            roomFollowerCount: otherRoom.roomFollowerCount || 0
          };
          this.broadcastToRoom(otherRoom.channelName, 'viewer_left', leftPayload);
          this.broadcastToRoom(otherRoom.channelName, 'room_viewer_left', leftPayload);

          if (seatUpdated) {
            await otherRoom.populate(this.seatPopulate());
            const formattedSeats = await this.formatSeats(otherRoom.toObject().seats || []);
            const roomAdmins = await this.getRoomAdmins(otherRoom.hostId);
            this.broadcastToRoom(otherRoom.channelName, 'seat_updated', {
              channelName: otherRoom.channelName,
              maxSeats: otherRoom.maxSeats || (otherRoom.seats ? otherRoom.seats.length : 0),
              seats: formattedSeats,
              roomAdmins,
              roomAdmin: roomAdmins
            });
            for (const vacatedSeatIndex of vacatedSeatIndices) {
              this.broadcastToRoom(otherRoom.channelName, 'seat_vacated', {
                channelName: otherRoom.channelName,
                seatIndex: vacatedSeatIndex,
                userId
              });
            }
          }
        }

        AppLogger.info(
          `[LiveStreamService: leaveAllOtherLiveRoomsForUser] Removed userId=${userId} from previous room=${otherRoom.channelName}, vacatedSeats=${JSON.stringify(vacatedSeatIndices)}`
        );
      } catch (err: any) {
        AppLogger.error(
          `[LiveStreamService: leaveAllOtherLiveRoomsForUser] Failed cleanup for userId=${userId}, room=${otherRoom?.channelName}: ${err?.message || err}`
        );
      }
    }
  }

  /**
   * Starts a new livestream or party room for a host
   */
  public async startLiveStream(
    hostId: string,
    title: string,
    roomType: 'livestream' | 'party_room' = 'livestream',
    partyRoomOption: 'live' | 'chat' = 'live',
    roomThemeId?: string,
    announcement?: string,
    gameId?: string,
    roomPhoto?: string | mongoose.Types.ObjectId,
    file?: Express.Multer.File,
    maxSeats?: number
  ) {
    const normalizedRoomType: 'livestream' | 'party_room' =
      roomType === 'party_room' ? 'party_room' : 'livestream';
    const normalizedPartyOption: 'live' | 'chat' =
      partyRoomOption === 'chat' ? 'chat' : 'live';

    AppLogger.info(`[LiveStreamService: startLiveStream] Entered. hostId=${hostId}, title="${title}", roomType=${normalizedRoomType}, option=${normalizedPartyOption}, roomTheme=${roomThemeId}, announcement="${announcement}", gameId=${gameId}, roomPhoto=${roomPhoto}`);
    if (!mongoose.Types.ObjectId.isValid(hostId)) {
      AppLogger.warn(`[LiveStreamService: startLiveStream] Invalid host ID format: ${hostId}`);
      throw new Error('Invalid host ID');
    }

    const hostUser = await User.findById(hostId);
    if (!hostUser) throw new Error('Host user not found');

    const { AdminLiveService } = await import('../admin/AdminLiveService');
    const adminLiveService = Container.get(AdminLiveService);
    if (await adminLiveService.isUserLiveBanned(hostId)) {
      throw new Error('You are banned from live streaming');
    }

    // Both Male and Female hosts can host livestream and party room.

    // Fetch or create RoomSetting
    let roomSetting = await RoomSetting.findOne({ hostId });
    if (!roomSetting) {
      roomSetting = await RoomSetting.create({ hostId });
    }

    // Resolve roomPhoto if file uploaded or id/url provided
    let resolvedRoomPhotoId: mongoose.Types.ObjectId | undefined;
    if (file) {
      try {
        const { CloudinaryService } = await import('../common/CloudinaryService');
        const { MediaService } = await import('../common/MediaService');
        const { MediaType } = await import('../../constants/enum');
        const cloudinaryService = Container.get(CloudinaryService);
        const mediaService = Container.get(MediaService);
        const uploadResults = await cloudinaryService.uploadMedia(MediaType.image, [file], 'rooms');
        const media = await mediaService.createMedia(uploadResults[0]);
        resolvedRoomPhotoId = media._id as mongoose.Types.ObjectId;
      } catch (err: any) {
        AppLogger.error(`[LiveStreamService: startLiveStream] Failed to upload roomPhoto: ${err?.message || err}`);
      }
    } else if (roomPhoto) {
      const photoVal = typeof roomPhoto === 'object' && (roomPhoto as any)._id
        ? String((roomPhoto as any)._id)
        : (typeof roomPhoto === 'object' && (roomPhoto as any).url
          ? String((roomPhoto as any).url)
          : String(roomPhoto));

      if (photoVal.startsWith('http://') || photoVal.startsWith('https://') || photoVal.startsWith('data:')) {
        try {
          const MediaModel = mongoose.model('Media');
          let existingMedia = await MediaModel.findOne({ url: photoVal });
          if (!existingMedia) {
            existingMedia = await MediaModel.create({
              url: photoVal,
              mimetype: 'image/jpeg',
              type: 'image'
            });
          }
          resolvedRoomPhotoId = existingMedia._id as mongoose.Types.ObjectId;
        } catch (err: any) {
          AppLogger.error(`[LiveStreamService: startLiveStream] Failed to resolve URL roomPhoto: ${err?.message || err}`);
        }
      } else if (mongoose.Types.ObjectId.isValid(photoVal)) {
        resolvedRoomPhotoId = new mongoose.Types.ObjectId(photoVal);
      }
    }

    if (!resolvedRoomPhotoId && roomSetting.roomPhoto) {
      resolvedRoomPhotoId = roomSetting.roomPhoto;
    }
    if (!resolvedRoomPhotoId && hostUser.profileImage) {
      resolvedRoomPhotoId = hostUser.profileImage as mongoose.Types.ObjectId;
    }

    // End any live room of the other type so livestream and party room never both stay live
    const otherRoomType = normalizedRoomType === 'livestream' ? 'party_room' : 'livestream';
    const otherLiveRoom = await Room.findOne({ hostId, status: 'live', roomType: otherRoomType });
    if (otherLiveRoom) {
      AppLogger.info(`[LiveStreamService: startLiveStream] Ending other live room type=${otherRoomType}, channelName=${otherLiveRoom.channelName}`);
      try {
        await this.endLiveStream(hostId, otherLiveRoom.channelName);
      } catch (err: any) {
        AppLogger.error(`[LiveStreamService: startLiveStream] Failed to end other live room: ${err?.message || err}`);
        otherLiveRoom.status = 'ended';
        otherLiveRoom.endedAt = new Date();
        await otherLiveRoom.save();
      }
    }

    // Reuse only a room of the same type (never convert party <-> livestream)
    AppLogger.info(`[LiveStreamService: startLiveStream] Checking if hostId=${hostId} already has a live ${normalizedRoomType}`);
    let activeStream = await Room.findOne({ hostId, status: 'live', roomType: normalizedRoomType });

    // For party rooms, reuse the previous party room if it exists (even if ended) to keep channelName permanent
    if (!activeStream && normalizedRoomType === 'party_room') {
      activeStream = await Room.findOne({ hostId, roomType: 'party_room' }).sort({ createdAt: -1 });
      if (activeStream) {
        AppLogger.info(`[LiveStreamService: startLiveStream] Found existing ended party room for host. Reusing to keep channelName permanent.`);
      }
    }
    if (activeStream) {
      AppLogger.info(`[LiveStreamService: startLiveStream] Host already has a ${normalizedRoomType}: channelName=${activeStream.channelName}, streamId=${activeStream._id}. Updating details and returning.`);

      activeStream.title = title;
      if (resolvedRoomPhotoId) {
        activeStream.roomPhoto = resolvedRoomPhotoId;
      }
      const wasLive = activeStream.status === 'live';
      activeStream.status = 'live';
      activeStream.roomType = normalizedRoomType;
      activeStream.partyRoomOption = normalizedPartyOption;
      const hasActivePartyParticipants =
        normalizedRoomType === 'party_room' &&
        wasLive &&
        (
          (Array.isArray(activeStream.seats) &&
            activeStream.seats.some(
              (s: any) =>
                s &&
                s.status === 'occupied' &&
                s.userId &&
                s.userId.toString() !== hostId
            )) ||
          (Array.isArray(activeStream.viewers) &&
            activeStream.viewers.some((v: any) => v && v.toString() !== hostId))
        );

      if (wasLive && activeStream.startedAt && !hasActivePartyParticipants) {
        const previousDuration = Math.max(0, Math.round((Date.now() - activeStream.startedAt.getTime()) / 1000));
        const previousMicSessions = (activeStream.seats || [])
          .filter(seat => seat.userId)
          .map(seat => ({
            userId: seat.userId!.toString(),
            seconds: seat.occupiedAt
              ? Math.max(0, Math.round((Date.now() - new Date(seat.occupiedAt).getTime()) / 1000))
              : 0
          }));
        try {
          const { LiveDataService } = await import('./LiveDataService');
          const liveDataService = Container.get(LiveDataService);
          await liveDataService.recordEndedSession({
            hostUserId: hostId,
            roomType: normalizedRoomType,
            durationSeconds: previousDuration,
            joinedUserIds: (activeStream.joinedUsers || []).map(id => id.toString()),
            micSessions: previousMicSessions
          });
        } catch (err: any) {
          AppLogger.error(`[LiveStreamService: startLiveStream] Failed to persist previous session: ${err?.message || err}`);
        }
      }

      if (!hasActivePartyParticipants) {
        activeStream.viewers = [];
        activeStream.viewerCount = 0;
        activeStream.joinedUsers = [];
        activeStream.startedAt = new Date();
        activeStream.endedAt = undefined;
        activeStream.totalGiftRevenue = 0;
      } else {
        activeStream.endedAt = undefined;
        if (!activeStream.startedAt) activeStream.startedAt = new Date();
      }
      let settingsUpdated = false;
      if (resolvedRoomPhotoId) {
        roomSetting.roomPhoto = resolvedRoomPhotoId;
        settingsUpdated = true;
      }
      if (roomThemeId !== undefined && mongoose.Types.ObjectId.isValid(roomThemeId)) {
        roomSetting.roomTheme = new mongoose.Types.ObjectId(roomThemeId);
        settingsUpdated = true;
      }
      if (gameId !== undefined && mongoose.Types.ObjectId.isValid(gameId)) {
        roomSetting.gameId = new mongoose.Types.ObjectId(gameId);
        settingsUpdated = true;
      }
      if (announcement !== undefined) {
        roomSetting.announcement = announcement;
        settingsUpdated = true;
      }
      if (settingsUpdated) {
        await roomSetting.save();
      }

      if (normalizedRoomType === 'party_room') {
        const effectiveMaxSeats = maxSeats && Number(maxSeats) > 0 ? Number(maxSeats) : (roomSetting.maxSeats || 10);
        roomSetting.maxSeats = effectiveMaxSeats;
        settingsUpdated = true;
        let existingSeats = activeStream.seats || [];
        let newSeats: any[] = [];
        if (hasActivePartyParticipants) {
          // Preserve all active occupants when host re-enters an active party room
          const hostAlreadySeated = existingSeats.some(
            (s: any) => s && s.status === 'occupied' && s.userId && s.userId.toString() === hostId
          );
          for (let i = 0; i < effectiveMaxSeats; i++) {
            const oldSeat = existingSeats.find((s: any) => s.seatIndex === i);
            if (oldSeat) {
              newSeats.push(oldSeat);
            } else {
              newSeats.push({ seatIndex: i, status: 'open', isMuted: roomSetting.muteAllSeats || false });
            }
          }
          if (!hostAlreadySeated) {
            const openSeat = newSeats.find((s: any) => s.seatIndex === 0 && s.status === 'open')
              || newSeats.find((s: any) => s.status === 'open');
            if (openSeat) {
              openSeat.userId = new mongoose.Types.ObjectId(hostId);
              openSeat.status = 'occupied';
              openSeat.isMuted = false;
              openSeat.occupiedAt = new Date();
            }
          }
        } else {
          for (let i = 0; i < effectiveMaxSeats; i++) {
            if (i === 0) {
              newSeats.push({
                seatIndex: 0,
                userId: new mongoose.Types.ObjectId(hostId),
                status: 'occupied',
                isMuted: false,
                occupiedAt: new Date()
              });
            } else {
              const oldSeat = existingSeats.find(s => s.seatIndex === i);
              if (oldSeat) {
                if (oldSeat.status === 'occupied') {
                  oldSeat.status = 'open';
                  oldSeat.userId = undefined;
                  oldSeat.occupiedAt = undefined;
                }
                newSeats.push(oldSeat);
              } else {
                newSeats.push({ seatIndex: i, status: 'open', isMuted: roomSetting.muteAllSeats || false });
              }
            }
          }
        }
        activeStream.seats = newSeats;
        await this.reconcileLiveViewers(activeStream, hostId);
      } else {
        // Livestream must not carry party seats
        activeStream.seats = [];
      }

      // Regenerate token as it might have expired
      const token = this.generateAgoraToken(activeStream.channelName, 0, 'publisher');
      activeStream.token = token;

      await activeStream.save();
      await this.leaveAllOtherLiveRoomsForUser(hostId, activeStream._id, activeStream.channelName);

      const populatedStream = await Room.findById(activeStream._id)
        .populate(this.hostPopulate())
        .populate(this.seatPopulate())
        .populate('roomPhoto');
      return await this.populateRoomWithDailyRank(populatedStream || activeStream, hostId);
    }

    AppLogger.info(`[LiveStreamService: startLiveStream] Fetching host user details. hostId=${hostId}`);
    const host = await User.findById(hostId);
    if (!host) {
      AppLogger.error(`[LiveStreamService: startLiveStream] Host user not found in DB. hostId=${hostId}`);
      throw new Error('Host user not found');
    }

    // Generate unique channel name, e.g. live_hostId_timestamp
    const channelName = `live_${hostId}_${Date.now()}`;
    AppLogger.info(`[LiveStreamService: startLiveStream] Generated channelName=${channelName}`);

    // Generate Agora RTC token for the host (broadcaster/publisher).
    // Host RTC UID can be 0 (default/auto-assign)
    AppLogger.info(`[LiveStreamService: startLiveStream] Generating Agora RTC token for channelName=${channelName}`);
    const token = this.generateAgoraToken(channelName, 0, 'publisher');
    AppLogger.info(`[LiveStreamService: startLiveStream] Agora token successfully generated.`);

    let settingsUpdated = false;
    if (resolvedRoomPhotoId) {
      roomSetting.roomPhoto = resolvedRoomPhotoId;
      settingsUpdated = true;
    }
    if (roomThemeId && mongoose.Types.ObjectId.isValid(roomThemeId)) {
      roomSetting.roomTheme = new mongoose.Types.ObjectId(roomThemeId);
      settingsUpdated = true;
    }
    if (gameId && mongoose.Types.ObjectId.isValid(gameId)) {
      roomSetting.gameId = new mongoose.Types.ObjectId(gameId);
      settingsUpdated = true;
    }
    if (announcement !== undefined) {
      roomSetting.announcement = announcement;
      settingsUpdated = true;
    }
    if (settingsUpdated) {
      await roomSetting.save();
    }

    let initialSeats: any[] = [];
    const effectiveNewMaxSeats = maxSeats && Number(maxSeats) > 0 ? Number(maxSeats) : (roomSetting.maxSeats || 10);
    if (normalizedRoomType === 'party_room') {
      roomSetting.maxSeats = effectiveNewMaxSeats;
      settingsUpdated = true;
      for (let i = 0; i < effectiveNewMaxSeats; i++) {
        if (i === 0) {
          initialSeats.push({
            seatIndex: 0,
            userId: new mongoose.Types.ObjectId(hostId),
            status: 'occupied',
            isMuted: false,
            occupiedAt: new Date()
          });
        } else {
          initialSeats.push({ seatIndex: i, status: 'open', isMuted: false });
        }
      }
    }

    AppLogger.info(`[LiveStreamService: startLiveStream] Creating LiveStream DB entry...`);
    const liveStream = await Room.create({
      hostId: new mongoose.Types.ObjectId(hostId),
      channelName,
      title,
      roomPhoto: resolvedRoomPhotoId,
      roomType: normalizedRoomType,
      partyRoomOption: normalizedPartyOption,
      blockedUsers: [],
      seats: initialSeats,
      maxSeats: effectiveNewMaxSeats,
      startedAt: new Date(),
      token
    });
    AppLogger.info(`[LiveStreamService: startLiveStream] LiveStream created successfully. streamId=${liveStream._id}, channelName=${channelName}`);
    await this.leaveAllOtherLiveRoomsForUser(hostId, liveStream._id, liveStream.channelName);

    AppLogger.info(`[LiveStreamService: startLiveStream] Populating hostId, profileImage, and theme for return payload`);
    const populatedStream = await Room.findById(liveStream._id)
      .populate(this.hostPopulate())
      .populate(this.seatPopulate())
      .populate('roomPhoto');

    return await this.populateRoomWithDailyRank(populatedStream || liveStream, hostId);
  }

  /**
   * Updates room details for an active livestream
   */
  public async updateLiveStream(
    hostId: string,
    channelName: string | undefined | null,
    data: {
      title?: string;
      roomTheme?: string;
      partyRoomOption?: 'live' | 'chat';
      announcement?: string;
      gameId?: string;
      muteAllSeats?: boolean;
      roomType?: 'livestream' | 'party_room';
      maxSeats?: number;
      roomPhoto?: string;
    },
    file?: Express.Multer.File
  ) {
    AppLogger.info(`[LiveStreamService: updateLiveStream] userId=${hostId}, channelName=${channelName}, data=${JSON.stringify(data)}`);
    let liveStream: any = null;
    if (channelName) {
      liveStream = await Room.findOne({ channelName });
      if (liveStream) {
        const isAuthorized = await this.verifyAdmin(hostId, liveStream.hostId.toString());
        if (!isAuthorized) {
          throw new Error('Unauthorized. Only the host or room admin can update room settings');
        }
      }
    }

    if (!liveStream) {
      liveStream = await Room.findOne({ hostId: new mongoose.Types.ObjectId(hostId) }).sort({ createdAt: -1 });
    }

    if (!liveStream) {
      throw new Error('Room/livestream not found or you are not authorized');
    }

    if (liveStream.status !== 'live') {
      liveStream.status = 'live';
      liveStream.endedAt = undefined;
    }

    if (data.title !== undefined) liveStream.title = data.title;
    if (data.partyRoomOption !== undefined) liveStream.partyRoomOption = data.partyRoomOption;
    let seatsMutedChanged = false;
    if (data.muteAllSeats !== undefined) {
      if (liveStream.seats) {
        for (const seat of liveStream.seats) {
          seat.isMuted = data.muteAllSeats;
        }
        seatsMutedChanged = true;
      }
    }

    if (data.roomType !== undefined) liveStream.roomType = data.roomType;

    // Find or create RoomSetting to keep it in sync (using room host's ID)
    const effectiveHostId = liveStream.hostId;
    let roomSetting = await RoomSetting.findOne({ hostId: effectiveHostId });
    if (!roomSetting) {
      roomSetting = await RoomSetting.create({ hostId: effectiveHostId });
    }

    let settingsUpdated = false;

    if (file) {
      try {
        const { CloudinaryService } = await import('../common/CloudinaryService');
        const { MediaService } = await import('../common/MediaService');
        const { MediaType } = await import('../../constants/enum');
        const cloudinaryService = Container.get(CloudinaryService);
        const mediaService = Container.get(MediaService);
        const uploadResults = await cloudinaryService.uploadMedia(MediaType.image, [file], 'rooms');
        const media = await mediaService.createMedia(uploadResults[0]);
        liveStream.roomPhoto = media._id as mongoose.Types.ObjectId;
        roomSetting.roomPhoto = media._id as mongoose.Types.ObjectId;
        settingsUpdated = true;
      } catch (err: any) {
        AppLogger.error(`[LiveStreamService: updateLiveStream] Failed to upload roomPhoto: ${err?.message || err}`);
      }
    } else if (data.roomPhoto) {
      const photoVal = typeof data.roomPhoto === 'object' && (data.roomPhoto as any)._id
        ? String((data.roomPhoto as any)._id)
        : (typeof data.roomPhoto === 'object' && (data.roomPhoto as any).url
          ? String((data.roomPhoto as any).url)
          : String(data.roomPhoto));

      if (photoVal.startsWith('http://') || photoVal.startsWith('https://') || photoVal.startsWith('data:')) {
        try {
          const MediaModel = mongoose.model('Media');
          let existingMedia = await MediaModel.findOne({ url: photoVal });
          if (!existingMedia) {
            existingMedia = await MediaModel.create({
              url: photoVal,
              mimetype: 'image/jpeg',
              type: 'image'
            });
          }
          liveStream.roomPhoto = existingMedia._id as mongoose.Types.ObjectId;
          roomSetting.roomPhoto = liveStream.roomPhoto;
          settingsUpdated = true;
        } catch (err: any) {
          AppLogger.error(`[LiveStreamService: updateLiveStream] Failed to resolve URL roomPhoto: ${err?.message || err}`);
        }
      } else if (mongoose.Types.ObjectId.isValid(photoVal)) {
        liveStream.roomPhoto = new mongoose.Types.ObjectId(photoVal);
        roomSetting.roomPhoto = liveStream.roomPhoto;
        settingsUpdated = true;
      }
    }

    if (data.roomType !== undefined || data.partyRoomOption !== undefined) {
      settingsUpdated = true;
    }

    if (data.maxSeats !== undefined) {
      const maxSeatsNum = Number(data.maxSeats);
      if (!isNaN(maxSeatsNum) && maxSeatsNum > 0) {
        roomSetting.maxSeats = maxSeatsNum;
        liveStream.maxSeats = maxSeatsNum;
        settingsUpdated = true;

        // Resize seats array in the active room
        let existingSeats = liveStream.seats || [];
        let newSeats: any[] = [];
        for (let i = 0; i < maxSeatsNum; i++) {
          const oldSeat = existingSeats.find((s: any) => s.seatIndex === i);
          if (oldSeat) {
            newSeats.push(oldSeat);
          } else {
            newSeats.push({ seatIndex: i, status: 'open', isMuted: data.muteAllSeats !== undefined ? data.muteAllSeats : (roomSetting.muteAllSeats || false) });
          }
        }
        liveStream.seats = newSeats;
        liveStream.markModified('seats');
        liveStream.markModified('maxSeats');
      }
    }

    if (data.muteAllSeats !== undefined) {
      roomSetting.muteAllSeats = data.muteAllSeats;
      settingsUpdated = true;
    }

    if (data.roomTheme !== undefined) {
      roomSetting.roomTheme = data.roomTheme && mongoose.Types.ObjectId.isValid(data.roomTheme)
        ? new mongoose.Types.ObjectId(data.roomTheme)
        : undefined;
      settingsUpdated = true;
    }

    if (data.announcement !== undefined) {
      roomSetting.announcement = data.announcement;
      settingsUpdated = true;
    }

    if (data.gameId !== undefined) {
      roomSetting.gameId = data.gameId && mongoose.Types.ObjectId.isValid(data.gameId)
        ? new mongoose.Types.ObjectId(data.gameId)
        : undefined;
      settingsUpdated = true;
    }

    if (settingsUpdated) {
      await roomSetting.save();
    }

    await liveStream.save();

    // Broadcast socket events
    const io = this.getSocketIo();
    if (io) {
      if (data.maxSeats !== undefined || seatsMutedChanged) {
        try {
          await liveStream.populate(this.seatPopulate());
          const roomAdmins = await this.getRoomAdmins(liveStream.hostId);
          const currentSeats = liveStream.toObject ? liveStream.toObject().seats : liveStream.seats;
          const currentMax = liveStream.maxSeats || (currentSeats ? currentSeats.length : 0);
          this.broadcastToRoom(liveStream.channelName, 'seat_updated', {
            channelName: liveStream.channelName,
            seats: currentSeats,
            maxSeats: currentMax,
            roomAdmins,
            roomAdmin: roomAdmins
          });

          if (seatsMutedChanged) {
            this.broadcastToRoom(liveStream.channelName, data.muteAllSeats ? 'all_seats_muted' : 'all_seats_unmuted', { channelName: liveStream.channelName });
            AppLogger.info(`[LiveStreamService: updateLiveStream] Emitted ${data.muteAllSeats ? 'all_seats_muted' : 'all_seats_unmuted'} and seat_updated`);
          }
        } catch (e: any) {
          AppLogger.error(`[LiveStreamService: updateLiveStream] Failed to emit seat_updated event: ${e.message}`, e);
        }
      }

      if (settingsUpdated) {
        try {
          const populatedSetting = await RoomSetting.findById(roomSetting._id).populate([
            { path: 'roomTheme', populate: { path: 'media' } },
            { path: 'gameId', populate: { path: 'image' } }
          ]);
          const settingsPayload = (populatedSetting ? (populatedSetting.toObject ? populatedSetting.toObject() : populatedSetting) : roomSetting.toObject()) as any;
          settingsPayload.allMute = populatedSetting ? populatedSetting.muteAllSeats : roomSetting.muteAllSeats;
          settingsPayload.roomType = liveStream.roomType;
          settingsPayload.partyRoomOption = liveStream.partyRoomOption;
          settingsPayload.channelName = liveStream.channelName;
          settingsPayload.token = liveStream.token;
          settingsPayload.maxSeats = liveStream.maxSeats || roomSetting.maxSeats;
          settingsPayload.seats = liveStream.toObject ? liveStream.toObject().seats : liveStream.seats;
          this.broadcastToRoom(liveStream.channelName, 'room_settings_updated', settingsPayload);
        } catch (e: any) {
          AppLogger.error(`[LiveStreamService: updateLiveStream] Failed to emit room_settings_updated event: ${e.message}`, e);
        }
      }
    }

    const updatedRoom = await Room.findById(liveStream._id)
      .populate(this.hostPopulate())
      .populate(this.seatPopulate());

    // Populate the room with settings and ranks before emitting room_updated
    const fullyPopulatedRoom = await this.populateRoomWithDailyRank(updatedRoom, hostId);

    // Always emit room_updated for ANY field change so all clients stay in sync
    const io2 = this.getSocketIo();
    if (io2 && fullyPopulatedRoom) {
      try {
        this.broadcastToRoom(liveStream.channelName, 'room_updated', fullyPopulatedRoom);
      } catch (e: any) {
        AppLogger.error(`[LiveStreamService: updateLiveStream] Failed to emit room_updated event: ${e.message}`, e);
      }
    }

    return fullyPopulatedRoom;
  }

  /**
   * Kicks and blocks a user from a room
   */
  public async blockUserFromRoom(hostId: string, channelName: string, userIdToBlock: string) {
    AppLogger.info(`[LiveStreamService: blockUserFromRoom] hostId=${hostId}, channelName=${channelName}, userIdToBlock=${userIdToBlock}`);
    const liveStream = await Room.findOne({ channelName });
    if (!liveStream) {
      throw new Error('Room/livestream not found');
    }

    // Only host or admin can block
    if (liveStream.hostId.toString() !== hostId && hostId !== 'admin' && hostId !== 'system_admin') {
      const requestor = await User.findById(hostId);
      if (!requestor || (requestor.userRole !== 'admin' && !(requestor as any).isAdmin)) {
        const AdminUser = mongoose.models.AdminUser;
        const admin = AdminUser ? await AdminUser.findById(hostId) : null;
        if (!admin) {
          throw new Error('Unauthorized. Only the host or admin can block users.');
        }
      }
    }

    const blockObjectId = new mongoose.Types.ObjectId(userIdToBlock);
    if (!liveStream.blockedUsers) {
      liveStream.blockedUsers = [];
    }

    if (!liveStream.blockedUsers.some(uid => uid.toString() === userIdToBlock)) {
      liveStream.blockedUsers.push(blockObjectId);
    }

    // Vacate seat if user is on one
    let seatVacated = false;
    let vacatedSeatIndex = -1;
    if (liveStream.seats) {
      for (const s of liveStream.seats) {
        const sUserId = s.userId ? (s.userId._id ? s.userId._id.toString() : s.userId.toString()) : null;
        if (sUserId && sUserId === userIdToBlock) {
          s.userId = undefined;
          s.status = 'open';
          seatVacated = true;
          vacatedSeatIndex = s.seatIndex;
        }
      }
      if (seatVacated) {
        liveStream.markModified('seats');
      }
    }

    // Remove from active viewers list
    liveStream.viewers = liveStream.viewers.filter(uid => uid.toString() !== userIdToBlock);
    liveStream.viewerCount = liveStream.viewers.length;

    await liveStream.save();

    // Trigger socket kick and seat updates
    const io = this.getSocketIo();
    if (io) {
      const payload = {
        userId: userIdToBlock,
        channelName,
        message: 'You have been blocked and kicked from this room'
      };
      io.to(`live_${channelName}`).to(`room_${channelName}`).emit('user_blocked', payload);
      this.broadcastToRoom(liveStream.channelName, 'user_kicked', {
        userId: userIdToBlock,
        channelName: liveStream.channelName
      });

      if (seatVacated) {
        await liveStream.populate(this.seatPopulate());
        const formattedSeats = await this.formatSeats(liveStream.toObject().seats || []);
        const roomAdmins = await this.getRoomAdmins(liveStream.hostId);
        this.broadcastToRoom(liveStream.channelName, 'seat_updated', {
          channelName: liveStream.channelName,
          maxSeats: liveStream.maxSeats || (liveStream.seats ? liveStream.seats.length : 0),
          seats: formattedSeats,
          roomAdmins,
          roomAdmin: roomAdmins
        });
        this.broadcastToRoom(liveStream.channelName, 'seat_vacated', {
          channelName: liveStream.channelName,
          seatIndex: vacatedSeatIndex,
          userId: userIdToBlock
        });
      }
    }

    return liveStream;
  }

  /**
   * Unblocks a user from a room
   */
  public async unblockUserFromRoom(hostId: string, channelName: string, userIdToUnblock: string) {
    AppLogger.info(`[LiveStreamService: unblockUserFromRoom] hostId=${hostId}, channelName=${channelName}, userIdToUnblock=${userIdToUnblock}`);
    const liveStream = await Room.findOne({ channelName, status: 'live' });
    if (!liveStream) {
      throw new Error('Active room/livestream not found');
    }

    if (liveStream.hostId.toString() !== hostId) {
      const requestor = await User.findById(hostId);
      if (!requestor || requestor.userRole !== 'admin') {
        throw new Error('Unauthorized. Only the host or admin can unblock users.');
      }
    }

    if (liveStream.blockedUsers) {
      liveStream.blockedUsers = liveStream.blockedUsers.filter(uid => uid.toString() !== userIdToUnblock);
      await liveStream.save();
    }

    return liveStream;
  }

  /**
   * Deduplicates liveStream.viewers and removes disconnected ghost users
   * (users neither actively connected on Socket.IO nor currently seated).
   */
  private async reconcileLiveViewers(
    liveStream: any,
    includeUserId?: string
  ): Promise<boolean> {
    if (!liveStream) return false;

    const io = this.getSocketIo();
    const roomsMap: Map<string, Set<string>> | undefined = io?.sockets?.adapter?.rooms;
    const hasSocketServer = Boolean(roomsMap);

    const seatedIds = new Set<string>();
    if (Array.isArray(liveStream.seats)) {
      for (const s of liveStream.seats) {
        if (s && s.status === 'occupied' && s.userId) {
          const sid = s.userId._id ? s.userId._id.toString() : s.userId.toString();
          if (sid) seatedIds.add(sid);
        }
      }
    }

    const prevList = Array.isArray(liveStream.viewers) ? liveStream.viewers : [];
    const seen = new Set<string>();
    const keptIds: mongoose.Types.ObjectId[] = [];

    const addIfValid = (rawId: any, forceKeep: boolean) => {
      const idStr = rawId?._id ? rawId._id.toString() : rawId?.toString?.() || '';
      if (!idStr || !mongoose.Types.ObjectId.isValid(idStr) || seen.has(idStr)) return;

      if (!forceKeep && hasSocketServer) {
        const hasActiveSocket =
          (roomsMap!.get(`user_${idStr}`)?.size || 0) > 0 ||
          this.isUserInRoomSocket(idStr, liveStream.channelName || '');
        const isSeated = seatedIds.has(idStr);
        if (!hasActiveSocket && !isSeated) {
          return;
        }
      }

      seen.add(idStr);
      keptIds.push(new mongoose.Types.ObjectId(idStr));
    };

    for (const v of prevList) {
      const vid = v?._id ? v._id.toString() : v?.toString?.() || '';
      addIfValid(v, Boolean(includeUserId && vid === includeUserId));
    }

    // Always ensure every currently seated user is included in viewers/audience list
    for (const sid of seatedIds) {
      addIfValid(sid, true);
    }

    if (includeUserId) {
      addIfValid(includeUserId, true);
    }

    const changed =
      keptIds.length !== prevList.length ||
      liveStream.viewerCount !== keptIds.length ||
      prevList.some((v: any, i: number) => {
        const vid = v?._id ? v._id.toString() : v?.toString?.() || '';
        return !keptIds[i] || keptIds[i].toString() !== vid;
      });

    if (changed) {
      liveStream.viewers = keptIds;
      liveStream.viewerCount = keptIds.length;
      try {
        await liveStream.save();
      } catch (_) {
        await Room.updateOne(
          { _id: liveStream._id },
          { $set: { viewers: keptIds, viewerCount: keptIds.length } }
        );
      }
    }

    return changed;
  }

  /**
   * Retrieves room audience details
   */
  public async getAudienceList(channelName: string) {
    let liveStream = await this.findRoomByChannelOrAny(channelName);
    if (!liveStream) {
      const clean = channelName ? channelName.replace(/^(live_|room_)+/, '') : '';
      liveStream = await Room.findOne({
        channelName: { $in: [channelName, clean, `live_${clean}`].filter(Boolean) },
        status: 'live',
      });
    }

    if (!liveStream) {
      throw new Error('Active room/livestream not found');
    }

    await this.reconcileLiveViewers(liveStream);

    await liveStream.populate({
      path: 'viewers',
      select: 'name profileImage email mobile isPremium isVip wealthCoins charmCoins gender country location activeFrame userId',
      populate: [
        { path: 'profileImage' },
        { path: 'activeFrame' }
      ]
    });

    const hostIdStr = liveStream.hostId.toString();
    const viewersWithLevels = await Promise.all(
      (liveStream.viewers || []).map(async (viewer: any) => {
        if (!viewer) return null;
        const viewerObj = viewer.toObject ? viewer.toObject() : viewer;
        const wealthCoins = viewerObj.wealthCoins || viewerObj.coins || 0;
        const richLevelInfo = await this.levelService.getLevelInfoForCoins(wealthCoins, 'rich').catch(() => null);
        return {
          ...viewerObj,
          isHost: viewerObj._id ? viewerObj._id.toString() === hostIdStr : false,
          richLevel: richLevelInfo?.currentLevel?.levelNumber || 1,
          level: richLevelInfo?.currentLevel?.levelNumber || 1,
          levelBadgeUrl: richLevelInfo?.currentLevel?.imageUrl || null
        };
      })
    );
    return viewersWithLevels.filter((v: any) => v !== null);
  }

  private async flushSeatMicTime(hostId: string, seat: { userId?: mongoose.Types.ObjectId; occupiedAt?: Date }) {
    if (!seat.userId || !seat.occupiedAt) {
      return;
    }
    const seconds = Math.max(0, Math.round((Date.now() - new Date(seat.occupiedAt).getTime()) / 1000));
    if (seconds <= 0) {
      return;
    }
    try {
      const { LiveDataService } = await import('./LiveDataService');
      const liveDataService = Container.get(LiveDataService);
      await liveDataService.recordMicTime(hostId, seat.userId.toString(), seconds);
    } catch (err: any) {
      AppLogger.error(`[LiveStreamService] Failed to record mic time: ${err?.message || err}`);
    }
  }

  private getSocketIo() {
    try {
      const io = Container.get('socket') as any;
      if (!io) {
        AppLogger.error('[Socket] Container.get("socket") returned null or undefined');
      }
      return io;
    } catch (error: any) {
      AppLogger.error(`[Socket] Container.get("socket") threw an error: ${error.message}`, error);
      return null;
    }
  }

  public broadcastToRoom(channelName: string, event: string, data: any) {
    try {
      const io = this.getSocketIo();
      if (!io) return;
      const clean = channelName ? channelName.replace(/^(live_)+/, '') : '';
      const rooms = new Set<string>();
      if (channelName) {
        rooms.add(channelName);
        rooms.add(`live_${channelName}`);
        rooms.add(`room_${channelName}`);
      }
      if (clean) {
        rooms.add(clean);
        rooms.add(`live_${clean}`);
        rooms.add(`room_${clean}`);
      }
      let emitter: any = io;
      for (const r of rooms) {
        if (r) emitter = emitter.to(r);
      }
      emitter.emit(event, data);
      AppLogger.info(`[Socket Broadcast] Event '${event}' broadcasted to rooms: ${Array.from(rooms).join(', ')}`);
    } catch (err: any) {
      AppLogger.error(`[Socket Broadcast] Failed to emit '${event}': ${err?.message || err}`);
    }
  }

  public async findRoomByChannelOrAny(channelName?: string, requesterOrHostId?: string) {
    const clean = channelName ? channelName.replace(/^(live_|room_)+/, '') : '';
    const variants: string[] = [];
    if (channelName) variants.push(channelName);
    if (clean && clean !== channelName) variants.push(clean);
    if (clean) {
      variants.push(`live_${clean}`);
      variants.push(`live_live_${clean}`);
      variants.push(`room_${clean}`);
    }

    let room: any = null;
    if (variants.length > 0) {
      // 1. Try finding by channel variant with status 'live'
      room = await Room.findOne({ channelName: { $in: variants }, status: 'live' });

      // 2. Fallback: find by channel variant without status filter
      if (!room) {
        room = await Room.findOne({ channelName: { $in: variants } }).sort({ createdAt: -1 });
      }
    }

    // 3. Fallback: if channelName is a numeric roomId, find by roomId
    if (!room && clean && /^\d+$/.test(clean)) {
      const numericRoomId = Number(clean);
      if (!isNaN(numericRoomId) && numericRoomId > 0) {
        room = await Room.findOne({ roomId: numericRoomId, status: 'live' });
        if (!room) {
          room = await Room.findOne({ roomId: numericRoomId }).sort({ createdAt: -1 });
        }
      }
    }

    // 4. Fallback: only if no channelName/roomId was specified, look up by hostId
    if (!room && !clean && requesterOrHostId && mongoose.Types.ObjectId.isValid(requesterOrHostId)) {
      room = await Room.findOne({
        hostId: new mongoose.Types.ObjectId(requesterOrHostId),
        $or: [{ status: 'live' }, { roomType: 'party_room' }]
      }).sort({ updatedAt: -1 });
    }

    // If room is found and its status is ended/inactive, revive it to live for party rooms or active interactions
    if (room && room.status !== 'live') {
      AppLogger.info(`[findRoomByChannelOrAny] Reviving room _id=${room._id}, channelName=${room.channelName} from status='${room.status}' to 'live'`);
      room.status = 'live';
      room.startedAt = new Date();
      room.endedAt = undefined;
      room.commentCount = 0;
      room.totalGiftRevenue = 0;
      room.viewers = [];
      room.viewerCount = 0;
      room.joinedUsers = [];
      await this.ensureFreshRoomToken(room, true);
      await room.save().catch((e: any) => AppLogger.warn(`[findRoomByChannelOrAny] Failed to revive status: ${e.message}`));
    } else if (room) {
      await this.ensureFreshRoomToken(room, false);
    }

    return room;
  }


  /**
   * Ends an active live stream
   */
  /**
   * Calculates host's daily charm rank position
   */
  public async getHostDailyCharmRank(hostId: string): Promise<number> {
    try {
      const now = Date.now();
      if (!this.dailyCharmRankCache || (now - this.dailyCharmRankCache.timestamp > 60000)) {
        const today = new Date();
        const startDate = new Date(today.setHours(0, 0, 0, 0));

        const dailyEarners = await CoinHistory.aggregate([
          {
            $match: {
              type: 'charm_received',
              createdAt: { $gte: startDate }
            }
          },
          {
            $group: {
              _id: '$userId',
              totalAmount: { $sum: { $abs: '$amount' } }
            }
          },
          { $sort: { totalAmount: -1 } }
        ]);

        const earnersMap = new Map<string, number>();
        dailyEarners.forEach((earner: any, idx: number) => {
          if (earner._id) {
            earnersMap.set(earner._id.toString(), idx + 1);
          }
        });

        this.dailyCharmRankCache = {
          timestamp: now,
          earners: earnersMap
        };
      }

      const hostIdStr = hostId ? hostId.toString() : '';
      const cachedRank = this.dailyCharmRankCache.earners.get(hostIdStr);
      if (cachedRank !== undefined) {
        return cachedRank;
      }
      return this.dailyCharmRankCache.earners.size + 1;
    } catch (error: any) {
      AppLogger.error(`[LiveStreamService: getHostDailyCharmRank] Error: ${error.message}`);
      return 999;
    }
  }

  /**
   * Ends an active live stream
   */
  public async endLiveStream(hostId: string, channelName?: string, data?: { joinedAt?: string }) {
    AppLogger.info(`[LiveStreamService: endLiveStream] Entered. hostId=${hostId}, channelName=${channelName}, data=${JSON.stringify(data)}`);
    if (!mongoose.Types.ObjectId.isValid(hostId)) {
      AppLogger.warn(`[LiveStreamService: endLiveStream] Invalid host ID format: ${hostId}`);
      throw new Error('Invalid host ID');
    }

    let query: any = { status: 'live' };
    if (channelName) {
      const clean = channelName.replace(/^live_/, '');
      query.$or = [
        { channelName: channelName },
        { channelName: clean },
        { channelName: `live_${clean}` }
      ];
    } else {
      query.hostId = new mongoose.Types.ObjectId(hostId);
      // Prefer active livestream over party rooms when ending live stream
      query.roomType = { $ne: 'party_room' };
    }

    AppLogger.info(`[LiveStreamService: endLiveStream] Querying active stream with query: ${JSON.stringify(query)}`);
    let liveStream = await Room.findOne(query).sort({ startedAt: -1, createdAt: -1 });
    if (!liveStream && !channelName) {
      liveStream = await Room.findOne({ hostId: new mongoose.Types.ObjectId(hostId), status: 'live' }).sort({ startedAt: -1, createdAt: -1 });
    }
    if (!liveStream && channelName) {
      const clean = channelName.replace(/^live_/, '');
      liveStream = await Room.findOne({
        $or: [
          { channelName: channelName },
          { channelName: clean },
          { channelName: `live_${clean}` }
        ]
      }).sort({ startedAt: -1, createdAt: -1 });
    }
    if (!liveStream) {
      AppLogger.warn(`[LiveStreamService: endLiveStream] No active live stream found for query: ${JSON.stringify(query)}`);
      throw new Error('No active live stream found to end');
    }

    AppLogger.info(`[LiveStreamService: endLiveStream] Found active stream: channelName=${liveStream.channelName}, streamId=${liveStream._id}. Calculating statistics.`);

    const endedAt = new Date();
    const userObjectId = new mongoose.Types.ObjectId(hostId);

    // 1. Determine session start time: exact time from when user joined to left
    let streamStart: Date;
    if (data?.joinedAt) {
      const parsed = new Date(data.joinedAt);
      streamStart = !isNaN(parsed.getTime()) ? parsed : (liveStream.startedAt || liveStream.createdAt || endedAt);
    } else {
      streamStart = liveStream.startedAt || liveStream.createdAt || endedAt;
    }

    const duration = Math.max(0, Math.round((endedAt.getTime() - new Date(streamStart).getTime()) / 1000));

    // 2. Sum wealthCoins (total spendings) of all current online viewers
    const activeViewers = await User.find({ _id: { $in: liveStream.viewers } }).select('wealthCoins coins');
    const totalSpendingsOfOnlineUsers = activeViewers.reduce((sum, u) => sum + (u.wealthCoins || u.coins || 0), 0);

    // 3. Count unique joined users
    const joinedUsersCount = Math.max(
      Array.isArray(liveStream.joinedUsers) ? liveStream.joinedUsers.length : 0,
      Array.isArray(liveStream.viewers) ? liveStream.viewers.length : 0,
      typeof liveStream.viewerCount === 'number' ? liveStream.viewerCount : 0
    );

    // 4. Calculate public comments count
    const commentCount = liveStream.commentCount || 0;

    // 5. Calculate received gifts and coin collection for THIS USER during THIS session only
    const giftHistories = await CoinHistory.find({
      userId: userObjectId, // ONLY gifts received by THIS user!
      channelName: liveStream.channelName,
      type: { $in: ['charm_received', 'gift_received'] },
      createdAt: { $gte: streamStart, $lte: endedAt }
    });
    let receivedGifts = 0;
    let coinCollection = 0;
    for (const history of giftHistories) {
      coinCollection += Math.abs(history.amount);
      const match = history.description ? history.description.match(/x(\d+)/) : null;
      if (match) {
        receivedGifts += parseInt(match[1], 10);
      } else if (history.quantity) {
        receivedGifts += history.quantity;
      } else {
        receivedGifts += 1;
      }
    }

    // 6. Calculate increased fans (new followers for THIS user during this session only)
    const increasedFans = await Follow.countDocuments({
      followingId: userObjectId,
      status: 'accepted',
      createdAt: { $gte: streamStart, $lte: endedAt }
    });

    // 7. Calculate daily charm ranking
    const charmRankingDaily = await this.getHostDailyCharmRank(hostId);

    const summary = {
      joinedUsers: joinedUsersCount,
      liveDuration: duration,
      receivedGifts,
      publicComments: commentCount,
      increasedFans,
      coinCollection,
      totalSpendingsOfOnlineUsers,
      charmRankingDaily,
      totalGiftRevenue: coinCollection
    };

    AppLogger.info(`[LiveStreamService: endLiveStream] Statistics calculated: ${JSON.stringify(summary)}. Updating status to 'ended'.`);

    const micSessions: { userId: string; seconds: number }[] = [];
    const vacatedHostSeatIndices: number[] = [];
    const isPartyRoom = liveStream.roomType === 'party_room';
    (liveStream.seats || []).forEach(seat => {
      if (!seat.userId) return;
      const sUid = seat.userId.toString();
      if (isPartyRoom && sUid !== hostId) {
        // Keep other party room seated occupants untouched when host exits
        return;
      }
      let seconds = 0;
      if (seat.occupiedAt) {
        seconds = Math.max(0, Math.round((endedAt.getTime() - new Date(seat.occupiedAt).getTime()) / 1000));
      }
      micSessions.push({ userId: sUid, seconds });
      if (sUid === hostId) {
        seat.status = 'open';
        seat.userId = undefined;
        vacatedHostSeatIndices.push(seat.seatIndex);
      }
      seat.occupiedAt = undefined;
    });

    if (isPartyRoom) {
      liveStream.status = 'live'; // Party rooms stay live even when host exits
      liveStream.endedAt = endedAt;
      liveStream.duration = duration;
      liveStream.viewers = (liveStream.viewers || []).filter((v: any) => v.toString() !== hostId);
      liveStream.markModified('seats');
      await this.reconcileLiveViewers(liveStream);
      const hasRemaining =
        (liveStream.viewers && liveStream.viewers.length > 0) ||
        (liveStream.seats || []).some((s: any) => s && s.status === 'occupied' && s.userId);
      if (!hasRemaining) {
        liveStream.startedAt = new Date();
        liveStream.commentCount = 0;
        liveStream.joinedUsers = [];
        liveStream.totalGiftRevenue = 0;
        liveStream.currentMusic = null;
      }
    } else {
      liveStream.status = 'ended';
      liveStream.endedAt = endedAt;
      liveStream.duration = duration;
      liveStream.viewers = [];
      liveStream.viewerCount = 0;
      liveStream.currentMusic = null;
      liveStream.totalGiftRevenue = coinCollection;
    }
    try {
      await liveStream.save();
    } catch (saveErr: any) {
      await Room.updateOne(
        { _id: liveStream._id },
        {
          $set: {
            status: liveStream.status,
            endedAt: liveStream.endedAt,
            duration: duration,
            viewers: liveStream.viewers,
            viewerCount: liveStream.viewerCount,
            totalGiftRevenue: liveStream.totalGiftRevenue,
            seats: liveStream.seats,
            currentMusic: liveStream.currentMusic
          }
        }
      );
    }
    AppLogger.info(`[LiveStreamService: endLiveStream] Saved end status in database.`);

    try {
      const { LiveDataService } = await import('./LiveDataService');
      const liveDataService = Container.get(LiveDataService);
      await liveDataService.recordEndedSession({
        hostUserId: hostId,
        roomType: liveStream.roomType === 'party_room' ? 'party_room' : 'livestream',
        durationSeconds: duration,
        joinedUserIds: (liveStream.joinedUsers || []).map(id => id.toString()),
        micSessions,
        endedAt
      });
    } catch (err: any) {
      AppLogger.error(`[LiveStreamService: endLiveStream] Failed to persist LiveDataLog: ${err?.message || err}`);
    }

    // Emit socket notifications
    const io = this.getSocketIo();
    if (io) {
      if (isPartyRoom) {
        // Party room stays open: only notify that host left and update host's seat
        const hostUserObj = await User.findById(hostId)
          .select('name userId profileImage')
          .populate('profileImage');
        const hostJson = hostUserObj ? (hostUserObj.toObject ? hostUserObj.toObject() : hostUserObj) as any : null;
        this.broadcastToRoom(liveStream.channelName, 'viewer_left', {
          success: true,
          type: 'viewer_left',
          channelName: liveStream.channelName,
          roomId: liveStream.roomId ?? null,
          room_id: liveStream.roomId ?? null,
          user: hostJson || hostUserObj,
          viewerCount: liveStream.viewerCount,
          totalGiftRevenue: liveStream.totalGiftRevenue || 0,
          roomFollowerCount: liveStream.roomFollowerCount || 0
        });
        await liveStream.populate(this.seatPopulate());
        const formattedSeats = await this.formatSeats(liveStream.toObject().seats || []);
        const roomAdmins = await this.getRoomAdmins(liveStream.hostId);
        this.broadcastToRoom(liveStream.channelName, 'seat_updated', {
          channelName: liveStream.channelName,
          maxSeats: liveStream.maxSeats || (liveStream.seats ? liveStream.seats.length : 0),
          seats: formattedSeats,
          viewerCount: liveStream.viewerCount,
          roomAdmins,
          roomAdmin: roomAdmins
        });
        for (const vacatedIdx of vacatedHostSeatIndices) {
          this.broadcastToRoom(liveStream.channelName, 'seat_vacated', {
            channelName: liveStream.channelName,
            seatIndex: vacatedIdx,
            userId: hostId
          });
        }
      } else {
        const payload = {
          channelName: liveStream.channelName,
          message: 'Livestream has been ended by the host',
          summary
        };
        AppLogger.info(`[Socket] Emitting live_ended and room_ended events to rooms: live_${liveStream.channelName}, room_${liveStream.channelName}. payload=${JSON.stringify(payload)}`);
        io.to(`live_${liveStream.channelName}`).to(`room_${liveStream.channelName}`).emit('live_ended', payload);
        io.to(`live_${liveStream.channelName}`).to(`room_${liveStream.channelName}`).emit('room_ended', payload);
        this.broadcastToRoom(liveStream.channelName, 'music_stopped', {
          success: true,
          type: 'music_stopped',
          channelName: liveStream.channelName,
          currentMusic: null
        });

        // Also emit seat_updated with empty seats to clear viewer sockets
        io.to(`live_${liveStream.channelName}`).to(`room_${liveStream.channelName}`).emit('seat_updated', {
          channelName: liveStream.channelName,
          seats: [],
          maxSeats: 0,
          roomAdmins: [],
          roomAdmin: []
        });
      }
      AppLogger.info(`[Socket] Successfully emitted events to rooms.`);
    } else {
      AppLogger.error('[Socket] io is null, cannot emit live_ended event');
    }

    AppLogger.info(`[LiveStreamService: endLiveStream] Populating hostId and profileImage for return payload`);
    const populatedStream = await Room.findById(liveStream._id).populate({
      path: 'hostId',
      populate: {
        path: 'profileImage'
      }
    });

    const streamObj = populatedStream ? (populatedStream.toObject ? populatedStream.toObject() : populatedStream) : liveStream;

    return {
      ...streamObj,
      summary
    };
  }

  private assertUserNotBlockedOrKicked(liveStream: any, userId: string): boolean {
    if (liveStream.blockedUsers && liveStream.blockedUsers.some((id: any) => id.toString() === userId)) {
      throw new Error('You are blocked and kicked from this room');
    }

    let prunedExpired = false;
    const now = Date.now();
    if (Array.isArray(liveStream.kickedUsers) && liveStream.kickedUsers.length > 0) {
      const activeKicks: any[] = [];
      let userKickEntry: any = null;
      for (const entry of liveStream.kickedUsers) {
        const expMs = entry?.expiresAt ? new Date(entry.expiresAt).getTime() : 0;
        if (expMs > now) {
          activeKicks.push(entry);
          const entryUid = entry?.userId?._id ? entry.userId._id.toString() : entry?.userId?.toString?.() || '';
          if (entryUid === userId) {
            userKickEntry = entry;
          }
        } else {
          prunedExpired = true;
        }
      }
      if (prunedExpired) {
        liveStream.kickedUsers = activeKicks;
        liveStream.markModified('kickedUsers');
      }
      if (userKickEntry) {
        const remainingMs = Math.max(0, new Date(userKickEntry.expiresAt).getTime() - now);
        const totalMins = Math.max(1, Math.ceil(remainingMs / 60000));
        const hrs = Math.floor(totalMins / 60);
        const mins = totalMins % 60;
        const timeText = hrs > 0 ? `${hrs}h ${mins}m` : `${mins}m`;
        throw new Error(`You were kicked from this room and cannot rejoin for 24 hours (${timeText} remaining)`);
      }
    }

    return prunedExpired;
  }

  /**
   * Viewer joins a livestream
   */
  public async joinLiveStream(userId: string, channelName: string) {
    AppLogger.info(`[LiveStreamService: joinLiveStream] Entered. userId=${userId}, channelName=${channelName}`);
    if (!mongoose.Types.ObjectId.isValid(userId)) {
      AppLogger.warn(`[LiveStreamService: joinLiveStream] Invalid user ID format: ${userId}`);
      throw new Error('Invalid user ID');
    }

    const [{ AdminLiveService }, foundStream] = await Promise.all([
      Promise.resolve().then(() => import('../admin/AdminLiveService')),
      this.findRoomByChannelOrAny(channelName, userId),
    ]);
    const adminLiveService = Container.get(AdminLiveService);
    if (await adminLiveService.isUserLiveBanned(userId)) {
      throw new Error('You are banned from live streaming');
    }

    AppLogger.info(`[LiveStreamService: joinLiveStream] Querying stream for channelName=${channelName}, userId=${userId}`);
    const liveStream = foundStream;
    if (!liveStream) {
      AppLogger.warn(`[LiveStreamService: joinLiveStream] Active livestream not found or has ended. channelName=${channelName}`);
      throw new Error('Live stream not found or has ended');
    }

    const prunedKicks = this.assertUserNotBlockedOrKicked(liveStream, userId);

    await this.leaveAllOtherLiveRoomsForUser(userId, liveStream._id, liveStream.channelName);

    const userObjectId = new mongoose.Types.ObjectId(userId);

    let shouldSave = prunedKicks;
    const isHost = liveStream.hostId.toString() === userId;
    const hasOccupiedSeats = Array.isArray(liveStream.seats) &&
      liveStream.seats.some((s: any) => s && s.status === 'occupied' && s.userId);
    const hasOtherViewers = Array.isArray(liveStream.viewers) &&
      liveStream.viewers.some((v: any) => v && v.toString() !== userId);
    const isFreshPartyOrEnded = Boolean(
      liveStream.status !== 'live' ||
      !liveStream.startedAt ||
      (liveStream.roomType !== 'party_room' && liveStream.endedAt) ||
      (!hasOccupiedSeats && !hasOtherViewers && (!liveStream.viewers || liveStream.viewers.length === 0))
    );
    if (isHost && isFreshPartyOrEnded) {
      AppLogger.info(`[LiveStreamService: joinLiveStream] Host entering fresh/revived room; initializing session.`);
      liveStream.startedAt = new Date();
      liveStream.endedAt = undefined;
      liveStream.commentCount = 0;
      liveStream.totalGiftRevenue = 0;
      liveStream.joinedUsers = [userObjectId];
      liveStream.viewers = [userObjectId];
      liveStream.viewerCount = 1;
      shouldSave = true;
    } else if (isHost && liveStream.endedAt) {
      liveStream.endedAt = undefined;
      shouldSave = true;
    }

    if (!liveStream.joinedUsers) {
      liveStream.joinedUsers = [];
    }
    if (!liveStream.joinedUsers.some((id: any) => id.toString() === userId)) {
      liveStream.joinedUsers.push(userObjectId);
      shouldSave = true;
    }

    // Reconcile stale/ghost viewers and ensure current user is present in viewers
    await this.reconcileLiveViewers(liveStream, userId);

    if (shouldSave) {
      await liveStream.save();
      AppLogger.info(`[LiveStreamService: joinLiveStream] Saved updated viewers/joinedUsers in DB. New viewerCount=${liveStream.viewerCount}`);
    } else {
      AppLogger.info(`[LiveStreamService: joinLiveStream] Viewers synced for stream. viewerCount=${liveStream.viewerCount}`);
    }

    if (liveStream.roomType === 'party_room' && isHost) {
      if (!liveStream.seats) liveStream.seats = [];
      const userAlreadyHasSeat = liveStream.seats.some((seat: any) => seat.userId && seat.userId.toString() === userId);
      if (!userAlreadyHasSeat) {
        const hostSeat = liveStream.seats.find((seat: any) => seat.seatIndex === 0 && seat.status === 'open')
          || liveStream.seats.find((seat: any) => seat.status === 'open');
        if (hostSeat) {
          hostSeat.userId = userObjectId;
          hostSeat.status = 'occupied';
          hostSeat.occupiedAt = new Date();
          liveStream.markModified('seats');
          await liveStream.save();
          AppLogger.info(`[LiveStreamService: joinLiveStream] Assigned host userId=${userId} to seatIndex=${hostSeat.seatIndex}`);
          const io = this.getSocketIo();
          if (io) {
            await liveStream.populate(this.seatPopulate());
            const formattedSeats = await this.formatSeats(liveStream.toObject().seats || []);
            const roomAdmins = await this.getRoomAdmins(liveStream.hostId);
            this.broadcastToRoom(liveStream.channelName, 'seat_updated', {
              channelName: liveStream.channelName,
              maxSeats: liveStream.maxSeats || (liveStream.seats ? liveStream.seats.length : 0),
              seats: formattedSeats,
              roomAdmins,
              roomAdmin: roomAdmins
            });
          }
        }
      }
    }

    await this.ensureFreshRoomToken(liveStream, false);

    AppLogger.info(`[LiveStreamService: joinLiveStream] Populating hostId, profileImage, and theme for return payload`);
    const populatedStream = await Room.findById(liveStream._id)
      .populate(this.hostPopulate())
      .populate(this.seatPopulate());

    return await this.populateRoomWithDailyRank(populatedStream || liveStream, userId);
  }

  /**
   * Viewer leaves a livestream
   */
  public async leaveLiveStream(userId: string, channelName: string) {
    AppLogger.info(`[LiveStreamService: leaveLiveStream] Entered. userId=${userId}, channelName=${channelName}`);
    if (!mongoose.Types.ObjectId.isValid(userId)) {
      AppLogger.warn(`[LiveStreamService: leaveLiveStream] Invalid user ID format: ${userId}`);
      throw new Error('Invalid user ID');
    }

    AppLogger.info(`[LiveStreamService: leaveLiveStream] Querying active stream for channelName=${channelName}`);
    const cleanChannel = channelName.replace(/^(live_|room_)+/, '');
    const channelCandidates = Array.from(new Set([
      channelName,
      cleanChannel,
      `live_${cleanChannel}`,
      `live_live_${cleanChannel}`
    ].filter(Boolean)));
    const liveStream = await Room.findOne({ channelName: { $in: channelCandidates }, status: 'live' });
    if (!liveStream) {
      AppLogger.warn(`[LiveStreamService: leaveLiveStream] Active stream not found. Returning null. channelName=${channelName}`);
      return null;
    }

    AppLogger.info(`[LiveStreamService: leaveLiveStream] Found streamId=${liveStream._id}. Removing userId=${userId} from viewers list.`);
    liveStream.viewers = liveStream.viewers.filter(id => id.toString() !== userId);
    liveStream.viewerCount = liveStream.viewers.length;

    // Remove user from seats if party room
    let seatUpdated = false;
    const vacatedSeatIndices: number[] = [];
    if (liveStream.seats && liveStream.seats.length > 0) {
      for (const seat of liveStream.seats) {
        const sUserId = seat.userId
          ? ((seat.userId as any)._id ? (seat.userId as any)._id.toString() : seat.userId.toString())
          : null;
        if (sUserId && sUserId === userId) {
          seat.userId = undefined;
          seat.status = 'open';
          seat.occupiedAt = undefined;
          seatUpdated = true;
          vacatedSeatIndices.push(seat.seatIndex);
        }
      }
    }

    if (seatUpdated) {
      liveStream.markModified('seats');
    }

    await this.reconcileLiveViewers(liveStream);

    try {
      await liveStream.save();
    } catch (saveErr: any) {
      await Room.updateOne(
        { _id: liveStream._id },
        {
          $set: {
            viewers: liveStream.viewers,
            viewerCount: liveStream.viewerCount,
            seats: liveStream.seats
          }
        }
      );
    }

    if (seatUpdated) {
      const io = this.getSocketIo();
      if (io) {
        await liveStream.populate(this.seatPopulate());
        const formattedSeats = await this.formatSeats(liveStream.toObject().seats || []);
        const roomAdmins = await this.getRoomAdmins(liveStream.hostId);
        this.broadcastToRoom(liveStream.channelName, 'seat_updated', {
          channelName: liveStream.channelName,
          maxSeats: liveStream.maxSeats || (liveStream.seats ? liveStream.seats.length : 0),
          seats: formattedSeats,
          viewerCount: liveStream.viewerCount,
          roomAdmins,
          roomAdmin: roomAdmins
        });
        for (const vacatedSeatIndex of vacatedSeatIndices) {
          this.broadcastToRoom(liveStream.channelName, 'seat_vacated', {
            channelName: liveStream.channelName,
            seatIndex: vacatedSeatIndex,
            userId
          });
        }
      }
    }

    AppLogger.info(`[LiveStreamService: leaveLiveStream] Populating hostId, profileImage, and theme for return payload`);
    const populatedStream = await Room.findById(liveStream._id)
      .populate({
        path: 'hostId',
        select: '-password -fcmTokens -otp -mobile -email -whatsapp -hostVerificationCode -coinSellerCoins',
        populate: {
          path: 'profileImage'
        }
      })
      ;

    return await this.populateRoomWithDailyRank(populatedStream || liveStream, userId);
  }



  /**
   * Gets list of all active live streams with optional country filter
   */
  public async getActiveLiveStreams(
    page: number = 1,
    limit: number = 10,
    userId?: string,
    country?: string,
    roomType?: 'livestream' | 'party_room' | 'all',
    filters?: {
      isFollowingRoom?: boolean;
      isMine?: boolean;
      search?: string;
    }
  ) {
    AppLogger.info(`[LiveStreamService: getActiveLiveStreams] Entered. page=${page}, limit=${limit}, userId=${userId}, country=${country}, roomType=${roomType}, filters=${JSON.stringify(filters)}`);

    const query: any = {};

    if (roomType === 'party_room') {
      query.roomType = 'party_room';
    } else if (roomType === 'livestream') {
      query.roomType = 'livestream';
    } else if (roomType === 'all') {
      // no roomType filter - return all rooms
    } else if (!filters?.isMine && !filters?.isFollowingRoom) {
      // Default live feed: strictly livestream only!
      query.roomType = 'livestream';
    }

    // Search filter: search by title, channelName, announcement, roomId, or host's userId/name
    const searchFilter = filters?.search?.trim();
    if (searchFilter) {
      const searchNum = Number(searchFilter);
      const searchConditions: any[] = [
        { title: { $regex: searchFilter, $options: 'i' } },
        { channelName: { $regex: searchFilter, $options: 'i' } },
        { announcement: { $regex: searchFilter, $options: 'i' } }
      ];

      if (!isNaN(searchNum)) {
        searchConditions.push({ roomId: searchNum });
      }

      // Also search by Host's name or numeric userId
      const userConditions: any[] = [
        { name: { $regex: searchFilter, $options: 'i' } },
        { nickName: { $regex: searchFilter, $options: 'i' } }
      ];
      if (!isNaN(searchNum)) {
        userConditions.push({ userId: searchNum });
      }
      const matchedHosts = await User.find({ $or: userConditions }).select('_id');
      if (matchedHosts.length > 0) {
        searchConditions.push({ hostId: { $in: matchedHosts.map(h => h._id) } });
      }

      query.$and = query.$and || [];
      query.$and.push({ $or: searchConditions });
    }

    const isMineFilter = filters?.isMine === true;
    const isFollowingFilter = filters?.isFollowingRoom === true;
    const isMineOrFollowing = isMineFilter || isFollowingFilter;

    if (!isMineOrFollowing && country && country.trim() !== '' && country.trim().toLowerCase() !== 'all') {
      const targetCountry = country.trim();
      const countryConditions: any[] = [];
      if (mongoose.Types.ObjectId.isValid(targetCountry)) {
        countryConditions.push({ _id: new mongoose.Types.ObjectId(targetCountry) });
      }
      countryConditions.push({ name: { $regex: new RegExp(`^${targetCountry}$`, 'i') } });
      countryConditions.push({ code: { $regex: new RegExp(`^${targetCountry}$`, 'i') } });
      countryConditions.push({ name: { $regex: targetCountry, $options: 'i' } });

      const matchingCountries = await Country.find({ $or: countryConditions });
      const countryObjIds = matchingCountries.map(c => c._id);
      const countryNames = matchingCountries.map(c => c.name);
      const countryCodes = matchingCountries.map(c => c.code);

      const userQueryConditions: any[] = [];
      if (countryObjIds.length > 0) {
        userQueryConditions.push({ countryId: { $in: countryObjIds } });
      }
      if (mongoose.Types.ObjectId.isValid(targetCountry)) {
        userQueryConditions.push({ countryId: new mongoose.Types.ObjectId(targetCountry) });
      }
      userQueryConditions.push({ country: { $regex: new RegExp(targetCountry, 'i') } });
      userQueryConditions.push({ countryCode: { $regex: new RegExp(`^${targetCountry}$`, 'i') } });
      if (countryNames.length > 0) {
        userQueryConditions.push({ country: { $in: countryNames } });
      }
      if (countryCodes.length > 0) {
        userQueryConditions.push({ countryCode: { $in: countryCodes } });
        userQueryConditions.push({ country: { $in: countryCodes } });
      }

      const matchingUsers = await User.find({ $or: userQueryConditions }).select('_id');
      const hostIds = matchingUsers.map(u => u._id);
      query.hostId = { $in: hostIds };
    }

    // Filter by isMine and/or isFollowingRoom
    if (isMineFilter && isFollowingFilter) {
      if (userId && mongoose.Types.ObjectId.isValid(userId)) {
        const userObjId = new mongoose.Types.ObjectId(userId);
        const [followedRoomDocs, followedHostDocs] = await Promise.all([
          RoomFollow.find({ userId: userObjId }).select('roomId'),
          Follow.find({ followerId: userObjId, status: 'accepted' }).select('followingId')
        ]);
        const followedRoomIds = followedRoomDocs.map(doc => doc.roomId);
        const followedHostIds = followedHostDocs.map(doc => doc.followingId);

        const targetRoomType = query.roomType || 'party_room';

        // 1. Fetch user's own room (always top priority at index 0 on page 1)
        let myPartyRoom: any = null;
        if (page === 1) {
          const myRoomQuery: any = { hostId: userObjId };
          if (targetRoomType !== 'all') {
            myRoomQuery.roomType = targetRoomType;
          }
          myPartyRoom = await Room.findOne(myRoomQuery)
            .sort({ status: -1, updatedAt: -1, createdAt: -1 })
            .populate({
              path: 'hostId',
              select: '-password -fcmTokens -otp -mobile -email -whatsapp -hostVerificationCode -coinSellerCoins',
              populate: [
                { path: 'profileImage' },
                { path: 'countryId' },
                ...ACTIVE_STORE_POPULATE
              ]
            })
            .populate(this.seatPopulate())
            .populate('roomPhoto');
        }

        // 2. Fetch followed rooms (excluding user's own room)
        const followedOrConditions: any[] = [];
        if (followedRoomIds.length > 0) {
          followedOrConditions.push({ _id: { $in: followedRoomIds } });
        }
        if (followedHostIds.length > 0) {
          followedOrConditions.push({ hostId: { $in: followedHostIds } });
        }

        let followedStreams: any[] = [];
        let totalFollowed = 0;

        if (followedOrConditions.length > 0) {
          const followedQuery: any = {
            $or: followedOrConditions,
            hostId: { $ne: userObjId }
          };
          if (targetRoomType !== 'all') {
            followedQuery.roomType = targetRoomType;
          }
          if (myPartyRoom?._id) {
            followedQuery._id = { $ne: myPartyRoom._id };
          }

          totalFollowed = await Room.countDocuments(followedQuery);

          const followedLimit = myPartyRoom ? Math.max(1, limit - 1) : limit;
          const followedSkip = page === 1 ? 0 : (page - 1) * limit - (myPartyRoom ? 1 : 0);

          followedStreams = await Room.find(followedQuery)
            .populate({
              path: 'hostId',
              select: '-password -fcmTokens -otp -mobile -email -whatsapp -hostVerificationCode -coinSellerCoins',
              populate: [
                { path: 'profileImage' },
                { path: 'countryId' },
                ...ACTIVE_STORE_POPULATE
              ]
            })
            .populate(this.seatPopulate())
            .populate('roomPhoto')
            .sort({ status: -1, viewerCount: -1, createdAt: -1 })
            .skip(Math.max(0, followedSkip))
            .limit(followedLimit);
        }

        const combinedStreams = myPartyRoom ? [myPartyRoom, ...followedStreams] : followedStreams;
        const totalCount = (myPartyRoom ? 1 : 0) + totalFollowed;

        const mappedStreams = (
          await Promise.all(
            combinedStreams.map(async (stream: any) => {
              const streamObj = await this.populateRoomWithDailyRank(stream, userId, true);
              const hostObj = streamObj.hostId;
              const hostIdStr =
                hostObj &&
                (hostObj._id ? hostObj._id.toString() : hostObj.toString());
              const isMine =
                userId && hostIdStr ? hostIdStr === userId.toString() : false;
              const isFollowingRoom = !isMine;
              return {
                ...streamObj,
                isMine,
                isFollowingRoom,
              };
            })
          )
        ).filter((s): s is NonNullable<typeof s> => s !== null);

        AppLogger.info(`[LiveStreamService: getActiveLiveStreams] Mine+Following result: myRoom=${Boolean(myPartyRoom)}, followed=${followedStreams.length}, total=${totalCount}`);

        return {
          streams: mappedStreams,
          pagination: {
            total: totalCount,
            page,
            limit,
            totalPages: Math.ceil(totalCount / limit) || 1
          }
        };
      } else {
        return {
          streams: [],
          pagination: {
            total: 0,
            page,
            limit,
            totalPages: 0
          }
        };
      }
    } else if (filters?.isMine === true) {
      if (userId && mongoose.Types.ObjectId.isValid(userId)) {
        query.hostId = new mongoose.Types.ObjectId(userId);
      } else {
        return {
          streams: [],
          pagination: {
            total: 0,
            page,
            limit,
            totalPages: 0
          }
        };
      }
    } else if (filters?.isFollowingRoom === true) {
      if (userId && mongoose.Types.ObjectId.isValid(userId)) {
        const userObjId = new mongoose.Types.ObjectId(userId);
        const [followedRoomDocs, followedHostDocs] = await Promise.all([
          RoomFollow.find({ userId: userObjId }).select('roomId'),
          Follow.find({ followerId: userObjId, status: 'accepted' }).select('followingId')
        ]);
        const followedRoomIds = followedRoomDocs.map(doc => doc.roomId);
        const followedHostIds = followedHostDocs.map(doc => doc.followingId);

        const orConditions: any[] = [];
        if (followedRoomIds.length > 0) {
          orConditions.push({ _id: { $in: followedRoomIds } });
        }
        if (followedHostIds.length > 0) {
          orConditions.push({ hostId: { $in: followedHostIds } });
        }

        if (orConditions.length === 0) {
          return {
            streams: [],
            pagination: {
              total: 0,
              page,
              limit,
              totalPages: 0
            }
          };
        }
        query.status = 'live';
        query.$or = orConditions;
      } else {
        return {
          streams: [],
          pagination: {
            total: 0,
            page,
            limit,
            totalPages: 0
          }
        };
      }
    } else {
      query.status = 'live';
    }

    // For livestream feed (home page): strictly online and unbanned hosts (Issue 7)
    if (query.roomType === 'livestream' && !filters?.isMine) {
      const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000);
      const activeHosts = await User.find({
        status: { $ne: 'banned' },
        isBanned: { $ne: true },
        $or: [
          { isOnline: true },
          { lastActiveAt: { $gte: tenMinutesAgo } },
        ]
      }).select('_id').lean();
      const activeHostIds = activeHosts.map(h => h._id);

      if (query.hostId && query.hostId.$in) {
        const existingHostIds = query.hostId.$in.map((id: any) => id.toString());
        query.hostId = { $in: activeHostIds.filter(v => existingHostIds.includes(v.toString())) };
      } else if (!query.hostId) {
        query.hostId = { $in: activeHostIds };
      }
    }

    // ─────────────────────────────────────────────────────────────
    // PARTY ROOM DEDICATED 100-POINT RANKING ALGORITHM
    // ─────────────────────────────────────────────────────────────
    if (roomType === 'party_room') {
      const partyRankingService = Container.get(PartyRoomRankingService);
      const io = this.getSocketIo();

      // Resolve followed hosts and country for personalization
      let followedHostIds = new Set<string>();
      let requestingUserCountry: string | undefined;
      if (userId && mongoose.Types.ObjectId.isValid(userId)) {
        try {
          const [followedDocs, reqUser] = await Promise.all([
            Follow.find({ followerId: new mongoose.Types.ObjectId(userId), status: 'accepted' }).select('followingId').lean(),
            User.findById(userId).select('country countryId').lean()
          ]);
          followedHostIds = new Set(followedDocs.map((f: any) => f.followingId.toString()));
          requestingUserCountry = reqUser?.country;
        } catch (_) {}
      }

      // Query all candidate active party rooms matching the filter
      const candidateRooms = await Room.find(query)
        .populate({
          path: 'hostId',
          select: '-password -fcmTokens -otp -mobile -email -whatsapp -hostVerificationCode -coinSellerCoins',
          populate: [
            { path: 'profileImage' },
            { path: 'countryId' },
            ...ACTIVE_STORE_POPULATE
          ]
        })
        .populate(this.seatPopulate())
        .populate('roomPhoto')
        .lean();

      // Filter visible rooms (Item 10: Show/Hide rules)
      const visibleRooms = candidateRooms.filter((r: any) =>
        partyRankingService.shouldShowRoom(r, r.hostId, io)
      );

      // Score each room using the 100-Point Ranking Algorithm
      const scoredRooms = await Promise.all(
        visibleRooms.map(async (stream: any) => {
          const hostObj = stream.hostId;
          const hostIdStr = hostObj?._id?.toString() || hostObj?.toString() || '';
          const isMine = userId && hostIdStr ? hostIdStr === userId.toString() : false;
          const isFollowingRoom = Boolean(userId && followedHostIds.has(hostIdStr));

          const { score, breakdown } = await partyRankingService.calculateRoomScore(
            stream,
            hostObj,
            io,
            userId,
            followedHostIds,
            requestingUserCountry
          );

          return {
            stream,
            isMine,
            isFollowingRoom,
            score,
            breakdown
          };
        })
      );

      // Sort by ranking: isMine (if requested) -> score DESC -> viewerCount DESC -> createdAt DESC
      scoredRooms.sort((a, b) => {
        if (filters?.isMine) {
          if (a.isMine && !b.isMine) return -1;
          if (!a.isMine && b.isMine) return 1;
        }
        if (b.score !== a.score) {
          return b.score - a.score;
        }
        const bViewers = b.stream.viewerCount || 0;
        const aViewers = a.stream.viewerCount || 0;
        if (bViewers !== aViewers) {
          return bViewers - aViewers;
        }
        const bCreated = b.stream.createdAt ? new Date(b.stream.createdAt).getTime() : 0;
        const aCreated = a.stream.createdAt ? new Date(a.stream.createdAt).getTime() : 0;
        return bCreated - aCreated;
      });

      const total = scoredRooms.length;
      const skip = (page - 1) * limit;
      const pagedScored = scoredRooms.slice(skip, skip + limit);

      const mappedStreams = await Promise.all(
        pagedScored.map(async (item) => {
          const streamObj = await this.populateRoomWithDailyRank(item.stream, userId, true);
          return {
            ...streamObj,
            isMine: item.isMine,
            isFollowingRoom: item.isFollowingRoom,
            rankingScore: item.score,
            rankingBreakdown: item.breakdown
          };
        })
      );

      AppLogger.info(`[LiveStreamService: getActiveLiveStreams] Party Room Ranking applied. Total=${total}, Returned=${mappedStreams.length}, TopScore=${mappedStreams[0]?.rankingScore || 0}`);

      return {
        streams: mappedStreams,
        pagination: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit) || 1
        }
      };
    }

    AppLogger.info(`[LiveStreamService: getActiveLiveStreams] Querying active streams with query=${JSON.stringify(query)}...`);
    const ioForSort = this.getSocketIo();
    const buildStreamQuery = (q: any) =>
      q
        .populate({
          path: 'hostId',
          select: '-password -fcmTokens -otp -mobile -email -whatsapp -hostVerificationCode -coinSellerCoins',
          populate: [
            { path: 'profileImage' },
            { path: 'countryId' },
            ...ACTIVE_STORE_POPULATE
          ]
        })
        .populate(this.seatPopulate())
        .populate('roomPhoto');

    let streams: any[];
    let total: number;
    if (roomType === 'livestream' && !filters?.isMine) {
      const paginated = await findOnlineFirstPaginated<any>({
        model: Room,
        baseQuery: query,
        userIdField: 'hostId',
        sortOptions: { status: -1, viewerCount: -1, createdAt: -1 },
        page,
        limit,
        buildQuery: buildStreamQuery,
        ioInstance: ioForSort,
      });
      streams = paginated.docs;
      total = paginated.total;
    } else {
      streams = await buildStreamQuery(
        Room.find(query)
          .sort({ status: -1, viewerCount: -1, createdAt: -1 })
          .skip((page - 1) * limit)
          .limit(limit)
      );
      total = await Room.countDocuments(query);
    }
    AppLogger.info(`[LiveStreamService: getActiveLiveStreams] Successfully retrieved. Found=${streams.length}, Total=${total}`);

    let mappedStreams = (
      await Promise.all(
        streams.map(async (stream: any) => {
          const streamObj = await this.populateRoomWithDailyRank(stream, userId, true);
          const hostObj = streamObj.hostId;
          const hostGender = (hostObj?.gender || '').toLowerCase();
          // Filter male hosts only from default public livestream feed (female only)
          if (
            roomType === 'livestream' &&
            !filters?.isMine &&
            !filters?.isFollowingRoom &&
            hostGender === 'male'
          ) {
            return null;
          }
          const hostIdStr =
            hostObj &&
            (hostObj._id ? hostObj._id.toString() : hostObj.toString());
          const isMine =
            userId && hostIdStr ? hostIdStr === userId.toString() : false;
          const isFollowingRoom = Boolean(streamObj.isFollowingRoom);
          return {
            ...streamObj,
            isMine,
            isFollowingRoom,
          };
        })
      )
    ).filter((s): s is NonNullable<typeof s> => s !== null);

    // If isMine is requested in fallback, ensure user's room is at the top
    if (filters?.isMine) {
      mappedStreams.sort((a: any, b: any) => {
        if (a.isMine && !b.isMine) return -1;
        if (!a.isMine && b.isMine) return 1;
        if (a.status === 'live' && b.status !== 'live') return -1;
        if (a.status !== 'live' && b.status === 'live') return 1;
        return (b.viewerCount || 0) - (a.viewerCount || 0);
      });
    } else if (roomType === 'livestream') {
      mappedStreams = partitionOnlineFirst(mappedStreams, (s: any) => {
        const hObj = s.hostId;
        const hId = hObj && (hObj._id ? hObj._id.toString() : hObj.toString());
        return Boolean((hId && hasUserSocket(hId, ioForSort)) || hObj?.isOnline === true);
      });
    }

    return {
      streams: mappedStreams,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit)
      }
    };
  }

  /**
   * Auto-provisions a default permanent party room for a host user if they don't have one
   */
  public async createDefaultPartyRoomForUser(hostId: string) {
    if (!mongoose.Types.ObjectId.isValid(hostId)) return null;
    const user = await User.findById(hostId).populate('profileImage');
    if (!user) return null;

    const channelName = `party_${hostId}_${Date.now()}`;
    let token = '';
    try {
      token = this.generateAgoraToken(channelName, 0, 'publisher');
    } catch (e) {
      token = '';
    }

    const initialSeats: any[] = [];
    for (let i = 0; i < 8; i++) {
      initialSeats.push({ seatIndex: i, status: 'open', isMuted: false });
    }

    const newRoom = await Room.create({
      hostId: new mongoose.Types.ObjectId(hostId),
      channelName,
      title: `${user.name || 'User'}'s Party Room`,
      roomPhoto: user.profileImage?._id || user.profileImage || undefined,
      roomType: 'party_room',
      partyRoomOption: 'live',
      status: 'ended',
      token,
      viewerCount: 0,
      viewers: [],
      maxSeats: 8,
      seats: initialSeats,
      startedAt: new Date(),
    });

    await this.ensureRoomId(newRoom);
    return newRoom;
  }

  /**
   * Retrieves the active room for a given host user
   */
  public async getActiveRoomForHost(hostId: string, roomType?: 'livestream' | 'party_room') {
    if (!mongoose.Types.ObjectId.isValid(hostId)) {
      throw new Error('Invalid host ID');
    }
    const liveQuery: any = { hostId: new mongoose.Types.ObjectId(hostId), status: 'live' };
    if (roomType === 'livestream' || roomType === 'party_room') {
      liveQuery.roomType = roomType;
    }
    let activeStream = await Room.findOne(liveQuery)
      .populate('roomPhoto')
      .populate('roomTheme')
      .populate(this.seatPopulate())
      .populate({
        path: 'hostId',
        select: '-password -fcmTokens -otp -mobile -email -whatsapp -hostVerificationCode -coinSellerCoins',
        populate: [{ path: 'profileImage' }, { path: 'countryId' }, ...ACTIVE_STORE_POPULATE]
      });

    if (!activeStream) {
      const fallbackQuery: any = { hostId: new mongoose.Types.ObjectId(hostId) };
      if (roomType === 'livestream' || roomType === 'party_room') {
        fallbackQuery.roomType = roomType;
      }
      activeStream = await Room.findOne(fallbackQuery)
        .sort({ status: -1, updatedAt: -1, createdAt: -1 })
        .populate('roomPhoto')
        .populate('roomTheme')
        .populate(this.seatPopulate())
        .populate({
          path: 'hostId',
          select: '-password -fcmTokens -otp -mobile -email -whatsapp -hostVerificationCode -coinSellerCoins',
          populate: [{ path: 'profileImage' }, { path: 'countryId' }, ...ACTIVE_STORE_POPULATE]
        });
    }

    if (!activeStream && roomType === 'party_room') {
      activeStream = await this.createDefaultPartyRoomForUser(hostId);
      if (activeStream) {
        activeStream = await Room.findById(activeStream._id)
          .populate('roomPhoto')
          .populate('roomTheme')
          .populate(this.seatPopulate())
          .populate({
            path: 'hostId',
            select: '-password -fcmTokens -otp -mobile -email -whatsapp -hostVerificationCode -coinSellerCoins',
            populate: [{ path: 'profileImage' }, { path: 'countryId' }, ...ACTIVE_STORE_POPULATE]
          });
      }
    }

    if (activeStream) {
      await this.ensureFreshRoomToken(activeStream, activeStream.status !== 'live');
    }

    return await this.populateRoomWithDailyRank(activeStream, hostId);
  }

  /**
   * Retrieves details of a room by its channelName
   */
  public async getRoomDetails(channelName: string, currentUserId?: string) {
    const liveStream = await this.findRoomByChannelOrAny(channelName, currentUserId);
    if (!liveStream) {
      throw new Error('Room not found');
    }
    if (liveStream.status === 'live') {
      await this.reconcileLiveViewers(liveStream);
    }
    await this.ensureFreshRoomToken(liveStream, false);
    const populated = await Room.findById(liveStream._id)
      .populate(this.hostPopulate())
      .populate(this.seatPopulate());
    return await this.populateRoomWithDailyRank(populated || liveStream, currentUserId);
  }

  /**
   * Gets list of all ended rooms (history)
   */
  public async getRoomHistory(hostId?: string, page: number = 1, limit: number = 10) {
    AppLogger.info(`[LiveStreamService: getRoomHistory] Entered. hostId=${hostId}, page=${page}, limit=${limit}`);
    const query: any = { status: 'ended' };
    if (hostId && mongoose.Types.ObjectId.isValid(hostId)) {
      query.hostId = new mongoose.Types.ObjectId(hostId);
    }

    AppLogger.info(`[LiveStreamService: getRoomHistory] Querying ended streams...`);
    const streams = await Room.find(query)
      .populate({
        path: 'hostId',
        select: '-password -fcmTokens -otp -mobile -email -whatsapp -hostVerificationCode -coinSellerCoins',
        populate: [
          { path: 'profileImage' },
          { path: 'countryId' },
          ...ACTIVE_STORE_POPULATE
        ]
      })
      .sort({ endedAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit);

    const total = await Room.countDocuments(query);
    AppLogger.info(`[LiveStreamService: getRoomHistory] Successfully retrieved. Found=${streams.length}, Total=${total}`);

    return {
      streams,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit)
      }
    };
  }

  /**
   * Helper to populate room host with their daily charm ranking, followers count, and follow status
   */
  public async populateRoomWithDailyRank(room: any, currentUserId?: string, isList: boolean = false) {
    return this.buildLiveRoomPayload(room, currentUserId, isList);
  }

  public async formatSeats(seats: any[]): Promise<any[]> {
    if (!Array.isArray(seats)) return [];
    return Promise.all(seats.map(async (seat: any) => {
      const seatObj = seat?.toObject ? seat.toObject() : { ...seat };
      if (!seatObj?.userId || typeof seatObj.userId !== 'object') return seatObj;
      let seated = seatObj.userId?.toObject ? seatObj.userId.toObject() : { ...seatObj.userId };
      if (seated._id && (!seated.name || typeof seated.activeFrame === 'string')) {
        const populatedSeated = await User.findById(seated._id)
          .select(HOST_SAFE_SELECT)
          .populate('profileImage')
          .populate('countryId')
          .populate([...ACTIVE_STORE_POPULATE] as any);
        if (populatedSeated) {
          seated = populatedSeated.toObject ? populatedSeated.toObject() : populatedSeated;
        }
      }
      seated = await formatUserActiveStoreItems(seated, false);
      const wealthCoins = seated.wealthCoins || 0;
      const charmCoins = seated.charmCoins || 0;
      const [enriched, richLevelInfo, charmLevelInfo] = await Promise.all([
        attachUserCountryAndAge(seated),
        this.levelService.getLevelInfoForCoins(wealthCoins, 'rich'),
        this.levelService.getLevelInfoForCoins(charmCoins, 'charm'),
      ]);
      const seatedRichLvl = typeof richLevelInfo?.currentLevel?.levelNumber === 'number' ? richLevelInfo.currentLevel.levelNumber : 0;
      const seatedCharmLvl = typeof charmLevelInfo?.currentLevel?.levelNumber === 'number' ? charmLevelInfo.currentLevel.levelNumber : 0;
      enriched.level = seatedRichLvl;
      enriched.levelNumber = seatedRichLvl;
      enriched.wealthLevel = seatedRichLvl;
      enriched.charmLevel = seatedCharmLvl;
      enriched.richLevelInfo = richLevelInfo;
      enriched.charmLevelInfo = charmLevelInfo;
      enriched.levelInfo = richLevelInfo;
      return { ...seatObj, userId: enriched };
    }));
  }

  public async buildLiveRoomPayload(room: any, currentUserId?: string, isList: boolean = false) {
    if (!room) return room;

    if (isList) {
      const roomObj = room.toObject ? room.toObject() : { ...room };
      roomObj.roomId = room.roomId ?? roomObj.roomId ?? null;
      roomObj.room_id = roomObj.roomId ?? null;

      if (roomObj.hostId) {
        let host = roomObj.hostId.toObject ? roomObj.hostId.toObject() : { ...roomObj.hostId };
        const hostIdStr = host._id ? host._id.toString() : (typeof host === 'string' ? host : '');
        const wealthCoins = Number(host.wealthCoins ?? 0);
        const charmCoins = Number(host.charmCoins ?? 0);
        const [richInfo, charmInfo] = await Promise.all([
          this.levelService.getLevelInfoForCoins(wealthCoins, 'rich').catch(() => null),
          this.levelService.getLevelInfoForCoins(charmCoins, 'charm').catch(() => null),
        ]);
        const richLevelNum = typeof richInfo?.currentLevel?.levelNumber === 'number' ? richInfo.currentLevel.levelNumber : 0;
        const charmLevelNum = typeof charmInfo?.currentLevel?.levelNumber === 'number' ? charmInfo.currentLevel.levelNumber : 0;
        const isOnline = Boolean(host.isOnline);

        host.id = host._id || null;
        host.userId = host.userId ?? null;
        host.name = host.name ?? null;
        host.profileImage = host.profileImage ?? null;
        if (host.profileImage && typeof host.profileImage === 'object' && host.profileImage.url) {
          host.profileImageUrl = { url: host.profileImage.url };
        } else if (typeof host.profileImage === 'string') {
          host.profileImageUrl = { url: host.profileImage };
          host.profileImage = { url: host.profileImage };
        } else if (host.profileImageUrl && typeof host.profileImageUrl === 'object' && host.profileImageUrl.url) {
          host.profileImage = { url: host.profileImageUrl.url };
        }
        host.level = richLevelNum;
        host.levelNumber = richLevelNum;
        host.wealthLevel = richLevelNum;
        host.charmLevel = charmLevelNum;
        host.isOnline = isOnline;
        host.status = roomObj.status === 'live' ? 'live' : (isOnline ? 'online' : 'offline');

        if (host.countryId && typeof host.countryId === 'object') {
          host.country = host.countryId.name || host.country || '';
          host.countryFlag = host.countryId.flag || '';
        }
        roomObj.hostId = host;
      }

      if (roomObj.status === 'live' && Array.isArray(roomObj.viewers)) {
        const io = this.getSocketIo();
        const roomsMap: Map<string, Set<string>> | undefined = io?.sockets?.adapter?.rooms;
        if (roomsMap) {
          const seatUserIds = new Set<string>(
            Array.isArray(roomObj.seats)
              ? roomObj.seats
                  .filter((s: any) => s && s.status === 'occupied' && s.userId)
                  .map((s: any) => (s.userId._id ? s.userId._id.toString() : s.userId.toString()))
              : []
          );
          const uniqueActive = new Set<string>(seatUserIds);
          for (const v of roomObj.viewers) {
            const vid = v?._id ? v._id.toString() : v?.toString?.() || '';
            if (!vid) continue;
            if ((roomsMap.get(`user_${vid}`)?.size || 0) > 0 || seatUserIds.has(vid)) {
              uniqueActive.add(vid);
            }
          }
          roomObj.viewerCount = uniqueActive.size;
        } else {
          roomObj.viewerCount = roomObj.viewerCount || roomObj.viewers.length || 0;
        }
      } else {
        roomObj.viewerCount = roomObj.viewerCount || 0;
      }
      roomObj.totalMember = roomObj.roomFollowerCount || roomObj.viewerCount || 0;
      roomObj.maxSeats = roomObj.maxSeats && roomObj.maxSeats > 0
        ? roomObj.maxSeats
        : (Array.isArray(roomObj.seats) && roomObj.seats.length > 0 ? roomObj.seats.length : 10);
      if (Array.isArray(roomObj.seats)) {
        roomObj.seats = roomObj.seats
          .map((seat: any) => {
            const s = seat?.toObject ? seat.toObject() : { ...seat };
            if (s.userId && typeof s.userId === 'object') {
              const u = s.userId.toObject ? s.userId.toObject() : { ...s.userId };
              if (u.profileImage && typeof u.profileImage === 'object' && u.profileImage.url) {
                u.profileImageUrl = { url: u.profileImage.url };
              }
              s.userId = u;
            }
            return s;
          })
          .sort((a: any, b: any) => (Number(a?.seatIndex ?? 0) - Number(b?.seatIndex ?? 0)));
      }
      roomObj.isMine = currentUserId && roomObj.hostId?._id ? roomObj.hostId._id.toString() === currentUserId.toString() : false;
      roomObj.isFollowingRoom = false;
      return roomObj;
    }

    await this.ensureRoomId(room);

    const roomObj = room.toObject ? room.toObject() : { ...room };
    roomObj.roomId = room.roomId ?? roomObj.roomId ?? null;
    roomObj.room_id = roomObj.roomId ?? null;

    if (roomObj.hostId) {
      if (roomObj.hostId.toObject) {
        roomObj.hostId = roomObj.hostId.toObject();
      } else if (typeof roomObj.hostId === 'object' && !roomObj.hostId._id && mongoose.Types.ObjectId.isValid(roomObj.hostId)) {
        const populatedHost = await User.findById(roomObj.hostId)
          .select(HOST_SAFE_SELECT)
          .populate('profileImage')
          .populate('countryId')
          .populate([...ACTIVE_STORE_POPULATE] as any);
        roomObj.hostId = populatedHost ? (populatedHost.toObject ? populatedHost.toObject() : populatedHost) : roomObj.hostId;
      }

      if (roomObj.hostId._id && (!roomObj.hostId.activeFrame || typeof roomObj.hostId.activeFrame === 'string')) {
        const populatedHost = await User.findById(roomObj.hostId._id)
          .select(HOST_SAFE_SELECT)
          .populate('profileImage')
          .populate('countryId')
          .populate([...ACTIVE_STORE_POPULATE] as any);
        if (populatedHost) {
          roomObj.hostId = populatedHost.toObject ? populatedHost.toObject() : populatedHost;
        }
      }

      roomObj.hostId = await formatUserActiveStoreItems(roomObj.hostId, true);

      const host = roomObj.hostId;
      const hostIdStr = host._id ? host._id.toString() : host.toString();

      if (host.countryId && !host.countryId.name && mongoose.Types.ObjectId.isValid(host.countryId)) {
        host.countryId = await Country.findById(host.countryId);
      }

      const dailyRank = await this.getHostDailyCharmRank(hostIdStr);
      const followersCount = await Follow.countDocuments({ followingId: hostIdStr, status: 'accepted' });
      const isFollowing = currentUserId
        ? !!(await Follow.findOne({ followerId: currentUserId, followingId: hostIdStr, status: 'accepted' }))
        : false;

      const wealthCoins = host.wealthCoins || 0;
      const charmCoins = host.charmCoins || 0;
      const richLevelInfo = await this.levelService.getLevelInfoForCoins(wealthCoins, 'rich');
      const charmLevelInfo = await this.levelService.getLevelInfoForCoins(charmCoins, 'charm');
      const isOnline = Boolean(host.isOnline);

      const richLevelNum = typeof richLevelInfo?.currentLevel?.levelNumber === 'number' ? richLevelInfo.currentLevel.levelNumber : 0;
      const charmLevelNum = typeof charmLevelInfo?.currentLevel?.levelNumber === 'number' ? charmLevelInfo.currentLevel.levelNumber : 0;

      host.id = host._id || null;
      host.userId = host.userId ?? null;
      host.name = host.name ?? null;
      host.profileImage = host.profileImage ?? null;
      host.level = richLevelNum;
      host.levelNumber = richLevelNum;
      host.wealthLevel = richLevelNum;
      host.charmLevel = charmLevelNum;
      host.richLevelInfo = richLevelInfo;
      host.charmLevelInfo = charmLevelInfo;
      host.levelInfo = richLevelInfo;
      host.isOnline = isOnline;
      host.status = roomObj.status === 'live' ? 'live' : (isOnline ? 'online' : 'offline');
      host.charmRankingDaily = dailyRank;
      host.followersCount = followersCount;
      host.isFollowing = isFollowing;
      await attachUserCountryAndAge(host);
    }

    if (Array.isArray(roomObj.seats)) {
      roomObj.seats = await this.formatSeats(roomObj.seats);
    }

    const hostIdStr = roomObj.hostId
      ? (roomObj.hostId._id ? roomObj.hostId._id.toString() : roomObj.hostId.toString())
      : '';
    const isMine = currentUserId && hostIdStr ? hostIdStr === currentUserId.toString() : false;

    let isFollowingRoom = false;
    if (currentUserId) {
      const isRoomFollowed = roomObj._id && mongoose.Types.ObjectId.isValid(roomObj._id)
        ? !!(await RoomFollow.exists({ userId: new mongoose.Types.ObjectId(currentUserId), roomId: roomObj._id }))
        : false;
      const isHostFollowed = hostIdStr && mongoose.Types.ObjectId.isValid(hostIdStr)
        ? !!(await Follow.exists({ followerId: new mongoose.Types.ObjectId(currentUserId), followingId: new mongoose.Types.ObjectId(hostIdStr), status: 'accepted' }))
        : false;
      isFollowingRoom = isRoomFollowed || isHostFollowed;
    }

    roomObj.isMine = isMine;
    roomObj.isFollowingRoom = isFollowingRoom;
    roomObj.roomFollowerCount = roomObj.roomFollowerCount || 0;
    roomObj.totalMember = roomObj.roomFollowerCount || 0;
    const hasExplicitRoomMax = typeof roomObj.maxSeats === 'number' && roomObj.maxSeats > 0;
    const seatsLen = Array.isArray(roomObj.seats) ? roomObj.seats.length : 0;
    roomObj.maxSeats = hasExplicitRoomMax ? roomObj.maxSeats : (seatsLen > 0 ? seatsLen : 10);
    roomObj.viewerCount = roomObj.viewerCount || 0;
    roomObj.totalGiftRevenue = roomObj.totalGiftRevenue || 0;
    roomObj.currentMusic = this.formatCurrentMusic(roomObj.currentMusic);

    let populatedRoomPhoto: any = roomObj.roomPhoto;
    if (populatedRoomPhoto && mongoose.Types.ObjectId.isValid(populatedRoomPhoto) && !populatedRoomPhoto.url) {
      try {
        const MediaModel = mongoose.model('Media');
        populatedRoomPhoto = await MediaModel.findById(populatedRoomPhoto);
      } catch (e) {
        // ignore
      }
    }

    if (roomObj.hostId) {
      const hostIdStr = roomObj.hostId._id ? roomObj.hostId._id.toString() : roomObj.hostId.toString();
      const roomSetting = await RoomSetting.findOne({ hostId: hostIdStr })
        .populate({ path: 'roomTheme', populate: { path: 'media' } })
        .populate({ path: 'gameId', populate: { path: 'image' } })
        .populate('roomPhoto')
        .populate({
          path: 'admins',
          select: '-password -fcmTokens -otp -mobile -email -whatsapp -hostVerificationCode -coinSellerCoins',
          populate: { path: 'profileImage' }
        });
      if (roomSetting) {
        roomObj.roomTheme = roomSetting.roomTheme ?? null;
        roomObj.gameId = roomSetting.gameId ?? null;
        roomObj.muteAllSeats = roomSetting.muteAllSeats;
        if (!hasExplicitRoomMax && seatsLen === 0 && roomSetting.maxSeats && roomSetting.maxSeats > 0) {
          roomObj.maxSeats = roomSetting.maxSeats;
        }
        roomObj.announcement = roomSetting.announcement ?? null;
        roomObj.roomAdmins = roomSetting.admins || [];
        roomObj.roomAdmin = roomSetting.admins || [];
        if (!populatedRoomPhoto && roomSetting.roomPhoto) {
          populatedRoomPhoto = roomSetting.roomPhoto;
        }
      } else {
        roomObj.roomTheme = roomObj.roomTheme ?? null;
        roomObj.gameId = roomObj.gameId ?? null;
        roomObj.announcement = roomObj.announcement ?? null;
        roomObj.roomAdmins = [];
        roomObj.roomAdmin = [];
      }
    }

    if (roomObj.roomType === 'party_room') {
      const targetMax = (typeof roomObj.maxSeats === 'number' && roomObj.maxSeats > 0) ? roomObj.maxSeats : 10;
      const byIndex = new Map<number, any>();
      if (Array.isArray(roomObj.seats)) {
        for (const s of roomObj.seats) {
          const idx = Number(s?.seatIndex);
          if (!Number.isNaN(idx) && idx >= 0 && idx < targetMax && !byIndex.has(idx)) {
            byIndex.set(idx, s);
          }
        }
      }
      const normalizedSeats: any[] = [];
      for (let i = 0; i < targetMax; i++) {
        normalizedSeats.push(
          byIndex.get(i) || {
            seatIndex: i,
            status: 'open',
            isMuted: Boolean(roomObj.muteAllSeats),
          }
        );
      }
      roomObj.seats = normalizedSeats;
      roomObj.maxSeats = targetMax;
    }

    if (!populatedRoomPhoto && roomObj.hostId?.profileImage) {
      populatedRoomPhoto = roomObj.hostId.profileImage;
    }

    let finalPhoto = populatedRoomPhoto ? (populatedRoomPhoto.toObject ? populatedRoomPhoto.toObject() : populatedRoomPhoto) : null;
    if (typeof finalPhoto === 'string' && (finalPhoto.startsWith('http://') || finalPhoto.startsWith('https://') || finalPhoto.startsWith('/'))) {
      finalPhoto = { url: finalPhoto };
    }
    roomObj.roomPhoto = finalPhoto;
    roomObj.room_photo = finalPhoto;
    roomObj.photo = finalPhoto;

    if (currentUserId && roomObj.channelName) {
      const uid = this.agoraUidFromUserId(currentUserId);
      roomObj.viewerToken = this.generateAgoraToken(roomObj.channelName, uid, 'subscriber');
    } else {
      roomObj.viewerToken = null;
    }

    if (currentUserId) {
      const me = await User.findById(currentUserId)
        .select('name userId profileImage bio isPremium activeFrame activeEntry activeChatBubble activeTheme activeRide wealthCoins charmCoins isCoinseller isCoinsellerActive isBd isCustomerService isCs isAgency isBecomeHost isAgencyHost userRole agency ownedAgency selectedRoleTag')
        .populate('profileImage')
        .populate([...ACTIVE_STORE_POPULATE] as any);
      const meFormatted = await formatUserActiveStoreItems(me, true);
      const meObj = meFormatted ? (meFormatted.toObject ? meFormatted.toObject() : meFormatted) : null;
      roomObj.currentUser = meObj
        ? {
          id: meObj._id,
          userId: meObj.userId ?? null,
          name: meObj.name ?? null,
          profileImage: meObj.profileImage ?? null,
          isFollowing: roomObj.hostId?.isFollowing ?? false,
          isFollowingRoom,
          activeFrame: meObj.activeFrame ?? null,
          frame: meObj.frame ?? null,
          activeEntry: meObj.activeEntry ?? null,
          entry: meObj.entry ?? null,
          activeChatBubble: meObj.activeChatBubble ?? null,
          chatBubble: meObj.chatBubble ?? null,
          chat_bubble: meObj.chat_bubble ?? null,
          activeTheme: meObj.activeTheme ?? null,
          theme: meObj.theme ?? null,
          activeRide: meObj.activeRide ?? null,
          ride: meObj.ride ?? null,
          activeStoreItems: meObj.activeStoreItems ?? [],
          activeItems: meObj.activeItems ?? [],
          purchasedStoreItems: meObj.purchasedStoreItems ?? [],
          purchasedItems: meObj.purchasedItems ?? [],
        }
        : null;
    } else {
      roomObj.currentUser = null;
    }

    return roomObj;
  }

  // ==========================================
  // New Seat Management Methods (Taka App Flow)
  // ==========================================

  public async getRoomSettings(hostId: string, channelName?: string) {
    AppLogger.info(`[LiveStreamService: getRoomSettings] hostId=${hostId}, channelName=${channelName}`);
    let targetHostId = hostId;
    let activeStream: any = null;
    if (channelName) {
      activeStream = await Room.findOne({ channelName });
      if (activeStream) {
        targetHostId = activeStream.hostId.toString();
      }
    }
    if (!activeStream) {
      activeStream = await Room.findOne({ hostId: targetHostId, status: 'live' });
    }

    let roomSetting = await RoomSetting.findOne({ hostId: targetHostId })
      .populate({
        path: 'roomTheme',
        populate: { path: 'media' }
      })
      .populate({
        path: 'gameId',
        populate: { path: 'image' }
      })
      .populate({
        path: 'admins',
        select: '-password -fcmTokens -otp -mobile -email -whatsapp -hostVerificationCode -coinSellerCoins',
        populate: { path: 'profileImage' }
      });

    if (!roomSetting) {
      roomSetting = await RoomSetting.create({ hostId: targetHostId });
    }

    const settingsPayload = (roomSetting.toObject ? roomSetting.toObject() : roomSetting) as any;
    settingsPayload.roomTheme = settingsPayload.roomTheme || null;
    settingsPayload.gameId = settingsPayload.gameId || null;
    settingsPayload.themeid = settingsPayload.roomTheme;
    settingsPayload.gameid = settingsPayload.gameId;

    if (activeStream) {
      settingsPayload.roomType = activeStream.roomType;
      settingsPayload.partyRoomOption = activeStream.partyRoomOption;
      if (activeStream.maxSeats) {
        settingsPayload.maxSeats = activeStream.maxSeats;
      }
    } else {
      const latestStream = await Room.findOne({ hostId: targetHostId }).sort({ createdAt: -1 });
      settingsPayload.roomType = latestStream ? latestStream.roomType : 'livestream';
      settingsPayload.partyRoomOption = latestStream ? latestStream.partyRoomOption : 'live';
      if (latestStream && latestStream.maxSeats) {
        settingsPayload.maxSeats = latestStream.maxSeats;
      }
    }

    AppLogger.info(`[LiveStreamService: getRoomSettings] Returning settings with populated gameId and themeid`);
    return settingsPayload;
  }

  public async updateRoomSettings(userId: string, data: { channelName?: string; hostId?: string; maxSeats?: number; admins?: string[]; roomTheme?: string; themeid?: string; announcement?: string; muteAllSeats?: boolean; gameId?: string; gameid?: string; title?: string; partyRoomOption?: string }) {
    AppLogger.info(`[LiveStreamService: updateRoomSettings] userId=${userId}, data=${JSON.stringify(data)}`);
    let targetHostId = userId;
    if (data.channelName) {
      const activeStream = await Room.findOne({ channelName: data.channelName });
      if (activeStream) {
        const isAuthorized = await this.verifyAdmin(userId, activeStream.hostId.toString());
        if (isAuthorized) {
          targetHostId = activeStream.hostId.toString();
        }
      }
    }

    let roomSetting = await RoomSetting.findOne({ hostId: targetHostId });
    if (!roomSetting) {
      roomSetting = await RoomSetting.create({ hostId: targetHostId });
    }

    if (data.maxSeats !== undefined) roomSetting.maxSeats = data.maxSeats;
    if (data.admins !== undefined) roomSetting.admins = data.admins.slice(0, 5).map(id => new mongoose.Types.ObjectId(id));
    if (data.roomTheme !== undefined) roomSetting.roomTheme = new mongoose.Types.ObjectId(data.roomTheme);
    if (data.themeid !== undefined) roomSetting.roomTheme = new mongoose.Types.ObjectId(data.themeid);
    if (data.announcement !== undefined) roomSetting.announcement = data.announcement;
    if (data.muteAllSeats !== undefined) roomSetting.muteAllSeats = data.muteAllSeats;
    if (data.gameId !== undefined) roomSetting.gameId = new mongoose.Types.ObjectId(data.gameId);
    if (data.gameid !== undefined) roomSetting.gameId = new mongoose.Types.ObjectId(data.gameid);

    await roomSetting.save();

    // If there is an active room, update room properties and notify all users via socket
    const activeStream = await this.findRoomByChannelOrAny(data.channelName, targetHostId);
    if (activeStream) {
      if (data.maxSeats !== undefined && data.maxSeats > 0) {
        activeStream.maxSeats = data.maxSeats;
        activeStream.seats = activeStream.seats || [];
        if (activeStream.seats.length < data.maxSeats) {
          for (let i = activeStream.seats.length; i < data.maxSeats; i++) {
            activeStream.seats.push({
              seatIndex: i,
              status: 'open',
              isMuted: data.muteAllSeats === true,
              isLocked: false
            } as any);
          }
        } else if (activeStream.seats.length > data.maxSeats) {
          activeStream.seats = activeStream.seats.slice(0, data.maxSeats);
        }
      }
      if (data.announcement !== undefined) {
        activeStream.announcement = data.announcement;
      }
      if (data.title !== undefined) {
        activeStream.title = data.title;
      }
      if (data.partyRoomOption !== undefined) {
        activeStream.partyRoomOption = data.partyRoomOption as any;
      }
      if (data.roomTheme !== undefined || data.themeid !== undefined) {
        activeStream.roomTheme = new mongoose.Types.ObjectId(data.roomTheme || data.themeid);
      }
      if (data.muteAllSeats !== undefined) {
        if (activeStream.seats) {
          for (const seat of activeStream.seats) {
            if (seat.status === 'occupied') {
              seat.isMuted = data.muteAllSeats;
            } else {
              seat.isMuted = false;
            }
          }
        }
      }

      await activeStream.save();
      await activeStream.populate(this.seatPopulate());

      const io = this.getSocketIo();
      if (io) {
        const roomAdmins = await this.getRoomAdmins(activeStream.hostId);
        const settingsPayload = (roomSetting.toObject ? roomSetting.toObject() : roomSetting) as any;
        settingsPayload.allMute = roomSetting.muteAllSeats;
        settingsPayload.maxSeats = activeStream.maxSeats;
        settingsPayload.announcement = activeStream.announcement;
        settingsPayload.title = activeStream.title;
        settingsPayload.partyRoomOption = activeStream.partyRoomOption;
        settingsPayload.roomTheme = activeStream.roomTheme;

        // 1. Broadcast room_settings_updated to everyone in the room
        this.broadcastToRoom(activeStream.channelName, 'room_settings_updated', settingsPayload);

        // 2. ALWAYS broadcast seat_updated so all devices redraw the updated seat list instantly
        this.broadcastToRoom(activeStream.channelName, 'seat_updated', {
          channelName: activeStream.channelName,
          maxSeats: activeStream.maxSeats,
          seats: activeStream.toObject().seats,
          roomAdmins,
          roomAdmin: roomAdmins
        });

        if (data.muteAllSeats !== undefined) {
          this.broadcastToRoom(
            activeStream.channelName,
            data.muteAllSeats ? 'all_seats_muted' : 'all_seats_unmuted',
            { channelName: activeStream.channelName }
          );
        }
      }
    }

    const finalObj = (roomSetting.toObject ? roomSetting.toObject() : roomSetting) as any;
    finalObj.allMute = roomSetting.muteAllSeats;
    finalObj.roomTheme = finalObj.roomTheme || null;
    finalObj.gameId = finalObj.gameId || null;
    finalObj.themeid = finalObj.roomTheme;
    finalObj.gameid = finalObj.gameId;
    return finalObj;
  }

  public async changeSeat(userId: string, channelName: string, newSeatIndex: number) {
    AppLogger.info(`[LiveStreamService: changeSeat] userId=${userId}, channelName=${channelName}, newSeatIndex=${newSeatIndex}`);
    const liveStream = await this.findRoomByChannelOrAny(channelName, userId);
    if (!liveStream) throw new Error('Active room not found');
    if (!liveStream.seats) liveStream.seats = [];

    // Negative index signifies leaving/vacating seat
    if (newSeatIndex < 0) {
      return this.leaveSeat(userId, channelName);
    }

    this.assertUserNotBlockedOrKicked(liveStream, userId);
    await this.leaveAllOtherLiveRoomsForUser(userId, liveStream._id, liveStream.channelName);

    const roomSetting = await RoomSetting.findOne({ hostId: liveStream.hostId });
    const maxSeats = liveStream.maxSeats || roomSetting?.maxSeats || (liveStream.seats && liveStream.seats.length > 0 ? liveStream.seats.length : 10);
    if (newSeatIndex >= maxSeats) {
      throw new Error(`Seat index ${newSeatIndex} is beyond room capacity (${maxSeats} seats)`);
    }
    liveStream.maxSeats = maxSeats;
    if (liveStream.seats.length > maxSeats) liveStream.seats = liveStream.seats.filter((s: any) => s.seatIndex < maxSeats);



    // Ensure all seats up to maxSeats exist
    for (let i = 0; i < maxSeats; i++) {
      if (!liveStream.seats.find((s: any) => s.seatIndex === i)) {
        liveStream.seats.push({
          seatIndex: i,
          status: 'open',
          isMuted: false,
          isLocked: false,
        });
      }
    }

    const targetSeat = liveStream.seats.find((s: any) => s.seatIndex === newSeatIndex);
    if (!targetSeat) throw new Error('Seat index not found');
    if (targetSeat.status === 'locked' || targetSeat.isLocked) throw new Error('Seat is locked');

    // If occupied by someone else
    const targetOccupantId = targetSeat.userId
      ? ((targetSeat.userId as any)._id ? (targetSeat.userId as any)._id.toString() : targetSeat.userId.toString())
      : null;
    if (targetOccupantId && targetOccupantId !== userId) {
      throw new Error('Seat is already occupied');
    }

    // Remove user from any other seat in this room
    const defaultSeatMute = Boolean(roomSetting?.muteAllSeats);
    for (const s of liveStream.seats) {
      const sUserId = s.userId
        ? ((s.userId as any)._id ? (s.userId as any)._id.toString() : s.userId.toString())
        : null;
      if (sUserId && sUserId === userId && s.seatIndex !== newSeatIndex) {
        s.userId = undefined;
        s.status = 'open';
        s.occupiedAt = undefined;
        s.isMuted = defaultSeatMute;
      }
    }

    // Assign to new seat and keep seats sorted deterministically by seatIndex
    targetSeat.userId = new mongoose.Types.ObjectId(userId);
    targetSeat.status = 'occupied';
    targetSeat.occupiedAt = new Date();
    liveStream.seats.sort((a: any, b: any) => Number(a.seatIndex ?? 0) - Number(b.seatIndex ?? 0));

    liveStream.markModified('seats');
    await this.reconcileLiveViewers(liveStream, userId);
    try {
      await liveStream.save();
    } catch (saveErr: any) {
      await Room.updateOne(
        { _id: liveStream._id },
        { $set: { seats: liveStream.seats, maxSeats: liveStream.maxSeats, viewers: liveStream.viewers, viewerCount: liveStream.viewerCount } }
      );
    }
    await liveStream.populate(this.seatPopulate());
    const formattedSeats = await this.formatSeats(liveStream.toObject().seats);
    const roomAdmins = await this.getRoomAdmins(liveStream.hostId);

    const io = this.getSocketIo();
    if (io) {
      this.broadcastToRoom(liveStream.channelName, 'seat_updated', {
        channelName: liveStream.channelName,
        maxSeats: liveStream.maxSeats || liveStream.seats.length,
        seats: formattedSeats,
        viewerCount: liveStream.viewerCount,
        roomAdmins,
        roomAdmin: roomAdmins
      });
    }

    return liveStream;
  }

  public async joinSeat(userId: string, channelName: string, seatIndex: number) {
    return this.changeSeat(userId, channelName, seatIndex);
  }

  public async leaveSeat(userId: string, channelName: string, requesterId?: string, seatIndex?: number) {
    AppLogger.info(`[LiveStreamService: leaveSeat] userId=${userId}, channelName=${channelName}, requesterId=${requesterId}, seatIndex=${seatIndex}`);
    const liveStream = await this.findRoomByChannelOrAny(channelName, requesterId || userId);
    if (!liveStream || !liveStream.seats) throw new Error('Active room not found');

    if (requesterId && requesterId !== userId) {
      await this.verifyAdmin(requesterId, liveStream.hostId.toString());
    }

    const roomSetting = await RoomSetting.findOne({ hostId: liveStream.hostId }).select('muteAllSeats').lean();
    const defaultSeatMute = Boolean(roomSetting?.muteAllSeats);

    let seatVacated = false;
    let vacatedSeatIndex = -1;
    let resolvedRemovedUserId = userId;
    for (const s of liveStream.seats) {
      const matchSeat = seatIndex !== undefined && seatIndex >= 0 ? s.seatIndex === seatIndex : true;
      const sUserId = s.userId ? (s.userId._id ? s.userId._id.toString() : s.userId.toString()) : null;
      if (matchSeat && sUserId && sUserId === userId) {
        await this.flushSeatMicTime(liveStream.hostId.toString(), s);
        s.userId = undefined;
        s.status = 'open';
        s.occupiedAt = undefined;
        s.isMuted = defaultSeatMute;
        vacatedSeatIndex = s.seatIndex;
        resolvedRemovedUserId = sUserId;
        seatVacated = true;
      }
    }

    // Fallback: If seatIndex was specified by host/admin and seat has an occupant, vacate that seat
    if (!seatVacated && seatIndex !== undefined && seatIndex >= 0 && requesterId && requesterId !== userId) {
      const s = liveStream.seats.find((seat: any) => seat.seatIndex === seatIndex);
      if (s && s.userId) {
        const removedUserId = s.userId._id ? s.userId._id.toString() : s.userId.toString();
        await this.flushSeatMicTime(liveStream.hostId.toString(), s);
        s.userId = undefined;
        s.status = 'open';
        s.occupiedAt = undefined;
        s.isMuted = defaultSeatMute;
        vacatedSeatIndex = s.seatIndex;
        seatVacated = true;
        userId = removedUserId;
        resolvedRemovedUserId = removedUserId;
      }
    }

    if (seatVacated) {
      liveStream.markModified('seats');
      try {
        await liveStream.save();
      } catch (saveErr: any) {
        await Room.updateOne(
          { _id: liveStream._id },
          { $set: { seats: liveStream.seats, maxSeats: liveStream.maxSeats } }
        );
      }
      await liveStream.populate(this.seatPopulate());
      const formattedSeats = await this.formatSeats(liveStream.toObject().seats);
      const roomAdmins = await this.getRoomAdmins(liveStream.hostId);

      const io = this.getSocketIo();
      if (io) {
        this.broadcastToRoom(liveStream.channelName, 'seat_updated', {
          channelName: liveStream.channelName,
          maxSeats: liveStream.maxSeats || liveStream.seats.length,
          seats: formattedSeats,
          roomAdmins,
          roomAdmin: roomAdmins
        });
        this.broadcastToRoom(liveStream.channelName, 'seat_vacated', {
          channelName: liveStream.channelName,
          seatIndex: vacatedSeatIndex,
          userId: resolvedRemovedUserId
        });
        if (resolvedRemovedUserId && requesterId && requesterId !== resolvedRemovedUserId) {
          io.to(`user_${resolvedRemovedUserId}`).emit('seat_removed', {
            channelName: liveStream.channelName,
            seatIndex: vacatedSeatIndex,
            userId: resolvedRemovedUserId,
            message: 'You have been removed from the seat'
          });
        }
      }
    }

    return liveStream;
  }

  public async lockSeat(requesterId: string, channelName: string, seatIndex: number, lock: boolean) {
    AppLogger.info(`[LiveStreamService: lockSeat] requesterId=${requesterId}, channelName=${channelName}, seatIndex=${seatIndex}, lock=${lock}`);
    const liveStream = await this.findRoomByChannelOrAny(channelName, requesterId);
    if (!liveStream) throw new Error('Active room not found');
    if (!liveStream.seats) liveStream.seats = [];

    await this.verifyAdmin(requesterId, liveStream.hostId.toString());

    let seat = liveStream.seats.find((s: any) => s.seatIndex === seatIndex);
    if (!seat) {
      const maxSeats = liveStream.maxSeats || 20;
      if (seatIndex >= 0 && seatIndex < maxSeats) {
        const newSeat: any = {
          seatIndex,
          status: lock ? 'locked' : 'open',
          isMuted: false,
          isLocked: lock
        };
        liveStream.seats.push(newSeat);
        seat = newSeat;
      } else {
        throw new Error('Seat index not found');
      }
    }

    if (lock) {
      if (seat.userId) throw new Error('Cannot lock an occupied seat. Remove user first.');
      seat.status = 'locked';
    } else {
      seat.status = 'open';
    }

    await liveStream.save();
    const io = this.getSocketIo();
    if (io) {
      await liveStream.populate(this.seatPopulate());
      const roomAdmins = await this.getRoomAdmins(liveStream.hostId);
      const formattedSeats = await this.formatSeats(liveStream.toObject().seats);
      this.broadcastToRoom(liveStream.channelName, 'seat_updated', {
        channelName: liveStream.channelName,
        maxSeats: liveStream.maxSeats || liveStream.seats.length,
        seats: formattedSeats,
        roomAdmins,
        roomAdmin: roomAdmins
      });
    }

    return liveStream;
  }

  public async muteSeat(requesterId: string, channelName: string, seatIndex: number, mute: boolean) {
    AppLogger.info(`[LiveStreamService: muteSeat] requesterId=${requesterId}, channelName=${channelName}, seatIndex=${seatIndex}, mute=${mute}`);
    const liveStream = await this.findRoomByChannelOrAny(channelName, requesterId);
    if (!liveStream) throw new Error('Active room not found');
    if (!liveStream.seats) liveStream.seats = [];

    let seat = liveStream.seats.find((s: any) => s.seatIndex === seatIndex);
    const occupantId = seat && seat.userId ? (seat.userId._id ? seat.userId._id.toString() : seat.userId.toString()) : null;
    const isOwnSeat = occupantId && occupantId === requesterId;
    if (!isOwnSeat) {
      await this.verifyAdmin(requesterId, liveStream.hostId.toString());
    }

    if (!seat) {
      const maxSeats = liveStream.maxSeats || 20;
      if (seatIndex >= 0 && seatIndex < maxSeats) {
        const newSeat: any = {
          seatIndex,
          status: 'open',
          isMuted: mute,
          isLocked: false
        };
        liveStream.seats.push(newSeat);
        seat = newSeat;
      } else {
        throw new Error('Seat index not found');
      }
    }

    seat.isMuted = mute;

    liveStream.markModified('seats');
    await liveStream.save();

    const io = this.getSocketIo();
    if (io) {
      await liveStream.populate(this.seatPopulate());

      const userObj = seat.userId ? (seat.userId as any) : null;
      const userIdStr = userObj ? (userObj._id ? userObj._id.toString() : userObj.toString()) : null;

      const roomAdmins = await this.getRoomAdmins(liveStream.hostId);
      const formattedSeats = await this.formatSeats(liveStream.toObject().seats);
      this.broadcastToRoom(liveStream.channelName, 'seat_updated', {
        channelName: liveStream.channelName,
        maxSeats: liveStream.maxSeats || liveStream.seats.length,
        seats: formattedSeats,
        roomAdmins,
        roomAdmin: roomAdmins
      });
      this.broadcastToRoom(liveStream.channelName, mute ? 'seat_muted' : 'seat_unmuted', {
        channelName: liveStream.channelName,
        seatIndex,
        isMuted: mute,
        userId: userIdStr,
        user: userObj
      });
    }

    return liveStream;
  }

  public async muteAllSeats(requesterId: string, channelName: string, mute: boolean) {
    AppLogger.info(`[LiveStreamService: muteAllSeats] requesterId=${requesterId}, channelName=${channelName}, mute=${mute}`);
    const liveStream = await this.findRoomByChannelOrAny(channelName, requesterId);
    if (!liveStream) throw new Error('Active room not found');

    await this.verifyAdmin(requesterId, liveStream.hostId.toString());

    const roomSetting = await RoomSetting.findOne({ hostId: liveStream.hostId });
    if (roomSetting) {
      roomSetting.muteAllSeats = mute;
      await roomSetting.save();
    }

    // Update isMuted flag on every seat (same as single muteSeat)
    if (liveStream.seats) {
      for (const seat of liveStream.seats) {
        if (seat.status === 'occupied') {
          seat.isMuted = mute;
        } else {
          seat.isMuted = false;
        }
      }
    }

    liveStream.markModified('seats');
    await liveStream.save();

    const io = this.getSocketIo();
    if (io) {
      await liveStream.populate(this.seatPopulate());

      const roomAdmins = await this.getRoomAdmins(liveStream.hostId);
      const formattedSeats = await this.formatSeats(liveStream.toObject().seats);

      // Emit seat_updated with populated seats (same as muteSeat does)
      this.broadcastToRoom(liveStream.channelName, 'seat_updated', {
        channelName: liveStream.channelName,
        maxSeats: liveStream.maxSeats || (liveStream.seats ? liveStream.seats.length : 0),
        seats: formattedSeats,
        roomAdmins,
        roomAdmin: roomAdmins
      });

      // Emit all_seats_muted/unmuted event for UI
      this.broadcastToRoom(liveStream.channelName, mute ? 'all_seats_muted' : 'all_seats_unmuted', { channelName: liveStream.channelName });

      // Emit room_updated so clients get the new muteAllSeats boolean (no longer on room, but they will receive the event)
      this.broadcastToRoom(liveStream.channelName, 'room_updated', liveStream);
    }

    return liveStream;
  }

  public async kickUser(requesterId: string, channelName: string, userIdToKick: string) {
    AppLogger.info(`[LiveStreamService: kickUser] requesterId=${requesterId}, channelName=${channelName}, userIdToKick=${userIdToKick}`);
    const liveStream = await this.findRoomByChannelOrAny(channelName, requesterId);
    if (!liveStream) throw new Error('Active room not found');

    await this.verifyAdmin(requesterId, liveStream.hostId.toString());

    // Resolve target user by Mongo _id or numeric userId
    let targetUserDoc: any = null;
    if (mongoose.Types.ObjectId.isValid(userIdToKick)) {
      targetUserDoc = await User.findById(userIdToKick)
        .select('-password -fcmTokens -otp -mobile -email -whatsapp -hostVerificationCode -coinSellerCoins')
        .populate('profileImage');
    } else if (!isNaN(Number(userIdToKick))) {
      targetUserDoc = await User.findOne({ userId: Number(userIdToKick) })
        .select('-password -fcmTokens -otp -mobile -email -whatsapp -hostVerificationCode -coinSellerCoins')
        .populate('profileImage');
    }
    const resolvedKickId = targetUserDoc ? targetUserDoc._id.toString() : userIdToKick.toString();

    if (resolvedKickId === liveStream.hostId.toString()) {
      throw new Error('Cannot kick the room host');
    }

    // Remove from seat if they are on one
    let seatVacated = false;
    const vacatedSeatIndices: number[] = [];
    if (liveStream.seats) {
      for (const seat of liveStream.seats) {
        const sUserId = seat.userId
          ? ((seat.userId as any)._id ? (seat.userId as any)._id.toString() : seat.userId.toString())
          : null;
        if (sUserId && sUserId === resolvedKickId) {
          await this.flushSeatMicTime(liveStream.hostId.toString(), seat);
          seat.userId = undefined;
          seat.status = 'open';
          seat.occupiedAt = undefined;
          seatVacated = true;
          vacatedSeatIndices.push(seat.seatIndex);
        }
      }
      if (seatVacated) {
        liveStream.markModified('seats');
      }
    }

    // Remove from viewers
    if (liveStream.viewers) {
      liveStream.viewers = liveStream.viewers.filter((uid: any) => uid.toString() !== resolvedKickId);
      liveStream.viewerCount = liveStream.viewers.length;
    }

    // Record 24-hour kick restriction so user cannot rejoin this room for 24h
    if (mongoose.Types.ObjectId.isValid(resolvedKickId)) {
      const now = new Date();
      const expiresAt = new Date(now.getTime() + 24 * 60 * 60 * 1000);
      const existingKicks = Array.isArray(liveStream.kickedUsers) ? liveStream.kickedUsers : [];
      const activeOthers = existingKicks.filter((entry: any) => {
        const uid = entry?.userId?._id ? entry.userId._id.toString() : entry?.userId?.toString?.() || '';
        const exp = entry?.expiresAt ? new Date(entry.expiresAt).getTime() : 0;
        return uid !== resolvedKickId && exp > now.getTime();
      });
      activeOthers.push({
        userId: new mongoose.Types.ObjectId(resolvedKickId),
        kickedBy: mongoose.Types.ObjectId.isValid(requesterId) ? new mongoose.Types.ObjectId(requesterId) : undefined,
        kickedAt: now,
        expiresAt
      });
      liveStream.kickedUsers = activeOthers;
      liveStream.markModified('kickedUsers');
    }

    try {
      await liveStream.save();
    } catch (_) {
      await Room.updateOne(
        { _id: liveStream._id },
        {
          $set: {
            seats: liveStream.seats,
            viewers: liveStream.viewers,
            viewerCount: liveStream.viewerCount,
            kickedUsers: liveStream.kickedUsers
          }
        }
      );
    }

    const io = this.getSocketIo();
    if (io) {
      await liveStream.populate(this.seatPopulate());
      const roomAdmins = await this.getRoomAdmins(liveStream.hostId);
      const formattedSeats = await this.formatSeats(liveStream.toObject().seats);
      if (seatVacated) {
        this.broadcastToRoom(liveStream.channelName, 'seat_updated', {
          channelName: liveStream.channelName,
          maxSeats: liveStream.maxSeats || (liveStream.seats ? liveStream.seats.length : 0),
          seats: formattedSeats,
          roomAdmins,
          roomAdmin: roomAdmins
        });
        for (const sIdx of vacatedSeatIndices) {
          this.broadcastToRoom(liveStream.channelName, 'seat_vacated', {
            channelName: liveStream.channelName,
            seatIndex: sIdx,
            userId: resolvedKickId
          });
        }
      }
      const leftPayload = {
        success: true,
        type: 'viewer_left',
        channelName: liveStream.channelName,
        roomId: liveStream.roomId ?? null,
        room_id: liveStream.roomId ?? null,
        user: targetUserDoc,
        viewerCount: liveStream.viewerCount,
        totalGiftRevenue: liveStream.totalGiftRevenue || 0,
        roomFollowerCount: liveStream.roomFollowerCount || 0
      };
      this.broadcastToRoom(liveStream.channelName, 'viewer_left', leftPayload);
      this.broadcastToRoom(liveStream.channelName, 'room_viewer_left', leftPayload);

      const kickPayload = {
        userId: resolvedKickId,
        channelName: liveStream.channelName,
        user: targetUserDoc,
        message: 'You have been kicked from this room and cannot rejoin for 24 hours',
        durationHours: 24,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
      };
      this.broadcastToRoom(liveStream.channelName, 'user_kicked', kickPayload);
      io.to(`user_${resolvedKickId}`).emit('user_kicked', kickPayload);
      this.removeUserSocketsFromRoom(resolvedKickId, liveStream.channelName);
    }

    return liveStream;
  }

  public async unkickUserFromRoom(requesterId: string, channelName: string, userIdToUnkick: string) {
    AppLogger.info(`[LiveStreamService: unkickUserFromRoom] requesterId=${requesterId}, channelName=${channelName}, userIdToUnkick=${userIdToUnkick}`);
    const liveStream = await this.findRoomByChannelOrAny(channelName, requesterId);
    if (!liveStream) throw new Error('Active room not found');

    await this.verifyAdmin(requesterId, liveStream.hostId.toString());

    if (Array.isArray(liveStream.kickedUsers)) {
      liveStream.kickedUsers = liveStream.kickedUsers.filter((entry: any) => {
        const uid = entry?.userId?._id ? entry.userId._id.toString() : entry?.userId?.toString?.() || '';
        return uid !== userIdToUnkick;
      });
      liveStream.markModified('kickedUsers');
      await liveStream.save();
    }
    return liveStream;
  }

  public async inviteToSeat(requesterId: string, channelName: string, targetUserId: string, seatIndex: number) {
    AppLogger.info(`[LiveStreamService: inviteToSeat] requesterId=${requesterId}, channelName=${channelName}, targetUserId=${targetUserId}, seatIndex=${seatIndex}`);
    const liveStream = await this.findRoomByChannelOrAny(channelName, requesterId);
    if (!liveStream) throw new Error('Active room not found');

    await this.verifyAdmin(requesterId, liveStream.hostId.toString());

    const io = this.getSocketIo();
    if (io) {
      const user = await User.findById(targetUserId).select('-password -fcmTokens -otp -mobile -email -whatsapp -hostVerificationCode -coinSellerCoins').populate('profileImage');
      this.broadcastToRoom(liveStream.channelName, 'user_invited_to_seat', { targetUserId, seatIndex, channelName: liveStream.channelName, user });
    }
    return { success: true };
  }

  public async makeAdmin(requesterId: string, channelName: string, targetUserId: string | number, isAdmin: boolean, allowSuperAdmin: boolean = false) {
    AppLogger.info(`[LiveStreamService: makeAdmin] requesterId=${requesterId}, channelName=${channelName}, targetUserId=${targetUserId}, isAdmin=${isAdmin}`);
    // 1. Find the room by channelName
    const activeStream = await this.findRoomByChannelOrAny(channelName, requesterId);
    if (!activeStream) throw new Error('No active room found for this channel');

    const hostId = activeStream.hostId.toString();

    // 2. Verify the requester is the Host or Panel Super-Admin
    if (!allowSuperAdmin && requesterId !== hostId) {
      const requestor = mongoose.Types.ObjectId.isValid(requesterId) ? await User.findById(requesterId) : null;
      const AdminUser = mongoose.models.AdminUser;
      const panelAdmin = AdminUser && mongoose.Types.ObjectId.isValid(requesterId) ? await AdminUser.findById(requesterId) : null;
      const isSuper = requestor?.userRole === 'admin' || (requestor as any)?.isAdmin || Boolean(panelAdmin) || requesterId === 'admin' || requesterId === 'system_admin';
      if (!isSuper) {
        throw new Error('Unauthorized. Only the Host can make or remove admins');
      }
    }

    // 2. Resolve target user by 10-digit numeric userId or Mongo _id
    let targetUser: any = null;
    const numId = Number(targetUserId);
    if (!isNaN(numId) && targetUserId.toString().length >= 5) {
      targetUser = await User.findOne({ userId: numId });
    }

    if (!targetUser && mongoose.Types.ObjectId.isValid(targetUserId.toString())) {
      targetUser = await User.findById(targetUserId);
    }

    if (!targetUser) {
      throw new Error(`Target user with User ID '${targetUserId}' not found`);
    }

    const resolvedUserIdStr = targetUser._id.toString();

    // 3. Find or create RoomSetting for this host
    let roomSetting = await RoomSetting.findOne({ hostId });
    if (!roomSetting) roomSetting = await RoomSetting.create({ hostId });

    const targetObjId = targetUser._id;
    const isAdminNow = roomSetting.admins.some(id => id.toString() === resolvedUserIdStr);

    if (isAdmin && !isAdminNow) {
      if (roomSetting.admins.length >= 5) {
        throw new Error('Maximum 5 room admins allowed');
      }
      roomSetting.admins.push(targetObjId);
    } else if (!isAdmin && isAdminNow) {
      roomSetting.admins = roomSetting.admins.filter(id => id.toString() !== resolvedUserIdStr);
    }

    await roomSetting.save();

    // Populate admins before returning
    const updatedSettings = await RoomSetting.findById(roomSetting._id).populate({
      path: 'admins',
      select: '-password -fcmTokens -otp -mobile -email -whatsapp -hostVerificationCode -coinSellerCoins',
      populate: { path: 'profileImage' }
    });

    // 4. Broadcast to the correct room
    const io = this.getSocketIo();
    if (io) {
      const sanitizedUser = await User.findById(resolvedUserIdStr)
        .select('-password -fcmTokens -otp -mobile -email -whatsapp -hostVerificationCode -coinSellerCoins')
        .populate('profileImage');
      this.broadcastToRoom(activeStream.channelName, 'user_made_admin', {
        targetUserId: resolvedUserIdStr,
        userId: targetUser.userId,
        isAdmin,
        channelName: activeStream.channelName,
        user: sanitizedUser
      });

      await activeStream.populate(this.seatPopulate());
      const formattedSeats = await this.formatSeats(activeStream.toObject().seats || []);
      const roomAdmins = await this.getRoomAdmins(hostId);
      this.broadcastToRoom(activeStream.channelName, 'seat_updated', {
        channelName: activeStream.channelName,
        maxSeats: activeStream.maxSeats || (activeStream.seats ? activeStream.seats.length : 0),
        seats: formattedSeats,
        roomAdmins,
        roomAdmin: roomAdmins
      });

      this.broadcastToRoom(activeStream.channelName, 'room_settings_updated', updatedSettings || roomSetting);
    }

    return updatedSettings || roomSetting;
  }

  private async verifyAdmin(requesterId: string, hostId: string) {
    if (requesterId === hostId) return true; // Host is always admin
    if (requesterId === 'system_admin' || requesterId === 'admin') return true;

    const requestor = await User.findById(requesterId);
    if (requestor && (requestor.userRole === 'admin' || (requestor as any).isAdmin)) return true; // Super admin

    const AdminUser = mongoose.models.AdminUser;
    if (AdminUser) {
      const admin = await AdminUser.findById(requesterId);
      if (admin) return true;
    }

    const roomSetting = await RoomSetting.findOne({ hostId });
    if (roomSetting && roomSetting.admins.some(id => id.toString() === requesterId)) {
      return true;
    }

    throw new Error('Unauthorized. Only the host or room admin can perform this action.');
  }

  private async getRoomAdmins(hostId: any) {
    const roomSetting = await RoomSetting.findOne({ hostId }).populate({
      path: 'admins',
      select: '-password -fcmTokens -otp -mobile -email -whatsapp -hostVerificationCode -coinSellerCoins',
      populate: { path: 'profileImage' }
    });
    return roomSetting ? roomSetting.admins : [];
  }

  public formatCurrentMusic(music: any) {
    if (!music || !music.musicUrl) return null;
    const startedAtMs = music.startedAt ? new Date(music.startedAt).getTime() : Date.now();
    const basePos = typeof music.positionMs === 'number' ? music.positionMs : 0;
    let currentPositionMs = basePos;
    if (music.isPlaying && !music.pausedAt) {
      currentPositionMs = Math.max(0, basePos + (Date.now() - startedAtMs));
    }
    return {
      musicId: music.musicId || null,
      musicUrl: music.musicUrl,
      musicTitle: music.musicTitle || '',
      artist: music.artist || '',
      isPlaying: Boolean(music.isPlaying),
      startedAt: music.startedAt ? new Date(music.startedAt).toISOString() : null,
      pausedAt: music.pausedAt ? new Date(music.pausedAt).toISOString() : null,
      positionMs: basePos,
      currentPositionMs,
      serverTime: Date.now(),
      startedBy: music.startedBy || '',
      startedByName: music.startedByName || '',
    };
  }

  public async updateRoomMusicState(
    requesterId: string,
    channelName: string,
    action: 'play' | 'pause' | 'resume' | 'seek' | 'stop',
    data?: { musicId?: string; musicUrl?: string; musicTitle?: string; artist?: string; positionMs?: number }
  ) {
    const liveStream = await this.findRoomByChannelOrAny(channelName, requesterId);
    if (!liveStream) throw new Error('Active room not found');

    await this.verifyAdmin(requesterId, liveStream.hostId.toString());

    if (action === 'stop') {
      liveStream.currentMusic = null;
      await Room.updateOne({ _id: liveStream._id }, { $set: { currentMusic: null } });
      const payload = {
        success: true,
        type: 'music_stopped',
        channelName: liveStream.channelName,
        senderId: requesterId,
        currentMusic: null,
      };
      this.broadcastToRoom(liveStream.channelName, 'music_stopped', payload);
      this.broadcastToRoom(liveStream.channelName, 'room_music_updated', payload);
      return null;
    }

    let startedByName = '';
    try {
      const u = await User.findById(requesterId).select('name nickName').lean();
      startedByName = (u as any)?.name || (u as any)?.nickName || '';
    } catch (_) {}

    const existing = liveStream.currentMusic;
    const now = new Date();
    let nextMusic: any;

    if (action === 'play') {
      if (!data?.musicUrl) throw new Error('musicUrl is required');
      nextMusic = {
        musicId: data.musicId || '',
        musicUrl: data.musicUrl,
        musicTitle: data.musicTitle || '',
        artist: data.artist || '',
        isPlaying: true,
        startedAt: now,
        pausedAt: null,
        positionMs: typeof data.positionMs === 'number' ? data.positionMs : 0,
        startedBy: requesterId,
        startedByName,
      };
    } else if (action === 'pause') {
      if (!existing || !existing.musicUrl) return null;
      const elapsed = existing.isPlaying && existing.startedAt
        ? (existing.positionMs || 0) + (Date.now() - new Date(existing.startedAt).getTime())
        : (existing.positionMs || 0);
      const positionMs = typeof data?.positionMs === 'number' ? data.positionMs : Math.max(0, elapsed);
      nextMusic = {
        musicId: existing.musicId || '',
        musicUrl: existing.musicUrl,
        musicTitle: existing.musicTitle || '',
        artist: existing.artist || '',
        isPlaying: false,
        startedAt: existing.startedAt || now,
        pausedAt: now,
        positionMs,
        startedBy: existing.startedBy || requesterId,
        startedByName: existing.startedByName || startedByName,
      };
    } else if (action === 'resume') {
      if (!existing || !existing.musicUrl) return null;
      const positionMs = typeof data?.positionMs === 'number' ? data.positionMs : (existing.positionMs || 0);
      nextMusic = {
        musicId: existing.musicId || '',
        musicUrl: existing.musicUrl,
        musicTitle: existing.musicTitle || '',
        artist: existing.artist || '',
        isPlaying: true,
        startedAt: now,
        pausedAt: null,
        positionMs,
        startedBy: existing.startedBy || requesterId,
        startedByName: existing.startedByName || startedByName,
      };
    } else {
      if (!existing || !existing.musicUrl) return null;
      const positionMs = Math.max(0, Number(data?.positionMs ?? 0));
      nextMusic = {
        musicId: existing.musicId || '',
        musicUrl: existing.musicUrl,
        musicTitle: existing.musicTitle || '',
        artist: existing.artist || '',
        isPlaying: existing.isPlaying ?? true,
        startedAt: now,
        pausedAt: existing.isPlaying ? null : (existing.pausedAt || now),
        positionMs,
        startedBy: existing.startedBy || requesterId,
        startedByName: existing.startedByName || startedByName,
      };
    }

    liveStream.currentMusic = nextMusic;
    await Room.updateOne({ _id: liveStream._id }, { $set: { currentMusic: nextMusic } });

    const formatted = this.formatCurrentMusic(nextMusic);
    const eventName = action === 'pause' ? 'music_paused' : action === 'resume' ? 'music_resumed' : 'music_playing';
    const payload = {
      success: true,
      type: eventName,
      channelName: liveStream.channelName,
      senderId: requesterId,
      ...(formatted || {}),
      currentMusic: formatted,
    };
    this.broadcastToRoom(liveStream.channelName, eventName, payload);
    this.broadcastToRoom(liveStream.channelName, 'room_music_updated', payload);
    return formatted;
  }
}

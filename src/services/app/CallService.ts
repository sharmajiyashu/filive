import { Service, Inject, Container } from 'typedi';
import mongoose from 'mongoose';
import Call from '../../models/Call';
import User from '../../models/User';
import Room from '../../models/Room';
import CoinHistory from '../../models/CoinHistory';
import config from '../../config';
import { RtcTokenBuilder, RtcRole } from 'agora-token';
import AppLogger from '../../api/loaders/logger';
import { AppSettingService } from '../common/AppSettingService';
import { AgencyCommissionService } from './AgencyCommissionService';
import { LevelService } from './LevelService';
import { assertUsersNotBlocked } from '../../utils/blockCheck';
import { resolveCountryUserFilter } from '../../utils/countryFilter';
import { attachUserCountryAndAge, resolveCountryObject, ageFromDob } from '../../utils/userLookup';

@Service()
export class CallService {
  @Inject()
  private appSettingService!: AppSettingService;

  constructor() { }

  public formatDisplayCallId(callId: string): string {
    const hex = (callId || '').toString().replace(/[^a-fA-F0-9]/g, '').slice(-7).toUpperCase();
    return hex ? `Call #${hex}` : 'Call #------';
  }

  private async removeCallParticipantsFromLiveRooms(userIds: string[]): Promise<void> {
    try {
      const { LiveStreamService } = await import('./LiveStreamService');
      const liveStreamService = Container.get(LiveStreamService);
      for (const uid of userIds) {
        if (!uid) continue;
        await liveStreamService.leaveAllOtherLiveRoomsForUser(uid);
      }
    } catch (err) {
      AppLogger.error(`[CallService: removeCallParticipantsFromLiveRooms] Error: ${err}`);
    }
  }

  private formatDuration(seconds: number): string {
    const secs = Math.max(0, Math.floor(seconds || 0));
    const hours = Math.floor(secs / 3600);
    const minutes = Math.floor((secs % 3600) / 60);
    const remaining = secs % 60;
    const pad = (num: number) => num.toString().padStart(2, '0');
    return `${pad(hours)}:${pad(minutes)}:${pad(remaining)}`;
  }

  private formatEndedAt(endedAt?: Date | string | null): string | null {
    if (!endedAt) return null;
    const date = endedAt instanceof Date ? endedAt : new Date(endedAt);
    if (Number.isNaN(date.getTime())) return null;
    const pad = (num: number) => num.toString().padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  }

  private participantId(value: any): string {
    return (value?._id || value)?.toString();
  }

  public profileImageUrl(image: any): string | null {
    if (!image) return null;
    if (typeof image === 'string') {
      return image.startsWith('http') ? image : null;
    }
    return image.url || image.secure_url || null;
  }

  public async toPublicCallUser(user: any) {
    if (!user) return null;
    const id = user._id || user.id || null;
    const profileImage = user.profileImage && typeof user.profileImage === 'object' && user.profileImage.url
      ? user.profileImage
      : (user.profileImage ?? null);
    const country = await resolveCountryObject(user);
    return {
      id,
      _id: id,
      userId: user.userId ?? null,
      name: user.name ?? null,
      profileImage,
      profileImageUrl: this.profileImageUrl(user.profileImage),
      gender: user.gender ?? null,
      dob: user.dob ?? null,
      age: user.dob ? ageFromDob(user.dob) : null,
      country,
      countryId: country,
      countryDetail: country,
      country_flag: country?.flag ?? (typeof user.country_flag === 'string' ? user.country_flag : null),
      countryCode: country?.code ?? (typeof user.countryCode === 'string' ? user.countryCode : null),
    };
  }

  public async getHostCallEarnRates(hostUserId: string) {
    const host = await User.findById(hostUserId)
      .select('gender charmCoins beans voiceCallPrice videoCallPrice audioCallChargePerMinute videoCallChargePerMinute');
    const feePercent = Number(await this.appSettingService.getSettingValue('call_platform_fee_percent') ?? 10);
    const isFemale = String(host?.gender || '').trim().toLowerCase() === 'female';
    let voicePrice = isFemale ? Number(host?.voiceCallPrice || host?.audioCallChargePerMinute || 0) : 0;
    let videoPrice = isFemale ? Number(host?.videoCallPrice || host?.videoCallChargePerMinute || 0) : 0;
    if (isFemale && host) {
      const levelService = Container.get(LevelService);
      const charmCoins = Number(host.charmCoins || host.beans || 0);
      const charmInfo = await levelService.getLevelInfoForCoins(charmCoins, 'charm');
      const charmLevel = typeof charmInfo?.currentLevel?.levelNumber === 'number' ? charmInfo.currentLevel.levelNumber : 0;
      const tierRes = await this.appSettingService.resolveCallPricesForUser(charmLevel, voicePrice, videoPrice);
      voicePrice = tierRes.voiceCallPrice;
      videoPrice = tierRes.videoCallPrice;
    }
    const hostEarnPerMin = (price: number) => Math.max(0, price - Math.round((price * feePercent) / 100));

    return {
      voiceCallPrice: voicePrice,
      videoCallPrice: videoPrice,
      voiceEarnPerMin: hostEarnPerMin(voicePrice),
      videoEarnPerMin: hostEarnPerMin(videoPrice),
      platformFeePercent: feePercent,
      unit: 'beans'
    };
  }

  public async buildCallScreenPayload(call: any, viewerUserId: string) {
    const callerId = this.participantId(call.callerId);
    const receiverId = this.participantId(call.receiverId);
    const isCaller = callerId === viewerUserId.toString();
    const role = isCaller ? 'caller' : 'host';
    const callType = call.callType;

    const [caller, receiver, rates] = await Promise.all([
      User.findById(callerId)
        .select('name userId profileImage gender dob country countryId')
        .populate('profileImage')
        .populate('countryId'),
      User.findById(receiverId)
        .select('name userId profileImage gender dob voiceCallPrice videoCallPrice audioCallChargePerMinute videoCallChargePerMinute country countryId')
        .populate('profileImage')
        .populate('countryId'),
      this.getHostCallEarnRates(receiverId)
    ]);

    const currentCallPrice = callType === 'voice' ? rates.voiceCallPrice : rates.videoCallPrice;
    const currentEarnPerMin = callType === 'voice' ? rates.voiceEarnPerMin : rates.videoEarnPerMin;
    const callerUser = await this.toPublicCallUser(caller);
    const receiverUser = await this.toPublicCallUser(receiver);
    const otherUser = isCaller ? receiverUser : callerUser;

    const payload: any = {
      callId: call._id,
      displayCallId: this.formatDisplayCallId(call._id.toString()),
      roomId: call.roomId || null,
      callType,
      status: call.status,
      role,
      viewerWallet: isCaller ? 'coins' : 'beans',
      payRatePerMin: currentCallPrice,
      payRateLabel: `Pay ${currentCallPrice} Coins/min`,
      voiceCallPrice: rates.voiceCallPrice,
      videoCallPrice: rates.videoCallPrice,
      currentCallPrice,
      currency: 'Coins',
      caller: callerUser,
      receiver: receiverUser,
      otherUser,
      country: otherUser?.country || null,
      countryId: otherUser?.countryId || null,
      countryDetail: otherUser?.countryDetail || null,
      agoraToken: isCaller ? (call.callerAgoraToken || call.agoraToken || null) : (call.receiverAgoraToken || call.agoraToken || null),
      callerAgoraToken: call.callerAgoraToken || null,
      receiverAgoraToken: call.receiverAgoraToken || null
    };

    if (!isCaller) {
      payload.voiceEarnPerMin = rates.voiceEarnPerMin;
      payload.videoEarnPerMin = rates.videoEarnPerMin;
      payload.currentEarnPerMin = currentEarnPerMin;
      payload.hostEarning = {
        voicePerMin: rates.voiceEarnPerMin,
        videoPerMin: rates.videoEarnPerMin,
        currentPerMin: currentEarnPerMin,
        voiceCallPrice: rates.voiceCallPrice,
        videoCallPrice: rates.videoCallPrice,
        platformFeePercent: rates.platformFeePercent,
        unit: 'beans'
      };
    }

    return payload;
  }

  public async buildAfterCallSummary(call: any, viewerUserId: string) {
    const callerId = this.participantId(call.callerId);
    const receiverId = this.participantId(call.receiverId);
    const isCaller = callerId === viewerUserId.toString();
    const role = isCaller ? 'caller' : 'host';

    const [caller, host] = await Promise.all([
      User.findById(callerId)
        .select('name userId profileImage gender dob country countryId coins beans')
        .populate('profileImage')
        .populate('countryId'),
      User.findById(receiverId)
        .select('name userId profileImage gender dob country countryId coins beans')
        .populate('profileImage')
        .populate('countryId')
    ]);

    const other = isCaller ? host : caller;
    const otherUser = await this.toPublicCallUser(other);
    const callerUser = await this.toPublicCallUser(caller);
    const hostUser = await this.toPublicCallUser(host);
    const endedAt = call.endedAt || null;

    const coinsDeducted = Number(call.coinsDeducted || 0);
    const coinsEarned = Number(call.coinsEarned || 0);
    const platformFee = Number(call.platformFee || 0);

    const summary: any = {
      role,
      viewerWallet: isCaller ? 'coins' : 'beans',
      callId: call._id,
      displayCallId: this.formatDisplayCallId(call._id.toString()),
      callType: call.callType,
      status: call.status,
      duration: call.duration || 0,
      durationFormatted: this.formatDuration(call.duration || 0),
      endedAt,
      endedAtFormatted: this.formatEndedAt(endedAt),
      otherUser,
      caller: callerUser,
      receiver: hostUser,
      country: otherUser?.country || null,
      countryId: otherUser?.countryId || null,

      // Universal debit vs earning metrics
      coinsDeducted,
      debitCoins: coinsDeducted,
      debitCoin: coinsDeducted,
      coinsSpent: coinsDeducted,

      coinsEarned,
      earningCoins: coinsEarned,
      earningCoin: coinsEarned,
      beansEarned: coinsEarned,
      beansIncome: coinsEarned,

      platformFee,
      callerRemainingCoins: caller?.coins || 0,
      hostBeansBalance: host?.beans || 0,
      remainingCoins: isCaller ? (caller?.coins || 0) : (host?.coins || 0),
      beansBalance: isCaller ? (caller?.beans || 0) : (host?.beans || 0),
    };

    if (isCaller) {
      summary.myAmount = coinsDeducted;
      summary.myWalletBalance = caller?.coins || 0;
    } else {
      summary.myAmount = coinsEarned;
      summary.myWalletBalance = host?.beans || 0;
    }

    return summary;
  }

  /**
   * Initiates a new call request between caller and receiver
   */
  public async initiateCall(callerId: string, receiverId: string, callType: 'voice' | 'video') {
    AppLogger.info(`[CallService: initiateCall] callerId=${callerId}, receiverId=${receiverId}, callType=${callType}`);

    // Resolve caller & receiver IDs if passed as numeric unique userId or alternate string id
    let resolvedCallerId = callerId ? callerId.toString().trim() : '';
    if (!mongoose.Types.ObjectId.isValid(resolvedCallerId)) {
      const u = await User.findOne({ userId: resolvedCallerId });
      if (u) resolvedCallerId = u._id.toString();
    }
    let resolvedReceiverId = receiverId ? receiverId.toString().trim() : '';
    if (!mongoose.Types.ObjectId.isValid(resolvedReceiverId)) {
      const u = await User.findOne({ $or: [{ userId: resolvedReceiverId }, { id: resolvedReceiverId }] });
      if (u) resolvedReceiverId = u._id.toString();
    }

    if (!mongoose.Types.ObjectId.isValid(resolvedCallerId) || !mongoose.Types.ObjectId.isValid(resolvedReceiverId)) {
      throw new Error('Invalid caller or receiver ID');
    }

    callerId = resolvedCallerId;
    receiverId = resolvedReceiverId;

    if (callerId === receiverId) {
      throw new Error('You cannot call yourself');
    }

    await assertUsersNotBlocked(callerId, receiverId);

    // 1. Fetch caller & receiver profiles
    const caller = await User.findById(callerId);
    if (!caller) throw new Error('Caller profile not found');

    const receiver = await User.findById(receiverId);
    if (!receiver) throw new Error('Receiver profile not found');

    // 2. Validate availability and call price
    const voiceRate = Number(receiver.voiceCallPrice || receiver.audioCallChargePerMinute || 0);
    const videoRate = Number(receiver.videoCallPrice || receiver.videoCallChargePerMinute || 0);
    const rate = callType === 'voice' ? voiceRate : videoRate;

    // Call enabled check: only reject if explicitly disabled (false)
    const isExplicitlyDisabled = callType === 'voice' ? receiver.enableVoiceCall === false : receiver.enableVideoCall === false;
    if (isExplicitlyDisabled && rate > 0) {
      throw new Error(`Receiver does not have ${callType} calling enabled`);
    }

    const callerCoins = Number(caller.coins || 0);
    if (rate > 0 && callerCoins < rate) {
      throw new Error(`Insufficient coins to start call. You need at least ${rate} coins.`);
    }

    // Auto-clear any previous initiated calls between caller and receiver to prevent self-busy locking
    try {
      await Call.updateMany(
        {
          $or: [
            { callerId: callerId, receiverId: receiverId },
            { callerId: receiverId, receiverId: callerId }
          ],
          status: 'initiated'
        },
        { $set: { status: 'missed', endedAt: new Date() } }
      );
    } catch (_) {}

    // 3. Check if caller or receiver is already in an active accepted call (busy status)
    if (await this.isUserBusy(callerId)) {
      AppLogger.info(`[CallService: initiateCall] Caller ${callerId} had an unfinished active call. Auto-ending it.`);
      await this.endUserActiveCalls(callerId, 'new_call_initiated');
    }
    if (await this.isUserBusy(receiverId)) {
      throw new Error('User is busy on another call');
    }

    // 4. Create Call entry
    const callId = new mongoose.Types.ObjectId();
    const roomId = `call_${callId.toString()}`;
    const call = await Call.create({
      _id: callId,
      callerId: new mongoose.Types.ObjectId(callerId),
      receiverId: new mongoose.Types.ObjectId(receiverId),
      callType,
      status: 'initiated',
      matchType: 'direct',
      roomId,
      coinsDeducted: 0,
      duration: 0,
    });

    // Populate profiles for response
    const populatedCall = await Call.findById(call._id)
      .populate({
        path: 'callerId',
        select: 'name profileImage coins',
        populate: { path: 'profileImage' }
      })
      .populate({
        path: 'receiverId',
        select: 'name profileImage dob voiceCallPrice videoCallPrice audioCallChargePerMinute videoCallChargePerMinute',
        populate: { path: 'profileImage' }
      });

    return populatedCall || call;
  }

  /**
   * Returns true if the user is in an initiated or accepted call.
   */
  public async isUserBusy(userId: string): Promise<boolean> {
    const ringTimeoutCutoff = new Date(Date.now() - 15 * 1000);
    const staleAcceptedCutoff = new Date(Date.now() - 10 * 60 * 1000); // 10 minutes
    try {
      await Call.updateMany(
        {
          $or: [{ callerId: userId }, { receiverId: userId }],
          status: 'initiated',
          createdAt: { $lt: ringTimeoutCutoff }
        },
        {
          $set: { status: 'missed', endedAt: new Date() }
        }
      );
      await Call.updateMany(
        {
          $or: [{ callerId: userId }, { receiverId: userId }],
          status: 'accepted',
          createdAt: { $lt: staleAcceptedCutoff }
        },
        {
          $set: { status: 'ended', endedAt: new Date() }
        }
      );
    } catch (_) { }

    const activeCall = await Call.findOne({
      $or: [
        { callerId: userId, status: { $in: ['initiated', 'accepted'] } },
        { receiverId: userId, status: { $in: ['initiated', 'accepted'] } },
      ],
    }).select('_id');
    return !!activeCall;
  }

  /**
   * Terminate any dangling initiated or accepted calls for a user.
   */
  public async endUserActiveCalls(userId: string, reason: string = 'ended_by_user'): Promise<void> {
    try {
      const activeCalls = await Call.find({
        $or: [
          { callerId: new mongoose.Types.ObjectId(userId) },
          { receiverId: new mongoose.Types.ObjectId(userId) },
        ],
        status: { $in: ['initiated', 'accepted'] },
      });

      for (const call of activeCalls) {
        try {
          await this.endCall(userId, call._id.toString());
        } catch (_) {
          await Call.findByIdAndUpdate(call._id, {
            status: 'ended',
            endedAt: new Date(),
          });
        }
      }
    } catch (e: any) {
      AppLogger.warn(`[CallService: endUserActiveCalls] Error ending active calls for user ${userId}: ${e.message}`);
    }
  }

  /**
   * Creates an already-accepted random match call with Agora tokens (no ring / accept step).
   */
  public async createInstantMatchedCall(callerId: string, receiverId: string, callType: 'voice' | 'video', isMutualRandom: boolean = false) {
    AppLogger.info(`[CallService: createInstantMatchedCall] callerId=${callerId}, receiverId=${receiverId}, callType=${callType}`);

    if (!mongoose.Types.ObjectId.isValid(callerId) || !mongoose.Types.ObjectId.isValid(receiverId)) {
      throw new Error('Invalid caller or receiver ID');
    }

    if (callerId === receiverId) {
      throw new Error('You cannot call yourself');
    }

    const caller = await User.findById(callerId);
    if (!caller) throw new Error('Caller profile not found');

    const receiver = await User.findById(receiverId);
    if (!receiver) throw new Error('Receiver profile not found');

    let rate = callType === 'voice' ? receiver.voiceCallPrice || 0 : receiver.videoCallPrice || 0;
    const isCallEnabled = callType === 'voice' ? receiver.enableVoiceCall : receiver.enableVideoCall;

    if (isMutualRandom) {
      if (!isCallEnabled || (caller.coins || 0) < rate) {
        rate = 0;
      }
    } else {
      if (rate > 0 && !isCallEnabled) {
        throw new Error(`Receiver does not have ${callType} calling enabled`);
      }
      if ((caller.coins || 0) < rate) {
        throw new Error(`Insufficient coins to start call. You need at least ${rate} coins.`);
      }
    }

    if (await this.isUserBusy(callerId)) {
      AppLogger.info(`[CallService: createInstantMatchedCall] Caller ${callerId} had active call. Auto-ending it.`);
      await this.endUserActiveCalls(callerId, 'instant_match');
    }
    if (await this.isUserBusy(receiverId)) {
      AppLogger.info(`[CallService: createInstantMatchedCall] Receiver ${receiverId} had active call. Auto-ending it.`);
      await this.endUserActiveCalls(receiverId, 'instant_match_supersede');
    }

    const callId = new mongoose.Types.ObjectId();
    const roomId = `call_${callId.toString()}`;

    const appId = config.agora.appId;
    const appCertificate = config.agora.appCertificate;
    const expirationTimeInSeconds = 7200;
    const currentTimestamp = Math.floor(Date.now() / 1000);
    const privilegeExpiredTs = currentTimestamp + expirationTimeInSeconds;
    const uid = 0;

    const callerToken = RtcTokenBuilder.buildTokenWithUid(
      appId,
      appCertificate,
      roomId,
      uid,
      RtcRole.PUBLISHER,
      privilegeExpiredTs,
      privilegeExpiredTs
    );

    const receiverToken = RtcTokenBuilder.buildTokenWithUid(
      appId,
      appCertificate,
      roomId,
      uid,
      RtcRole.PUBLISHER,
      privilegeExpiredTs,
      privilegeExpiredTs
    );

    const startedAt = new Date();
    await Call.create({
      _id: callId,
      callerId: new mongoose.Types.ObjectId(callerId),
      receiverId: new mongoose.Types.ObjectId(receiverId),
      callType,
      status: 'accepted',
      matchType: 'random',
      roomId,
      agoraToken: receiverToken,
      callerAgoraToken: callerToken,
      receiverAgoraToken: receiverToken,
      coinsDeducted: 0,
      duration: 0,
      startedAt,
    });

    await this.removeCallParticipantsFromLiveRooms([callerId, receiverId]);

    const populatedCall = await Call.findById(callId)
      .populate({
        path: 'callerId',
        select: 'name profileImage coins voiceCallPrice videoCallPrice',
        populate: { path: 'profileImage' }
      })
      .populate({
        path: 'receiverId',
        select: 'name profileImage dob voiceCallPrice videoCallPrice audioCallChargePerMinute videoCallChargePerMinute',
        populate: { path: 'profileImage' }
      });

    return populatedCall;
  }

  /**
   * Accepts an incoming call and generates a ZegoCloud Token
   */
  public async acceptCall(receiverId: string, callId: string) {
    AppLogger.info(`[CallService: acceptCall] receiverId=${receiverId}, callId=${callId}`);

    const call = await Call.findById(callId);
    if (!call) throw new Error('Call session not found');

    if (call.receiverId.toString() !== receiverId) {
      throw new Error('Unauthorized to accept this call');
    }

    if (call.status === 'accepted') {
      AppLogger.info(`[CallService: acceptCall] Call ${callId} was already accepted. Returning populated session.`);
      const existingPopulated = await Call.findById(call._id)
        .populate({
          path: 'callerId',
          select: 'name userId profileImage coins',
          populate: { path: 'profileImage' }
        })
        .populate({
          path: 'receiverId',
          select: 'name userId profileImage dob voiceCallPrice videoCallPrice audioCallChargePerMinute videoCallChargePerMinute',
          populate: { path: 'profileImage' }
        });
      return existingPopulated || call;
    }

    if (call.status !== 'initiated') {
      throw new Error(`Call cannot be accepted in status: ${call.status}`);
    }

    // Fetch caller & receiver profiles to get their numeric userIds and string accounts
    const caller = await User.findById(call.callerId);
    const receiver = await User.findById(call.receiverId);
    if (!caller || !receiver) {
      throw new Error('User profiles not found');
    }

    // Generate Agora RTC tokens (expire in 2 hours)
    const appId = config.agora.appId;
    const appCertificate = config.agora.appCertificate;
    const expirationTimeInSeconds = 7200;
    const currentTimestamp = Math.floor(Date.now() / 1000);
    const privilegeExpiredTs = currentTimestamp + expirationTimeInSeconds;

    // 1. Generate Tokens using numeric UIDs (e.g. caller.userId, receiver.userId) - changed to 0 for wildcard matching
    const callerUid = 0;
    const receiverUid = 0;

    const callerToken = RtcTokenBuilder.buildTokenWithUid(
      appId,
      appCertificate,
      call.roomId,
      callerUid,
      RtcRole.PUBLISHER,
      privilegeExpiredTs,
      privilegeExpiredTs
    );

    const receiverToken = RtcTokenBuilder.buildTokenWithUid(
      appId,
      appCertificate,
      call.roomId,
      receiverUid,
      RtcRole.PUBLISHER,
      privilegeExpiredTs,
      privilegeExpiredTs
    );

    call.status = 'accepted';
    call.startedAt = new Date();
    call.agoraToken = receiverToken; // backward compatibility
    call.callerAgoraToken = callerToken;
    call.receiverAgoraToken = receiverToken;
    await call.save();

    await this.removeCallParticipantsFromLiveRooms([
      call.callerId.toString(),
      call.receiverId.toString(),
    ]);

    const populatedCall = await Call.findById(call._id)
      .populate({
        path: 'callerId',
        select: 'name userId profileImage coins',
        populate: { path: 'profileImage' }
      })
      .populate({
        path: 'receiverId',
        select: 'name userId profileImage dob voiceCallPrice videoCallPrice audioCallChargePerMinute videoCallChargePerMinute',
        populate: { path: 'profileImage' }
      });

    return populatedCall || call;
  }

  /**
   * Rejects an incoming call request
   */
  public async rejectCall(userId: string, callId: string) {
    AppLogger.info(`[CallService: rejectCall] userId=${userId}, callId=${callId}`);

    const call = await Call.findById(callId);
    if (!call) throw new Error('Call session not found');

    const isCaller = call.callerId.toString() === userId;
    const isReceiver = call.receiverId.toString() === userId;

    if (!isCaller && !isReceiver) {
      throw new Error('Unauthorized to reject or cancel this call');
    }

    if (call.status !== 'initiated') {
      return call;
    }

    call.status = isCaller ? 'cancelled' : 'rejected';
    call.endedAt = new Date();
    await call.save();

    return call;
  }

  private async populateEndedCall(callId: string | mongoose.Types.ObjectId) {
    return Call.findById(callId)
      .populate({
        path: 'callerId',
        select: 'name profileImage coins',
        populate: { path: 'profileImage' }
      })
      .populate({
        path: 'receiverId',
        select: 'name profileImage dob audioCallChargePerMinute videoCallChargePerMinute',
        populate: { path: 'profileImage' }
      });
  }

  private isDuplicateKeyError(error: any): boolean {
    return error?.code === 11000;
  }

  /**
   * Deducts caller recharge coins and credits host beans once per call.
   */
  private async settleEndedCall(call: any) {
    const [receiver, caller] = await Promise.all([
      User.findById(call.receiverId).select('voiceCallPrice videoCallPrice audioCallChargePerMinute videoCallChargePerMinute'),
      User.findById(call.callerId).select('coins')
    ]);

    if (!receiver || !caller) {
      return;
    }

    const rate = call.callType === 'voice'
      ? Number(receiver.voiceCallPrice || receiver.audioCallChargePerMinute || 0)
      : Number(receiver.videoCallPrice || receiver.videoCallChargePerMinute || 0);
    const durationSeconds = Math.max(0, call.duration || 0);
    if (durationSeconds <= 0) {
      return;
    }
    const minutes = Math.ceil(durationSeconds / 60);
    const cost = minutes * rate;
    if (cost <= 0) {
      return;
    }

    const actualCost = Math.min(caller.coins || 0, cost);
    if (actualCost <= 0) {
      return;
    }

    const settingFee = await this.appSettingService.getSettingValue('call_platform_fee_percent');
    let platformFeePercent = Number(settingFee !== null && settingFee !== undefined && settingFee !== '' ? settingFee : 10);
    if (isNaN(platformFeePercent) || platformFeePercent < 0) platformFeePercent = 10;
    const platformFee = Math.round((actualCost * platformFeePercent) / 100);
    const coinsEarned = Math.max(0, actualCost - platformFee);

    const deducted = await User.findOneAndUpdate(
      { _id: caller._id, coins: { $gte: actualCost } },
      { $inc: { coins: -actualCost } },
      { new: true }
    );

    if (!deducted) {
      AppLogger.warn(`[CallService: settleEndedCall] Caller coins changed before debit. callId=${call._id}`);
      return;
    }

    if (coinsEarned > 0) {
      await User.updateOne(
        { _id: receiver._id },
        { $inc: { beans: coinsEarned, charmCoins: coinsEarned } }
      );
    }

    call.coinsDeducted = actualCost;
    call.coinsEarned = coinsEarned;
    call.platformFee = platformFee;
    await Call.updateOne(
      { _id: call._id },
      {
        coinsDeducted: actualCost,
        coinsEarned,
        platformFee
      }
    );

    const contextType = call.callType === 'video' ? 'video_call' : 'audio_call';

    try {
      await CoinHistory.create({
        userId: caller._id,
        relatedUserId: receiver._id,
        amount: -actualCost,
        type: 'call_spent',
        wallet: 'coins',
        callId: call._id,
        contextType,
        description: `Paid for ${call.callType} call duration of ${minutes} min(s)`,
        channelName: call.roomId,
      });
    } catch (error: any) {
      if (!this.isDuplicateKeyError(error)) throw error;
    }

    if (coinsEarned > 0) {
      try {
        await CoinHistory.create({
          userId: receiver._id,
          relatedUserId: caller._id,
          amount: coinsEarned,
          type: 'call_income',
          wallet: 'beans',
          callId: call._id,
          contextType,
          description: `Earned ${coinsEarned} beans from ${call.callType} call duration of ${minutes} min(s) (Platform Fee: ${platformFee})`,
          channelName: call.roomId,
        });
      } catch (error: any) {
        if (!this.isDuplicateKeyError(error)) throw error;
      }

      try {
        const agencyCommissionService = Container.get(AgencyCommissionService);
        await agencyCommissionService.tryRecordVerifiedHostEarning({
          hostUserId: receiver._id.toString(),
          senderUserId: caller._id.toString(),
          beansAmount: coinsEarned,
        });
      } catch (err) {
        AppLogger.warn(`[CallService] Agency commission skip: ${(err as Error).message}`);
      }
    }

    AppLogger.info(`[CallService: endCall] Billed ${actualCost} coins for callId=${call._id}. Duration=${call.duration}s`);
  }

  /**
   * Ends an active call session and performs billing calculations once.
   */
  public async endCall(userId: string, callId: string) {
    AppLogger.info(`[CallService: endCall] userId=${userId}, callId=${callId}`);

    const call = await Call.findById(callId);
    if (!call) throw new Error('Call session not found');

    if (call.callerId.toString() !== userId && call.receiverId.toString() !== userId) {
      throw new Error('Unauthorized to end this call');
    }

    if (call.status === 'initiated') {
      const nextStatus = userId === call.callerId.toString() ? 'cancelled' : 'rejected';
      const updated = await Call.findOneAndUpdate(
        { _id: callId, status: 'initiated' },
        { status: nextStatus, endedAt: new Date() },
        { new: true }
      );
      return updated || call;
    }

    if (call.status !== 'accepted') {
      return (await this.populateEndedCall(call._id)) || call;
    }

    const endedAt = new Date();
    const start = call.startedAt ? call.startedAt.getTime() : call.createdAt.getTime();
    const duration = Math.max(0, Math.floor((endedAt.getTime() - start) / 1000));

    const claimed = await Call.findOneAndUpdate(
      { _id: callId, status: 'accepted' },
      { status: 'ended', endedAt, duration },
      { new: true }
    );

    if (!claimed) {
      return (await this.populateEndedCall(callId)) || call;
    }

    await this.settleEndedCall(claimed);
    return (await this.populateEndedCall(claimed._id)) || claimed;
  }

  /**
   * Settles accepted calls left open across a restart (older than maxAgeMs).
   */
  public async settleStaleAcceptedCalls(maxAgeMs: number = 3 * 60 * 60 * 1000) {
    const cutoff = new Date(Date.now() - maxAgeMs);
    const staleCalls = await Call.find({
      status: 'accepted',
      $or: [
        { startedAt: { $lte: cutoff } },
        { startedAt: { $exists: false }, createdAt: { $lte: cutoff } }
      ]
    }).select('_id callerId');

    for (const stale of staleCalls) {
      try {
        await this.endCall(stale.callerId.toString(), stale._id.toString());
      } catch (error: any) {
        AppLogger.error(`[CallService: settleStaleAcceptedCalls] callId=${stale._id}: ${error.message}`);
      }
    }

    return staleCalls.length;
  }

  /**
   * Fetches call history of a user with pagination
   */
  public async getCallHistory(userId: string, page: number = 1, limit: number = 20) {
    const skip = (page - 1) * limit;
    const query = {
      $or: [
        { callerId: new mongoose.Types.ObjectId(userId) },
        { receiverId: new mongoose.Types.ObjectId(userId) },
      ],
    };

    const calls = await Call.find(query)
      .populate({
        path: 'callerId',
        select: 'name profileImage isPremium gender',
        populate: { path: 'profileImage' }
      })
      .populate({
        path: 'receiverId',
        select: 'name profileImage isPremium gender dob audioCallChargePerMinute videoCallChargePerMinute',
        populate: { path: 'profileImage' }
      })
      .skip(skip)
      .limit(limit)
      .sort({ createdAt: -1 });

    const total = await Call.countDocuments(query);
    const data = await Promise.all(calls.map(call => this.buildAfterCallSummary(call, userId)));

    return {
      data,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  /**
   * Fetches specific call details
   */
  public async getCallDetails(userId: string, callId: string) {
    const call = await Call.findById(callId)
      .populate({
        path: 'callerId',
        select: 'name profileImage coins',
        populate: { path: 'profileImage' }
      })
      .populate({
        path: 'receiverId',
        select: 'name profileImage dob audioCallChargePerMinute videoCallChargePerMinute',
        populate: { path: 'profileImage' }
      });

    if (!call) throw new Error('Call session not found');

    if (call.callerId._id.toString() !== userId && call.receiverId._id.toString() !== userId) {
      throw new Error('Unauthorized access to call details');
    }

    return call;
  }

  public async getAfterCallView(userId: string, callId: string) {
    const call = await this.getCallDetails(userId, callId);
    return this.buildAfterCallSummary(call, userId);
  }

  /**
   * Fetches hosts who have enabled voice call or video call, excluding blocked users and with optional country filter.
   */
  public async getCallingHosts(page: number = 1, limit: number = 10, currentUserId: string, callType?: 'voice' | 'video', country?: string) {
    let query: any = {
      userRole: { $ne: 'admin' },
      gender: { $regex: /^female$/i },
      videoVerificationStatus: 'approved',
      isBlocked: { $ne: true },
      isDeleted: { $ne: true },
    };

    if (callType === 'voice' || (callType as any) === 'audio') {
      query.enableVoiceCall = true;
    } else if (callType === 'video') {
      query.enableVideoCall = true;
    } else {
      query.$or = [
        { enableVoiceCall: true },
        { enableVideoCall: true }
      ];
    }

    const countryFilter = await resolveCountryUserFilter(country);
    if (countryFilter) {
      query.$and = query.$and || [];
      query.$and.push(countryFilter);
    }

    const Block = mongoose.model('Block');
    const blockedRelations = await Block.find({
      $or: [
        { blockerId: currentUserId },
        { blockedId: currentUserId }
      ]
    });

    const excludedUserIds = blockedRelations.map((rel: any) =>
      rel.blockerId.toString() === currentUserId ? rel.blockedId : rel.blockerId
    );

    const ninIds = [...excludedUserIds, new mongoose.Types.ObjectId(currentUserId)];
    query._id = { $nin: ninIds };

    const total = await User.countDocuments(query);
    const skip = (page - 1) * limit;

    const hosts = await User.find(query)
      .select('userId name profileImage email bio isPremium gender country countryId nationality enableVoiceCall enableVideoCall voiceCallPrice videoCallPrice audioCallChargePerMinute videoCallChargePerMinute dob lastLoginAt createdAt')
      .populate('profileImage')
      .populate('countryId')
      .sort({ lastLoginAt: -1, createdAt: -1 })
      .skip(skip)
      .limit(limit);

    const hostObjectIds = hosts.map((h: any) => h._id);

    const ringTimeout = new Date(Date.now() - 45 * 1000);
    const staleAcceptedTimeout = new Date(Date.now() - 15 * 60 * 1000);

    const [activeCalls, activeRooms] = await Promise.all([
      Call.find({
        $or: [
          { callerId: { $in: hostObjectIds }, status: 'accepted', createdAt: { $gte: staleAcceptedTimeout } },
          { receiverId: { $in: hostObjectIds }, status: 'accepted', createdAt: { $gte: staleAcceptedTimeout } },
          { callerId: { $in: hostObjectIds }, status: 'initiated', createdAt: { $gte: ringTimeout } },
          { receiverId: { $in: hostObjectIds }, status: 'initiated', createdAt: { $gte: ringTimeout } },
        ],
      }).select('callerId receiverId status'),
      Room.find({
        hostId: { $in: hostObjectIds },
        status: 'live',
      }).select('hostId status'),
    ]);

    const busyHostSet = new Set<string>();
    const liveHostSet = new Set<string>();

    activeCalls.forEach((call: any) => {
      if (call.callerId) busyHostSet.add(call.callerId.toString());
      if (call.receiverId) busyHostSet.add(call.receiverId.toString());
    });

    activeRooms.forEach((room: any) => {
      if (room.hostId) {
        liveHostSet.add(room.hostId.toString());
      }
    });

    let io: any;
    try {
      io = Container.get('socket');
    } catch (e) { }

    const formattedHosts = await Promise.all(hosts.map(async (h: any) => {
      const hObj = h.toObject ? h.toObject() : h;
      const hostId = hObj._id?.toString();
      const socketOnline = (io && hostId) ? (io.sockets?.adapter?.rooms?.get(`user_${hostId}`)?.size || 0) > 0 : false;
      const recentLogin = hObj.lastLoginAt ? new Date(hObj.lastLoginAt).getTime() > Date.now() - 15 * 60 * 1000 : false;
      const isOnline = Boolean(socketOnline || (hObj.isOnline === true && recentLogin));
      // Issue 8: An offline host can NEVER be marked busy or live!
      const isBusy = Boolean(isOnline && busyHostSet.has(hostId));
      const isLive = Boolean(isOnline && liveHostSet.has(hostId));
      const status = isBusy ? 'busy' : (isOnline ? 'online' : 'offline');

      const voiceCallPrice = Number(hObj.voiceCallPrice || hObj.audioCallChargePerMinute || 0);
      const videoCallPrice = Number(hObj.videoCallPrice || hObj.videoCallChargePerMinute || 0);
      const audioCallChargePerMinute = voiceCallPrice;
      const videoCallChargePerMinute = videoCallPrice;
      const currentRate = callType === 'voice' ? voiceCallPrice : (callType === 'video' ? videoCallPrice : (videoCallPrice || voiceCallPrice));

      return attachUserCountryAndAge({
        ...hObj,
        voiceCallPrice,
        videoCallPrice,
        audioCallPrice: voiceCallPrice,
        audioCallChargePerMinute,
        videoCallChargePerMinute,
        voiceRatePerMinute: voiceCallPrice,
        videoRatePerMinute: videoCallPrice,
        ratePerMinute: currentRate,
        isOnline,
        isBusy,
        isLive,
        status,
      });
    }));

    formattedHosts.sort((a, b) => {
      if (a.status === 'busy' && b.status !== 'busy') return 1;
      if (b.status === 'busy' && a.status !== 'busy') return -1;
      if (a.isOnline !== b.isOnline) return a.isOnline ? -1 : 1;
      return 0;
    });

    return {
      data: formattedHosts,
      hosts: formattedHosts,
      users: formattedHosts,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 1,
        hasMore: page * limit < total,
      },
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit) || 1,
    };
  }

  /**
   * Handles automatically cutting/timing out a call if not answered
   */
  public async handleCallTimeout(callId: string) {
    AppLogger.info(`[CallService: handleCallTimeout] callId=${callId}`);
    const call = await Call.findById(callId);
    if (!call) return null;

    if (call.status === 'initiated') {
      call.status = 'missed';
      call.endedAt = new Date();
      await call.save();

      const populatedCall = await Call.findById(call._id)
        .populate({
          path: 'callerId',
          select: 'name profileImage coins',
          populate: { path: 'profileImage' }
        })
        .populate({
          path: 'receiverId',
          select: 'name profileImage dob audioCallChargePerMinute videoCallChargePerMinute',
          populate: { path: 'profileImage' }
        });

      return populatedCall || call;
    }
    return null;
  }
}

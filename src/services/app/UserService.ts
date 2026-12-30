import { Service, Container } from 'typedi';
import User from '../../models/User';
import Follow from '../../models/Follow';
import Story from '../../models/Story';
import Like from '../../models/Like';
import Comment from '../../models/Comment';
import UserVisitor from '../../models/UserVisitor';
import Block from '../../models/Block';
import Chat from '../../models/Chat';
import Room from '../../models/Room';
import Call from '../../models/Call';
import FamilyMember from '../../models/FamilyMember';
import Family from '../../models/Family';
import Country from '../../models/Country';
import mongoose from 'mongoose';
import { ensureUserReferralCode } from '../../utils/referral';
import { ACTIVE_STORE_POPULATE, formatUserActiveStoreItems } from '../../utils/activeStorePopulate';
import { FirebasePushService } from '../common/FirebasePushService';

import { LevelService } from './LevelService';
import { withDefaultAlbum } from './profileDefaults';
import { attachUserCountryAndAge } from '../../utils/userLookup';
import { resolveCountryUserFilter } from '../../utils/countryFilter';
import { isHostInRoom, findActivePartyRoomsForUsers, formatPartyRoomSummary } from '../../utils/roomPresence';
import { findOnlineFirstPaginated, partitionOnlineFirst } from '../../utils/onlineOrdering';
import { AppSettingService } from '../common/AppSettingService';

@Service()
export class UserService {
  constructor(private levelService: LevelService) { }

  public async getAllUsers(
    page: number = 1,
    limit: number = 10,
    currentUserId?: string,
    search?: string,
    country?: string,
    type?: string
  ) {
    let query: any = {
      userRole: 'user',
      isBlocked: { $ne: true },
      isDeleted: { $ne: true },
    };

    const hasSearch = Boolean(search && search.trim() !== '');

    if (!hasSearch) {
      query.gender = { $regex: /^female$/i };
      query.videoVerificationStatus = 'approved';
      query.$and = [
        {
          $or: [
            { enableVoiceCall: true },
            { enableVideoCall: true }
          ]
        }
      ];
    }

    if (currentUserId) {
      const blockedRelations = await Block.find({
        $or: [
          { blockerId: currentUserId },
          { blockedId: currentUserId }
        ]
      });

      const excludedUserIds = blockedRelations.map((rel: any) =>
        rel.blockerId.toString() === currentUserId ? rel.blockedId : rel.blockerId
      );

      if (!hasSearch) {
        const ninIds = [...excludedUserIds, new mongoose.Types.ObjectId(currentUserId)];
        query._id = { $nin: ninIds };
      } else if (excludedUserIds.length > 0) {
        query._id = { $nin: excludedUserIds };
      }
    }

    // Type filter: online or new
    if (type === 'online') {
      const fifteenMinsAgo = new Date(Date.now() - 15 * 60 * 1000);
      query.lastLoginAt = { $gte: fifteenMinsAgo };
    } else if (type === 'new') {
      const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
      query.createdAt = { $gte: thirtyDaysAgo };
    }

    // Country filter
    const countryFilter = await resolveCountryUserFilter(country);
    if (countryFilter) {
      query.$and = query.$and || [];
      query.$and.push(countryFilter);
    }

    if (search && search.trim() !== '') {
      const searchStr = search.trim();
      const searchConditions: any[] = [
        { name: { $regex: searchStr, $options: 'i' } },
        { email: { $regex: searchStr, $options: 'i' } },
        { mobile: { $regex: searchStr, $options: 'i' } },
        { country: { $regex: searchStr, $options: 'i' } },
        { nationality: { $regex: searchStr, $options: 'i' } },
        { 'location.city': { $regex: searchStr, $options: 'i' } },
        { 'location.state': { $regex: searchStr, $options: 'i' } },
        { gender: { $regex: searchStr, $options: 'i' } },
        { bio: { $regex: searchStr, $options: 'i' } },
        { selfIntroduce: { $regex: searchStr, $options: 'i' } }
      ];

      const searchNum = Number(searchStr);
      if (!isNaN(searchNum)) {
        searchConditions.push({ userId: searchNum });
      }

      query.$and = query.$and || [];
      query.$and.push({ $or: searchConditions });
    }

    const sortOptions: any = type === 'online' ? { lastLoginAt: -1 } : { createdAt: -1 };

    const { docs: userDocs, total } = await findOnlineFirstPaginated<any>({
      model: User,
      baseQuery: query,
      userIdField: '_id',
      sortOptions,
      page,
      limit,
      buildQuery: (q) =>
        q
          .select('userId name email mobile profileImage bio location isPremium isVerified videoVerificationStatus gender dob selfIntroduce height nationality country countryId maritalStatus enableVoiceCall enableVideoCall voiceCallPrice videoCallPrice audioCallChargePerMinute videoCallChargePerMinute lastLoginAt createdAt referralCode referCode wealthCoins charmCoins coins')
          .populate('profileImage')
          .populate('countryId'),
    });

    const userObjectIds = userDocs.map((u: any) => u._id);

    // Clean up stale calls before calculating busy status
    try {
      const ringTimeout = new Date(Date.now() - 60 * 1000);
      const staleAcceptedTimeout = new Date(Date.now() - 30 * 60 * 1000);
      await Promise.all([
        Call.updateMany(
          {
            $or: [{ callerId: { $in: userObjectIds } }, { receiverId: { $in: userObjectIds } }],
            status: 'initiated',
            createdAt: { $lt: ringTimeout }
          },
          { $set: { status: 'missed', endedAt: new Date() } }
        ),
        Call.updateMany(
          {
            $or: [{ callerId: { $in: userObjectIds } }, { receiverId: { $in: userObjectIds } }],
            status: 'accepted',
            createdAt: { $lt: staleAcceptedTimeout }
          },
          { $set: { status: 'ended', endedAt: new Date() } }
        )
      ]);
    } catch (_) { }

    let ioInstance: any;
    try {
      ioInstance = Container.get('socket');
    } catch (_) { }

    const [activeCalls, activeRooms] = await Promise.all([
      Call.find({
        status: { $in: ['initiated', 'accepted'] },
        createdAt: { $gte: new Date(Date.now() - 30 * 60 * 1000) },
        $or: [
          { callerId: { $in: userObjectIds } },
          { receiverId: { $in: userObjectIds } },
        ],
      }).select('callerId receiverId status'),
      Room.find({
        hostId: { $in: userObjectIds },
        status: 'live',
        roomType: 'livestream', // Strictly livestream makes a host live
      }).select('hostId status channelName'),
    ]);

    const busyUserSet = new Set<string>();
    const liveUserSet = new Set<string>();

    activeCalls.forEach((call: any) => {
      if (call.callerId) busyUserSet.add(call.callerId.toString());
      if (call.receiverId) busyUserSet.add(call.receiverId.toString());
    });

    activeRooms.forEach((room: any) => {
      if (room.hostId) {
        const hId = room.hostId.toString();
        const chName = room.channelName || '';
        // Host is ONLY live if their socket is genuinely connected inside the room
        if (isHostInRoom(hId, chName, ioInstance)) {
          liveUserSet.add(hId);
        }
      }
    });

    const partyRoomByUserId = await findActivePartyRoomsForUsers(
      userObjectIds.map((id) => id.toString()),
      ioInstance
    );

    const formattedUsers = await Promise.all(userDocs.map(async (u: any) => {
      const uObj = u.toObject ? u.toObject() : u;
      const uid = uObj._id?.toString();
      const hasSocket = ioInstance?.sockets?.adapter?.rooms?.get(`user_${uid}`)?.size > 0;
      const isOnline = Boolean(hasSocket);
      const isLive = isOnline && liveUserSet.has(uid);
      const isBusy = isOnline && busyUserSet.has(uid);
      const status = !isOnline ? 'offline' : (isLive ? 'live' : (isBusy ? 'busy' : 'online'));
      const refCode = uObj.referralCode || uObj.referCode || (uObj.userId ? `REF${uObj.userId}` : undefined);
      const isFemale = String(uObj.gender || '').trim().toLowerCase() === 'female';
      const voiceCallPrice = isFemale ? Number(uObj.voiceCallPrice || uObj.audioCallChargePerMinute || 0) : 0;
      const videoCallPrice = isFemale ? Number(uObj.videoCallPrice || uObj.videoCallChargePerMinute || 0) : 0;
      const wealthCoins = uObj.wealthCoins !== undefined ? Number(uObj.wealthCoins) : Number(uObj.coins || 0);
      const charmCoins = Number(uObj.charmCoins || 0);
      const richLevelInfo = await this.levelService.getLevelInfoForCoins(wealthCoins, 'rich');
      const charmLevelInfo = await this.levelService.getLevelInfoForCoins(charmCoins, 'charm');
      const pRoom = partyRoomByUserId.get(uid);

      return attachUserCountryAndAge({
        ...uObj,
        isVerified: uObj.videoVerificationStatus === 'approved',
        videoVerificationStatus: uObj.videoVerificationStatus || 'none',
        isOnline,
        isBusy,
        isLive,
        status,
        canUpdateCallPrice: isFemale,
        showMyCallPrice: isFemale,
        showCallPriceOption: isFemale,
        enableVoiceCall: isFemale ? Boolean(uObj.enableVoiceCall) : false,
        enableVideoCall: isFemale ? Boolean(uObj.enableVideoCall) : false,
        voiceCallPrice,
        videoCallPrice,
        audioCallPrice: voiceCallPrice,
        audioCallChargePerMinute: voiceCallPrice,
        videoCallChargePerMinute: videoCallPrice,
        voiceRatePerMinute: voiceCallPrice,
        videoRatePerMinute: videoCallPrice,
        ratePerMinute: videoCallPrice || voiceCallPrice,
        referralCode: refCode,
        referCode: refCode,
        wealthCoins,
        charmCoins,
        richLevelInfo,
        charmLevelInfo,
        levelInfo: richLevelInfo,
        partyRoom: formatPartyRoomSummary(pRoom, uid, currentUserId),
      });
    }));

    const orderedUsers = partitionOnlineFirst(formattedUsers, (u: any) => Boolean(u.isOnline));

    return {
      users: orderedUsers,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  public async getUserDetail(userId: string, currentUserId?: string, followersPage: number = 1, followingPage: number = 1, limit: number = 10) {
    const isNumericPublicId = /^\d{8,10}$/.test(userId);
    const isObjectId = mongoose.Types.ObjectId.isValid(userId) && String(userId).length === 24;

    if (!isObjectId && !isNumericPublicId) {
      throw new Error('Invalid user ID');
    }

    const userQuery = User.findOne(isNumericPublicId ? { userId: parseInt(userId, 10) } : { _id: userId })
      .select('-password -otp -otpExpires -fcmTokens')
      .populate('profileImage')
      .populate('album')
      .populate({
        path: 'careerId',
        populate: { path: 'image' }
      })
      .populate({
        path: 'hobbies',
        populate: { path: 'image' }
      })
      .populate('countryId')
      .populate([...ACTIVE_STORE_POPULATE] as any);

    let user = await userQuery;

    if (!user) {
      throw new Error('User not found');
    }

    const formattedUser = await formatUserActiveStoreItems(user, true);

    const userObjectIdStr = user._id.toString();

    let isBlock = false;
    if (currentUserId) {
      const blockRecord = await Block.findOne({
        $or: [
          { blockerId: currentUserId, blockedId: userObjectIdStr },
          { blockerId: userObjectIdStr, blockedId: currentUserId }
        ]
      });
      isBlock = !!blockRecord;
    }

    // Track visitor if it's not the user viewing their own profile
    if (currentUserId && currentUserId !== userObjectIdStr) {
      await UserVisitor.create({
        userId: user._id,
        visitorId: new mongoose.Types.ObjectId(currentUserId)
      });
    }

    // Paginated followers
    const followers = await Follow.find({ followingId: user._id, status: 'accepted' })
      .populate({
        path: 'followerId',
        select: 'userId name email profileImage bio isPremium location country',
        populate: { path: 'profileImage' }
      })
      .skip((followersPage - 1) * limit)
      .limit(limit);

    const followersCount = await Follow.countDocuments({ followingId: user._id, status: 'accepted' });

    // Paginated following
    const following = await Follow.find({ followerId: user._id, status: 'accepted' })
      .populate({
        path: 'followingId',
        select: 'userId name email profileImage bio isPremium location country',
        populate: { path: 'profileImage' }
      })
      .skip((followingPage - 1) * limit)
      .limit(limit);

    const followingCount = await Follow.countDocuments({ followerId: user._id, status: 'accepted' });

    // Friends Count (Mutual Followers)
    const myFollowing = await Follow.find({ followerId: user._id, status: 'accepted' }).select('followingId');
    const myFollowingIds = myFollowing.map(f => f.followingId);
    const friendsCount = await Follow.countDocuments({
      followingId: user._id,
      followerId: { $in: myFollowingIds },
      status: 'accepted'
    });

    // Fetch active live streams of users that this user follows (strictly livestream)
    const followedLiveRoomsDocs = await Room.find({
      hostId: { $in: myFollowingIds },
      status: 'live',
      roomType: 'livestream'
    })
      .populate({
        path: 'hostId',
        select: 'userId name email profileImage bio dob gender location country countryId isPremium',
        populate: { path: 'profileImage' }
      })
      .sort({ viewerCount: -1, startedAt: -1 });

    const followedLiveStreams = followedLiveRoomsDocs.map(room => {
      const roomObj = room.toObject();
      return {
        ...roomObj,
        host: roomObj.hostId,
        hostUser: roomObj.hostId
      };
    });

    const followedLiveMap = new Map<string, any>();
    followedLiveStreams.forEach(room => {
      const hostIdStr = (room.hostId as any)?._id?.toString() || room.hostId?.toString();
      if (hostIdStr) {
        followedLiveMap.set(hostIdStr, room);
      }
    });

    const formattedFollowingData = following.map((f: any) => {
      const fObj = f.toObject ? f.toObject() : f;
      const followingUser = fObj.followingId;
      const followingUserIdStr = followingUser?._id?.toString();
      const live = followingUserIdStr ? followedLiveMap.get(followingUserIdStr) : null;
      return {
        ...fObj,
        isLive: !!live,
        liveStream: live || null
      };
    });

    const stories = await Story.find({
      $or: [
        { userId: user._id },
        { userId: user._id.toString() }
      ]
    })
      .populate('images')
      .populate({
        path: 'userId',
        select: 'userId name email profileImage bio dob gender location country',
        populate: { path: 'profileImage' }
      })
      .sort({ createdAt: -1 });

    const visitorsCount = await UserVisitor.countDocuments({ userId: user._id });
    const uniqueVisitorsCount = await UserVisitor.distinct('visitorId', { userId: user._id }).then(ids => ids.length);

    let likedStoryIds = new Set<string>();
    let commentedStoryIds = new Set<string>();
    let isFollowingAuthor = false;

    if (currentUserId) {
      const storyIds = stories.map(s => s._id);

      const [likes, comments, followingStatus] = await Promise.all([
        Like.find({
          userId: currentUserId,
          targetId: { $in: storyIds },
          targetType: 'Story'
        }),
        Comment.find({
          userId: currentUserId,
          storyId: { $in: storyIds }
        }),
        Follow.findOne({
          followerId: currentUserId,
          followingId: user._id,
          status: 'accepted'
        })
      ]);

      likedStoryIds = new Set(likes.map(l => l.targetId.toString()));
      commentedStoryIds = new Set(comments.map(c => c.storyId.toString()));
      isFollowingAuthor = !!followingStatus;
    }

    const storiesWithStatus = stories.map(story => {
      const storyObj = story.toObject();
      return {
        ...storyObj,
        isLiked: currentUserId ? likedStoryIds.has(story._id.toString()) : false,
        isCommented: currentUserId ? commentedStoryIds.has(story._id.toString()) : false,
        isFollowing: isFollowingAuthor
      };
    });

    const richCoins = await this.levelService.resolveUserWealthCoins(user._id, user.wealthCoins);
    const charmCoins = user.charmCoins || 0;
    const richLevelInfo = await this.levelService.getLevelInfoForCoins(richCoins, 'rich');
    const charmLevelInfo = await this.levelService.getLevelInfoForCoins(charmCoins, 'charm');
    const richLevelNum = typeof richLevelInfo?.currentLevel?.levelNumber === 'number' ? richLevelInfo.currentLevel.levelNumber : 0;
    const charmLevelNum = typeof charmLevelInfo?.currentLevel?.levelNumber === 'number' ? charmLevelInfo.currentLevel.levelNumber : 0;

    let isChatCreated = false;
    let chatId = null;
    let isPinned = false;
    if (currentUserId && user._id) {
      const existingChat = await Chat.findOne({
        type: 'private',
        'participants.userId': { $all: [new mongoose.Types.ObjectId(currentUserId), user._id] }
      });
      if (existingChat) {
        isChatCreated = true;
        chatId = existingChat._id;
        const currentParticipant = existingChat.participants.find(
          p => p.userId.toString() === currentUserId.toString()
        );
        isPinned = currentParticipant ? !!currentParticipant.isPinned : false;
      }
    }

    // Check if the user has an active livestream or party room
    const userObjId = mongoose.Types.ObjectId.isValid(user._id) ? new mongoose.Types.ObjectId(user._id) : null;
    const activeLive = userObjId
      ? await Room.findOne({ hostId: userObjId, status: 'live', roomType: 'livestream' }).populate('roomPhoto')
      : null;

    let ioInstance: any;
    try {
      ioInstance = Container.get('socket');
    } catch (_) { }

    const uidStr = user._id.toString();
    const hasSocket = ioInstance?.sockets?.adapter?.rooms?.get(`user_${uidStr}`)?.size > 0;
    const isOnline = hasSocket;

    const isLiveStreamActive = activeLive && isHostInRoom(uidStr, activeLive.channelName, ioInstance);
    const resolvedLiveStream = isLiveStreamActive ? activeLive : null;

    // Fetch user's weekly ranking
    let weeklyRank: number | null = null;
    try {
      const { RankingService } = await import('./RankingService');
      const rankingService = Container.get(RankingService);
      weeklyRank = await rankingService.getUserWeeklyRank(user._id.toString());
    } catch {
      weeklyRank = null;
    }

    // Check if the user is genuinely live in ANY party room (host OR seated/watching someone else's room)
    let resolvedPartyRoom: any = null;
    const activePartyMap = await findActivePartyRoomsForUsers([uidStr], ioInstance);
    const activePartyDoc = activePartyMap.get(uidStr);
    if (activePartyDoc) {
      resolvedPartyRoom = formatPartyRoomSummary(activePartyDoc, uidStr, currentUserId);
    } else {
      const { LiveStreamService } = await import('./LiveStreamService');
      const liveStreamService = Container.get(LiveStreamService);
      const activeParty = await liveStreamService.getActiveRoomForHost(user._id.toString(), 'party_room');
      if (activeParty && (activeParty.status === 'live' || (activeParty as any).isLive === true)) {
        if (isHostInRoom(uidStr, activeParty.channelName, ioInstance)) {
          resolvedPartyRoom = formatPartyRoomSummary(activeParty, uidStr, currentUserId);
        }
      }
    }

    // Fetch user's family membership details
    let familyMemberDoc = await FamilyMember.findOne({ userId: user._id })
      .populate({
        path: 'familyId',
        populate: [
          { path: 'creatorId', select: 'name email profileImage userId' },
          { path: 'image' }
        ]
      });

    let family: any = familyMemberDoc && familyMemberDoc.familyId ? familyMemberDoc.familyId : null;
    let familyRole: any = familyMemberDoc ? familyMemberDoc.role : null;

    if (!family) {
      const createdFamily = await Family.findOne({ creatorId: user._id })
        .populate({ path: 'creatorId', select: 'name email profileImage userId' })
        .populate('image');
      if (createdFamily) {
        family = createdFamily;
        familyRole = 'creator';
      }
    }

    // Fetch user's joined group chats
    const groupChats = await Chat.find({
      type: 'group',
      'participants.userId': user._id
    })
      .select('name mediaId type participants createdAt')
    const { referralCode } = await ensureUserReferralCode(user);

    // User is busy ONLY if currently on an active call
    const ringTimeout = new Date(Date.now() - 45 * 1000);
    const staleAcceptedTimeout = new Date(Date.now() - 4 * 60 * 60 * 1000);
    const activeCall = await Call.findOne({
      $or: [
        { callerId: user._id, status: 'accepted', createdAt: { $gte: staleAcceptedTimeout } },
        { receiverId: user._id, status: 'accepted', createdAt: { $gte: staleAcceptedTimeout } },
        { callerId: user._id, status: 'initiated', createdAt: { $gte: ringTimeout } },
        { receiverId: user._id, status: 'initiated', createdAt: { $gte: ringTimeout } },
      ]
    }).select('_id');
    const isBusy = isOnline && !!activeCall;
    const isLiveNow = Boolean(resolvedLiveStream || resolvedPartyRoom);
    const userStatus = !isOnline ? 'offline' : (isLiveNow ? 'live' : (isBusy ? 'busy' : 'online'));

    const userObj = await attachUserCountryAndAge((formattedUser || user.toObject()));
    userObj.album = await withDefaultAlbum(userObj.album);

    const isFemale = String(userObj.gender || '').trim().toLowerCase() === 'female';
    let voiceCallPrice = isFemale ? Number(userObj.voiceCallPrice ?? userObj.audioCallChargePerMinute ?? 0) : 0;
    let videoCallPrice = isFemale ? Number(userObj.videoCallPrice ?? userObj.videoCallChargePerMinute ?? 0) : 0;
    if (isFemale) {
      const appSettingService = Container.get(AppSettingService);
      const tierRes = await appSettingService.resolveCallPricesForUser(
        charmLevelNum,
        voiceCallPrice,
        videoCallPrice
      );
      voiceCallPrice = tierRes.voiceCallPrice;
      videoCallPrice = tierRes.videoCallPrice;
    }
    const enableVoiceCall = isFemale ? (userObj.enableVoiceCall !== undefined ? !!userObj.enableVoiceCall : false) : false;
    const enableVideoCall = isFemale ? (userObj.enableVideoCall !== undefined ? !!userObj.enableVideoCall : false) : false;

    return {
      user: {
        ...userObj,
        referralCode,
        referCode: referralCode,
        isOnline,
        isBusy,
        status: userStatus,
        weeklyRank,
        canUpdateCallPrice: isFemale,
        showMyCallPrice: isFemale,
        showCallPriceOption: isFemale,
        voiceCallPrice,
        videoCallPrice,
        audioCallPrice: voiceCallPrice,
        audioCallChargePerMinute: voiceCallPrice,
        videoCallChargePerMinute: videoCallPrice,
        enableVoiceCall,
        enableVideoCall,
        career: user.careerId,
        hobbies: userObj.hobbies || user.hobbies || [],
        album: userObj.album || [],
        height: userObj.height || '',
        weight: userObj.weight || '',
        maritalStatus: userObj.maritalStatus || '',
        level: richLevelNum,
        levelNumber: richLevelNum,
        wealthLevel: richLevelNum,
        charmLevel: charmLevelNum,
        levelInfo: richLevelInfo, // backward compatibility
        richLevelInfo,
        charmLevelInfo,
        family,
        familyRole,
        groups: groupChats,
        isChatCreated,
        chatId,
        isPinned,
        isVerified: user.videoVerificationStatus === 'approved',
        videoVerificationStatus: user.videoVerificationStatus || 'none',
        isLive: isLiveNow,
        liveStream: resolvedLiveStream ? (resolvedLiveStream.toObject ? resolvedLiveStream.toObject() : resolvedLiveStream) : null,
        partyRoom: resolvedPartyRoom,
        activePartyRoom: resolvedPartyRoom,
        followedLiveStreams,
        followedLiveRooms: followedLiveStreams,
        isBlock
      },
      isVerified: user.videoVerificationStatus === 'approved',
      videoVerificationStatus: user.videoVerificationStatus || 'none',
      isOnline,
      isBusy,
      status: userStatus,
      weeklyRank,
      career: user.careerId,
      hobbies: userObj.hobbies || user.hobbies || [],
      album: userObj.album || [],
      height: userObj.height || '',
      weight: userObj.weight || '',
      maritalStatus: userObj.maritalStatus || '',
      canUpdateCallPrice: isFemale,
      showMyCallPrice: isFemale,
      showCallPriceOption: isFemale,
      voiceCallPrice,
      videoCallPrice,
      audioCallPrice: voiceCallPrice,
      audioCallChargePerMinute: voiceCallPrice,
      videoCallChargePerMinute: videoCallPrice,
      enableVoiceCall,
      enableVideoCall,
      family,
      familyRole,
      isLive: isLiveNow,
      liveStream: resolvedLiveStream ? (resolvedLiveStream.toObject ? resolvedLiveStream.toObject() : resolvedLiveStream) : null,
      partyRoom: resolvedPartyRoom,
      activePartyRoom: resolvedPartyRoom,
      groups: groupChats,
      level: richLevelNum,
      levelNumber: richLevelNum,
      wealthLevel: richLevelNum,
      charmLevel: charmLevelNum,
      richLevelInfo,
      charmLevelInfo,
      levelInfo: richLevelInfo,
      isBlock,
      isFollowing: isFollowingAuthor,
      isChatCreated,
      chatId,
      isPinned,
      followedLiveStreams,
      followedLiveRooms: followedLiveStreams,
      followersCount,
      followingCount,
      friendsCount,
      visitorsCount: uniqueVisitorsCount,
      totalViews: visitorsCount,
      followers: {
        data: followers,
        pagination: {
          total: followersCount,
          page: followersPage,
          limit,
          totalPages: Math.ceil(followersCount / limit),
        }
      },
      following: {
        data: formattedFollowingData,
        pagination: {
          total: followingCount,
          page: followingPage,
          limit,
          totalPages: Math.ceil(followingCount / limit),
        }
      },
      stories: storiesWithStatus,
    };
  }

  public async toggleBlockUser(blockerId: string, blockedId: string) {
    if (blockerId === blockedId) {
      throw new Error('You cannot block yourself');
    }

    if (!mongoose.Types.ObjectId.isValid(blockedId)) {
      throw new Error('Invalid user ID');
    }

    const targetUser = await User.findById(blockedId);
    if (!targetUser) {
      throw new Error('User to block not found');
    }

    const existingBlock = await Block.findOne({ blockerId, blockedId });

    if (existingBlock) {
      await Block.deleteOne({ _id: existingBlock._id });
      return { blocked: false, message: 'User unblocked successfully' };
    } else {
      const newBlock = await Block.create({ blockerId, blockedId });
      // Remove follow relationships if blocked
      await Follow.deleteMany({
        $or: [
          { followerId: blockerId, followingId: blockedId },
          { followerId: blockedId, followingId: blockerId }
        ]
      });
      return {
        blocked: true,
        message: 'User blocked successfully',
        blockedAt: newBlock.createdAt,
        createdAt: newBlock.createdAt,
      };
    }
  }

  public async getBlockedList(blockerId: string, page: number = 1, limit: number = 10) {
    const blocks = await Block.find({ blockerId })
      .populate({
        path: 'blockedId',
        select: 'userId name email profileImage bio isPremium gender location country lastLoginAt',
        populate: { path: 'profileImage' }
      })
      .skip((page - 1) * limit)
      .limit(limit)
      .sort({ createdAt: -1 });

    const total = await Block.countDocuments({ blockerId });
    const users = blocks
      .filter(b => b.blockedId !== null)
      .map(b => {
        const userObj = (b.blockedId as any).toObject ? (b.blockedId as any).toObject() : b.blockedId;
        const isOnline = Boolean(userObj.isOnline);
        return {
          ...userObj,
          userId: userObj.userId,
          status: isOnline ? 'online' : 'offline',
          isOnline,
          canUnblock: true,
          blockedAt: b.createdAt,
          createdAt: b.createdAt,
        };
      });

    return {
      users,
      blockUser: users,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  public async deleteAccount(userId: string, reason?: string, feedback?: string) {
    if (!mongoose.Types.ObjectId.isValid(userId)) {
      throw new Error('Invalid user ID');
    }
    const user = await User.findById(userId);
    if (!user) {
      throw new Error('User not found');
    }

    const now = new Date();
    const scheduledPermanentDeletionAt = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);

    await User.findByIdAndUpdate(userId, {
      isDeleted: true,
      deletedAt: now,
      deletionReason: reason || 'Not specified',
      deletionFeedback: feedback || '',
      scheduledPermanentDeletionAt,
      isPermanentlyDeleted: false,
      fcmTokens: [],
      isLive: false,
    });

    return {
      message: 'Account scheduled for deletion. You have 30 days to log in and recover your account.',
      scheduledPermanentDeletionAt,
      daysRemaining: 30,
    };
  }

  public async recoverAccount(userId: string) {
    if (!mongoose.Types.ObjectId.isValid(userId)) {
      throw new Error('Invalid user ID');
    }
    const user = await User.findById(userId);
    if (!user) {
      throw new Error('User not found');
    }

    if (!user.isDeleted) {
      return { message: 'Account is already active', user };
    }

    if (user.isPermanentlyDeleted) {
      throw new Error('This account has been permanently deleted and cannot be recovered.');
    }

    // Check if 30 days elapsed
    if (user.deletedAt) {
      const elapsedDays = (Date.now() - new Date(user.deletedAt).getTime()) / (1000 * 60 * 60 * 24);
      if (elapsedDays > 30) {
        user.isPermanentlyDeleted = true;
        await user.save();
        throw new Error('This account was deleted more than 30 days ago and cannot be recovered.');
      }
    }

    user.isDeleted = false;
    user.deletedAt = undefined;
    user.deletionReason = undefined;
    user.deletionFeedback = undefined;
    user.scheduledPermanentDeletionAt = undefined;
    await user.save();

    return {
      message: 'Account successfully recovered and restored.',
      user,
    };
  }

  public async unblockUser(blockerId: string, blockedId: string) {
    if (blockerId === blockedId) {
      throw new Error('Invalid user ID');
    }
    if (!mongoose.Types.ObjectId.isValid(blockedId)) {
      throw new Error('Invalid user ID');
    }

    const existingBlock = await Block.findOne({ blockerId, blockedId });
    if (!existingBlock) {
      return { blocked: false, message: 'User is not blocked' };
    }

    await Block.deleteOne({ _id: existingBlock._id });
    return { blocked: false, message: 'User unblocked successfully' };
  }

  public async getVisitorsList(userId: string, currentUserId?: string, page: number = 1, limit: number = 10) {
    if (!mongoose.Types.ObjectId.isValid(userId)) {
      throw new Error('Invalid user ID');
    }

    const viewerId = currentUserId || userId;
    const requestingUser = await User.findById(viewerId).select('isVip isPremium vipExpiresAt');
    const now = new Date();
    const isVip = !!(
      (requestingUser?.isVip || requestingUser?.isPremium) &&
      (!requestingUser?.vipExpiresAt || new Date(requestingUser.vipExpiresAt).getTime() > now.getTime())
    );

    const userObjectId = new mongoose.Types.ObjectId(userId);
    let matchQuery: any = { userId: userObjectId };

    if (currentUserId) {
      const blockedRelations = await Block.find({
        $or: [
          { blockerId: currentUserId },
          { blockedId: currentUserId }
        ]
      });

      const excludedUserIds = blockedRelations.map((rel: any) =>
        rel.blockerId.toString() === currentUserId ? rel.blockedId : rel.blockerId
      );

      if (excludedUserIds.length > 0) {
        matchQuery.visitorId = { $nin: excludedUserIds };
      }
    }

    // Aggregate to get unique visitors with their latest visit time
    const aggregationResult = await UserVisitor.aggregate([
      { $match: matchQuery },
      {
        $group: {
          _id: '$visitorId',
          visitedAt: { $max: '$visitedAt' },
          createdAt: { $max: '$createdAt' }
        }
      },
      { $sort: { visitedAt: -1 } },
      {
        $facet: {
          metadata: [{ $count: 'total' }],
          data: [
            { $skip: (page - 1) * limit },
            { $limit: limit }
          ]
        }
      }
    ]);

    const total = aggregationResult[0]?.metadata[0]?.total || 0;
    const records = aggregationResult[0]?.data || [];

    // If viewer does not have an active VIP plan, hide full visitor profiles
    if (!isVip) {
      return {
        isVip: false,
        isLocked: true,
        visitors: [],
        total,
        pagination: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit),
        },
        message: 'VIP subscription required to unlock visitor list',
      };
    }

    // Populate user details for each visitor
    const visitorIds = records.map((r: any) => r._id);
    const users = await User.find({ _id: { $in: visitorIds } })
      .select('name email profileImage bio isPremium isVip gender location country wealthCoins charmCoins')
      .populate('profileImage');

    // Create a map for quick lookup
    const userMap = new Map();
    users.forEach(u => {
      userMap.set(u._id.toString(), u);
    });

    const formattedVisitors = await Promise.all(
      records.map(async (r: any) => {
        const visitorUser = userMap.get(r._id.toString());
        if (!visitorUser) return null;

        const wealthCoins = visitorUser.wealthCoins !== undefined ? Number(visitorUser.wealthCoins) : Number(visitorUser.coins || 0);
        const charmCoins = Number(visitorUser.charmCoins || 0);
        const [richLevelInfo, charmLevelInfo] = await Promise.all([
          this.levelService.getLevelInfoForCoins(wealthCoins, 'rich').catch(() => null),
          this.levelService.getLevelInfoForCoins(charmCoins, 'charm').catch(() => null),
        ]);

        return {
          ...visitorUser.toObject(),
          wealthCoins,
          charmCoins,
          wealthLevel: richLevelInfo?.currentLevel?.levelNumber || 1,
          charmLevel: charmLevelInfo?.currentLevel?.levelNumber || 1,
          richLevelInfo,
          charmLevelInfo,
          visitedAt: r.visitedAt,
          createdAt: r.createdAt
        };
      })
    );

    const validVisitors = formattedVisitors.filter((v: any) => v !== null);

    return {
      isVip: true,
      isLocked: false,
      visitors: validVisitors,
      total,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Register / update device FCM token for push notifications
   */
  public async registerFcmToken(
    userId: string,
    token: string,
    deviceType: 'android' | 'ios' | 'web' = 'android',
    sendWelcome: boolean = false
  ) {
    if (!token || typeof token !== 'string' || token.trim() === '') {
      throw new Error('Valid FCM token is required');
    }
    const cleanToken = token.trim();
    const cleanDeviceType = ['android', 'ios', 'web'].includes(deviceType) ? deviceType : 'android';

    // 1. Remove this token from other users to avoid device cross-talk
    await User.updateMany(
      { _id: { $ne: new mongoose.Types.ObjectId(userId) }, 'fcmTokens.token': cleanToken },
      { $pull: { fcmTokens: { token: cleanToken } } }
    );

    // 2. Fetch user and update token array
    const user = await User.findById(userId);
    if (!user) {
      throw new Error('User not found');
    }

    if (!Array.isArray(user.fcmTokens)) {
      user.fcmTokens = [];
    }

    // Filter out previous occurrences of this token
    user.fcmTokens = user.fcmTokens.filter((t) => t.token !== cleanToken);

    // Push newest token
    user.fcmTokens.push({
      token: cleanToken,
      deviceType: cleanDeviceType,
      updatedAt: new Date(),
    });

    // Retain only the latest 10 tokens to avoid unbounded array growth
    if (user.fcmTokens.length > 10) {
      user.fcmTokens = user.fcmTokens.slice(-10);
    }

    await user.save();

    // Send Welcome back message/push notification if this registration is part of login
    if (sendWelcome) {
      try {
        const pushService = Container.get(FirebasePushService);
        const displayName = user.name || 'Friend';
        await pushService.notifyUser(userId, {
          title: `Welcome back, ${displayName}! 👋`,
          body: `Glad to see you back on FiLive! Join your favorite live rooms and connect with friends.`,
          data: {
            type: 'welcome_back',
            userId: userId,
          },
        });
      } catch (pushErr: any) {
        console.warn(`[UserService] Welcome FCM push delivery skipped/failed: ${pushErr?.message}`);
      }
    }

    return {
      success: true,
      message: 'FCM token registered successfully',
      tokenCount: user.fcmTokens.length,
    };
  }

  /**
   * Remove a specific device FCM token (e.g. on manual logout or device unbind)
   */
  public async removeFcmToken(userId: string, token: string) {
    if (!token || typeof token !== 'string') {
      return { success: true };
    }
    const cleanToken = token.trim();
    await User.findByIdAndUpdate(userId, {
      $pull: { fcmTokens: { token: cleanToken } },
    });
    return { success: true, message: 'FCM token removed successfully' };
  }
}



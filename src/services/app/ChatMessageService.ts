import { Service, Inject, Container } from 'typedi';
import mongoose from 'mongoose';
import { Server } from 'socket.io';
import Chat from '../../models/Chat';
import Message, {
  IAgencyHostInviteMetadata,
  formatAgencyHostInviteMessage,
  toInviteFlag,
} from '../../models/Message';
import User from '../../models/User';
import AppLogger from '../../api/loaders/logger';
import { CloudinaryService } from '../common/CloudinaryService';
import { MediaService } from '../common/MediaService';
import { FirebasePushService } from '../common/FirebasePushService';
import { MediaType } from '../../constants/enum';
import { assertUsersNotBlocked } from '../../utils/blockCheck';
import { ACTIVE_STORE_POPULATE, formatUserActiveStoreItems } from '../../utils/activeStorePopulate';
import { ChatService } from './ChatService';
import { TranslationService } from '../common/TranslationService';

@Service()
export class ChatMessageService {
  constructor(
    @Inject() private cloudinaryService: CloudinaryService,
    @Inject() private mediaService: MediaService,
    @Inject() private pushService: FirebasePushService,
    @Inject() private translationService: TranslationService,
  ) { }

  private resolveUserId(value: unknown): string | null {
    if (!value) return null;
    if (typeof value === 'string') return value;
    if (value instanceof mongoose.Types.ObjectId) return value.toString();

    if (typeof value === 'object') {
      const obj = value as { _id?: unknown; id?: unknown };
      if (obj._id) return this.resolveUserId(obj._id);
      if (obj.id) return this.resolveUserId(obj.id);
      if (typeof (value as { toString?: () => string }).toString === 'function') {
        const str = (value as { toString: () => string }).toString();
        if (str && str !== '[object Object]' && mongoose.Types.ObjectId.isValid(str)) {
          return str;
        }
      }
    }

    return null;
  }

  private getSocketIo(): Server | null {
    try {
      return Container.get('socket') as Server;
    } catch {
      return null;
    }
  }

  private emitSocketEvent(event: string, room: string, payload: unknown) {
    const io = this.getSocketIo();
    if (!io) {
      AppLogger.warn(`Socket unavailable, skipped event: ${event} room: ${room}`);
      return;
    }
    io.to(room).emit(event, payload);
  }

  private collectChatParticipantUserIds(
    chat: { participants?: { userId?: unknown }[] } | null,
    extraUserIds: string[] = []
  ): string[] {
    const ids = new Set<string>();

    for (const extra of extraUserIds) {
      const resolved = this.resolveUserId(extra);
      if (resolved) ids.add(resolved);
    }

    for (const participant of chat?.participants ?? []) {
      const resolved = this.resolveUserId(participant.userId);
      if (resolved) ids.add(resolved);
    }

    return Array.from(ids);
  }

  private emitInviteMessageRemoved(payload: {
    chatId: string;
    messageId: string;
    requestId: string;
    chat: { participants?: { userId?: unknown }[] } | null;
    notifyUserIds: string[];
    reason: 'rejected' | 'cancelled';
  }) {
    const eventPayload = {
      messageId: payload.messageId,
      _id: payload.messageId,
      chatId: payload.chatId,
      type: 'agency_host_invite',
      requestId: payload.requestId,
      status: 'REJECTED',
      flag: 'reject',
      reason: payload.reason,
      message: null,
    };

    const userIds = this.collectChatParticipantUserIds(payload.chat, payload.notifyUserIds);
    if (userIds.length === 0) {
      AppLogger.warn(
        `No socket recipients for invite message delete. chatId=${payload.chatId} messageId=${payload.messageId}`
      );

    }

    for (const userId of userIds) {
      const room = `user_${userId}`;
      this.emitSocketEvent('message_deleted', room, eventPayload);
      this.emitSocketEvent('agency_host_invite_responded', room, eventPayload);
      this.emitSocketEvent('agency_host_invite_deleted', room, eventPayload);
    }

    this.emitSocketEvent('message_deleted', `chat_${payload.chatId}`, eventPayload);
    this.emitSocketEvent('agency_host_invite_responded', `chat_${payload.chatId}`, eventPayload);
    this.emitSocketEvent('agency_host_invite_deleted', `chat_${payload.chatId}`, eventPayload);
  }

  private normalizeInviteMessageForSocket(message: unknown) {
    if (!message) return null;

    const raw =
      typeof (message as { toObject?: () => Record<string, unknown> }).toObject === 'function'
        ? (message as mongoose.Document).toObject({ virtuals: true })
        : { ...(message as Record<string, unknown>) };

    const formatted = formatAgencyHostInviteMessage(raw) as Record<string, unknown>;
    const metadata = (formatted.metadata ?? {}) as IAgencyHostInviteMetadata;
    const flag = (formatted.flag as string) ?? metadata.flag ?? toInviteFlag(metadata.status ?? 'PENDING');

    return {
      ...formatted,
      _id: this.resolveUserId(formatted._id) ?? formatted._id,
      chatId: this.resolveUserId(formatted.chatId) ?? formatted.chatId,
      type: 'agency_host_invite',
      flag,
      metadata: {
        ...metadata,
        type: 'agency_host_invite',
        flag,
      },
    };
  }

  private emitInviteMessageUpdated(
    chat: { participants?: { userId?: unknown }[] } | null,
    chatId: string,
    updatedMessage: unknown,
    notifyUserIds: string[] = []
  ) {
    const socketMessage = this.normalizeInviteMessageForSocket(updatedMessage);
    if (!socketMessage) return;

    const userIds = this.collectChatParticipantUserIds(chat, notifyUserIds);
    for (const userId of userIds) {
      this.emitSocketEvent('message_updated', `user_${userId}`, socketMessage);
    }

    this.emitSocketEvent('message_updated', `chat_${chatId}`, socketMessage);
    return socketMessage;
  }

  private emitInviteMessageAccepted(payload: {
    chatId: string;
    messageId: string;
    requestId: string;
    chat: { participants?: { userId?: unknown }[] } | null;
    notifyUserIds: string[];
    updatedMessage: unknown;
  }) {
    const socketMessage = this.emitInviteMessageUpdated(
      payload.chat,
      payload.chatId,
      payload.updatedMessage,
      payload.notifyUserIds
    );

    if (!socketMessage) {
      AppLogger.warn(
        `Skipped invite accept socket emit, message missing. messageId=${payload.messageId}`
      );

      return;
    }

    const summaryPayload = {
      messageId: payload.messageId,
      _id: payload.messageId,
      chatId: payload.chatId,
      type: 'agency_host_invite',
      status: 'ACCEPTED',
      flag: 'accept',
      requestId: payload.requestId,
      message: socketMessage,
    };

    const userIds = this.collectChatParticipantUserIds(payload.chat, payload.notifyUserIds);
    for (const userId of userIds) {
      this.emitSocketEvent('agency_host_invite_responded', `user_${userId}`, summaryPayload);
    }

    this.emitSocketEvent('agency_host_invite_responded', `chat_${payload.chatId}`, summaryPayload);
  }

  private async populateMessage(messageId: mongoose.Types.ObjectId) {
    const message = await Message.findById(messageId)
      .populate({
        path: 'senderId',
        select: 'name email profileImage userRole userId dob',
        populate: { path: 'profileImage' }
      })
      .populate('medias')
      .populate({
        path: 'replyToId',
        populate: [
          { path: 'senderId', select: 'name email profileImage userRole userId dob' },
          { path: 'medias' }
        ]
      });

    return message ? formatAgencyHostInviteMessage(message) : null;
  }

  async createAgencyHostInviteMessage(
    senderId: string,
    chatId: string,
    payload: {
      text: string;
      agencyHostRequestId: string;
      agencyId: string;
      agencyName: string;
    }
  ) {
    const chatObjectId = new mongoose.Types.ObjectId(chatId);
    const senderObjectId = new mongoose.Types.ObjectId(senderId);

    const chat = await Chat.findOne({
      _id: chatObjectId,
      'participants.userId': senderObjectId
    });

    if (!chat) {
      throw new Error('Not a participant of this chat');
    }

    const metadata: IAgencyHostInviteMetadata = {
      type: 'agency_host_invite',
      agencyHostRequestId: payload.agencyHostRequestId,
      agencyId: payload.agencyId,
      agencyName: payload.agencyName,
      status: 'PENDING',
      flag: 'pending',
      isOpened: false,
      isVerified: false,
    };

    const message = await Message.create({
      chatId: chatObjectId,
      senderId: senderObjectId,
      type: 'agency_host_invite',
      text: payload.text,
      metadata,
      seenBy: [{ userId: senderObjectId, seenAt: new Date() }],
      reactions: [],
    });

    const populatedMessage = await this.populateMessage(message._id as mongoose.Types.ObjectId);

    const otherParticipants = chat.participants.filter(
      (p) => p.userId && p.userId.toString() !== senderId
    );

    const sender = await User.findById(senderId).select('name email');
    const senderName = sender?.name || sender?.email || 'Agency';

    for (const participant of otherParticipants) {
      const targetUserId = participant.userId.toString();
      await this.pushService.notifyUser(targetUserId, {
        title: senderName,
        body: payload.text,
        data: {
          type: 'agency_host_invite',
          chatId,
          agencyHostRequestId: payload.agencyHostRequestId,
          agencyId: payload.agencyId,
        },
      });
      this.emitSocketEvent('new_message', `user_${targetUserId}`, populatedMessage);
    }

    this.emitSocketEvent('new_message', `chat_${chatId}`, populatedMessage);
    await Chat.findByIdAndUpdate(chatId, { updatedAt: new Date() });

    return populatedMessage;
  }

  async createSystemChatMessage(senderId: string, chatId: string, text: string) {
    const chatObjectId = new mongoose.Types.ObjectId(chatId);
    const senderObjectId = new mongoose.Types.ObjectId(senderId);

    const chat = await Chat.findOne({
      _id: chatObjectId,
      'participants.userId': senderObjectId,
    });

    if (!chat) {
      throw new Error('Not a participant of this chat');
    }

    const message = await Message.create({
      chatId: chatObjectId,
      senderId: senderObjectId,
      type: 'system',
      text,
      seenBy: [{ userId: senderObjectId, seenAt: new Date() }],
      reactions: [],
    });

    const populatedMessage = await this.populateMessage(message._id as mongoose.Types.ObjectId);
    this.emitSocketEvent('new_message', `chat_${chatId}`, populatedMessage);

    for (const participant of chat.participants) {
      if (participant.userId) {
        this.emitSocketEvent('new_message', `user_${participant.userId.toString()}`, populatedMessage);
      }
    }

    await Chat.findByIdAndUpdate(chatId, { updatedAt: new Date() });
    return populatedMessage;
  }

  async findAgencyHostInviteMessage(agencyHostRequestId: string, messageId?: string) {
    if (messageId) {
      const byId = await Message.findOne({
        _id: messageId,
        type: 'agency_host_invite',
        deletedAt: { $exists: false },
      });
      if (byId) return byId;
    }

    return Message.findOne({
      type: 'agency_host_invite',
      'metadata.agencyHostRequestId': agencyHostRequestId,
      deletedAt: { $exists: false },
    }).sort({ createdAt: -1 });
  }

  private emitInviteResponseEvents(
    chat: { participants?: { userId?: unknown }[] } | null,
    chatId: string,
    payload: {
      messageId: string;
      status: 'ACCEPTED' | 'REJECTED';
      requestId: string;
      message?: unknown;
      notifyUserIds?: string[];
    }
  ) {
    if (payload.status === 'REJECTED') {
      this.emitInviteMessageRemoved({
        chatId,
        messageId: payload.messageId,
        requestId: payload.requestId,
        chat,
        notifyUserIds: payload.notifyUserIds ?? [],
        reason: 'rejected',
      });
      return;
    }

    this.emitInviteMessageAccepted({
      chatId,
      messageId: payload.messageId,
      requestId: payload.requestId,
      chat,
      notifyUserIds: payload.notifyUserIds ?? [],
      updatedMessage: payload.message,
    });
  }

  async deleteAgencyHostInviteMessage(messageId: string, actorUserId: string) {
    const messageObjectId = new mongoose.Types.ObjectId(messageId);
    const message = await Message.findById(messageObjectId);

    if (!message || message.type !== 'agency_host_invite' || !message.metadata) {
      throw new Error('Host invite message not found');
    }

    const metadata = message.metadata as IAgencyHostInviteMetadata;
    if (metadata.status !== 'PENDING') {
      throw new Error('Host invite already responded');
    }

    const chatId = message.chatId.toString();
    const senderId = this.resolveUserId(message.senderId);
    const chat = await Chat.findById(message.chatId);

    await Message.findByIdAndDelete(messageObjectId);

    this.emitInviteMessageRemoved({
      chatId,
      messageId,
      requestId: metadata.agencyHostRequestId,
      chat,
      notifyUserIds: [actorUserId, ...(senderId ? [senderId] : [])],
      reason: 'cancelled',
    });

    await Chat.findByIdAndUpdate(chatId, { updatedAt: new Date() });
    return { action: 'deleted' as const, messageId, chatId };
  }

  async updateAgencyHostInviteStatus(
    messageId: string,
    status: 'ACCEPTED' | 'REJECTED',
    responseText: string,
    responderId: string
  ) {
    const messageObjectId = new mongoose.Types.ObjectId(messageId);
    const message = await Message.findById(messageObjectId);

    if (!message || message.type !== 'agency_host_invite' || !message.metadata) {
      throw new Error('Host invite message not found');
    }

    const metadata = { ...(message.metadata as IAgencyHostInviteMetadata) };
    if (metadata.status !== 'PENDING') {
      throw new Error('Host invite already responded');
    }

    const chatId = message.chatId.toString();
    const senderId = this.resolveUserId(message.senderId);
    const chat = await Chat.findById(message.chatId);
    metadata.status = status;
    metadata.flag = toInviteFlag(status);
    const notifyUserIds = [responderId, ...(senderId ? [senderId] : [])];

    if (status === 'REJECTED') {
      await Message.findByIdAndDelete(messageObjectId);

      this.emitInviteResponseEvents(chat, chatId, {
        messageId,
        status,
        requestId: metadata.agencyHostRequestId,
        notifyUserIds,
      });

      await Chat.findByIdAndUpdate(chatId, { updatedAt: new Date() });
      return { action: 'deleted' as const, messageId, chatId, status };
    }

    message.set('metadata', metadata);
    message.markModified('metadata');
    message.text = responseText;
    await message.save();

    const populatedMessage = await this.populateMessage(messageObjectId);
    const socketMessage = this.normalizeInviteMessageForSocket(populatedMessage);

    this.emitInviteResponseEvents(chat, chatId, {
      messageId,
      status,
      requestId: metadata.agencyHostRequestId,
      message: socketMessage ?? populatedMessage,
      notifyUserIds,
    });

    await Chat.findByIdAndUpdate(chatId, { updatedAt: new Date() });
    return {
      action: 'updated' as const,
      messageId,
      chatId,
      status,
      message: socketMessage ?? populatedMessage,
    };
  }

  async syncAgencyHostInviteFlags(
    messageId: string,
    flags: { isOpened?: boolean; isVerified?: boolean }
  ) {
    const messageObjectId = new mongoose.Types.ObjectId(messageId);
    const message = await Message.findById(messageObjectId);

    if (!message || message.type !== 'agency_host_invite' || !message.metadata) {
      throw new Error('Host invite message not found');
    }

    const metadata = { ...(message.metadata as IAgencyHostInviteMetadata) };

    if (flags.isOpened) {
      metadata.isOpened = true;
      metadata.openedAt = new Date().toISOString();
    }

    if (flags.isVerified) {
      metadata.isVerified = true;
      metadata.verifiedAt = new Date().toISOString();
    }

    message.set('metadata', metadata);
    message.markModified('metadata');
    await message.save();

    const populatedMessage = await this.populateMessage(messageObjectId);
    const chatId = message.chatId.toString();
    const chat = await Chat.findById(message.chatId);
    const senderId = this.resolveUserId(message.senderId);

    this.emitInviteMessageUpdated(
      chat,
      chatId,
      populatedMessage,
      senderId ? [senderId] : []
    );

    return populatedMessage;
  }

  async getConversation(userId: string, chatId: string, page: number = 1, limit: number = 50) {
    const skip = (page - 1) * limit;
    const chatObjectId = new mongoose.Types.ObjectId(chatId);
    const userObjectId = new mongoose.Types.ObjectId(userId);

    const chat = await Chat.findOne({
      _id: chatObjectId,
      'participants.userId': userObjectId,
    });

    if (!chat) {
      throw new Error('Chat conversation not found or access denied');
    }

    const participant = chat.participants.find(p => p.userId.toString() === userId);
    const messageQuery: any = { chatId: chatObjectId, deletedAt: { $exists: false } };
    if (participant && participant.clearedAt) {
      messageQuery.createdAt = { $gt: participant.clearedAt };
    }

    const total = await Message.countDocuments(messageQuery);
    const totalPages = Math.ceil(total / limit);

    const messages = await Message.find(messageQuery)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .populate({
        path: 'senderId',
        select: 'name email profileImage userRole userId dob activeChatBubble activeFrame activeEntry activeTheme activeRide isCoinseller isCoinsellerActive isBd isCustomerService isCs isAgency isBecomeHost isAgencyHost agency ownedAgency selectedRoleTag',
        populate: [{ path: 'profileImage' }, ...ACTIVE_STORE_POPULATE]
      })
      .populate('medias')
      .populate({
        path: 'replyToId',
        populate: [
          { path: 'senderId', select: 'name email profileImage userRole userId dob' },
          { path: 'medias' }
        ]
      });

    await this.markChatAsRead(userId, chatId);

    const senderFormatCache = new Map<string, any>();

    const formattedMessages = await Promise.all(
      messages.map(async (msg) => {
        const raw: any = formatAgencyHostInviteMessage(msg);
        if (raw && raw.senderId && typeof raw.senderId === 'object') {
          const sIdKey = (raw.senderId._id || raw.senderId.id || '').toString();
          if (sIdKey && senderFormatCache.has(sIdKey)) {
            raw.senderId = senderFormatCache.get(sIdKey);
          } else {
            raw.senderId = await formatUserActiveStoreItems(raw.senderId, false);
            if (sIdKey) {
              senderFormatCache.set(sIdKey, raw.senderId);
            }
          }
          raw.sender = raw.senderId;
          raw.activeChatBubble = raw.senderId?.activeChatBubble ?? null;
          raw.chatBubble = raw.senderId?.chatBubble ?? null;
          raw.chat_bubble = raw.senderId?.chat_bubble ?? null;
          raw.activeFrame = raw.senderId?.activeFrame ?? null;
          raw.frame = raw.senderId?.frame ?? null;
        }
        return raw;
      })
    );

    return {
      data: formattedMessages,
      pagination: {
        page,
        limit,
        total,
        totalPages
      }
    };
  }

  async createMessage(
    userId: string,
    data: { chatId: string; message?: string; replyToId?: string },
    attachments?: Express.Multer.File[]
  ) {
    const chatObjectId = new mongoose.Types.ObjectId(data.chatId);
    const userObjectId = new mongoose.Types.ObjectId(userId);

    const chat = await Chat.findOne({
      _id: chatObjectId,
      'participants.userId': userObjectId
    });

    if (!chat) {
      throw new Error('Not a participant of this chat');
    }

    if (chat.type === 'private') {
      const other = chat.participants.find(
        (p: any) => p.userId && p.userId.toString() !== userId
      );

      if (other?.userId) {
        await assertUsersNotBlocked(userId, other.userId.toString());
      }
    }

    const mediaIds: mongoose.Types.ObjectId[] = [];
    let messageType: 'text' | 'image' | 'video' | 'file' = 'text';

    if (attachments && attachments.length > 0) {
      for (const file of attachments) {
        const type = file.mimetype.startsWith('video/') ? MediaType.video : MediaType.image;
        const uploadResults = await this.cloudinaryService.uploadMedia(
          type,
          [file],
          `chat/${data.chatId}`
        );
  

        if (uploadResults && uploadResults.length > 0) {
          const res = uploadResults[0];
          const media = await this.mediaService.createMedia({
            url: res.url,
            mimetype: res.mimetype,
            type: res.type,
            size: res.size,
            width: res.width,
            height: res.height
          });
          mediaIds.push(media._id as mongoose.Types.ObjectId);

          if (res.type === MediaType.video) {
            messageType = 'video';
          } else {
            messageType = 'image';
          }
        }
      }
    }

    let translationText: string | undefined;
    let originalLanguage: string | undefined;
    if (data.message && typeof data.message === 'string') {
      try {
        const transResult = await this.translationService.translateToEnglish(data.message);
        if (transResult) {
          translationText = transResult.translatedText;
          originalLanguage = transResult.sourceLang;
        }
      } catch (err: any) {
        AppLogger.warn(`Translation error in createMessage: ${err?.message}`);
      }
    }

    const message = await Message.create({
      chatId: chatObjectId,
      senderId: userObjectId,
      type: messageType,
      text: data.message,
      translation: translationText,
      originalLanguage: originalLanguage,
      replyToId: data.replyToId ? new mongoose.Types.ObjectId(data.replyToId) : undefined,
      medias: mediaIds,
      seenBy: [{ userId: userObjectId, seenAt: new Date() }],
      reactions: []
    });

    const populatedMessage = await Message.findById(message._id)
      .populate({
        path: 'senderId',
        select: 'name email profileImage userRole userId dob activeChatBubble activeFrame activeEntry activeTheme activeRide isCoinseller isCoinsellerActive isBd isCustomerService isCs isAgency isBecomeHost isAgencyHost agency ownedAgency selectedRoleTag',
        populate: [{ path: 'profileImage' }, ...ACTIVE_STORE_POPULATE]
      })
      .populate('medias')
      .populate({
        path: 'replyToId',
        populate: [
          { path: 'senderId', select: 'name email profileImage userRole userId dob' },
          { path: 'medias' }
        ]
      });

    const otherParticipants = chat.participants.filter(
      (p) => p.userId && p.userId.toString() !== userId
    );

    const sender = await User.findById(userId).select('name email');
    const senderName = sender?.name || sender?.email || 'User';

    for (const participant of otherParticipants) {
      let bodyText = data.message || 'Sent an attachment';
      if (!data.message && mediaIds.length > 0) {
        bodyText = mediaIds.length === 1 ? '📷 Sent a photo' : `📷 Sent ${mediaIds.length} photos`;
      }
      await this.pushService.notifyUser(participant.userId.toString(), {
        title: senderName,
        body: bodyText,
        data: {
          type: 'chat',
          chatId: data.chatId
        }
      });
    }

    await Chat.findByIdAndUpdate(data.chatId, { updatedAt: new Date() });

    const rawMessage: any = populatedMessage ? (populatedMessage.toObject ? populatedMessage.toObject() : populatedMessage) : null;
    if (rawMessage && rawMessage.senderId && typeof rawMessage.senderId === 'object') {
      rawMessage.senderId = await formatUserActiveStoreItems(rawMessage.senderId, false);
      rawMessage.sender = rawMessage.senderId;
      rawMessage.activeChatBubble = rawMessage.senderId.activeChatBubble ?? null;
      rawMessage.chatBubble = rawMessage.senderId.chatBubble ?? null;
      rawMessage.chat_bubble = rawMessage.senderId.chat_bubble ?? null;
      rawMessage.activeFrame = rawMessage.senderId.activeFrame ?? null;
      rawMessage.frame = rawMessage.senderId.frame ?? null;
    }

    const chatService = Container.get(ChatService);
    let isSupportChat = false;
    let isFromSupport = false;
    try {
      const supportUser = await chatService.resolveSupportUser();
      const supportUserIdStr = supportUser?._id ? supportUser._id.toString() : '';
      if (supportUserIdStr) {
        isSupportChat = Boolean(chat?.participants?.some((p: any) => {
          const pId = p.userId?._id ? p.userId._id.toString() : p.userId?.toString();
          return pId === supportUserIdStr;
        }));
        isFromSupport = (userId === supportUserIdStr);
      }
    } catch (_) { }

    const msgIdStr = message._id.toString();
    const socketPayload = {
      success: true,
      type: 'new_message',
      event: 'new_message',
      ...(rawMessage || populatedMessage),
      id: msgIdStr,
      _id: msgIdStr,
      chatId: data.chatId,
      senderIdStr: userId,
      isFromSupport,
      isSupportChat
    };

    const io = this.getSocketIo();
    if (io) {
      io.to(`chat_${data.chatId}`).emit('new_message', socketPayload);
      for (const p of otherParticipants) {
        if (p.userId) {
          const pId = p.userId?._id ? p.userId._id.toString() : p.userId.toString();
          io.to(`user_${pId}`).emit('new_message', socketPayload);
          io.to(`user_${pId}`).emit('chat_message_received', socketPayload);
        }
      }
      if (isSupportChat) {
        io.to('support_admins').emit('new_support_message', socketPayload);
        io.to('support_admins').emit('new_message', socketPayload);
      }
    }

    return rawMessage || populatedMessage;
  }

  async addReaction(userId: string, messageId: string, reaction: string) {
    const userObjectId = new mongoose.Types.ObjectId(userId);
    const messageObjectId = new mongoose.Types.ObjectId(messageId);

    await Message.updateOne(
      { _id: messageObjectId },
      { $pull: { reactions: { userId: userObjectId } } }
    );

    await Message.updateOne(
      { _id: messageObjectId },
      { $push: { reactions: { userId: userObjectId, reaction } } }
    );
  }

  async removeReaction(userId: string, messageId: string, reaction: string) {
    const userObjectId = new mongoose.Types.ObjectId(userId);
    const messageObjectId = new mongoose.Types.ObjectId(messageId);

    await Message.updateOne(
      { _id: messageObjectId },
      { $pull: { reactions: { userId: userObjectId, reaction } } }
    );
  }

  async markAsRead(userId: string, messageId: string) {
    const userObjectId = new mongoose.Types.ObjectId(userId);
    const messageObjectId = new mongoose.Types.ObjectId(messageId);

    const message = await Message.findById(messageObjectId);
    if (!message) return;

    const alreadySeen = await Message.findOne({
      _id: messageObjectId,
      'seenBy.userId': userObjectId
    });

    if (!alreadySeen) {
      await Message.updateOne(
        { _id: messageObjectId },
        { $push: { seenBy: { userId: userObjectId, seenAt: new Date() } } }
      );

      const io = this.getSocketIo();
      if (io) {
        const payload = { userId, messageId, chatId: message.chatId.toString() };
        io.to(`chat_${message.chatId}`).emit('seen_update', payload);
        io.to(`user_${message.senderId.toString()}`).emit('seen_update', payload);
      }
      return;


    }
  }

  async markChatAsRead(userId: string, chatId: string) {
    const userObjectId = new mongoose.Types.ObjectId(userId);
    const chatObjectId = new mongoose.Types.ObjectId(chatId);

    await Message.updateMany(
      {
        chatId: chatObjectId,
        senderId: { $ne: userObjectId },
        'seenBy.userId': { $ne: userObjectId }
      },
      {
        $push: { seenBy: { userId: userObjectId, seenAt: new Date() } }
      }
    );

    await Chat.updateOne(
      { _id: chatObjectId, 'participants.userId': userObjectId },
      { $set: { 'participants.$.lastSeenAt': new Date() } }
    );

    const chat = await Chat.findById(chatObjectId);
    const io = this.getSocketIo();
    if (io) {
      const payload = { chatId, userId, success: true };
      io.to(`chat_${chatId}`).emit('chat_read_update', payload);
      if (chat && chat.participants) {
        for (const p of chat.participants) {
          const pId = p.userId?.toString();
          if (pId && pId !== userId) {
            io.to(`user_${pId}`).emit('chat_read_update', payload);
          }
        }
      }
    }
    return;
  }

  async deleteMessage(userId: string, messageId: string) {
    const userObjectId = new mongoose.Types.ObjectId(userId);
    const messageObjectId = new mongoose.Types.ObjectId(messageId);

    const message = await Message.findById(messageObjectId);
    if (!message) {
      throw new Error('Message not found');
    }

    const chat = await Chat.findOne({
      _id: message.chatId,
      'participants.userId': userObjectId
    });

    if (!chat) {
      throw new Error('Chat access denied');
    }

    const participantInfo = chat.participants.find(p => p.userId && p.userId.toString() === userId);
    const isSender = message.senderId.toString() === userId;
    const isAdmin = participantInfo?.role === 'admin';

    if (!isSender && !isAdmin) {
      throw new Error('Not authorized to delete this message');
    }

    message.deletedAt = new Date();
    await message.save();

    return { message: 'Message deleted successfully' };
  }
}

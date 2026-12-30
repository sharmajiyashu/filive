import mongoose, { Schema, Document } from 'mongoose';

export type TransferTarget = 'self' | 'user' | 'coinseller';
export type CoinHistoryWallet = 'coins' | 'beans' | 'coinSellerCoins';
export type CoinHistoryContextType = 'live_stream' | 'party_room' | 'audio_call' | 'video_call';
export type CoinHistoryStatus = 'pending' | 'completed' | 'failed' | 'cancelled';
export const NON_COMPLETED_COIN_STATUSES: CoinHistoryStatus[] = ['pending', 'failed', 'cancelled'];

/**
 * Canonical filter for actual Coin Seller sales (excludes deposits, purchases, bean conversions,
 * self-transfers, admin deductions, and non-completed orders).
 */
export function buildCoinsellerSalesMatch(
  sellerObjectId: mongoose.Types.ObjectId,
  sinceDate?: Date | null
): Record<string, any> {
  const match: Record<string, any> = {
    userId: sellerObjectId,
    status: { $nin: NON_COMPLETED_COIN_STATUSES },
    amount: { $lt: 0 },
    type: 'transfer',
    wallet: { $nin: ['coins', 'beans'] },
    transferTarget: { $ne: 'self' },
    paymentGateway: { $ne: 'Admin' },
    relatedUserId: { $exists: true, $ne: null, $nin: [sellerObjectId] },
  };
  if (sinceDate) {
    match.createdAt = { $gte: sinceDate };
  }
  return match;
}
export type CoinHistoryType =
  | 'recharge'
  | 'recharge_bonus'
  | 'family_creation'
  | 'transfer'
  | 'charm_received'
  | 'beans_to_coins'
  | 'coins_to_beans'
  | 'agency_commission'
  | 'referral_reward'
  | 'daily_reward'
  | 'gift_received'
  | 'gift_sent'
  | 'call_income'
  | 'call_spent'
  | 'cash_out'
  | 'exchange'
  | 'store_purchase'
  | 'vip_purchase'
  | 'other';

export interface ICoinHistory extends Document {
  userId: mongoose.Types.ObjectId;
  relatedUserId?: mongoose.Types.ObjectId;
  amount: number; // Positive for credit, negative for debit
  baseCoins?: number;
  bonusCoins?: number;
  type: CoinHistoryType;
  wallet?: CoinHistoryWallet;
  status?: CoinHistoryStatus;
  callId?: mongoose.Types.ObjectId;
  description?: string;
  transactionId?: string; // For payment gateways
  receipt?: string; // Internal receipt / reference ID sent to payment gateway
  packageId?: mongoose.Types.ObjectId; // For tracking recharge coin package
  paymentGateway?: string; // e.g. 'PandaPay', 'Razorpay', 'CoinSeller', 'Admin'
  razorpayOrderId?: string;
  razorpayPaymentId?: string;
  razorpaySignature?: string;
  failureReason?: string;
  channelName?: string;
  contextType?: CoinHistoryContextType;
  giftId?: mongoose.Types.ObjectId;
  quantity?: number;
  transferTarget?: TransferTarget;
  originalUsdPrice?: number;
  localCurrency?: string;
  localAmount?: number;
  exchangeRate?: number;
  chargedCurrency?: string;
  chargedAmount?: number;
  createdAt: Date;
  updatedAt: Date;
}

const CoinHistorySchema: Schema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    relatedUserId: { type: Schema.Types.ObjectId, ref: 'User' },
    packageId: { type: Schema.Types.ObjectId, ref: 'CoinPackage' },
    amount: { type: Number, required: true },
    baseCoins: { type: Number },
    bonusCoins: { type: Number },
    type: {
      type: String,
      enum: [
        'recharge',
        'recharge_bonus',
        'family_creation',
        'transfer',
        'charm_received',
        'beans_to_coins',
        'coins_to_beans',
        'agency_commission',
        'referral_reward',
        'daily_reward',
        'gift_received',
        'gift_sent',
        'call_income',
        'call_spent',
        'cash_out',
        'exchange',
        'store_purchase',
        'vip_purchase',
        'other'
      ],
      required: true
    },
    wallet: { type: String, enum: ['coins', 'beans', 'coinSellerCoins'] },
    status: {
      type: String,
      enum: ['pending', 'completed', 'failed', 'cancelled'],
      default: 'completed',
      index: true,
    },
    callId: { type: Schema.Types.ObjectId, ref: 'Call' },
    description: { type: String },
    transactionId: { type: String, index: true },
    receipt: { type: String, index: true },
    paymentGateway: { type: String },
    razorpayOrderId: { type: String, index: true },
    razorpayPaymentId: { type: String, index: true },
    razorpaySignature: { type: String },
    failureReason: { type: String },
    channelName: { type: String },
    contextType: { type: String, enum: ['live_stream', 'party_room', 'audio_call', 'video_call'] },
    giftId: { type: Schema.Types.ObjectId, ref: 'Gift' },
    quantity: { type: Number, min: 1 },
    transferTarget: { type: String, enum: ['self', 'user', 'coinseller'] },
    originalUsdPrice: { type: Number },
    localCurrency: { type: String },
    localAmount: { type: Number },
    exchangeRate: { type: Number },
    chargedCurrency: { type: String },
    chargedAmount: { type: Number },
  },
  {
    timestamps: true,
  }
);

CoinHistorySchema.index({ callId: 1, type: 1 }, { unique: true, sparse: true });
CoinHistorySchema.index({ userId: 1, createdAt: -1 });
CoinHistorySchema.index({ userId: 1, wallet: 1, createdAt: -1 });
CoinHistorySchema.index({ type: 1, createdAt: -1 });
CoinHistorySchema.index({ wallet: 1, createdAt: -1 });
CoinHistorySchema.index({ wallet: 1, type: 1 });

export default mongoose.model<ICoinHistory>('CoinHistory', CoinHistorySchema);

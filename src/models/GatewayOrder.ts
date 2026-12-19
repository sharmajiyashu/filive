import mongoose, { Schema, Document } from 'mongoose';

export type GatewayOrderStatus = 'pending' | 'completed' | 'failed' | 'cancelled';

export interface IGatewayOrder extends Document {
  gateway: 'nekpay' | 'cashfree' | 'pandapay' | 'razorpay' | 'bladepay' | 'usdt' | 'sunpay';
  mchOrderNo: string;
  platformOrderNo?: string;
  userId: mongoose.Types.ObjectId;
  packageId: mongoose.Types.ObjectId;
  audience: 'user' | 'seller' | 'website';
  platform: 'app' | 'web';
  mchId?: string;
  payType?: string;
  mode?: string;
  usdPrice: number;
  exchangeRate: number;
  localCurrency?: string;
  localAmount?: number;
  chargedCurrency: string;
  chargedAmount: number;
  payUrl?: string;
  status: GatewayOrderStatus;
  callbackPayload?: Record<string, any>;
  completedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const GatewayOrderSchema: Schema = new Schema(
  {
    gateway: {
      type: String,
      enum: ['nekpay', 'cashfree', 'pandapay', 'razorpay', 'bladepay', 'usdt', 'sunpay'],
      required: true,
      index: true,
    },
    mchOrderNo: { type: String, required: true, unique: true, index: true },
    platformOrderNo: { type: String, index: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    packageId: { type: Schema.Types.ObjectId, ref: 'CoinPackage', required: true },
    audience: { type: String, enum: ['user', 'seller', 'website'], default: 'user' },
    platform: { type: String, enum: ['app', 'web'], default: 'app' },
    mchId: { type: String },
    payType: { type: String },
    mode: { type: String },
    usdPrice: { type: Number, required: true },
    exchangeRate: { type: Number, required: true },
    localCurrency: { type: String },
    localAmount: { type: Number },
    chargedCurrency: { type: String, default: 'INR' },
    chargedAmount: { type: Number, required: true },
    payUrl: { type: String },
    status: {
      type: String,
      enum: ['pending', 'completed', 'failed', 'cancelled'],
      default: 'pending',
      index: true,
    },
    callbackPayload: { type: Schema.Types.Mixed },
    completedAt: { type: Date },
  },
  {
    timestamps: true,
  }
);

export default mongoose.model<IGatewayOrder>('GatewayOrder', GatewayOrderSchema);

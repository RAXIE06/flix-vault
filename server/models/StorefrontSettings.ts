import mongoose, { Schema, Document } from 'mongoose';

export interface IQrOptionDoc {
  id: string;
  provider: 'slice' | 'fampay' | 'bhim' | 'custom';
  label: string;
  upiVpa: string;
  payeeName: string;
  qrImageUrl?: string;
  isActive: boolean;
  limitReached?: boolean;
  priority?: number;
  note?: string;
}

export interface IStorefrontSettingsDoc extends Document {
  key: string;
  featuredMovieId: string;
  storefrontMaxTitles: number;
  upiConfig: {
    upiVpa: string;
    payeeName: string;
    paiseMinRange: number;
    paiseMaxRange: number;
    qrOptions?: IQrOptionDoc[];
    supportUrl?: string;
  };
  telegramConfig: {
    botUsername: string;
    botConfigured: boolean;
    channelNamePlaceholder: string;
    webhookStatus: string;
    adminNotes: string;
  };
  updatedAt: Date;
}

const QrOptionSchema = new Schema<IQrOptionDoc>(
  {
    id: { type: String, required: true },
    provider: {
      type: String,
      enum: ['slice', 'fampay', 'bhim', 'custom'],
      default: 'custom',
    },
    label: { type: String, required: true },
    upiVpa: { type: String, default: '' },
    payeeName: { type: String, default: '' },
    qrImageUrl: { type: String, default: '' },
    isActive: { type: Boolean, default: true },
    limitReached: { type: Boolean, default: false },
    priority: { type: Number, default: 1 },
    note: { type: String, default: '' },
  },
  { _id: false }
);

const StorefrontSettingsSchema = new Schema<IStorefrontSettingsDoc>(
  {
    key: { type: String, required: true, unique: true, default: 'global' },
    featuredMovieId: { type: String, default: 'mv-001' },
    storefrontMaxTitles: { type: Number, default: 5 },
    upiConfig: {
      upiVpa: { type: String, default: 'flixvault@upi' },
      payeeName: { type: String, default: 'FlixVault Cinema' },
      paiseMinRange: { type: Number, default: 1 },
      paiseMaxRange: { type: Number, default: 99 },
      qrOptions: { type: [QrOptionSchema], default: [] },
      supportUrl: { type: String, default: 'https://t.me/Owner_helpbot' },
    },
    telegramConfig: {
      botUsername: { type: String, default: '@FlixVaultDeliveryBot' },
      botConfigured: { type: Boolean, default: false },
      channelNamePlaceholder: { type: String, default: '@flixvault_vip_channel' },
      webhookStatus: { type: String, default: 'Pending Server Integration' },
      adminNotes: { type: String, default: 'Configured in Phase 2B' },
    },
  },
  {
    timestamps: true,
  }
);

export const StorefrontSettingsModel =
  mongoose.models.StorefrontSettings ||
  mongoose.model<IStorefrontSettingsDoc>('StorefrontSettings', StorefrontSettingsSchema);

import mongoose, { Document, Schema } from 'mongoose';
import { randomUUID } from 'crypto';

export interface IDeliveryMessage extends Document {
  messageId: string;
  orderId: string;
  senderType: 'rider' | 'customer' | 'admin';
  senderId: string;
  body: string;
  clientMessageId: string | null;
  createdAt: Date;
}

const DeliveryMessageSchema = new Schema<IDeliveryMessage>(
  {
    messageId: {
      type: String,
      required: true,
      unique: true,
      index: true,
      default: () => `dm-${randomUUID()}`,
    },
    orderId: { type: String, required: true, index: true },
    senderType: { type: String, enum: ['rider', 'customer', 'admin'], required: true },
    senderId: { type: String, required: true },
    body: { type: String, required: true },
    clientMessageId: { type: String, default: null, index: true, sparse: true },
  },
  { timestamps: { createdAt: true, updatedAt: false }, collection: 'delivery_chat_messages' },
);

DeliveryMessageSchema.index({ orderId: 1, createdAt: 1 });

export const DeliveryMessage =
  (mongoose.models.DeliveryMessage as mongoose.Model<IDeliveryMessage>) ||
  mongoose.model<IDeliveryMessage>('DeliveryMessage', DeliveryMessageSchema);

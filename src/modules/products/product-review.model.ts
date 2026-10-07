import mongoose, { Document, Schema } from 'mongoose';

export interface IProductReview extends Document {
  productId: mongoose.Types.ObjectId;
  userId: mongoose.Types.ObjectId;
  orderId?: mongoose.Types.ObjectId;
  authorName: string;
  rating: number;
  comment: string;
  createdAt: Date;
  updatedAt: Date;
}

const productReviewSchema = new Schema<IProductReview>(
  {
    productId: { type: Schema.Types.ObjectId, ref: 'CustomerProduct', required: true, index: true },
    userId: { type: Schema.Types.ObjectId, ref: 'CustomerUser', required: true },
    orderId: { type: Schema.Types.ObjectId, ref: 'CustomerOrder' },
    authorName: { type: String, default: 'Customer', maxlength: 80 },
    rating: { type: Number, required: true, min: 1, max: 5 },
    comment: { type: String, default: '', maxlength: 1000 },
  },
  { timestamps: true },
);

productReviewSchema.index({ productId: 1, userId: 1 }, { unique: true });

export const ProductReview = mongoose.model<IProductReview>(
  'CustomerProductReview',
  productReviewSchema,
  'customer_product_reviews',
);

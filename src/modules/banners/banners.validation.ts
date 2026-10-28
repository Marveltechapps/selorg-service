import { z } from 'zod';

const bannerFields = {
  siteId: z.unknown().optional(),
  bannerId: z.string().optional(),
  slot: z.string().optional(),
  presentationMode: z.string().optional(),
  isNavigable: z.boolean().optional(),
  title: z.string().optional(),
  imageUrl: z.string().optional(),
  bannerType: z.string().optional(),
  sectionCode: z.string().optional(),
  bannerImageUrl: z.string().optional(),
  videoUrl: z.string().optional(),
  thumbnailUrl: z.string().optional(),
  mediaId: z.unknown().optional(),
  link: z.string().optional(),
  redirectType: z.string().optional(),
  redirectValue: z.string().optional(),
  aspectRatio: z.string().optional(),
  contentFit: z.string().optional(),
  dimensions: z.unknown().optional(),
  categoryId: z.unknown().optional(),
  isActive: z.boolean().optional(),
  startDate: z.union([z.string(), z.date(), z.null()]).optional(),
  endDate: z.union([z.string(), z.date(), z.null()]).optional(),
  order: z.number().optional(),
  contentItems: z.unknown().optional(),
  inputKeyValuePairs: z.unknown().optional(),
};

export const bannerWriteSchema = z.object(bannerFields);
export type BannerWriteInput = z.infer<typeof bannerWriteSchema>;

import { isSafeAssetUrl } from '../../user-assets';
import type {
  AvatarAngle,
  ExpressionTag,
  FaceAvatarPhotoRecord,
  FaceAvatarRecord,
  FramingPreset,
} from '../types';

export const FRAMING_PRESET_LABELS: Record<FramingPreset, string> = {
  '85mm_portrait': '85mm Portrait',
  '50mm_editorial': '50mm Editorial',
  '35mm_vlog': '35mm Vlog',
};

export const AVATAR_ANGLE_LABELS: Record<AvatarAngle, string> = {
  front: 'Front',
  three_quarter_left: '3/4 Left',
  three_quarter_right: '3/4 Right',
  profile: 'Profile',
};

export const EXPRESSION_LABELS: Record<ExpressionTag, string> = {
  neutral: 'Neutral',
  confident: 'Confident',
  excited: 'Excited',
  shocked: 'Shocked',
  skeptical: 'Skeptical',
  serious: 'Serious',
  frustrated: 'Frustrated',
};

export function getSafePhotoUrl(photo: FaceAvatarPhotoRecord): string | null {
  if (isSafeAssetUrl(photo.bakedUrl)) {
    return photo.bakedUrl.trim();
  }
  if (isSafeAssetUrl(photo.rawUrl)) {
    return photo.rawUrl.trim();
  }
  return null;
}

export function getSafeAvatarPreviewUrl(
  avatar: FaceAvatarRecord
): string | null {
  const primary =
    avatar.photos.find(photo => photo.isPrimary) ?? avatar.photos[0] ?? null;
  return primary ? getSafePhotoUrl(primary) : null;
}

export function formatPhotoCount(count: number): string {
  return `${count} ${count === 1 ? 'photo' : 'photos'}`;
}

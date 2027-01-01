import { isSafeAssetUrl } from '../../user-assets';
import type {
  AvatarAngle,
  ExpressionTag,
  FaceAvatarPhotoRecord,
  FaceAvatarRecord,
  FramingPreset,
  TraitMode,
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
  custom: 'Custom',
};

export function isReferencePoolPhoto(
  photo: Pick<FaceAvatarPhotoRecord, 'pool' | 'sourceType'>
): boolean {
  if (photo.pool !== undefined) {
    return photo.pool === 'reference';
  }
  return photo.sourceType !== 'expression_pack';
}

export function isPhotoActiveForGeneration(
  photo: Pick<FaceAvatarPhotoRecord, 'pool' | 'sourceType' | 'isActiveReference'>
): boolean {
  return isReferencePoolPhoto(photo) && photo.isActiveReference !== false;
}

export function normalizeTraitMode(
  value: boolean | TraitMode | undefined
): TraitMode {
  if (value === true || value === 'keep') {
    return 'keep';
  }
  if (value === 'remove') {
    return 'remove';
  }
  return 'auto';
}

export function getPhotoExpressionLabel(
  photo: Pick<FaceAvatarPhotoRecord, 'expression' | 'customLabel'>
): string {
  if (photo.expression === 'custom') {
    const label = photo.customLabel?.trim();
    return label && label.length > 0 ? label : 'Custom';
  }
  return EXPRESSION_LABELS[photo.expression];
}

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
  const refPhotos = avatar.photos.filter(isReferencePoolPhoto);
  const pool = refPhotos.length > 0 ? refPhotos : avatar.photos;
  const primary =
    pool.find(photo => photo.isPrimary && isPhotoActiveForGeneration(photo)) ??
    pool.find(photo => photo.isPrimary) ??
    pool.find(isPhotoActiveForGeneration) ??
    pool[0] ??
    null;
  return primary ? getSafePhotoUrl(primary) : null;
}

export function formatPhotoCount(count: number): string {
  return `${count} ${count === 1 ? 'photo' : 'photos'}`;
}

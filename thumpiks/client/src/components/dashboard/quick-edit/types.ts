export type ViewState =
  | 'start'
  | 'url-input'
  | 'frame-picker'
  | 'ai-generate'
  | 'upload'
  | 'result';

export interface TextOverlay {
  id: string;
  text: string;
  x: number;
  y: number;
  fontSize: number;
  color: string;
  fontWeight: string;
  fontFamily: string;
  textStroke: string;
  textShadow: string;
  letterSpacing: string;
  backgroundColor: string;
  maxWidth: number;
  curve?: number;
  warpType?: 'none' | 'arch' | 'wave' | 'bulge' | 'perspective';
  warpIntensity?: number;
  liftShadow?: boolean;
  hardShadow?: { offsetX: number; offsetY: number; color: string } | null;
  outerStroke?: boolean;
  rotation?: number;
  fontStyle?: 'normal' | 'italic';
  textTransform?: 'none' | 'uppercase';
  fillGradient?: { top: string; bottom: string } | null;
  extrude3d?: { depth: number; dx: number; dy: number; color?: string } | null;
  behindSubject?: boolean;
  accentDecoration?: 'none' | 'brush-underline';
  accentDecorationColor?: string;
  styleRuns?: import('../../editor/types/editor.types').TextStyleRun[];
}

export interface QuickEditViewProps {
  onClose?: () => void;
  onOpenEditor?: (imageUrl: string) => void;
}

export interface PersistedState {
  view: ViewState;
  urlInput: string;
  videoTitle: string;
  selectedFrameIdx: number | null;
  resultImageUrl: string | null;
  originalImageUrl: string | null;
  videoFrames: import('../../../services/quickEditService').VideoFrame[];
  aiPrompt: string;
  selectedStyle: string | null;
  savedFaces?: import('../../../features/user-assets').SavedAssetSelection[];
  savedLogo?: import('../../../features/user-assets').SavedAssetSelection | null;
  selectedAvatar?: import('../../../features/face-avatar').AvatarSelectionSummary | null;
}

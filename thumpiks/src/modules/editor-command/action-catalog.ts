// ============================================================================
// Shared Action Catalog — Single source of truth for editor action definitions
// Used by both editor-command (single-turn) and editor-chat (multi-turn) services
// ============================================================================

/** Supported editor action types that map to existing editor functions */
export type EditorActionType =
  | 'addText'
  | 'updateText'
  | 'addShape'
  | 'adjustImage'
  | 'removeBackground'
  | 'enhance'
  | 'upscale'
  | 'inpaint'
  | 'generate'
  | 'faceSwap'
  | 'deleteLayer'
  | 'duplicateLayer'
  | 'reorderLayer'
  | 'resizeLayer'
  | 'moveLayer'
  | 'rotateLayer'
  | 'recolorLayer'
  | 'selectLayer'
  | 'groupLayers'
  | 'ungroupLayers'
  | 'cropLayer'
  | 'analyzeImage'
  | 'decompose'
  | 'expand'
  | 'aiText'
  | 'vision'
  | 'visionSearch'
  | 'addEffect'
  | 'removeEffect';

/** A single editor action returned by the LLM */
export interface EditorAction {
  action: EditorActionType;
  /** Which layer to target: 'selected', 'auto', or a specific layer name/type */
  target: 'selected' | 'auto' | string;
  /** Description for the user confirmation step */
  description: string;
  /** Action-specific parameters */
  params: Record<string, unknown>;
}

export type AdaptivePanelId =
  | 'text'
  | 'image-ai'
  | 'shape-callout'
  | 'scrim'
  | 'adjust'
  | 'layers'
  | 'layouts'
  | 'video';

/** The full structured response from the LLM */
export interface EditorCommandResult {
  actions: EditorAction[];
  /** Human-readable summary of what will happen */
  summary: string;
  /** Whether SAM auto-targeting is needed for any action */
  needsAutoTarget: boolean;
  /** If auto-target needed, what object to look for */
  autoTargetQuery?: string;
  /** Recommended Adaptive Tool Rail micro-panels derived from actions (max 3) */
  suggestedPanels?: AdaptivePanelId[];
}

const ACTION_TO_ADAPTIVE_PANEL: Record<string, AdaptivePanelId> = {
  addText: 'text',
  updateText: 'text',
  aiText: 'text',
  removeBackground: 'image-ai',
  enhance: 'image-ai',
  upscale: 'image-ai',
  inpaint: 'image-ai',
  generate: 'image-ai',
  faceSwap: 'image-ai',
  decompose: 'image-ai',
  expand: 'image-ai',
  analyzeImage: 'image-ai',
  vision: 'image-ai',
  visionSearch: 'image-ai',
  adjustImage: 'adjust',
  addEffect: 'adjust',
  removeEffect: 'adjust',
  addShape: 'shape-callout',
  recolorLayer: 'shape-callout',
  deleteLayer: 'layers',
  duplicateLayer: 'layers',
  reorderLayer: 'layers',
  resizeLayer: 'layers',
  moveLayer: 'layers',
  rotateLayer: 'layers',
  selectLayer: 'layers',
  groupLayers: 'layers',
  ungroupLayers: 'layers',
  cropLayer: 'layers',
};

/**
 * Pure helper mapping parsed editor actions to deduplicated Adaptive Tool Rail
 * micro-panel IDs (in first-seen order, capped at 3).
 */
export function deriveSuggestedPanels(
  actions: ReadonlyArray<{ action: string }>
): AdaptivePanelId[] {
  const seen = new Set<AdaptivePanelId>();
  const ordered: AdaptivePanelId[] = [];
  for (const item of actions) {
    const panel = ACTION_TO_ADAPTIVE_PANEL[item.action];
    if (panel && !seen.has(panel)) {
      seen.add(panel);
      ordered.push(panel);
      if (ordered.length >= 3) break;
    }
  }
  return ordered;
}

/** Layer context sent from the frontend */
export interface LayerContext {
  id: string;
  type: 'image' | 'text' | 'shape' | 'drawing';
  name: string;
  visible: boolean;
  locked: boolean;
  selected: boolean;
  // Spatial data
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
  opacity: number;
  blendMode?: string;
  zIndex: number;
  // Type-specific data
  text?: string;
  font?: string;
  fontSize?: number;
  color?: string;
}

/** Canvas context sent from the frontend */
export interface CanvasContext {
  width: number;
  height: number;
  layers: LayerContext[];
}

/**
 * Action catalog for the LLM system prompt.
 * Describes all available editor actions and their parameters.
 */
export const ACTION_CATALOG = `You have access to these actions:

LAYER CREATION:
- addText: Add a text layer. Params: { text, x, y, fontSize, fontFamily, color, bold, italic }
- addShape: Add a shape layer. Params: { shape: "rectangle"|"ellipse"|"polygon"|"star"|"line"|"arrow", x, y, width, height, color }

TEXT EDITING (target a text layer):
- updateText: Update text layer properties. Params: { text?, fontSize?, fontFamily?, color?, bold?, italic? }

IMAGE AI OPERATIONS (target an image layer):
- removeBackground: Remove background from image layer. Params: {}
- enhance: Enhance image quality. Params: { enhancementType?: "auto"|"color"|"sharpen"|"denoise"|"hdr" }
- upscale: Upscale image resolution. Params: { scale?: "2x"|"4x" }
- inpaint: Edit a region of the image. Params: { prompt: string }
- generate: Generate a new image. Params: { prompt: string, style?: string }
- faceSwap: Swap face in image. Params: { prompt?: string }

IMAGE ADJUSTMENTS (target an image layer):
- adjustImage: Adjust image properties. Params: { brightness?, contrast?, saturation?, hue?, blur?, opacity? } (values: -100 to 100 for most, 0-100 for opacity)

LAYER MANAGEMENT:
- deleteLayer: Delete a layer. Params: {}
- duplicateLayer: Duplicate a layer. Params: {}
- reorderLayer: Move layer up/down. Params: { direction: "up"|"down"|"top"|"bottom" }
- resizeLayer: Resize a layer. Params: { width?, height?, scale? }
- moveLayer: Move a layer. Params: { x?, y?, position?: "center"|"top"|"bottom"|"left"|"right"|"top-left"|"top-right"|"bottom-left"|"bottom-right" }
- rotateLayer: Rotate a layer by degrees. Params: { angle: number (degrees, positive=clockwise) }
- recolorLayer: Change color of text or shape. Params: { color: string }
- selectLayer: Select a specific layer. Params: { query: string }
- groupLayers: Group multiple layers together. Params: { layerNames: string[] }
- ungroupLayers: Ungroup a group layer back to individual layers. Params: {}
- cropLayer: Crop an image layer. Params: { x?, y?, width?, height?, region?: "top-half"|"bottom-half"|"left-half"|"right-half"|"center" }

DECOMPOSITION:
- decompose: Auto-decompose image into separate layers for each detected object using SAM segmentation. Params: { maxLayers?: number }

LAYER EFFECTS:
- addEffect: Add a visual effect to a layer. Replaces existing effect of same type. Params: { effectType: "shadow"|"glow"|"blur"|"stroke"|"bevel", color?, offsetX?, offsetY?, blur?, spread?, opacity? }
- removeEffect: Remove a visual effect from a layer by type. Params: { effectType: "shadow"|"glow"|"blur"|"stroke"|"bevel" }

ANALYSIS:
- analyzeImage: Analyze the image for suggestions. Params: {}`;

/**
 * Targeting rules for the LLM system prompt.
 */
export const TARGETING_RULES = `RULES:
1. If the user mentions a specific element (e.g., "the planet", "the text"), set target to "auto" and set needsAutoTarget to true with autoTargetQuery describing what to find.
2. If a layer is marked as selected in the context, prefer targeting it unless the user clearly means something else.
3. If the command is about creating something new (add text, generate image), target should be "new".
4. You can return MULTIPLE actions for complex commands (e.g., "add red bold text saying EPIC at the top" = addText + moveLayer).
5. For color values, use hex format (#FF0000).
6. Keep descriptions short and user-friendly.
7. If the command is ambiguous, pick the most likely interpretation and explain in the summary.
8. For position commands, use the canvas dimensions provided to calculate pixel positions.`;

/** JSON Schema for OpenRouter structured output */
export const EDITOR_COMMAND_SCHEMA = {
  type: 'object' as const,
  properties: {
    actions: {
      type: 'array' as const,
      items: {
        type: 'object' as const,
        properties: {
          action: { type: 'string' as const },
          target: { type: 'string' as const },
          description: { type: 'string' as const },
          params: { type: 'object' as const },
        },
        required: ['action', 'target', 'description', 'params'],
      },
    },
    summary: { type: 'string' as const },
    needsAutoTarget: { type: 'boolean' as const },
    autoTargetQuery: { type: 'string' as const },
  },
  required: ['actions', 'summary', 'needsAutoTarget'],
};

/**
 * Build a context message describing the current editor state.
 * Used by both single-turn and multi-turn services.
 */
export function buildContextMessage(ctx: CanvasContext): string {
  const lines = [
    `Canvas: ${ctx.width}x${ctx.height}px`,
    `Layers (${ctx.layers.length} total):`,
  ];

  for (const layer of ctx.layers) {
    const flags = [
      layer.selected ? 'SELECTED' : '',
      layer.locked ? 'locked' : '',
      !layer.visible ? 'hidden' : '',
    ]
      .filter(Boolean)
      .join(', ');

    let info = `  - [${layer.type}] "${layer.name}"`;
    if (flags) info += ` (${flags})`;
    info += ` pos=(${layer.x},${layer.y}) size=${layer.width}x${layer.height}`;
    if (layer.rotation) info += ` rot=${layer.rotation}deg`;
    if (layer.opacity < 1)
      info += ` opacity=${Math.round(layer.opacity * 100)}%`;
    if (layer.blendMode && layer.blendMode !== 'normal')
      info += ` blend=${layer.blendMode}`;
    if (layer.type === 'text' && layer.text) {
      info += ` text="${layer.text}" font=${layer.font || 'default'} size=${layer.fontSize || 24} color=${layer.color || '#FFFFFF'}`;
    }
    if (layer.type === 'shape' && layer.color) {
      info += ` color=${layer.color}`;
    }
    lines.push(info);
  }

  if (ctx.layers.length === 0) {
    lines.push('  (empty canvas - no layers yet)');
  }

  return lines.join('\n');
}

import React, { useEffect, useState } from 'react';
import { Check, ChevronDown, HelpCircle } from 'lucide-react';
import { AVATAR_ANGLE_LABELS } from '../pure/display';
import type { AvatarAngle } from '../types';

export interface AvatarAngleGuideProps {
  /** Angles already uploaded on the selected avatar (shows live coverage badges). */
  coveredAngles?: ReadonlyArray<AvatarAngle>;
  /** Start expanded automatically when the user has 0 photos yet. */
  defaultOpen?: boolean;
}

interface AngleExampleMeta {
  angle: AvatarAngle;
  degreeBadge: string;
  recommended: boolean;
  caption: string;
}

const ANGLE_EXAMPLES: ReadonlyArray<AngleExampleMeta> = [
  {
    angle: 'front',
    degreeBadge: '0°',
    recommended: true,
    caption: 'Looking straight at the camera. Best as your Primary photo.',
  },
  {
    angle: 'three_quarter_left',
    degreeBadge: '~35° L',
    recommended: true,
    caption: 'Head turned slightly left — both eyes still clearly visible.',
  },
  {
    angle: 'three_quarter_right',
    degreeBadge: '~35° R',
    recommended: true,
    caption: 'Head turned slightly right — both eyes still clearly visible.',
  },
  {
    angle: 'profile',
    degreeBadge: '90°',
    recommended: false,
    caption: 'Full side view (one eye visible). Optional extra angle.',
  },
];

const AngleIllustration: React.FC<{ angle: AvatarAngle }> = ({ angle }) => {
  if (angle === 'front') {
    return (
      <svg
        viewBox="0 0 120 92"
        className="w-full h-20"
        role="img"
        aria-label="Front angle diagram: face looking straight ahead at camera"
      >
        <rect width="120" height="92" rx="10" className="fill-slate-900/90" />
        {/* Shoulders */}
        <path
          d="M28 92 C32 73 46 68 60 68 C74 68 88 73 92 92"
          className="fill-slate-700/80"
        />
        {/* Ears */}
        <ellipse cx="41" cy="44" rx="3.5" ry="7" className="fill-indigo-300/80" />
        <ellipse cx="79" cy="44" rx="3.5" ry="7" className="fill-indigo-300/80" />
        {/* Head */}
        <ellipse
          cx="60"
          cy="43"
          rx="18.5"
          ry="23"
          className="fill-indigo-200/95 stroke-indigo-400"
          strokeWidth="1.5"
        />
        {/* Centerline guide */}
        <line
          x1="60"
          y1="23"
          x2="60"
          y2="63"
          className="stroke-indigo-500/35"
          strokeWidth="1"
          strokeDasharray="2 2"
        />
        {/* Eyes */}
        <circle cx="52.5" cy="41" r="2.2" className="fill-slate-900" />
        <circle cx="67.5" cy="41" r="2.2" className="fill-slate-900" />
        {/* Nose & smile */}
        <path
          d="M60 43 L60 49"
          className="stroke-slate-700"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
        <path
          d="M53.5 54 Q60 58 66.5 54"
          className="stroke-slate-800"
          strokeWidth="1.6"
          fill="none"
          strokeLinecap="round"
        />
        {/* Straight camera arrow */}
        <circle cx="60" cy="11" r="3" className="fill-indigo-400" />
      </svg>
    );
  }

  if (angle === 'three_quarter_left') {
    return (
      <svg
        viewBox="0 0 120 92"
        className="w-full h-20"
        role="img"
        aria-label="3/4 Left angle diagram: head turned slightly left with both eyes visible"
      >
        <rect width="120" height="92" rx="10" className="fill-slate-900/90" />
        {/* Shoulders */}
        <path
          d="M30 92 C34 73 48 68 62 68 C75 68 88 73 92 92"
          className="fill-slate-700/80"
        />
        {/* Right ear visible */}
        <ellipse cx="78.5" cy="44" rx="3.5" ry="7" className="fill-indigo-300/80" />
        {/* Head */}
        <ellipse
          cx="60"
          cy="43"
          rx="18"
          ry="23"
          className="fill-indigo-200/95 stroke-indigo-400"
          strokeWidth="1.5"
        />
        {/* Turned nose-line curve shifted left */}
        <path
          d="M54 22 Q48 43 53 64"
          className="stroke-indigo-500/40"
          strokeWidth="1"
          strokeDasharray="2 2"
          fill="none"
        />
        {/* Both eyes visible, shifted left */}
        <circle cx="47.5" cy="41" r="2" className="fill-slate-900" />
        <circle cx="59.5" cy="41" r="2.2" className="fill-slate-900" />
        {/* Nose pointing slightly left */}
        <path
          d="M51 43 L48.5 48.5 L52 49.5"
          className="stroke-slate-700"
          strokeWidth="1.5"
          fill="none"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M47.5 54 Q52.5 57.5 58 54"
          className="stroke-slate-800"
          strokeWidth="1.6"
          fill="none"
          strokeLinecap="round"
        />
        {/* Left turn arrow */}
        <path
          d="M66 11 L44 11 M49 7.5 L44 11 L49 14.5"
          className="stroke-indigo-400"
          strokeWidth="1.8"
          fill="none"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }

  if (angle === 'three_quarter_right') {
    return (
      <svg
        viewBox="0 0 120 92"
        className="w-full h-20"
        role="img"
        aria-label="3/4 Right angle diagram: head turned slightly right with both eyes visible"
      >
        <rect width="120" height="92" rx="10" className="fill-slate-900/90" />
        {/* Shoulders */}
        <path
          d="M28 92 C32 73 45 68 58 68 C72 68 86 73 90 92"
          className="fill-slate-700/80"
        />
        {/* Left ear visible */}
        <ellipse cx="41.5" cy="44" rx="3.5" ry="7" className="fill-indigo-300/80" />
        {/* Head */}
        <ellipse
          cx="60"
          cy="43"
          rx="18"
          ry="23"
          className="fill-indigo-200/95 stroke-indigo-400"
          strokeWidth="1.5"
        />
        {/* Turned nose-line curve shifted right */}
        <path
          d="M66 22 Q72 43 67 64"
          className="stroke-indigo-500/40"
          strokeWidth="1"
          strokeDasharray="2 2"
          fill="none"
        />
        {/* Both eyes visible, shifted right */}
        <circle cx="60.5" cy="41" r="2.2" className="fill-slate-900" />
        <circle cx="72.5" cy="41" r="2" className="fill-slate-900" />
        {/* Nose pointing slightly right */}
        <path
          d="M69 43 L71.5 48.5 L68 49.5"
          className="stroke-slate-700"
          strokeWidth="1.5"
          fill="none"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M62 54 Q67.5 57.5 72.5 54"
          className="stroke-slate-800"
          strokeWidth="1.6"
          fill="none"
          strokeLinecap="round"
        />
        {/* Right turn arrow */}
        <path
          d="M54 11 L76 11 M71 7.5 L76 11 L71 14.5"
          className="stroke-indigo-400"
          strokeWidth="1.8"
          fill="none"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }

  // Profile (90° side view)
  return (
    <svg
      viewBox="0 0 120 92"
      className="w-full h-20"
      role="img"
      aria-label="Profile angle diagram: full side view with one eye visible"
    >
      <rect width="120" height="92" rx="10" className="fill-slate-900/90" />
      {/* Shoulders */}
      <path
        d="M36 92 C40 74 50 69 60 69 C70 69 78 75 82 92"
        className="fill-slate-700/80"
      />
      {/* Side profile silhouette facing right */}
      <path
        d="M56 21 C44 21 39 32 40 44 C41 55 47 64 58 65 L66 65 C71 65 73 61 73 57 L74 53 L79 49 C80 48 80 46 78 45 L75 41 L75 34 C75 25 67 21 56 21 Z"
        className="fill-indigo-200/90 stroke-indigo-400"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      {/* Ear in center-back */}
      <ellipse cx="52" cy="45" rx="3" ry="6" className="fill-indigo-300/90" />
      {/* Single side eye */}
      <circle cx="69" cy="40" r="2.1" className="fill-slate-900" />
      {/* Side arrow */}
      <path
        d="M56 11 L82 11 M77 7.5 L82 11 L77 14.5"
        className="stroke-slate-400"
        strokeWidth="1.8"
        fill="none"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
};

export const AvatarAngleGuide: React.FC<AvatarAngleGuideProps> = ({
  coveredAngles = [],
  defaultOpen = false,
}) => {
  const [isOpen, setIsOpen] = useState(defaultOpen);
  const [userToggled, setUserToggled] = useState(false);

  // Sync with defaultOpen when switching to an empty avatar unless user explicitly toggled
  useEffect(() => {
    if (!userToggled) {
      setIsOpen(defaultOpen);
    }
  }, [defaultOpen, userToggled]);

  const coveredSet = new Set(coveredAngles);

  return (
    <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-950/60 overflow-hidden">
      <button
        type="button"
        aria-expanded={isOpen}
        onClick={() => {
          setUserToggled(true);
          setIsOpen(prev => !prev);
        }}
        className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-left hover:bg-slate-100/80 dark:hover:bg-slate-900/70 transition-colors"
      >
        <span className="inline-flex items-center gap-2 text-xs font-medium text-slate-700 dark:text-slate-200">
          <HelpCircle
            className="w-3.5 h-3.5 text-indigo-400 shrink-0"
            aria-hidden="true"
          />
          <span>What do Front &amp; 3/4 angles mean? See photo examples</span>
        </span>
        <ChevronDown
          className={`w-4 h-4 text-slate-400 transition-transform duration-200 shrink-0 ${
            isOpen ? 'rotate-180' : ''
          }`}
          aria-hidden="true"
        />
      </button>

      {isOpen && (
        <div
          data-testid="avatar-angle-guide-panel"
          className="px-3.5 pb-3.5 pt-1 space-y-3 border-t border-slate-200/80 dark:border-slate-800/80"
        >
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 pt-2">
            {ANGLE_EXAMPLES.map(item => {
              const isCovered = coveredSet.has(item.angle);
              return (
                <div
                  key={item.angle}
                  data-testid={`angle-example-${item.angle}`}
                  className={`rounded-xl border p-2.5 flex flex-col gap-2 ${
                    isCovered
                      ? 'border-emerald-500/40 bg-emerald-500/5'
                      : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70'
                  }`}
                >
                  <AngleIllustration angle={item.angle} />

                  <div className="flex items-center justify-between gap-1">
                    <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                      {AVATAR_ANGLE_LABELS[item.angle]}
                    </span>
                    <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-200/80 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                      {item.degreeBadge}
                    </span>
                  </div>

                  <p className="text-[11px] leading-snug text-slate-600 dark:text-slate-400 flex-1">
                    {item.caption}
                  </p>

                  <div>
                    {isCovered ? (
                      <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-emerald-600 dark:text-emerald-400">
                        <Check className="w-3 h-3" aria-hidden="true" />
                        Added
                      </span>
                    ) : item.recommended ? (
                      <span className="text-[10px] font-medium text-indigo-600 dark:text-indigo-400">
                        Recommended
                      </span>
                    ) : (
                      <span className="text-[10px] font-medium text-slate-500 dark:text-slate-500">
                        Optional
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-slate-600 dark:text-slate-400 pt-1 border-t border-slate-200/70 dark:border-slate-800/70">
            <span className="text-emerald-600 dark:text-emerald-400 font-medium">
              ✓ Sharp eyes &amp; even lighting
            </span>
            <span className="text-emerald-600 dark:text-emerald-400 font-medium">
              ✓ Close head-and-shoulders framing
            </span>
            <span className="text-amber-600 dark:text-amber-400">
              ✕ Avoid sunglasses, heavy shadows, or distant crops
            </span>
          </div>
        </div>
      )}
    </div>
  );
};

export default AvatarAngleGuide;

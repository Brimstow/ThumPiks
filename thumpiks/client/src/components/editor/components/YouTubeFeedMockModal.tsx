/**
 * Live YouTube Feed Mock Modal
 * Renders the active thumbnail inside realistic Dark (#0F0F0F) & Light (#FFFFFF)
 * YouTube Home Grid (320x180, 12px radius) and Up Next Sidebar (168x94, 8px radius)
 * cards alongside neighbor placeholders, with title truncation checks, grayscale/blur
 * squint test, and AABB duration-badge collision warnings.
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { X, AlertTriangle, CheckCircle2, Eye, Sun, Moon } from 'lucide-react';
import type { Layer } from '../types/editor.types';
import { detectFeedCollisions, evaluateTitleTruncation } from '../canvas/feedCollision';

interface YouTubeFeedMockModalProps {
  isOpen: boolean;
  onClose: () => void;
  previewDataUrl: string | null;
  layers: Layer[];
  canvasWidth: number;
  canvasHeight: number;
  initialTitle?: string;
  durationText?: string;
}

const NEIGHBOR_CARDS = [
  { id: 'n1', title: 'I Built a Full AI App in 4 Hours (Honest Results)', channel: 'Dev Collective', views: '142K views · 3 days ago', duration: '14:22', bg: '#1e293b', accent: '#facc15', hook: '4 HOURS?' },
  { id: 'n2', title: 'STOP Using This React Pattern in 2026', channel: 'CodeCraft', views: '89K views · 1 day ago', duration: '09:15', bg: '#2b1215', accent: '#ef4444', hook: 'STOP!' },
  { id: 'n3', title: 'Why Everyone Switched Away From Cloud Agents', channel: 'ShipFast TV', views: '310K views · 1 week ago', duration: '18:04', bg: '#0f1f17', accent: '#22c55e', hook: 'TOO LATE' },
];

export const YouTubeFeedMockModal: React.FC<YouTubeFeedMockModalProps> = ({
  isOpen,
  onClose,
  previewDataUrl,
  layers,
  canvasWidth,
  canvasHeight,
  initialTitle = 'Your Video Title Goes Here',
  durationText = '12:34',
}) => {
  const [theme, setTheme] = useState<'dark' | 'light'>('dark');
  const [title, setTitle] = useState(initialTitle);
  const [duration, setDuration] = useState(durationText);
  const [squintTest, setSquintTest] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isOpen) return;
    const prevFocus = document.activeElement as HTMLElement | null;
    const container = dialogRef.current;

    const getFocusable = (): HTMLElement[] => {
      if (!container) return [];
      const selectors =
        'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';
      return Array.from(container.querySelectorAll<HTMLElement>(selectors)).filter(
        (el) => el.offsetParent !== null
      );
    };

    const initialItems = getFocusable();
    if (initialItems.length > 0) {
      initialItems[0].focus();
    } else {
      container?.focus();
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.key === 'Tab') {
        const items = getFocusable();
        if (items.length === 0) {
          e.preventDefault();
          container?.focus();
          return;
        }
        const first = items[0];
        const last = items[items.length - 1];
        const active = document.activeElement as HTMLElement | null;
        if (!container?.contains(active)) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
        } else if (e.shiftKey && active === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && active === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      if (prevFocus && prevFocus.isConnected) {
        prevFocus.focus();
      }
    };
  }, [isOpen, onClose]);

  const collisions = useMemo(
    () => detectFeedCollisions(layers, canvasWidth, canvasHeight, duration),
    [layers, canvasWidth, canvasHeight, duration]
  );

  const truncation = useMemo(() => evaluateTitleTruncation(title), [title]);

  if (!isOpen) return null;

  const isDark = theme === 'dark';
  const feedBg = isDark ? '#0F0F0F' : '#FFFFFF';
  const titleColor = isDark ? '#F1F1F1' : '#0F0F0F';
  const metaColor = isDark ? '#AAAAAA' : '#606060';
  const borderCol = isDark ? '#272727' : '#e5e7eb';
  const squintFilter = squintTest ? 'grayscale(100%) blur(1.4px)' : undefined;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="YouTube Feed Preview"
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 1200,
        backgroundColor: 'rgba(2, 6, 23, 0.82)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 20,
        backdropFilter: 'blur(6px)',
      }}
    >
      <button
        type="button"
        tabIndex={-1}
        aria-label="Close feed preview backdrop"
        onClick={onClose}
        style={{
          position: 'absolute',
          inset: 0,
          background: 'transparent',
          border: 'none',
          padding: 0,
          cursor: 'default',
        }}
      />
      <div
        ref={dialogRef}
        tabIndex={-1}
        style={{
          position: 'relative',
          zIndex: 1,
          width: '100%',
          maxWidth: 1080,
          maxHeight: '92vh',
          overflowY: 'auto',
          backgroundColor: '#111827',
          border: '1px solid #334155',
          borderRadius: 14,
          color: '#f8fafc',
          boxShadow: '0 24px 64px rgba(0,0,0,0.65)',
        }}
      >
        {/* Header */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '14px 20px',
            borderBottom: '1px solid #1e293b',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <h2 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>
              YouTube Feed Preview
            </h2>
            <span
              style={{
                fontSize: 11,
                padding: '2px 8px',
                borderRadius: 999,
                background: collisions.length > 0 ? 'rgba(239,68,68,0.2)' : 'rgba(34,197,94,0.2)',
                color: collisions.length > 0 ? '#fca5a5' : '#86efac',
                fontWeight: 600,
              }}
            >
              {collisions.length > 0 ? `${collisions.length} collision(s)` : 'Timestamp clear'}
            </span>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <button
              type="button"
              onClick={() => setSquintTest((v) => !v)}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                padding: '6px 10px',
                borderRadius: 6,
                border: `1px solid ${squintTest ? '#a855f7' : '#334155'}`,
                background: squintTest ? 'rgba(168,85,247,0.2)' : '#1e293b',
                color: '#f8fafc',
                fontSize: 12,
                cursor: 'pointer',
              }}
            >
              <Eye size={14} /> Squint Test
            </button>
            <button
              type="button"
              onClick={() => setTheme(isDark ? 'light' : 'dark')}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                padding: '6px 10px',
                borderRadius: 6,
                border: '1px solid #334155',
                background: '#1e293b',
                color: '#f8fafc',
                fontSize: 12,
                cursor: 'pointer',
              }}
            >
              {isDark ? <Sun size={14} /> : <Moon size={14} />}
              {isDark ? 'Light Feed' : 'Dark Feed'}
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close feed preview"
              style={{
                padding: 6,
                borderRadius: 6,
                border: 'none',
                background: 'transparent',
                color: '#94a3b8',
                cursor: 'pointer',
              }}
            >
              <X size={18} />
            </button>
          </div>
        </div>

        {/* Title & Duration Controls */}
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: 12,
            padding: '12px 20px',
            borderBottom: '1px solid #1e293b',
            backgroundColor: '#0f172a',
          }}
        >
          <div style={{ flex: '1 1 320px' }}>
            <label htmlFor="yt-feed-title-input" style={{ display: 'block', fontSize: 11, color: '#94a3b8', marginBottom: 4 }}>
              Video Title (check mobile 50-char / desktop 70-char truncation)
            </label>
            <input
              id="yt-feed-title-input"
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              style={{
                width: '100%',
                padding: '7px 10px',
                borderRadius: 6,
                border: '1px solid #334155',
                backgroundColor: '#1e293b',
                color: '#f8fafc',
                fontSize: 13,
              }}
            />
            <div
              style={{
                marginTop: 4,
                fontSize: 11,
                color:
                  truncation.level === 'desktop-truncated'
                    ? '#f87171'
                    : truncation.level === 'sidebar-warning'
                      ? '#fbbf24'
                      : '#4ade80',
              }}
            >
              {truncation.message}
            </div>
          </div>

          <div style={{ width: 130 }}>
            <label htmlFor="yt-feed-duration-input" style={{ display: 'block', fontSize: 11, color: '#94a3b8', marginBottom: 4 }}>
              Duration Stamp
            </label>
            <input
              id="yt-feed-duration-input"
              type="text"
              value={duration}
              onChange={(e) => setDuration(e.target.value)}
              placeholder="12:34"
              style={{
                width: '100%',
                padding: '7px 10px',
                borderRadius: 6,
                border: '1px solid #334155',
                backgroundColor: '#1e293b',
                color: '#f8fafc',
                fontSize: 13,
              }}
            />
          </div>
        </div>

        {/* Feed Mock Area */}
        <div
          style={{
            backgroundColor: feedBg,
            padding: 20,
            transition: 'background-color 0.2s',
          }}
        >
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'minmax(0, 1fr) 360px',
              gap: 24,
              alignItems: 'start',
            }}
          >
            {/* Home Grid (320x180 cards) */}
            <div>
              <div style={{ fontSize: 11, fontWeight: 600, color: metaColor, marginBottom: 10, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                Home Feed Grid (320×180 · 12px radius)
              </div>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))',
                  gap: 16,
                }}
              >
                {/* Active Thumbnail */}
                <div style={{ maxWidth: 320 }}>
                  <div style={{ position: 'relative', borderRadius: 12, overflow: 'hidden', aspectRatio: '16 / 9', backgroundColor: '#18181b' }}>
                    {previewDataUrl ? (
                      <img
                        src={previewDataUrl}
                        alt="Active thumbnail preview"
                        style={{ width: '100%', height: '100%', objectFit: 'cover', filter: squintFilter }}
                      />
                    ) : (
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', color: metaColor, fontSize: 12 }}>
                        Empty canvas
                      </div>
                    )}
                    <span
                      style={{
                        position: 'absolute',
                        bottom: 6,
                        right: 6,
                        background: 'rgba(0,0,0,0.8)',
                        color: '#FFFFFF',
                        fontFamily: 'Roboto, Arial, sans-serif',
                        fontSize: 12,
                        fontWeight: 500,
                        padding: '1px 4px',
                        borderRadius: 4,
                        lineHeight: '14px',
                      }}
                    >
                      {duration || '12:34'}
                    </span>
                  </div>
                  <div style={{ marginTop: 8 }}>
                    <div
                      style={{
                        color: titleColor,
                        fontFamily: 'Roboto, Arial, sans-serif',
                        fontSize: 14,
                        fontWeight: 500,
                        lineHeight: 1.35,
                        display: '-webkit-box',
                        WebkitLineClamp: 2,
                        WebkitBoxOrient: 'vertical',
                        overflow: 'hidden',
                      }}
                    >
                      {title || 'Untitled Video'}
                    </div>
                    <div style={{ color: metaColor, fontSize: 12, marginTop: 3 }}>
                      Your Channel · 12K views · 2 hours ago
                    </div>
                  </div>
                </div>

                {/* Neighbor Mock Cards */}
                {NEIGHBOR_CARDS.map((card) => (
                  <div key={card.id} style={{ maxWidth: 320 }}>
                    <div
                      style={{
                        position: 'relative',
                        borderRadius: 12,
                        overflow: 'hidden',
                        aspectRatio: '16 / 9',
                        background: card.bg,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        filter: squintFilter,
                      }}
                    >
                      <span
                        style={{
                          fontFamily: "'Anton', Impact, sans-serif",
                          fontSize: 34,
                          color: card.accent,
                          WebkitTextStroke: '1.5px #000',
                          letterSpacing: 1,
                        }}
                      >
                        {card.hook}
                      </span>
                      <span
                        style={{
                          position: 'absolute',
                          bottom: 6,
                          right: 6,
                          background: 'rgba(0,0,0,0.8)',
                          color: '#FFFFFF',
                          fontFamily: 'Roboto, Arial, sans-serif',
                          fontSize: 12,
                          fontWeight: 500,
                          padding: '1px 4px',
                          borderRadius: 4,
                          lineHeight: '14px',
                        }}
                      >
                        {card.duration}
                      </span>
                    </div>
                    <div style={{ marginTop: 8 }}>
                      <div style={{ color: titleColor, fontFamily: 'Roboto, Arial, sans-serif', fontSize: 14, fontWeight: 500, lineHeight: 1.35 }}>
                        {card.title}
                      </div>
                      <div style={{ color: metaColor, fontSize: 12, marginTop: 3 }}>
                        {card.channel} · {card.views}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Up Next Sidebar (168x94 worst-case occlusion) */}
            <div style={{ borderLeft: `1px solid ${borderCol}`, paddingLeft: 18 }}>
              <div style={{ fontSize: 11, fontWeight: 600, color: metaColor, marginBottom: 10, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                Up Next / Mobile (168×94 · 8px radius)
              </div>

              <div style={{ display: 'flex', gap: 10, marginBottom: 12 }}>
                <div style={{ position: 'relative', width: 168, height: 94, flexShrink: 0, borderRadius: 8, overflow: 'hidden', backgroundColor: '#18181b' }}>
                  {previewDataUrl && (
                    <img
                      src={previewDataUrl}
                      alt="Sidebar 168x94 preview"
                      style={{ width: '100%', height: '100%', objectFit: 'cover', filter: squintFilter }}
                    />
                  )}
                  <span
                    style={{
                      position: 'absolute',
                      bottom: 4,
                      right: 4,
                      background: 'rgba(0,0,0,0.8)',
                      color: '#FFFFFF',
                      fontFamily: 'Roboto, Arial, sans-serif',
                      fontSize: 11,
                      fontWeight: 500,
                      padding: '1px 4px',
                      borderRadius: 4,
                      lineHeight: '13px',
                    }}
                  >
                    {duration || '12:34'}
                  </span>
                </div>
                <div style={{ minWidth: 0 }}>
                  <div
                    style={{
                      color: titleColor,
                      fontFamily: 'Roboto, Arial, sans-serif',
                      fontSize: 13,
                      fontWeight: 500,
                      lineHeight: 1.3,
                      display: '-webkit-box',
                      WebkitLineClamp: 2,
                      WebkitBoxOrient: 'vertical',
                      overflow: 'hidden',
                    }}
                  >
                    {title || 'Untitled Video'}
                  </div>
                  <div style={{ color: metaColor, fontSize: 11, marginTop: 4 }}>
                    Your Channel
                  </div>
                  <div style={{ color: metaColor, fontSize: 11 }}>
                    12K views · 2h ago
                  </div>
                </div>
              </div>

              {NEIGHBOR_CARDS.slice(0, 2).map((card) => (
                <div key={card.id} style={{ display: 'flex', gap: 10, marginBottom: 10 }}>
                  <div
                    style={{
                      position: 'relative',
                      width: 168,
                      height: 94,
                      flexShrink: 0,
                      borderRadius: 8,
                      background: card.bg,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      filter: squintFilter,
                    }}
                  >
                    <span style={{ fontFamily: "'Anton', Impact, sans-serif", fontSize: 20, color: card.accent }}>
                      {card.hook}
                    </span>
                    <span
                      style={{
                        position: 'absolute',
                        bottom: 4,
                        right: 4,
                        background: 'rgba(0,0,0,0.8)',
                        color: '#fff',
                        fontSize: 11,
                        padding: '1px 4px',
                        borderRadius: 4,
                      }}
                    >
                      {card.duration}
                    </span>
                  </div>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ color: titleColor, fontSize: 13, fontWeight: 500, lineHeight: 1.3 }}>
                      {card.title}
                    </div>
                    <div style={{ color: metaColor, fontSize: 11, marginTop: 3 }}>
                      {card.channel}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>

        {/* Collision Audit Footer */}
        <div
          style={{
            padding: '14px 20px',
            borderTop: '1px solid #1e293b',
            backgroundColor: '#0f172a',
          }}
        >
          {collisions.length === 0 ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: '#4ade80' }}>
              <CheckCircle2 size={16} />
              No text or foreground layers overlap the YouTube duration badge at 168×94 scale.
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {collisions.map((w, i) => (
                <div
                  key={`${w.layerId}-${i}`}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    fontSize: 12,
                    color: w.severity === 'high' ? '#fca5a5' : '#fde68a',
                  }}
                >
                  <AlertTriangle size={14} />
                  <strong>{w.layerName}</strong> overlaps <span>{w.zoneLabel}</span> ({Math.round(w.overlapRatio * 100)}% of layer)
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default YouTubeFeedMockModal;

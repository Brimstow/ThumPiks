import React, { useState } from 'react';
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import '@testing-library/jest-dom';
import {
  AvatarPhotoLightbox,
  type AvatarPhotoLightboxProps,
} from '../AvatarPhotoLightbox';
import type { FaceAvatarPhotoRecord } from '../../types';

// jsdom does not implement PointerEvent; provide a minimal MouseEvent subclass
// so pointerId/clientX/clientY/button match browser PointerEvent behavior.
class JsdomPointerEvent extends MouseEvent {
  readonly pointerId: number;
  constructor(type: string, params: PointerEventInit = {}) {
    super(type, params);
    this.pointerId = params.pointerId ?? 0;
  }
}

if (typeof window !== 'undefined' && typeof window.PointerEvent === 'undefined') {
  Object.defineProperty(window, 'PointerEvent', {
    writable: true,
    configurable: true,
    value: JsdomPointerEvent,
  });
}

function makePhoto(
  overrides: Partial<FaceAvatarPhotoRecord> = {}
): FaceAvatarPhotoRecord {
  return {
    id: 'photo-1',
    avatarId: 'avatar-1',
    sourceType: 'upload',
    sourceAssetRefId: null,
    rawUrl: 'https://cdn.example.com/avatar-raw-1.png',
    bakedUrl: 'https://cdn.example.com/avatar-baked-1.png',
    angle: 'front',
    expression: 'neutral',
    qualityScore: 0.95,
    isPrimary: true,
    sortOrder: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

const SAMPLE_PHOTOS: FaceAvatarPhotoRecord[] = [
  makePhoto({
    id: 'photo-1',
    bakedUrl: 'https://cdn.example.com/photo-1.png',
    angle: 'front',
    expression: 'neutral',
    isPrimary: true,
    sortOrder: 0,
  }),
  makePhoto({
    id: 'photo-2',
    rawUrl: 'https://cdn.example.com/photo-2.png',
    bakedUrl: null,
    angle: 'three_quarter_left',
    expression: 'excited',
    isPrimary: false,
    sortOrder: 1,
  }),
  makePhoto({
    id: 'photo-3',
    rawUrl: 'https://cdn.example.com/photo-3.png',
    bakedUrl: null,
    angle: 'profile',
    expression: 'serious',
    isPrimary: false,
    sortOrder: 2,
  }),
];

function renderLightbox(overrides: Partial<AvatarPhotoLightboxProps> = {}) {
  const props: AvatarPhotoLightboxProps = {
    open: true,
    avatarName: 'Host Main',
    photos: SAMPLE_PHOTOS,
    currentIndex: 0,
    busyPhotoIds: {},
    onOpenChange: jest.fn(),
    onNavigate: jest.fn(),
    onUpdatePhoto: jest.fn(),
    onDeletePhoto: jest.fn(),
    onCloseRestoreFocus: jest.fn(),
    ...overrides,
  };
  return {
    ...render(<AvatarPhotoLightbox {...props} />),
    props,
  };
}

function fireImageLoadWithDimensions(
  img: HTMLImageElement,
  naturalWidth: number,
  naturalHeight: number
) {
  Object.defineProperty(img, 'naturalWidth', {
    configurable: true,
    value: naturalWidth,
  });
  Object.defineProperty(img, 'naturalHeight', {
    configurable: true,
    value: naturalHeight,
  });
  fireEvent.load(img);
}

describe('AvatarPhotoLightbox', () => {
  it('renders uncropped photo, counter, native resolution pill, zoom controls, and angle/expression selects', () => {
    renderLightbox();

    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(within(dialog).getByText('Host Main')).toBeInTheDocument();
    expect(within(dialog).getByText('1 / 3')).toBeInTheDocument();

    const img = within(dialog).getByRole('img', {
      name: /Host Main/i,
    }) as HTMLImageElement;
    expect(img).toHaveAttribute('src', 'https://cdn.example.com/photo-1.png');
    expect(img.className).toContain('object-contain');

    // Simulate natural dimensions load — Fit mode constrains with definite
    // viewport bounds (never percentage-against-auto-button) and never upscales small photos
    fireImageLoadWithDimensions(img, 1500, 2000);
    expect(within(dialog).getByText('1500 × 2000 px')).toBeInTheDocument();
    expect(img.style.maxWidth).toBe('min(calc(100vw - 128px), 1500px)');
    expect(img.style.maxHeight).toBe('min(calc(100dvh - 196px), 2000px)');

    // Zoom controls with aria-pressed
    const fitBtn = within(dialog).getByRole('button', { name: /^Fit$/i });
    const actualBtn = within(dialog).getByRole('button', { name: /^1:1$/i });
    const zoom2xBtn = within(dialog).getByRole('button', { name: /^2×$/i });
    expect(fitBtn).toHaveAttribute('aria-pressed', 'true');
    expect(actualBtn).toHaveAttribute('aria-pressed', 'false');
    expect(zoom2xBtn).toHaveAttribute('aria-pressed', 'false');

    // Inline selects + Primary badge
    expect(
      within(dialog).getByLabelText('Lightbox photo angle')
    ).toHaveValue('front');
    expect(
      within(dialog).getByLabelText('Lightbox photo expression')
    ).toHaveValue('neutral');
    expect(within(dialog).getByText('Primary')).toBeInTheDocument();

    // Live region announcement
    const liveStatus = within(dialog).getByRole('status');
    expect(liveStatus).toHaveAttribute('aria-live', 'polite');
    expect(liveStatus).toHaveTextContent(/1 of 3/i);
    expect(liveStatus).toHaveTextContent(/Front/i);
    expect(liveStatus).toHaveTextContent(/Neutral/i);
    expect(liveStatus).toHaveTextContent(/Fit/i);
  });

  it('updates zoom via 1:1 / 2× buttons and image click, and Escape resets zoom first before closing', () => {
    const { props } = renderLightbox();
    const dialog = screen.getByRole('dialog');

    const fitBtn = within(dialog).getByRole('button', { name: /^Fit$/i });
    const actualBtn = within(dialog).getByRole('button', { name: /^1:1$/i });
    const zoom2xBtn = within(dialog).getByRole('button', { name: /^2×$/i });

    // Switch to 1:1
    fireEvent.click(actualBtn);
    expect(actualBtn).toHaveAttribute('aria-pressed', 'true');
    expect(fitBtn).toHaveAttribute('aria-pressed', 'false');
    expect(zoom2xBtn).toHaveAttribute('aria-pressed', 'false');

    // Switch to 2×
    fireEvent.click(zoom2xBtn);
    expect(zoom2xBtn).toHaveAttribute('aria-pressed', 'true');
    expect(actualBtn).toHaveAttribute('aria-pressed', 'false');

    // First Escape resets zoom to Fit without closing
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(fitBtn).toHaveAttribute('aria-pressed', 'true');
    expect(zoom2xBtn).toHaveAttribute('aria-pressed', 'false');
    expect(props.onOpenChange).not.toHaveBeenCalled();

    // Clicking the image toggles Fit <-> 2×
    const img = within(dialog).getByRole('img', { name: /Host Main/i });
    fireEvent.click(img);
    expect(zoom2xBtn).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(img);
    expect(fitBtn).toHaveAttribute('aria-pressed', 'true');

    // Second Escape when already in Fit closes the lightbox
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(props.onOpenChange).toHaveBeenCalledWith(false);
  });

  it('navigates with ArrowRight/ArrowLeft, resets zoom on photo change, keeps prev/next buttons mounted, and ignores arrows in select or with modifiers', () => {
    function StatefulHarness() {
      const [index, setIndex] = useState(0);
      return (
        <AvatarPhotoLightbox
          open={true}
          avatarName="Host Main"
          photos={SAMPLE_PHOTOS}
          currentIndex={index}
          busyPhotoIds={{}}
          onOpenChange={jest.fn()}
          onNavigate={setIndex}
          onUpdatePhoto={jest.fn()}
          onDeletePhoto={jest.fn()}
        />
      );
    }

    render(<StatefulHarness />);
    const dialog = screen.getByRole('dialog');

    const prevBtn = within(dialog).getByRole('button', {
      name: /Previous photo/i,
    });
    const nextBtn = within(dialog).getByRole('button', {
      name: /Next photo/i,
    });

    // At first photo: prev stays mounted & disabled
    expect(prevBtn).toBeDisabled();
    expect(prevBtn).toHaveAttribute('aria-disabled', 'true');
    expect(nextBtn).not.toBeDisabled();

    // Zoom to 2× before navigating
    fireEvent.click(within(dialog).getByRole('button', { name: /^2×$/i }));
    expect(
      within(dialog).getByRole('button', { name: /^2×$/i })
    ).toHaveAttribute('aria-pressed', 'true');

    // ArrowRight with modifier is ignored
    fireEvent.keyDown(dialog, { key: 'ArrowRight', ctrlKey: true });
    expect(within(dialog).getByText('1 / 3')).toBeInTheDocument();
    fireEvent.keyDown(dialog, { key: 'ArrowRight', metaKey: true });
    expect(within(dialog).getByText('1 / 3')).toBeInTheDocument();
    fireEvent.keyDown(dialog, { key: 'ArrowRight', altKey: true });
    expect(within(dialog).getByText('1 / 3')).toBeInTheDocument();

    // ArrowRight when focus is on <select> is ignored
    const angleSelect = within(dialog).getByLabelText('Lightbox photo angle');
    angleSelect.focus();
    fireEvent.keyDown(angleSelect, { key: 'ArrowRight' });
    expect(within(dialog).getByText('1 / 3')).toBeInTheDocument();

    // ArrowRight on dialog navigates to photo 2 and resets zoom to Fit
    dialog.focus();
    fireEvent.keyDown(dialog, { key: 'ArrowRight' });
    expect(within(dialog).getByText('2 / 3')).toBeInTheDocument();
    expect(
      within(dialog).getByRole('button', { name: /^Fit$/i })
    ).toHaveAttribute('aria-pressed', 'true');

    // Navigate to last photo -> next button stays mounted & disabled
    fireEvent.keyDown(dialog, { key: 'ArrowRight' });
    expect(within(dialog).getByText('3 / 3')).toBeInTheDocument();
    expect(nextBtn).toBeDisabled();
    expect(nextBtn).toHaveAttribute('aria-disabled', 'true');
    expect(prevBtn).not.toBeDisabled();

    // ArrowLeft navigates back to photo 2
    fireEvent.keyDown(dialog, { key: 'ArrowLeft' });
    expect(within(dialog).getByText('2 / 3')).toBeInTheDocument();
  });

  it('calls onUpdatePhoto for angle, expression, and Set Primary, and disables dock controls while busy', () => {
    const onUpdatePhoto = jest.fn();
    const { rerender } = renderLightbox({
      currentIndex: 1,
      onUpdatePhoto,
    });

    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Lightbox photo angle'), {
      target: { value: 'profile' },
    });
    expect(onUpdatePhoto).toHaveBeenCalledWith('photo-2', { angle: 'profile' });

    fireEvent.change(
      within(dialog).getByLabelText('Lightbox photo expression'),
      { target: { value: 'shocked' } }
    );
    expect(onUpdatePhoto).toHaveBeenCalledWith('photo-2', {
      expression: 'shocked',
    });

    fireEvent.click(
      within(dialog).getByRole('button', { name: /Set Primary/i })
    );
    expect(onUpdatePhoto).toHaveBeenCalledWith('photo-2', { isPrimary: true });

    // Busy state disables all dock controls
    rerender(
      <AvatarPhotoLightbox
        open={true}
        avatarName="Host Main"
        photos={SAMPLE_PHOTOS}
        currentIndex={1}
        busyPhotoIds={{ 'photo-2': true }}
        onOpenChange={jest.fn()}
        onNavigate={jest.fn()}
        onUpdatePhoto={onUpdatePhoto}
        onDeletePhoto={jest.fn()}
      />
    );

    expect(
      within(dialog).getByLabelText('Lightbox photo angle')
    ).toBeDisabled();
    expect(
      within(dialog).getByLabelText('Lightbox photo expression')
    ).toBeDisabled();
    expect(
      within(dialog).getByRole('button', { name: /Set Primary/i })
    ).toBeDisabled();
    expect(
      within(dialog).getByRole('button', { name: /^Delete$/i })
    ).toBeDisabled();
  });

  it('requires inline 2-click confirmation for Delete, Cancel/Escape aborts, and Confirm Delete calls onDeletePhoto', async () => {
    const onDeletePhoto = jest.fn().mockResolvedValue(undefined);
    const onOpenChange = jest.fn();
    renderLightbox({
      currentIndex: 1,
      onDeletePhoto,
      onOpenChange,
    });

    const dialog = screen.getByRole('dialog');

    // First click opens inline confirm — does not delete yet
    fireEvent.click(within(dialog).getByRole('button', { name: /^Delete$/i }));
    expect(onDeletePhoto).not.toHaveBeenCalled();
    expect(within(dialog).getByText('Delete?')).toBeInTheDocument();

    // Cancel aborts confirmation
    fireEvent.click(within(dialog).getByRole('button', { name: /^Cancel$/i }));
    expect(within(dialog).queryByText('Delete?')).not.toBeInTheDocument();
    expect(onDeletePhoto).not.toHaveBeenCalled();

    // Open confirm again; Escape cancels confirm without closing lightbox
    fireEvent.click(within(dialog).getByRole('button', { name: /^Delete$/i }));
    expect(within(dialog).getByText('Delete?')).toBeInTheDocument();
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(within(dialog).queryByText('Delete?')).not.toBeInTheDocument();
    expect(onOpenChange).not.toHaveBeenCalled();

    // Open confirm again and click Confirm Delete
    fireEvent.click(within(dialog).getByRole('button', { name: /^Delete$/i }));
    fireEvent.click(
      within(dialog).getByRole('button', { name: /Confirm Delete/i })
    );

    await waitFor(() =>
      expect(onDeletePhoto).toHaveBeenCalledWith('photo-2')
    );
  });

  it('displays broken-image fallback with Retry button on image error and retries loading', () => {
    renderLightbox();
    const dialog = screen.getByRole('dialog');

    const img = within(dialog).getByRole('img', { name: /Host Main/i });
    fireEvent.error(img);

    expect(
      within(dialog).getByText(/Could not load photo/i)
    ).toBeInTheDocument();
    const retryBtn = within(dialog).getByRole('button', { name: /Retry/i });
    fireEvent.click(retryBtn);

    expect(
      within(dialog).queryByText(/Could not load photo/i)
    ).not.toBeInTheDocument();
    expect(
      within(dialog).getByRole('img', { name: /Host Main/i })
    ).toBeInTheDocument();
  });

  it('supports pointer-drag panning when zoomed and suppresses backdrop close immediately after drag', () => {
    const onOpenChange = jest.fn();
    renderLightbox({ onOpenChange });
    const dialog = screen.getByRole('dialog');

    const img = within(dialog).getByRole('img', {
      name: /Host Main/i,
    }) as HTMLImageElement;
    fireImageLoadWithDimensions(img, 2000, 2000);

    // Zoom to 2×
    fireEvent.click(within(dialog).getByRole('button', { name: /^2×$/i }));
    const stage = within(dialog).getByTestId('lightbox-stage');
    expect(stage.className).toContain('touch-none');

    // Drag across stage
    fireEvent.pointerDown(stage, {
      pointerId: 1,
      button: 0,
      clientX: 100,
      clientY: 100,
    });
    fireEvent.pointerMove(stage, {
      pointerId: 1,
      clientX: 160,
      clientY: 140,
    });
    fireEvent.pointerUp(stage, {
      pointerId: 1,
      clientX: 160,
      clientY: 140,
    });

    // Verify pan transform updated from the drag
    expect(img.style.transform).toContain('translate3d(60px, 40px, 0)');

    const backdrop = screen.getByTestId('lightbox-backdrop');

    // Click fired on backdrop right after drag must NOT close the lightbox
    fireEvent.click(backdrop);
    expect(onOpenChange).not.toHaveBeenCalled();

    // A deliberate non-drag click on stage backdrop closes the lightbox
    fireEvent.click(backdrop);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('calls onCloseRestoreFocus with the last-viewed photo id when closing after navigation', async () => {
    const onCloseRestoreFocus = jest.fn();

    function CloseHarness() {
      const [open, setOpen] = useState(true);
      const [index, setIndex] = useState(0);
      return (
        <AvatarPhotoLightbox
          open={open}
          avatarName="Host Main"
          photos={SAMPLE_PHOTOS}
          currentIndex={index}
          busyPhotoIds={{}}
          onOpenChange={setOpen}
          onNavigate={setIndex}
          onUpdatePhoto={jest.fn()}
          onDeletePhoto={jest.fn()}
          onCloseRestoreFocus={onCloseRestoreFocus}
        />
      );
    }

    render(<CloseHarness />);
    const dialog = screen.getByRole('dialog');

    // Navigate from photo-1 to photo-2
    fireEvent.click(within(dialog).getByRole('button', { name: /Next photo/i }));
    expect(within(dialog).getByText('2 / 3')).toBeInTheDocument();

    // Close lightbox via Close button
    fireEvent.click(
      within(dialog).getByRole('button', { name: /Close photo preview/i })
    );

    await waitFor(() =>
      expect(onCloseRestoreFocus).toHaveBeenCalledWith('photo-2')
    );
  });
});

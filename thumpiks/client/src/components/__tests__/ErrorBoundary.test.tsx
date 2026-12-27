import React from 'react';
import { render } from '@testing-library/react';
import '@testing-library/jest-dom';
import ErrorBoundary from '../ErrorBoundary';

const mockReportReactCrash = jest.fn();

jest.mock('../../utils/editorTelemetry', () => ({
  reportReactCrash: (...args: unknown[]) => mockReportReactCrash(...args),
}));

const sharedBoom = new Error('Boom in studio');

function ThrowShared(): React.ReactElement {
  throw sharedBoom;
}

describe('ErrorBoundary telemetry dedupe', () => {
  const originalError = console.error;

  beforeEach(() => {
    jest.clearAllMocks();
    console.error = jest.fn();
  });

  afterEach(() => {
    console.error = originalError;
  });

  it('reports the same Error instance only once via WeakSet dedupe (StrictMode safe)', () => {
    render(
      <ErrorBoundary scope="studio">
        <ThrowShared />
      </ErrorBoundary>
    );
    render(
      <ErrorBoundary scope="studio">
        <ThrowShared />
      </ErrorBoundary>
    );

    expect(mockReportReactCrash).toHaveBeenCalledTimes(1);
    expect(mockReportReactCrash).toHaveBeenCalledWith(
      sharedBoom,
      expect.any(String),
      'studio'
    );
  });

  it('handles primitive and null throws without crashing the ErrorBoundary', () => {
    function ThrowString(): React.ReactElement {
      throw 'raw string crash';
    }
    function ThrowNull(): React.ReactElement {
      throw null;
    }

    render(
      <ErrorBoundary scope="string-test">
        <ThrowString />
      </ErrorBoundary>
    );
    render(
      <ErrorBoundary scope="null-test">
        <ThrowNull />
      </ErrorBoundary>
    );

    expect(mockReportReactCrash).toHaveBeenCalledTimes(2);
    expect(mockReportReactCrash.mock.calls[0][0]).toBeInstanceOf(Error);
    expect(mockReportReactCrash.mock.calls[0][0].message).toBe('raw string crash');
    expect(mockReportReactCrash.mock.calls[1][0].message).toContain('null');
  });
});

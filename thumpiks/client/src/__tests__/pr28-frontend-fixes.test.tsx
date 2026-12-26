import React from 'react';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import '@testing-library/jest-dom';

const mockNavigate = jest.fn();
jest.mock('react-router-dom', () => {
  const actual = jest.requireActual('react-router-dom');
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  };
});

const mockAuthFetch = jest.fn();
const mockAuthPost = jest.fn();
jest.mock('../utils/api', () => ({
  __esModule: true,
  authFetch: (...args: unknown[]) => mockAuthFetch(...args),
  authPost: (...args: unknown[]) => mockAuthPost(...args),
}));

jest.mock('../hooks/usePricingData', () => ({
  __esModule: true,
  usePricingData: () => ({
    plans: [
      {
        id: 'free',
        name: 'Free',
        monthlyPrice: 0,
        annualPrice: 0,
        credits: 150,
        displayThumbnails: 5,
        features: { watermark: true, watermarkFreeExports: 1, resolution: '720p' },
      },
    ],
    loading: false,
    error: null,
  }),
}));

jest.mock('lucide-react', () => {
  const ReactActual = require('react');
  return new Proxy(
    { __esModule: true },
    {
      get: (target: any, prop: string) => {
        if (prop in target) return target[prop];
        return (props: any) =>
          ReactActual.createElement('span', props, String(prop));
      },
    }
  );
});

import BillingTab from '../components/account/BillingTab';
import DemoCheckout from '../components/dashboard/DemoCheckout';

describe('PR #28 Item #5: BillingTab portal error UX', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAuthFetch.mockImplementation((url: string) => {
      if (url === '/api/billing/payment-methods') {
        return Promise.resolve({
          ok: true,
          json: async () => ({ paymentMethods: [] }),
        });
      }
      if (url === '/api/billing/history') {
        return Promise.resolve({
          ok: true,
          json: async () => ({ history: [] }),
        });
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({
          planType: 'free',
          billingCycle: 'monthly',
          creditsBalance: 150,
          creditsUsed: 0,
          periodEnd: '2027-01-26T00:00:00Z',
        }),
      });
    });
  });

  it('shows inline role="status" notice and "Choose a Plan" CTA on 400 NO_BILLING_ACCOUNT', async () => {
    mockAuthPost.mockResolvedValueOnce({
      ok: false,
      status: 400,
      json: async () => ({
        code: 'NO_BILLING_ACCOUNT',
        error: 'No billing account found.',
      }),
    });

    render(
      <MemoryRouter>
        <BillingTab />
      </MemoryRouter>
    );

    const manageBtn = await screen.findByRole('button', {
      name: /Add Payment Method/i,
    });
    await act(async () => {
      fireEvent.click(manageBtn);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByRole('status')).toHaveTextContent(
      /billing/i
    );
    const choosePlanBtn = screen.getByRole('button', { name: /Choose a Plan/i });
    expect(choosePlanBtn).toBeInTheDocument();

    fireEvent.click(choosePlanBtn);
    expect(mockNavigate).toHaveBeenCalledWith('/dashboard/pricing');
    expect(mockNavigate).not.toHaveBeenCalledWith('/pricing');
  });

  it('shows role="alert" error message when portal returns 500', async () => {
    mockAuthPost.mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: async () => ({ error: 'Portal service temporarily unavailable' }),
    });

    render(
      <MemoryRouter>
        <BillingTab />
      </MemoryRouter>
    );

    const manageBtn = await screen.findByRole('button', {
      name: /Add Payment Method/i,
    });
    await act(async () => {
      fireEvent.click(manageBtn);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByRole('alert')).toBeInTheDocument();
  });
});

describe('PR #28 Item #8: DemoCheckout credit-pack completion', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    mockAuthPost.mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, type: 'credit_pack' }),
    });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('calls demo-complete with type: "credit_pack" and navigates to /dashboard/credits?success=true on 200', async () => {
    render(
      <MemoryRouter
        initialEntries={[
          '/demo-checkout?session=demo_pack_1&user=u-1&plan=starter_pack&cycle=one_time&type=credit_pack',
        ]}
      >
        <DemoCheckout />
      </MemoryRouter>
    );

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Complete Now/i }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockAuthPost).toHaveBeenCalledWith(
      '/api/subscription/demo-complete',
      {
        session: 'demo_pack_1',
        plan: 'starter_pack',
        cycle: 'one_time',
        type: 'credit_pack',
      }
    );
    expect(mockNavigate).toHaveBeenCalledWith(
      '/dashboard/credits?success=true'
    );
  });

  it('renders an error and does NOT navigate when demo-complete returns 500 for credit pack', async () => {
    mockAuthPost.mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: async () => ({ error: 'Failed to credit demo pack' }),
    });

    render(
      <MemoryRouter
        initialEntries={[
          '/demo-checkout?session=demo_pack_err&user=u-1&plan=starter_pack&cycle=one_time&type=credit_pack',
        ]}
      >
        <DemoCheckout />
      </MemoryRouter>
    );

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Complete Now/i }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockNavigate).not.toHaveBeenCalledWith(
      '/dashboard/credits?success=true'
    );
    expect(
      screen.getByText(/Failed to credit demo pack/i)
    ).toBeInTheDocument();
  });
});

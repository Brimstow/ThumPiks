import { getUserAssets } from '../../../services/quickEditService';
import * as apiUtils from '../../../utils/api';

jest.mock('../../../utils/api', () => ({
  authGet: jest.fn(),
  authPost: jest.fn(),
  authDelete: jest.fn(),
  authPatch: jest.fn(),
}));

const mockAuthGet = apiUtils.authGet as jest.MockedFunction<typeof apiUtils.authGet>;

describe('getUserAssets URL encoding', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('URL-encodes the type query parameter via encodeURIComponent', async () => {
    mockAuthGet.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ assets: [] }),
    } as Response);

    await getUserAssets('face&admin=1#frag');

    expect(mockAuthGet).toHaveBeenCalledWith(
      '/api/user-assets?type=face%26admin%3D1%23frag'
    );
  });
});

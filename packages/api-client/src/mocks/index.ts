// MSW mocks. Import only from mock/test code paths (`VITE_MOCK=1`, Vitest, Storybook) so MSW and faker stay
// out of the production bundle.
import { getAuthMock } from '../generated/endpoints/auth/auth.msw';
import { getDocumentsMock } from '../generated/endpoints/documents/documents.msw';
import { getFoldersMock } from '../generated/endpoints/folders/folders.msw';
import { getMeMock } from '../generated/endpoints/me/me.msw';

export { handlers, isMockSignedIn, mockSignIn, mockSignOut, problem } from './handlers';
export { resetMockData, setMockUser } from './common';
export { resetMockPlatform, MOCK_PLANS } from './phase7';
export { BOB as MOCK_OTHER_USER } from './world';
export { MOCK_IDS, buildDirectory, type MockUser } from './identity';
export { MOCK_TENANTS, resolveMockTenant, buildFolderStore, type MockTenant } from './data';

/** Orval-generated random-data handlers for every endpoint (fallback / Storybook). */
export const generatedHandlers = () => [...getAuthMock(), ...getMeMock(), ...getFoldersMock(), ...getDocumentsMock()];

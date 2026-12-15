import type { RouteObject } from 'react-router';
import { SignedOutPage } from '../features/auth/SignedOutPage';
import { BrowsePage } from '../features/browse/BrowsePage';
import { ForbiddenPage, NotFoundPage } from '../features/errors/ErrorPages';
import { HomePage } from '../features/home/HomePage';
import { TrashPage } from '../features/trash/TrashPage';
import { MyUploadsPage } from '../features/upload/MyUploadsPage';
import { ProtectedLayout, RootLayout } from './RootLayout';
import { RouteError } from './RouteError';

const mockRoutes: RouteObject[] =
  import.meta.env.VITE_MOCK === '1'
    ? [
        {
          // Real deployments proxy /auth/* to the API; with mocks the SPA stands in for the IdP round trip.
          path: '/auth/login',
          lazy: async () => ({ Component: (await import('../features/auth/MockLoginPage')).MockLoginPage }),
        },
      ]
    : [];

export const routes: RouteObject[] = [
  {
    element: <RootLayout />,
    errorElement: <RouteError standalone />,
    children: [
      { path: '/signed-out', element: <SignedOutPage /> },
      ...mockRoutes,
      {
        element: <ProtectedLayout />,
        children: [
          {
            errorElement: <RouteError />,
            children: [
              { index: true, element: <HomePage /> },
              { path: 'browse/:folderId?', element: <BrowsePage /> },
              {
                // Viewer chunk loads on demand (UI plan §1.2 bundle budget).
                path: 'documents/:documentId',
                lazy: async () => ({ Component: (await import('../features/viewer/DocumentPage')).DocumentPage }),
              },
              { path: 'uploads', element: <MyUploadsPage /> },
              { path: 'trash', element: <TrashPage /> },
              {
                // Preferences (U1, T3.43), from the avatar menu.
                path: 'settings',
                lazy: async () => ({ Component: (await import('../features/settings/PreferencesPage')).PreferencesPage }),
              },
              {
                // Admin screens (T2.42) load on demand; each also checks the permission (403 page otherwise).
                path: 'admin/users',
                lazy: async () => ({ Component: (await import('../features/admin/AdminUsersPage')).AdminUsersPage }),
              },
              {
                path: 'admin/roles',
                lazy: async () => ({ Component: (await import('../features/admin/AdminRolesPage')).AdminRolesPage }),
              },
              {
                // Admin → Templates (A3, T4.42): list, then New / Edit (`:templateId` = "new" for a new one).
                path: 'admin/templates',
                lazy: async () => ({ Component: (await import('../features/admin/AdminTemplatesPage')).AdminTemplatesPage }),
              },
              {
                path: 'admin/templates/:templateId',
                lazy: async () => ({ Component: (await import('../features/admin/TemplateEditorPage')).TemplateEditorPage }),
              },
              { path: '403', element: <ForbiddenPage /> },
              { path: '*', element: <NotFoundPage /> },
            ],
          },
        ],
      },
    ],
  },
];

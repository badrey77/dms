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
              {
                // Version compare S6 (T6.42): two synced page columns and the metadata diff.
                path: 'documents/:documentId/versions/compare',
                lazy: async () => ({ Component: (await import('../features/viewer/ComparePage')).ComparePage }),
              },
              {
                // Search S10 and saved searches S11 (T5.40–T5.43).
                path: 'search',
                lazy: async () => ({ Component: (await import('../features/search/SearchPage')).SearchPage }),
              },
              {
                path: 'search/saved',
                lazy: async () => ({ Component: (await import('../features/search/SavedSearchesPage')).SavedSearchesPage }),
              },
              {
                // Review queue S14 and workbench S15 (Phase 9, `review.process`).
                path: 'review',
                lazy: async () => ({ Component: (await import('../features/review/ReviewQueuePage')).ReviewQueuePage }),
              },
              {
                path: 'review/:itemId',
                lazy: async () => ({ Component: (await import('../features/review/ReviewWorkbenchPage')).ReviewWorkbenchPage }),
              },
              {
                // Task inbox S16 and task detail S17 (Phase 12).
                path: 'tasks',
                lazy: async () => ({ Component: (await import('../features/tasks/TaskInboxPage')).TaskInboxPage }),
              },
              {
                path: 'tasks/:taskId',
                lazy: async () => ({ Component: (await import('../features/tasks/TaskDetailPage')).TaskDetailPage }),
              },
              {
                // Notifications and their settings (Phase 13).
                path: 'notifications',
                lazy: async () => ({ Component: (await import('../features/notifications/NotificationsPage')).NotificationsPage }),
              },
              {
                path: 'settings/notifications',
                lazy: async () => ({ Component: (await import('../features/notifications/NotificationSettingsPage')).NotificationSettingsPage }),
              },
              { path: 'uploads', element: <MyUploadsPage /> },
              {
                path: 'uploads/batches/:batchId',
                lazy: async () => ({ Component: (await import('../features/upload/BatchPage')).BatchPage }),
              },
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
                // Admin → Folders (T5.45): every folder with its permissions summary, take ownership.
                path: 'admin/folders',
                lazy: async () => ({ Component: (await import('../features/admin/AdminFoldersPage')).AdminFoldersPage }),
              },
              {
                path: 'admin/roles',
                lazy: async () => ({ Component: (await import('../features/admin/AdminRolesPage')).AdminRolesPage }),
              },
              {
                // Admin → Workflows A6 (T12.43, `admin.workflows`): definitions, enable / disable, read-only steps.
                path: 'admin/workflows',
                lazy: async () => ({ Component: (await import('../features/admin/AdminWorkflowsPage')).AdminWorkflowsPage }),
              },
              {
                path: 'admin/pipeline',
                lazy: async () => ({ Component: (await import('../features/admin/AdminPipelinePage')).AdminPipelinePage }),
              },
              {
                path: 'admin/capture-sources',
                lazy: async () => ({ Component: (await import('../features/admin/AdminCaptureSourcesPage')).AdminCaptureSourcesPage }),
              },
              {
                // Admin → Templates (A3, T4.42): list, then New / Edit (`:templateId` = "new" for a new one).
                path: 'admin/templates',
                lazy: async () => ({ Component: (await import('../features/admin/AdminTemplatesPage')).AdminTemplatesPage }),
              },
              {
                // Auto-filing rules of a template (T9.43): classification rules, extraction hints, test against a document.
                path: 'admin/templates/:templateId/autofile',
                lazy: async () => ({ Component: (await import('../features/admin/TemplateRulesPage')).TemplateRulesPage }),
              },
              {
                path: 'admin/templates/:templateId',
                lazy: async () => ({ Component: (await import('../features/admin/TemplateEditorPage')).TemplateEditorPage }),
              },
              {
                // Tenant administration (Phase 7, `admin.tenant`): identity providers, branding, support access, usage vs quota.
                path: 'admin/idps',
                lazy: async () => ({ Component: (await import('../features/admin/AdminIdpPage')).AdminIdpPage }),
              },
              {
                path: 'admin/branding',
                lazy: async () => ({ Component: (await import('../features/admin/AdminBrandingPage')).AdminBrandingPage }),
              },
              {
                path: 'admin/support-access',
                lazy: async () => ({ Component: (await import('../features/admin/AdminSupportAccessPage')).AdminSupportAccessPage }),
              },
              {
                path: 'admin/usage',
                lazy: async () => ({ Component: (await import('../features/admin/AdminUsagePage')).AdminUsagePage }),
              },
              {
                // Retention schedules A7 (T14.40, `records.manage`) and legal holds S22 (T14.42, `records.legal_hold`).
                path: 'admin/retention',
                lazy: async () => ({ Component: (await import('../features/records/AdminRetentionPage')).AdminRetentionPage }),
              },
              {
                path: 'records/legal-holds',
                lazy: async () => ({ Component: (await import('../features/records/LegalHoldsPage')).LegalHoldsPage }),
              },
              {
                // Retention due S20, disposition approvals S21 (Phase 15) and the audit explorer A8.
                path: 'records/due',
                lazy: async () => ({ Component: (await import('../features/records/DuePage')).DuePage }),
              },
              {
                path: 'records/dispositions/:batchId?',
                lazy: async () => ({ Component: (await import('../features/records/DispositionsPage')).DispositionsPage }),
              },
              {
                path: 'admin/audit',
                lazy: async () => ({ Component: (await import('../features/audit/AuditPage')).AuditPage }),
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

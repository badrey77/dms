/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** '1' to run on MSW mocks (no backend). */
  readonly VITE_MOCK?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

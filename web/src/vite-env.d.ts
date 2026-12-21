/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_URL?: string;
  readonly VITE_WC_PROJECT_ID?: string;
  readonly VITE_FEE_SAFE?: string;
  readonly VITE_DOCS_URL?: string;
  readonly VITE_DEMO?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

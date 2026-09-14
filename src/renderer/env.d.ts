/// <reference types="vite/client" />
import type { LinkProspectApi } from '../shared/types/api';

declare global {
  interface Window {
    linkprospect: LinkProspectApi;
  }
}

export {};

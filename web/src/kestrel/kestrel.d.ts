// The site's components are plain JSX; these are the names the TypeScript pages import from them.
declare module "*.jsx" {
  type C = import("react").ComponentType<Record<string, unknown>>;
  const component: C;
  export default component;
  export const SiteNav: C;
  export const Footer: C;
  export const Brand: C;
  export const Button: C;
  export const Badge: C;
  export const Dialog: C;
  export const PaymentCard: C;
  export const CopyButton: C;
  export function download(name: string, text: string, type?: string): void;
}

declare module "*.html?raw" {
  const content: string;
  export default content;
}

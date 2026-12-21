import type { AnchorHTMLAttributes } from "react";

// The site's pages are chosen from location.pathname (src/kestrel/app.jsx), so these pages move between each other
// with ordinary links and full navigations.

export function Link({ to, ...rest }: { to: string } & AnchorHTMLAttributes<HTMLAnchorElement>) {
  return <a href={to} {...rest} />;
}

export function useNavigate() {
  return (to: string) => window.location.assign(to);
}

export function useSearchParams(): [URLSearchParams] {
  return [new URLSearchParams(window.location.search)];
}

/** `/order/:id`: the segment after the page name. */
export function useParams(): { id?: string } {
  const id = window.location.pathname.split("/")[2];
  return id ? { id: decodeURIComponent(id) } : {};
}

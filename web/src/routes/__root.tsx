import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  Outlet,
  Link,
  createRootRouteWithContext,
  useRouter,
  HeadContent,
  Scripts,
} from "@tanstack/react-router";
import { type ReactNode } from "react";

import appCss from "../styles.css?url";

const siteUrl = import.meta.env["VITE_SITE_URL"]?.replace(/\/+$/, "") || "";
const socialCard = siteUrl + "/brand/kestrel-social.png";

function NotFoundComponent() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-[#0b0d0c] px-4 text-[#faebd1]">
      <div className="max-w-md text-center">
        <img
          width="64"
          height="64"
          className="mx-auto mb-5"
          src="/brand/kestrel-icon.png"
          alt="Kestrel"
        />
        <h1 className="text-7xl font-bold text-[#faebd1]">404</h1>
        <h2 className="mt-4 text-xl font-semibold text-[#faebd1]">Page not found</h2>
        <p className="mt-2 text-sm text-[#c3bdb2]">
          The page you're looking for doesn't exist or has been moved.
        </p>
        <div className="mt-6">
          <Link
            to="/"
            className="inline-flex items-center justify-center rounded-md bg-[#ffa366] px-4 py-2 text-sm font-medium text-black transition-colors hover:bg-[#ffba85]"
          >
            Go home
          </Link>
        </div>
      </div>
    </div>
  );
}

function ErrorComponent({ error, reset }: { error: unknown; reset: () => void }) {
  console.error(error);
  const router = useRouter();

  return (
    <div className="flex min-h-screen items-center justify-center bg-[#0b0d0c] px-4 text-[#faebd1]">
      <div className="max-w-md text-center">
        <img
          width="64"
          height="64"
          className="mx-auto mb-5"
          src="/brand/kestrel-icon.png"
          alt="Kestrel"
        />
        <h1 className="text-xl font-semibold tracking-tight text-[#faebd1]">
          This page didn't load
        </h1>
        <p className="mt-2 text-sm text-[#c3bdb2]">
          Something went wrong on our end. You can try refreshing or head back home.
        </p>
        <div className="mt-6 flex flex-wrap justify-center gap-2">
          <button
            onClick={() => {
              router.invalidate();
              reset();
            }}
            className="inline-flex items-center justify-center rounded-md bg-[#ffa366] px-4 py-2 text-sm font-medium text-black transition-colors hover:bg-[#ffba85]"
          >
            Try again
          </button>
          <a
            href="/"
            className="inline-flex items-center justify-center rounded-md border border-input bg-transparent px-4 py-2 text-sm font-medium text-[#faebd1] transition-colors hover:bg-white/10"
          >
            Go home
          </a>
        </div>
      </div>
    </div>
  );
}

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { title: "Kestrel | Prepaid cards by email" },
      {
        name: "description",
        content: "Kestrel lets businesses pay for prepaid cards with crypto on Robinhood Chain.",
      },
      { name: "author", content: "Kestrel" },
      { property: "og:title", content: "Kestrel | Prepaid cards by email" },
      {
        property: "og:description",
        content: "Kestrel lets businesses pay for prepaid cards with crypto on Robinhood Chain.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
      { property: "og:site_name", content: "Kestrel" },
      { property: "og:image", content: socialCard },
      { property: "og:image:width", content: "1200" },
      { property: "og:image:height", content: "630" },
      { property: "og:image:alt", content: "Kestrel prepaid card held in a beam of amber light" },
      { name: "twitter:image", content: socialCard },
      { name: "twitter:image:alt", content: "Kestrel. Prepaid cards by email." },
      { name: "theme-color", content: "#0b0d0c" },
    ],
    links: [
      {
        rel: "stylesheet",
        href: appCss,
      },
      { rel: "icon", href: "/brand/kestrel-icon.png", type: "image/png", sizes: "64x64" },
      { rel: "apple-touch-icon", href: "/brand/apple-touch-icon.png", sizes: "180x180" },
    ],
  }),
  shellComponent: RootShell,
  component: RootComponent,
  notFoundComponent: NotFoundComponent,
  errorComponent: ErrorComponent,
});

function RootShell({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        <HeadContent />
      </head>
      <body>
        {children}
        <Scripts />
      </body>
    </html>
  );
}

function RootComponent() {
  const { queryClient } = Route.useRouteContext();

  return (
    <QueryClientProvider client={queryClient}>
      {/* Required: nested routes render here. Removing <Outlet /> breaks all child routes. */}
      <Outlet />
    </QueryClientProvider>
  );
}

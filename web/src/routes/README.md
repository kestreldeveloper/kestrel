# Kestrel routes

TanStack Start connects the root layout to two file routes. The Kestrel client chooses the current page.

| File | Responsibility |
| --- | --- |
| `__root.tsx` | Document shell, head metadata, icons, error handling, providers and the route outlet |
| `index.tsx` | Homepage and public styles |
| `$.tsx` | All other page paths and their shared public styles |

Keep the CSS links in both page routes consistent. `src/components/KestrelClient.tsx` starts the browser application after hydration. `src/kestrel/app.jsx` selects the marketing, documentation or workspace view. `src/kestrel/dashboard.jsx` observes the router location to keep the same workspace shell across its ten screens.

The six journal articles use paths under `/blog/`. The documentation sections use anchors under `/docs`. When adding a route, update the navigation, page title, empty state, mobile behavior and browser tests. Let the router regenerate `src/routeTree.gen.ts` automatically.

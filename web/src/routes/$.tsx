import { createFileRoute } from "@tanstack/react-router";
import { KestrelClient } from "@/components/KestrelClient";

export const Route = createFileRoute("/$")({
  head: () => ({
    meta: [
      { title: "Kestrel | Prepaid cards, paid in crypto" },
      {
        name: "description",
        content: "Kestrel pages: pricing, journal, documentation, early access, and the workspace.",
      },
      { property: "og:title", content: "Kestrel" },
      {
        property: "og:description",
        content: "Prepaid cards, paid in crypto. Built for businesses that pay people.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
    links: [
      { rel: "stylesheet", href: "/kestrel/source.css" },
      { rel: "stylesheet", href: "/kestrel/motion.css" },
      { rel: "stylesheet", href: "/kestrel/ui.css" },
      { rel: "stylesheet", href: "/kestrel/enhancements.css" },
      { rel: "stylesheet", href: "/kestrel/content.css" },
      { rel: "stylesheet", href: "/kestrel/dashboard.css" },
      { rel: "stylesheet", href: "/kestrel/features.css" },
      { rel: "stylesheet", href: "/kestrel/roadmap.css" },
      { rel: "stylesheet", href: "/kestrel/docs.css" },
      { rel: "stylesheet", href: "/kestrel/live.css" },
      { rel: "stylesheet", href: "/kestrel/buy.css" },
    ],
  }),
  component: KestrelClient,
});

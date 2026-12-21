import { KestrelLoading } from "../components/KestrelLoading";
import React, { Suspense, lazy, useLayoutEffect, useState, useEffect } from "react";
import parse, { attributesToProps, domToReact } from "html-react-parser";
import {
  Mark,
  PhoneArt,
  UseCaseIcon,
  CaseStudy,
  About,
  Resources,
  Credit,
  LocalInterest,
} from "./components.jsx";
import { Roadmap } from "./Roadmap.jsx";
import { Features } from "./Features.jsx";
import { mountMotion } from "./motion.js";

import { config } from "../config";

// The workspace is the live one (signed in, real API). The sample workspace with fictional data runs only when the
// build sets VITE_DEMO=1, never on get-kestrel.com.
const Dashboard = config.demo
  ? lazy(() => import("./dashboard.jsx"))
  : lazy(() => import("./live/Workspace.jsx"));
const Content = lazy(() => import("./content.jsx"));
const LivePages = lazy(() => import("./live/LivePages"));
const LIVE_PAGES = ["checkout", "order", "card", "status", "contracts"];

const templates = {
  home: () => import("./template/home.html?raw"),
  pricing: () => import("./template/pricing.html?raw"),
  blog: () => import("./template/blog.html?raw"),
  waitlist: () => import("./template/waitlist.html?raw"),
};

function Marketing({ route }) {
  const [html, setHtml] = useState("");
  useEffect(() => {
    templates[route]().then((x) => setHtml(x.default));
  }, [route]);
  useLayoutEffect(() => {
    if (!html) return;
    const update = () => {
      const w = innerWidth;
      const layout = document.querySelector("[data-layout-template]");
      if (layout) {
        layout.classList.remove("kfr-13m6tj0", "kfr-v8ufk", "kfr-1u10lj");
        layout.classList.add(w >= 1200 ? "kfr-13m6tj0" : w >= 810 ? "kfr-v8ufk" : "kfr-1u10lj");
      }
      const content = document.querySelector("[data-kfr-root]");
      if (content && route === "home") {
        content.classList.remove("kfr-72rtr7", "kfr-oazgg9", "kfr-1xlznh");
        content.classList.add(w >= 1200 ? "kfr-72rtr7" : w >= 810 ? "kfr-oazgg9" : "kfr-1xlznh");
      }
    };
    update();
    addEventListener("resize", update);
    const cleanup = mountMotion();
    return () => {
      removeEventListener("resize", update);
      cleanup();
    };
  }, [html, route]);

  const options = {
    replace(node) {
      if (!node.attribs) return;
      if (node.name === "img" && node.attribs.fetchpriority) {
        const { fetchpriority, ...rest } = node.attribs;
        return <img {...attributesToProps(rest)} fetchPriority={fetchpriority} />;
      }
      const slot = node.attribs["data-kestrel-slot"];
      const props = attributesToProps(node.attribs);
      if (slot) {
        delete props["data-kestrel-slot"];
        if (slot === "payment-features") return <Features />;
        if (slot === "case-study") return <CaseStudy />;
        if (slot === "roadmap") return <Roadmap />;
        if (slot === "about-us") return <About />;
        const child =
          slot === "mark" ? (
            <Mark />
          ) : slot === "phone" ? (
            <PhoneArt />
          ) : slot.startsWith("usecase-") ? (
            <UseCaseIcon index={+slot.split("-")[1]} />
          ) : slot === "resources" ? (
            <Resources />
          ) : slot === "credit" ? (
            <Credit />
          ) : null;
        return <div {...props}>{child}</div>;
      }
      if (node.name === "form")
        return (
          <LocalInterest sourceProps={props}>{domToReact(node.children, options)}</LocalInterest>
        );
    },
  };

  return <main id="main">{html ? parse(html, options) : <KestrelLoading />}</main>;
}

export default function KestrelApp() {
  const path = location.pathname.replace(/\/$/, "") || "/";
  const route = path.split("/")[1] || "home";

  useEffect(() => {
    const title =
      route === "home"
        ? "Prepaid cards, paid in crypto"
        : route === "dashboard"
          ? config.demo
            ? "Workspace · Sample data"
            : "Workspace"
          : route === "blog"
            ? "Journal"
            : route === "pricing"
              ? "Plans"
              : route === "waitlist"
                ? "Early access"
                : route === "docs"
                  ? "Documentation"
                  : route === "checkout"
                    ? "Buy a card"
                    : route === "order"
                      ? "Order"
                      : route === "card"
                        ? "Your card"
                        : route === "status"
                          ? "Status"
                          : route === "contracts"
                            ? "Contracts"
                            : route === "developers"
                              ? "Developers"
                              : route === "case-study"
                              ? "Agency payout case study"
                              : route === "privacy"
                                ? "Privacy preview"
                                : route === "terms"
                                  ? "Service preview"
                                  : "Page";
    document.title = `Kestrel | ${title}`;
  }, [route]);

  const original = templates[route] && (route !== "blog" || path === "/blog");

  return (
    <Suspense fallback={<KestrelLoading />}>
      {route === "dashboard" ? (
        <Dashboard />
      ) : LIVE_PAGES.includes(route) ? (
        <LivePages path={path} />
      ) : original ? (
        <Marketing route={route} />
      ) : (
        <Content path={path} />
      )}
    </Suspense>
  );
}

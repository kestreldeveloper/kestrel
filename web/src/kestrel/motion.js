// Preserve source geometry. Workflow steps reveal downward with scroll;
// the original 1497.953px orange path travels a full dash cycle every 4s.
export function mountMotion() {
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const root = document.querySelector("#main");
  const animations = [];
  let frame = 0,
    closeMenu = null;
  const observer = new IntersectionObserver(
    (entries) =>
      entries.forEach(({ isIntersecting, target }) => {
        if (!isIntersecting) return;
        observer.unobserve(target);
        if (!reduced) {
          const base = target.dataset.baseTransform || "none";
          animations.push(
            target.animate(
              [
                { opacity: 0, transform: (base === "none" ? "" : base + " ") + "translateY(24px)" },
                { opacity: 1, transform: base },
              ],
              { duration: 1000, easing: "cubic-bezier(.12,.23,.17,.99)", fill: "backwards" },
            ),
          );
        }
      }),
    { threshold: 0.08 },
  );
  root?.querySelectorAll("[data-reveal]").forEach((e) => observer.observe(e));
  const visibility = new IntersectionObserver(
    (entries) =>
      entries.forEach(({ isIntersecting, target }) =>
        target.classList.toggle("is-on-screen", isIntersecting),
      ),
    { threshold: 0 },
  );
  root?.querySelectorAll("#how-it-works,.phone-art").forEach((e) => visibility.observe(e));
  const steps = [...(root?.querySelectorAll("[data-workflow-step]") || [])].map((element) => ({
    element,
    base: element.dataset.baseTransform || "none",
    offset: 0,
  }));
  function updateSteps() {
    frame = 0;
    for (const step of steps) {
      if (!step.element.getClientRects().length) continue;
      const rect = step.element.getBoundingClientRect();
      const top = Math.round(rect.top - step.offset);
      const height = Math.max(1, Math.round(rect.height));
      // The reference starts when the step's midpoint enters the viewport,
      // then completes over one step-height of scrolling (46/112 at 720px).
      const progress = reduced
        ? 1
        : Math.max(0, Math.min(1, (innerHeight - top - height / 2) / height));
      step.offset = -20 * (1 - progress);
      step.element.style.opacity = String(progress);
      step.element.style.transform =
        (step.base === "none" ? "" : step.base + " ") + `translateY(${step.offset}px)`;
    }
  }
  function scheduleSteps() {
    if (!frame) frame = requestAnimationFrame(updateSteps);
  }
  addEventListener("scroll", scheduleSteps, { passive: true });
  addEventListener("resize", scheduleSteps, { passive: true });
  updateSteps();
  const hashFrame = requestAnimationFrame(() => {
    if (location.hash)
      document.getElementById(decodeURIComponent(location.hash.slice(1)))?.scrollIntoView();
    scheduleSteps();
  });
  const hero = document.querySelector(".kfr-1bgsizk");
  const heroSection = document.querySelector("#hero");
  if (hero && !reduced)
    animations.push(
      hero.animate([{ transform: "scale(1.05)" }, { transform: "scale(1)" }], {
        duration: 2000,
        easing: "cubic-bezier(.12,.23,.5,1)",
      }),
    );
  function moveHero(e) {
    if (reduced || e.pointerType !== "mouse") return;
    const rect = heroSection.getBoundingClientRect();
    hero.style.setProperty("--hero-x", `${(e.clientX / rect.width - 0.5) * -12}px`);
    hero.style.setProperty("--hero-y", `${((e.clientY - rect.top) / rect.height - 0.5) * -8}px`);
  }
  function resetHero() {
    hero?.style.setProperty("--hero-x", "0px");
    hero?.style.setProperty("--hero-y", "0px");
  }
  heroSection?.addEventListener("pointermove", moveHero, { passive: true });
  heroSection?.addEventListener("pointerleave", resetHero);
  function onClick(ev) {
    const faq = ev.target.closest(".kfr-Fomnl");
    if (faq) {
      const answer = faq.querySelector(".source-faq-answer");
      if (answer) {
        const open = faq.getAttribute("aria-expanded") !== "true";
        faq.setAttribute("aria-expanded", String(open));
        answer.hidden = !open;
      }
    }
    const toggle = ev.target.closest('[data-kfr-name="Hamburger"]');
    if (toggle) {
      const overlay = document.createElement("div");
      overlay.className = "source-mobile-menu";
      overlay.setAttribute("role", "dialog");
      overlay.setAttribute("aria-modal", "true");
      overlay.setAttribute("aria-label", "Navigation");
      const desktop = root.querySelector("nav .kfr-5goy0n");
      overlay.innerHTML =
        "<div>" +
        (desktop?.innerHTML || "") +
        '<a href="/dashboard">Workspace</a></div><button aria-label="Close navigation">×</button>';
      const priorOverflow = document.body.style.overflow;
      document.body.style.overflow = "hidden";
      document.body.append(overlay);
      overlay.querySelector("a")?.focus();
      const close = () => {
        overlay.remove();
        document.body.style.overflow = priorOverflow;
        toggle.focus();
        document.removeEventListener("keydown", escape);
        closeMenu = null;
      };
      closeMenu = close;
      const escape = (e) => {
        if (e.key === "Escape") close();
        if (e.key === "Tab") {
          const items = [...overlay.querySelectorAll("a,button")];
          if (e.shiftKey && document.activeElement === items[0]) {
            e.preventDefault();
            items.at(-1).focus();
          } else if (!e.shiftKey && document.activeElement === items.at(-1)) {
            e.preventDefault();
            items[0].focus();
          }
        }
      };
      overlay.addEventListener("click", (e) => {
        if (e.target.closest("a,button")) close();
      });
      document.addEventListener("keydown", escape);
    }
  }
  root?.querySelectorAll('[data-kfr-name="Hamburger"]').forEach((e) => {
    e.setAttribute("role", "button");
    e.setAttribute("aria-label", "Open navigation");
  });
  function onKey(ev) {
    if (
      (ev.key === "Enter" || ev.key === " ") &&
      ev.target.matches('.kfr-Fomnl,[data-kfr-name="Hamburger"]')
    ) {
      ev.preventDefault();
      ev.target.click();
    }
  }
  root?.addEventListener("click", onClick);
  root?.addEventListener("keydown", onKey);
  return () => {
    observer.disconnect();
    visibility.disconnect();
    cancelAnimationFrame(frame);
    cancelAnimationFrame(hashFrame);
    animations.forEach((a) => a.cancel());
    removeEventListener("scroll", scheduleSteps);
    removeEventListener("resize", scheduleSteps);
    heroSection?.removeEventListener("pointermove", moveHero);
    heroSection?.removeEventListener("pointerleave", resetHero);
    closeMenu?.();
    root?.removeEventListener("click", onClick);
    root?.removeEventListener("keydown", onKey);
  };
}
